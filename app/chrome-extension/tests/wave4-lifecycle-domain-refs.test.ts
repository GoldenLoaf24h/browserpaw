import { afterEach, describe, expect, it, vi } from 'vitest';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { fileUploadTool } from '../entrypoints/background/tools/browser/file-upload';

describe('Wave 4 lifecycle: file-upload releases DOM/Runtime domain references', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('balances DOM and Runtime ref counts through the success path', async () => {
    const chrome = (globalThis as any).chrome;
    chrome.runtime.id = 'test-ext-id';
    chrome.tabs.get = vi.fn().mockResolvedValue({ id: 10, url: 'https://example.com/' });

    vi.spyOn(fileUploadTool as any, 'resolveAffinityTab').mockResolvedValue({ id: 10 });
    let refsAtSessionExit: { dom: number; runtime: number } | undefined;
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (tab, _owner, fn) => {
      try {
        return await fn();
      } finally {
        refsAtSessionExit = {
          dom: cdpSessionManager.getDomainRefCount(tab, 'DOM'),
          runtime: cdpSessionManager.getDomainRefCount(tab, 'Runtime'),
        };
      }
    });
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(async (_tab, method) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } } as any;
      if (method === 'DOM.querySelector') return { nodeId: 42 } as any;
      if (method === 'DOM.describeNode') {
        return { node: { nodeName: 'INPUT', attributes: ['type', 'file'] } } as any;
      }
      return {} as any;
    });

    const tabId = 10;
    const result = await fileUploadTool.execute({
      tabId,
      selector: '#file',
      filePath: 'sample.txt',
    });
    expect(result.isError).toBe(false);

    // enableDomain / disableDomain must be perfectly balanced even for the
    // non-core DOM and Runtime domains the upload path temporarily enables.
    expect(refsAtSessionExit).toEqual({ dom: 0, runtime: 0 });
    expect(cdpSessionManager.getDomainRefCount(tabId, 'DOM')).toBe(0);
    expect(cdpSessionManager.getDomainRefCount(tabId, 'Runtime')).toBe(0);
  });
});

describe('Wave 4 lifecycle: CDP session clears domain refs when restore fails', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('drops tracked domain refs and the session when reconnect domain restore fails', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const chrome = {
      runtime: { id: 'real-ext-id' },
      storage: {
        local: { get: vi.fn().mockResolvedValue({}), set: vi.fn().mockResolvedValue(undefined) },
        session: { get: vi.fn().mockResolvedValue({}), set: vi.fn().mockResolvedValue(undefined) },
      },
      debugger: {
        attach: vi.fn().mockResolvedValue(undefined),
        detach: vi.fn().mockResolvedValue(undefined),
        sendCommand: vi.fn().mockResolvedValue({}),
        getTargets: vi.fn().mockResolvedValue([]),
        onEvent: { addListener: vi.fn(), removeListener: vi.fn() },
        onDetach: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      tabs: {
        get: vi.fn().mockResolvedValue({ id: 1 }),
        query: vi.fn().mockResolvedValue([]),
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      alarms: {
        create: vi.fn(),
        clear: vi.fn(),
        onAlarm: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    } as any;
    vi.stubGlobal('chrome', chrome);
    const mod = await import('../utils/cdp-session-manager');
    const manager = mod.cdpSessionManager;
    const tabId = 555;

    await manager.attach(tabId, 'owner-flaky');
    await manager.enableDomain(tabId, 'CSS');
    expect(manager.getDomainRefCount(tabId, 'CSS')).toBe(1);

    (chrome.debugger.sendCommand as any).mockImplementation(async (_t: any, method: string) => {
      if (method === 'DOM.getDocument') {
        throw new Error(`Debugger is not attached to the target with id: ${tabId}`);
      }
      if (method === 'CSS.enable') {
        throw new Error('CSS.enable failed during domain restore');
      }
      return {};
    });

    const pending = manager.sendCommand(tabId, 'DOM.getDocument');
    const assertion = expect(pending).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(800);
    await assertion;

    expect(manager.isAttached(tabId)).toBe(false);
    expect(manager.getDomainRefCount(tabId, 'CSS')).toBe(0);
    expect(manager.getDomainRefCount(tabId, 'Page')).toBe(0);
    expect(manager.getDomainRefCount(tabId, 'Network')).toBe(0);
  });
});

describe('Wave 4 lifecycle: stale disableDomain after detach/reconnect is a no-op', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not decrement or physically disable a new session when released with a stale epoch', async () => {
    vi.resetModules();
    const chrome = {
      runtime: { id: 'real-ext-id' },
      storage: {
        local: { get: vi.fn().mockResolvedValue({}), set: vi.fn().mockResolvedValue(undefined) },
        session: { get: vi.fn().mockResolvedValue({}), set: vi.fn().mockResolvedValue(undefined) },
      },
      debugger: {
        attach: vi.fn().mockResolvedValue(undefined),
        detach: vi.fn().mockResolvedValue(undefined),
        sendCommand: vi.fn().mockResolvedValue({}),
        getTargets: vi.fn().mockResolvedValue([]),
        onEvent: { addListener: vi.fn(), removeListener: vi.fn() },
        onDetach: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      tabs: {
        get: vi.fn().mockResolvedValue({ id: 1 }),
        query: vi.fn().mockResolvedValue([]),
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      alarms: {
        create: vi.fn(),
        clear: vi.fn(),
        onAlarm: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    } as any;
    vi.stubGlobal('chrome', chrome);
    const mod = await import('../utils/cdp-session-manager');
    const manager = mod.cdpSessionManager;
    const tabId = 777;

    await manager.attach(tabId, 'owner-old');
    await manager.enableDomain(tabId, 'DOM');
    expect(manager.getDomainRefCount(tabId, 'DOM')).toBe(1);
    const oldEpoch = manager.getTabEpoch(tabId);

    // Hard detach (tab close / debugger.onDetach): drops the epoch + ref counts.
    (manager as any).handleDetachOrRemoved(tabId, 'test-detach');

    // Reconnect: a fresh attachment gets a new, globally unique epoch.
    await manager.attach(tabId, 'owner-new');
    await manager.enableDomain(tabId, 'DOM');
    expect(manager.getDomainRefCount(tabId, 'DOM')).toBe(1);
    const newEpoch = manager.getTabEpoch(tabId);
    expect(newEpoch).not.toBe(oldEpoch);

    const sendCommand = chrome.debugger.sendCommand as any;
    sendCommand.mockClear();

    // A stale release captured from the previous attachment must be ignored
    // entirely: no ledger mutation and no physical DOM.disable on the wire.
    await manager.disableDomain(tabId, 'DOM', false, oldEpoch);
    expect(manager.getDomainRefCount(tabId, 'DOM')).toBe(1);
    const domDisableCalls = sendCommand.mock.calls.filter((c: any[]) => c[1] === 'DOM.disable');
    expect(domDisableCalls).toHaveLength(0);

    // A current-epoch release actually decrements and disables physically.
    await manager.disableDomain(tabId, 'DOM', false, newEpoch);
    expect(manager.getDomainRefCount(tabId, 'DOM')).toBe(0);
  });
});
