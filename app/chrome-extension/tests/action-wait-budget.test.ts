import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  waitForReadiness: vi.fn(),
  isTabBackground: vi.fn(async () => false),
  waitForPageSettle: vi.fn(),
  waitForNetworkQuiescence: vi.fn(async () => true),
}));

vi.mock('../utils/action-readiness', () => ({
  BACKGROUND_STABLE_MAX_MS: 600,
  READINESS_ABSOLUTE_MAX_MS: 3000,
  isTabBackground: mocks.isTabBackground,
  waitForReadiness: mocks.waitForReadiness,
}));

vi.mock('../utils/action-watchdog', () => ({
  waitForPageSettle: mocks.waitForPageSettle,
  waitForNetworkQuiescence: mocks.waitForNetworkQuiescence,
}));

import { cdpSessionManager } from '../utils/cdp-session-manager';
import { DialogOpenedError, type DialogInfo } from '../utils/race-cdp';
import {
  ACTION_NAV_INTERACTIVE_MS,
  ACTION_NAV_STABLE_MS,
  ACTION_NETWORK_MAX_MS,
  ACTION_ROUTINE_SETTLE_MS,
  ACTION_TOTAL_BUDGET_MAX_MS,
  performActionAndWait,
  resolveActionWaitTotalBudget,
} from '../utils/action-wait-budget';

const dialog: DialogInfo = {
  dialogId: 'dlg-1',
  type: 'confirm',
  message: 'Leave site?',
  defaultPrompt: '',
};

function stubChrome(overrides: { url?: string } = {}) {
  const listeners: Array<(id: number, change: any, tab?: any) => void> = [];
  const chromeStub: any = {
    tabs: {
      get: vi.fn(async () => ({ id: 1, url: overrides.url ?? 'https://a.test/', windowId: 1 })),
      onUpdated: {
        addListener: vi.fn((fn: any) => listeners.push(fn)),
        removeListener: vi.fn(),
      },
    },
    windows: { get: vi.fn(async () => ({ id: 1, focused: true })) },
  };
  vi.stubGlobal('chrome', chromeStub);
  return { chromeStub, listeners };
}

describe('resolveActionWaitTotalBudget', () => {
  it('defaults to the hard cap', () => {
    expect(resolveActionWaitTotalBudget()).toBe(ACTION_TOTAL_BUDGET_MAX_MS);
    expect(resolveActionWaitTotalBudget({})).toBe(ACTION_TOTAL_BUDGET_MAX_MS);
  });

  it('hard-caps an oversized maxWaitMs at 8000ms', () => {
    expect(resolveActionWaitTotalBudget({ maxWaitMs: 999_999 })).toBe(ACTION_TOTAL_BUDGET_MAX_MS);
  });

  it('honors a smaller maxWaitMs', () => {
    expect(resolveActionWaitTotalBudget({ maxWaitMs: 3000 })).toBe(3000);
  });

  it('allows a larger explicit network timeout ONLY when waitForNetwork is true', () => {
    expect(resolveActionWaitTotalBudget({ waitForNetwork: true, networkTimeoutMs: 20_000 })).toBe(
      20_000,
    );
    // Without waitForNetwork the bypass is ignored and the 8000 cap applies.
    expect(resolveActionWaitTotalBudget({ waitForNetwork: false, networkTimeoutMs: 20_000 })).toBe(
      ACTION_TOTAL_BUDGET_MAX_MS,
    );
  });
});

describe('performActionAndWait', () => {
  beforeEach(() => {
    mocks.waitForReadiness.mockReset();
    mocks.waitForNetworkQuiescence.mockReset();
    mocks.waitForPageSettle.mockReset();
    mocks.isTabBackground.mockReset();
    mocks.isTabBackground.mockResolvedValue(false);
    mocks.waitForNetworkQuiescence.mockResolvedValue(true);
    vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(undefined);
    vi.spyOn(cdpSessionManager, 'hasInFlightRequests').mockReturnValue(false);
    stubChrome();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('routine action completes quickly within ACTION_ROUTINE_SETTLE_MS', async () => {
    mocks.waitForReadiness.mockResolvedValue({
      ready: true,
      tier: 'stable',
      durationMs: 1,
      timedOut: false,
    });

    const started = Date.now();
    const outcome = await performActionAndWait(1, async () => 'ok', {
      isBackground: false,
      preActionUrl: 'https://a.test/',
    });
    const duration = Date.now() - started;

    expect(outcome.result).toBe('ok');
    expect(outcome.settled).toBe(true);
    expect(outcome.navigated).toBe(false);
    // Hook window (<=150ms) + bounded routine settle; must stay well under budget.
    expect(duration).toBeLessThan(ACTION_ROUTINE_SETTLE_MS + 400);
    const lastOptions = mocks.waitForReadiness.mock.calls.at(-1)?.[1] as any;
    expect(lastOptions.tier).toBe('stable');
    expect(lastOptions.timeoutMs).toBeLessThanOrEqual(ACTION_ROUTINE_SETTLE_MS);
  });

  it('navigation-triggered action runs interactive then stable phases', async () => {
    const { listeners } = stubChrome({ url: 'https://b.test/' });
    mocks.waitForReadiness
      .mockResolvedValueOnce({ ready: true, tier: 'interactive', durationMs: 1, timedOut: false })
      .mockResolvedValueOnce({ ready: true, tier: 'stable', durationMs: 1, timedOut: false });

    const outcome = await performActionAndWait(
      2,
      async () => {
        listeners[0]?.(2, { status: 'loading', url: 'https://b.test/' });
        return 'done';
      },
      { isBackground: false, preActionUrl: 'https://a.test/' },
    );

    expect(outcome.navigated).toBe(true);
    expect(mocks.waitForReadiness).toHaveBeenCalledTimes(2);
    const first = mocks.waitForReadiness.mock.calls[0][1] as any;
    const second = mocks.waitForReadiness.mock.calls[1][1] as any;
    expect(first.tier).toBe('interactive');
    expect(first.timeoutMs).toBeLessThanOrEqual(ACTION_NAV_INTERACTIVE_MS);
    expect(second.tier).toBe('stable');
    expect(second.timeoutMs).toBeLessThanOrEqual(ACTION_NAV_STABLE_MS);
  });

  it('network-triggered action waits for network idle within the 1200ms budget', async () => {
    let cdpObserver:
      ((tabId: number, method: string, params: any, source?: any) => void) | undefined;
    vi.spyOn(cdpSessionManager, 'addCdpEventObserver').mockImplementation((fn: any) => {
      cdpObserver = fn;
    });
    vi.spyOn(cdpSessionManager, 'removeCdpEventObserver').mockImplementation(() => {});
    mocks.waitForReadiness.mockResolvedValue({
      ready: true,
      tier: 'stable',
      durationMs: 1,
      timedOut: false,
    });

    const outcome = await performActionAndWait(
      3,
      async () => {
        cdpObserver?.(3, 'Network.requestWillBeSent', { request: { url: 'https://a.test/api' } });
        return 'net';
      },
      { isBackground: false, preActionUrl: 'https://a.test/' },
    );

    expect(outcome.networkObserved).toBe(true);
    expect(mocks.waitForNetworkQuiescence).toHaveBeenCalled();
    const netCall = mocks.waitForNetworkQuiescence.mock.calls.at(-1)!;
    expect(netCall[1]).toBeLessThanOrEqual(ACTION_NETWORK_MAX_MS);
  });

  it('short-circuits immediately when actionFn throws DialogOpenedError', async () => {
    const err = new DialogOpenedError(dialog, 'after');
    const started = Date.now();
    await expect(
      performActionAndWait(
        4,
        async () => {
          throw err;
        },
        { isBackground: false, preActionUrl: 'https://a.test/' },
      ),
    ).rejects.toBe(err);
    expect(Date.now() - started).toBeLessThan(50);
    expect(mocks.waitForReadiness).not.toHaveBeenCalled();
    expect(mocks.waitForNetworkQuiescence).not.toHaveBeenCalled();
  });

  it('short-circuits with zero extra wait when a dialog appears post-action', async () => {
    vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(dialog as any);
    const started = Date.now();
    await expect(
      performActionAndWait(5, async () => 'done', {
        isBackground: false,
        preActionUrl: 'https://a.test/',
      }),
    ).rejects.toBeInstanceOf(DialogOpenedError);
    expect(Date.now() - started).toBeLessThan(50);
    expect(mocks.waitForReadiness).not.toHaveBeenCalled();
  });

  it('cleans up CDP observer and tabs.onUpdated listener in finally on success', async () => {
    const addObserver = vi
      .spyOn(cdpSessionManager, 'addCdpEventObserver')
      .mockImplementation(() => {});
    const removeObserver = vi
      .spyOn(cdpSessionManager, 'removeCdpEventObserver')
      .mockImplementation(() => {});
    const { chromeStub } = stubChrome();
    mocks.waitForReadiness.mockResolvedValue({
      ready: true,
      tier: 'stable',
      durationMs: 1,
      timedOut: false,
    });

    await performActionAndWait(6, async () => 'ok', {
      isBackground: false,
      preActionUrl: 'https://a.test/',
    });

    expect(addObserver).toHaveBeenCalledTimes(1);
    expect(removeObserver).toHaveBeenCalledTimes(1);
    expect(chromeStub.tabs.onUpdated.addListener).toHaveBeenCalledTimes(1);
    expect(chromeStub.tabs.onUpdated.removeListener).toHaveBeenCalledTimes(1);
  });

  it('cleans up listeners in finally even when actionFn throws', async () => {
    const removeObserver = vi
      .spyOn(cdpSessionManager, 'removeCdpEventObserver')
      .mockImplementation(() => {});
    vi.spyOn(cdpSessionManager, 'addCdpEventObserver').mockImplementation(() => {});
    const { chromeStub } = stubChrome();

    await expect(
      performActionAndWait(
        7,
        async () => {
          throw new Error('boom');
        },
        { isBackground: false, preActionUrl: 'https://a.test/' },
      ),
    ).rejects.toThrow('boom');

    expect(removeObserver).toHaveBeenCalledTimes(1);
    expect(chromeStub.tabs.onUpdated.removeListener).toHaveBeenCalledTimes(1);
  });
});
