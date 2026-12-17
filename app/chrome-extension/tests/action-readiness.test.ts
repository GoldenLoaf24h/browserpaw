import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  inPageProbeReadiness,
  inPageWaitForMutationStability,
} from '../entrypoints/background/tools/browser/dom-indexer/inpage-probes';
import * as inPageEngine from '../entrypoints/background/tools/browser/in-page-engine';
import { cdpSessionManager } from '../utils/cdp-session-manager';
import { DialogOpenedError } from '../utils/race-cdp';
import { ExpectedPageRestrictionError } from '../utils/restricted-url';
import {
  BACKGROUND_STABLE_MAX_MS,
  READINESS_ABSOLUTE_MAX_MS,
  isTabBackground,
  waitForReadiness,
} from '../utils/action-readiness';

describe('inPageProbeReadiness', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('reports accurate readiness state for a content-rich page', () => {
    document.body.innerHTML = '<div>Hello world</div><button>Go</button>';
    const probe = inPageProbeReadiness();
    expect(probe.hasBody).toBe(true);
    expect(probe.bodyChildCount).toBe(2);
    expect(['interactive', 'complete']).toContain(probe.readyState);
    expect(probe.bodyTextLength).toBeGreaterThan(0);
    expect(probe.interactiveCount).toBeGreaterThanOrEqual(1);
    expect(probe.hasMeaningfulContent).toBe(true);
    expect(typeof probe.url).toBe('string');
    expect(probe.visibilityState).toBeTruthy();
  });

  it('reports an empty body as not meaningful', () => {
    document.body.innerHTML = '';
    const probe = inPageProbeReadiness();
    expect(probe.hasBody).toBe(true);
    expect(probe.bodyChildCount).toBe(0);
    expect(probe.bodyTextLength).toBe(0);
    expect(probe.interactiveCount).toBe(0);
    expect(probe.hasMeaningfulContent).toBe(false);
  });

  it('counts interactive elements via the bounded selector scan', () => {
    document.body.innerHTML =
      '<a href="/x">x</a><input/><textarea></textarea><select></select><div role="button">b</div>';
    const probe = inPageProbeReadiness();
    expect(probe.interactiveCount).toBe(5);
    expect(probe.hasMeaningfulContent).toBe(true);
  });
});

describe('inPageWaitForMutationStability', () => {
  let rafSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    document.body.innerHTML = '';
    rafSpy = vi.spyOn(window, 'requestAnimationFrame');
  });

  afterEach(() => {
    rafSpy.mockRestore();
  });

  it('settles after quietMs with no mutations and never calls rAF', async () => {
    const result = await inPageWaitForMutationStability({ quietMs: 60, maxWaitMs: 1000 });
    expect(result.settled).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.mutations).toBe(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(45);
    expect(rafSpy).not.toHaveBeenCalled();
  });

  it('resets the quiet timer on each mutation', async () => {
    let count = 0;
    const interval = setInterval(() => {
      document.body.appendChild(document.createElement('span'));
      count += 1;
      if (count >= 3) clearInterval(interval);
    }, 40);

    try {
      const result = await inPageWaitForMutationStability({ quietMs: 120, maxWaitMs: 2000 });
      expect(result.settled).toBe(true);
      expect(result.mutations).toBeGreaterThanOrEqual(3);
      // Last mutation lands around 120ms; quiet window then pushes past ~200ms.
      expect(result.durationMs).toBeGreaterThanOrEqual(150);
      expect(rafSpy).not.toHaveBeenCalled();
    } finally {
      clearInterval(interval);
    }
  });

  it('respects maxWaitMs when mutations never stop', async () => {
    const interval = setInterval(() => {
      document.body.appendChild(document.createElement('span'));
    }, 20);

    try {
      // quietMs 200 (never reached under 20ms churn) < maxWaitMs 400 -> timed out ~400ms.
      const result = await inPageWaitForMutationStability({ quietMs: 200, maxWaitMs: 400 });
      expect(result.timedOut).toBe(true);
      expect(result.settled).toBe(false);
      expect(result.durationMs).toBeGreaterThanOrEqual(350);
      expect(result.durationMs).toBeLessThan(900);
    } finally {
      clearInterval(interval);
    }
  });

  it('always disconnects the observer on settle', async () => {
    const disconnectSpy = vi.spyOn(MutationObserver.prototype, 'disconnect');
    try {
      await inPageWaitForMutationStability({ quietMs: 40, maxWaitMs: 500 });
      expect(disconnectSpy).toHaveBeenCalled();
    } finally {
      disconnectSpy.mockRestore();
    }
  });

  it('disconnects and clears timers when observe() throws', async () => {
    const RealObserver = globalThis.MutationObserver;
    let disconnected = false;
    class ThrowingObserver {
      observe(): void {
        throw new Error('observe boom');
      }
      disconnect(): void {
        disconnected = true;
      }
      takeRecords(): MutationRecord[] {
        return [];
      }
    }
    (globalThis as any).MutationObserver = ThrowingObserver;
    try {
      const result = await inPageWaitForMutationStability({ quietMs: 40, maxWaitMs: 500 });
      expect(result.settled).toBe(true);
      expect(disconnected).toBe(true);
    } finally {
      (globalThis as any).MutationObserver = RealObserver;
    }
  });

  it('settles via the external poll hook even when page setTimeout is throttled', async () => {
    const nowSpy = vi.spyOn(Date, 'now');
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => 999) as any);
    const clearTimeoutSpy = vi
      .spyOn(globalThis, 'clearTimeout')
      .mockImplementation((() => {}) as any);
    try {
      let now = 10_000;
      nowSpy.mockImplementation(() => now);
      const pending = inPageWaitForMutationStability({ quietMs: 100, maxWaitMs: 600 });
      const poll = (pending as any)[Symbol.for('__mcp_inpage_poll__')];
      expect(typeof poll).toBe('function');

      now = 10_050;
      expect(poll()).toBeUndefined();

      document.body.appendChild(document.createElement('div'));
      now = 10_060;
      expect(poll()).toBeUndefined();

      now = 10_140;
      expect(poll()).toBeUndefined();

      now = 10_170;
      const polled = poll();
      expect(polled).toEqual({
        settled: true,
        mutations: 1,
        durationMs: 170,
        timedOut: false,
      });
      await expect(pending).resolves.toEqual(polled);
    } finally {
      nowSpy.mockRestore();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });
});

describe('isTabBackground', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns false when the tab is active and its window is focused', async () => {
    vi.stubGlobal('chrome', {
      tabs: { get: vi.fn(async () => ({ id: 1, active: true, windowId: 5 })) },
      windows: { get: vi.fn(async () => ({ id: 5, focused: true })) },
    });
    expect(await isTabBackground(1)).toBe(false);
  });

  it('returns true when the tab is inactive', async () => {
    vi.stubGlobal('chrome', {
      tabs: { get: vi.fn(async () => ({ id: 2, active: false, windowId: 5 })) },
      windows: { get: vi.fn(async () => ({ id: 5, focused: true })) },
    });
    expect(await isTabBackground(2)).toBe(true);
  });

  it('returns false when tab state is unavailable', async () => {
    vi.stubGlobal('chrome', {
      tabs: {
        get: vi.fn(async () => {
          throw new Error('no tab');
        }),
      },
    });
    expect(await isTabBackground(3)).toBe(false);
  });
});

describe('waitForReadiness', () => {
  beforeEach(() => {
    vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('interactive resolves quickly without waiting for mutation quiet', async () => {
    const calledFns: string[] = [];
    vi.spyOn(inPageEngine, 'executeInPage').mockImplementation(async (_target, fnName) => {
      calledFns.push(fnName);
      if (fnName === 'inPageProbeReadiness') {
        return [{ result: { readyState: 'complete', hasMeaningfulContent: true } }] as any;
      }
      return [{ result: { settled: true, mutations: 0, durationMs: 1, timedOut: false } }] as any;
    });

    const started = Date.now();
    const outcome = await waitForReadiness(11, {
      tier: 'interactive',
      isBackground: false,
      timeoutMs: 1000,
    });
    const duration = Date.now() - started;

    expect(outcome.ready).toBe(true);
    expect(outcome.timedOut).toBe(false);
    expect(duration).toBeLessThan(250);
    expect(calledFns).toContain('inPageProbeReadiness');
    expect(calledFns).not.toContain('inPageWaitForMutationStability');
  });

  it('caps the background stable phase at BACKGROUND_STABLE_MAX_MS', async () => {
    let mutationMaxWait: number | undefined;
    vi.spyOn(inPageEngine, 'executeInPage').mockImplementation(async (_target, fnName, args) => {
      if (fnName === 'inPageProbeReadiness') {
        return [{ result: { readyState: 'complete', hasMeaningfulContent: true } }] as any;
      }
      if (fnName === 'inPageWaitForMutationStability') {
        mutationMaxWait = (args[0] as { maxWaitMs: number }).maxWaitMs;
        return [{ result: { settled: true, mutations: 0, durationMs: 1, timedOut: false } }] as any;
      }
      return [{ result: {} }] as any;
    });
    vi.spyOn(cdpSessionManager, 'isAttached').mockReturnValue(false);

    const outcome = await waitForReadiness(12, {
      tier: 'stable',
      isBackground: true,
      timeoutMs: 3000,
    });

    expect(outcome.tier).toBe('stable');
    expect(outcome.ready).toBe(true);
    expect(mutationMaxWait).toBeDefined();
    expect(mutationMaxWait!).toBeLessThanOrEqual(BACKGROUND_STABLE_MAX_MS);
    expect(mutationMaxWait!).toBeGreaterThan(0);
  });

  it('enforces the READINESS_ABSOLUTE_MAX_MS ceiling', async () => {
    vi.spyOn(inPageEngine, 'executeInPage').mockImplementation(async (_target, fnName) => {
      if (fnName === 'inPageProbeReadiness') {
        return [{ result: { readyState: 'loading', hasMeaningfulContent: false } }] as any;
      }
      return [{ result: {} }] as any;
    });

    const started = Date.now();
    const outcome = await waitForReadiness(13, {
      tier: 'interactive',
      isBackground: false,
      timeoutMs: 100000,
      pollIntervalMs: 100,
    });
    const duration = Date.now() - started;

    expect(outcome.timedOut).toBe(true);
    expect(outcome.ready).toBe(false);
    expect(duration).toBeLessThanOrEqual(READINESS_ABSOLUTE_MAX_MS + 400);
    expect(duration).toBeGreaterThanOrEqual(READINESS_ABSOLUTE_MAX_MS - 400);
  });

  it('immediately throws DialogOpenedError when a dialog is pending', async () => {
    vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue({
      dialogId: 'dlg-1',
      type: 'alert',
      message: 'Confirm',
      defaultPrompt: '',
      openedAtMs: Date.now(),
    } as any);
    const execSpy = vi.spyOn(inPageEngine, 'executeInPage');

    await expect(waitForReadiness(14, { isBackground: false })).rejects.toBeInstanceOf(
      DialogOpenedError,
    );
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('fails open cleanly on ExpectedPageRestrictionError', async () => {
    vi.spyOn(inPageEngine, 'executeInPage').mockRejectedValue(
      new ExpectedPageRestrictionError('restricted page'),
    );

    const outcome = await waitForReadiness(15, {
      tier: 'interactive',
      isBackground: false,
      timeoutMs: 1000,
    });

    expect(outcome.ready).toBe(true);
    expect(outcome.skipped).toBe(true);
    expect(outcome.reason).toBe('restricted-page');
    expect(outcome.timedOut).toBe(false);
  });
});
