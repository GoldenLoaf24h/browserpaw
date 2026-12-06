import { beforeEach, describe, expect, it, vi } from 'vitest';
import { performPhysicalFill } from '../entrypoints/background/tools/browser/fill-core';
import * as engine from '../entrypoints/background/tools/browser/in-page-engine';
import * as locator from '../entrypoints/background/tools/browser/unified-locator';
import * as agentCursor from '../entrypoints/background/tools/browser/agent-cursor';
import { pressBatchKey } from '../entrypoints/background/tools/browser/batch-key-actions';
import * as race from '../utils/race-cdp';
import { cdpSessionManager } from '../utils/cdp-session-manager';

function installChrome(tabId = 77) {
  vi.stubGlobal('chrome', {
    tabs: { get: vi.fn(async () => ({ id: tabId, url: 'https://example.com/form' })) },
    scripting: { executeScript: vi.fn(async () => [{ result: { success: true } }]) },
  });
}

function installFastTransport() {
  vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_tabId, _owner, fn) =>
    fn({} as any),
  );
  vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({} as any);
  vi.spyOn(race, 'raceCdp').mockResolvedValue({} as any);
  vi.spyOn(agentCursor, 'animateAgentCursor').mockResolvedValue(undefined as any);
  vi.spyOn(agentCursor, 'animateAgentCursorClick').mockResolvedValue(undefined as any);
  vi.spyOn(agentCursor, 'setAgentCursorNote').mockResolvedValue(undefined as any);
}

describe('wave4 fill index/selector mismatch', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    installChrome();
    installFastTransport();
    vi.spyOn(engine, 'executeInPage').mockImplementation(async (_target, fnName) => {
      if (fnName === 'inPageGetElementCoordinates') {
        return [
          {
            result: {
              success: true,
              x: 100,
              y: 200,
              value: '',
              tagName: 'input',
              inputType: 'text',
            },
          },
        ] as any;
      }
      return [{ result: { success: true } }] as any;
    });
  });

  it('blocks without dispatching text when index and selector point to different elements', async () => {
    const raceSpy = vi.spyOn(race, 'raceCdp');
    vi.spyOn(locator, 'resolveTargetLocation').mockResolvedValue({
      success: true,
      x: 900,
      y: 900,
      frameId: 0,
      index: undefined,
    } as any);

    const result = await performPhysicalFill({
      tabId: 77,
      target: 1,
      selector: '#other-field',
      text: 'should-not-be-typed',
      clear: true,
      deadlineAt: Date.now() + 10_000,
    });

    expect(result.success).toBe(false);
    expect(result.status).toBe('blocked');
    expect(result.retry).toBe(false);
    expect(result.resolutionPath).toBe('index_selector_mismatch');
    expect(raceSpy.mock.calls.some(([, method]) => method === 'Input.insertText')).toBe(false);
  });
});

describe('wave4 fill pressEnter keyUp cleanup', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    installChrome();
    installFastTransport();
  });

  it('still releases the Enter key when the keyDown dispatch fails', async () => {
    const calls: Array<{ method: string; params: any }> = [];
    vi.spyOn(race, 'raceCdp').mockImplementation(async (_tabId, method, params) => {
      calls.push({ method, params });
      if (
        method === 'Input.dispatchKeyEvent' &&
        (params as any)?.type === 'keyDown' &&
        (params as any)?.key === 'Enter'
      ) {
        throw new race.CdpDispatchTimeoutError('Input.dispatchKeyEvent');
      }
      return {} as any;
    });
    vi.spyOn(engine, 'executeInPage').mockImplementation(async (_target, fnName) => {
      if (fnName === 'inPageGetElementCoordinates') {
        return [
          {
            result: {
              success: true,
              x: 10,
              y: 20,
              value: '',
              tagName: 'input',
              inputType: 'text',
            },
          },
        ] as any;
      }
      if (fnName === 'inPageWaitForActionable' || fnName === 'inPageCheckOcclusion') {
        return [{ result: { success: true, x: 10, y: 20 } }] as any;
      }
      if (fnName === 'inPageVerifyActiveElement') {
        return [{ result: { isFocused: true } }] as any;
      }
      if (fnName === 'inPageVerifyInputCommitment') {
        return [{ result: { committed: true, currentValue: 'hi' } }] as any;
      }
      return [{ result: { success: true } }] as any;
    });

    await performPhysicalFill({
      tabId: 77,
      target: 1,
      text: 'hi',
      clear: true,
      pressEnter: true,
      deadlineAt: Date.now() + 10_000,
    }).catch(() => undefined);

    const enterKeyUp = calls.find(
      (call) =>
        call.method === 'Input.dispatchKeyEvent' &&
        call.params?.type === 'keyUp' &&
        call.params?.key === 'Enter',
    );
    expect(enterKeyUp).toBeTruthy();
  });
});

describe('wave4 batch key modifier release', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    installChrome(10);
    installFastTransport();
  });

  it('releases the main key and all modifiers when the combo main key fails', async () => {
    const calls: Array<{ method: string; params: any }> = [];
    vi.spyOn(race, 'raceCdp').mockImplementation(async (_tabId, method, params) => {
      calls.push({ method, params });
      if (
        method === 'Input.dispatchKeyEvent' &&
        (params as any)?.type === 'rawKeyDown' &&
        (params as any)?.key === 'K'
      ) {
        throw new Error('main key boom');
      }
      return {} as any;
    });

    await expect(pressBatchKey(10, { type: 'key', key: 'Ctrl+Shift+K' } as any)).rejects.toThrow(
      'main key boom',
    );

    const releasedKeys = calls
      .filter((call) => call.method === 'Input.dispatchKeyEvent' && call.params?.type === 'keyUp')
      .map((call) => call.params?.key);
    expect(releasedKeys).toEqual(expect.arrayContaining(['K', 'Shift', 'Control']));
  });
});

describe('wave4 fill index/selector same-point different-index guard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    installChrome();
    installFastTransport();
    vi.spyOn(engine, 'executeInPage').mockImplementation(async (_target, fnName) => {
      if (fnName === 'inPageGetElementCoordinates') {
        return [
          {
            result: {
              success: true,
              x: 100,
              y: 200,
              value: '',
              tagName: 'input',
              inputType: 'text',
            },
          },
        ] as any;
      }
      return [{ result: { success: true } }] as any;
    });
  });

  it('blocks when selector resolves to a different index even at the same point', async () => {
    const raceSpy = vi.spyOn(race, 'raceCdp');
    vi.spyOn(locator, 'resolveTargetLocation').mockResolvedValue({
      success: true,
      x: 100,
      y: 200,
      frameId: 0,
      index: 2,
    } as any);

    const result = await performPhysicalFill({
      tabId: 77,
      target: 1,
      selector: '#overlay-label',
      text: 'should-not-type',
      clear: true,
      deadlineAt: Date.now() + 10_000,
    });

    expect(result.success).toBe(false);
    expect(result.status).toBe('blocked');
    expect(result.retry).toBe(false);
    expect(result.resolutionPath).toBe('index_selector_mismatch');
    expect(raceSpy.mock.calls.some(([, method]) => method === 'Input.insertText')).toBe(false);
  });
});

describe('wave4 fill Enter dispatch unknown without synthetic replay', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    installChrome();
    installFastTransport();
  });

  it('does not fall back to synthetic inPageFillIndex when Enter keyUp fails on empty text', async () => {
    const fnNames: string[] = [];
    vi.spyOn(race, 'raceCdp').mockImplementation(async (_tabId, method, params) => {
      if (
        method === 'Input.dispatchKeyEvent' &&
        (params as any)?.type === 'keyUp' &&
        (params as any)?.key === 'Enter'
      ) {
        throw new Error('enter keyUp boom');
      }
      return {} as any;
    });
    vi.spyOn(engine, 'executeInPage').mockImplementation(async (_target, fnName) => {
      fnNames.push(fnName);
      if (fnName === 'inPageGetElementCoordinates') {
        return [
          {
            result: {
              success: true,
              x: 10,
              y: 20,
              value: '',
              tagName: 'input',
              inputType: 'text',
            },
          },
        ] as any;
      }
      if (fnName === 'inPageWaitForActionable' || fnName === 'inPageCheckOcclusion') {
        return [{ result: { success: true, x: 10, y: 20 } }] as any;
      }
      if (fnName === 'inPageVerifyActiveElement') {
        return [{ result: { isFocused: true } }] as any;
      }
      if (fnName === 'inPagePrepareAppend') {
        return [{ result: { success: true, currentValue: '' } }] as any;
      }
      if (fnName === 'inPageVerifyInputCommitment') {
        return [{ result: { committed: true, currentValue: '' } }] as any;
      }
      return [{ result: { success: true } }] as any;
    });

    const result = await performPhysicalFill({
      tabId: 77,
      target: 1,
      text: '',
      clear: false,
      pressEnter: true,
      deadlineAt: Date.now() + 10_000,
    });

    expect(result.status).toBe('unknown');
    expect(result.retry).toBe(false);
    expect(fnNames).not.toContain('inPageFillIndex');
  });
});
