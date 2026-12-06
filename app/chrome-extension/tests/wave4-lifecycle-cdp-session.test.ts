import { afterEach, describe, expect, it, vi } from 'vitest';

function makeChrome() {
  return {
    runtime: { id: 'test-ext-id' },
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
}

async function loadManager() {
  vi.resetModules();
  const chrome = makeChrome();
  vi.stubGlobal('chrome', chrome);
  const mod = await import('../utils/cdp-session-manager');
  return { chrome, cdpSessionManager: mod.cdpSessionManager };
}

describe('Wave 4 lifecycle: per-tab serialization queue retention', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('does not drop a pending per-tab queue on detach/removal and only deletes the tail once it settles', async () => {
    vi.useFakeTimers();
    const { cdpSessionManager } = await loadManager();
    const manager = cdpSessionManager as any;
    const tabId = 201;

    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let secondRan = false;

    const first = manager.serializeTabOp(tabId, async () => {
      await gate;
      return 'first';
    });
    const second = manager.serializeTabOp(tabId, async () => {
      secondRan = true;
      return 'second';
    });

    expect(manager.tabQueues.has(tabId)).toBe(true);

    // A tab close / debugger detach happens while work is still queued.
    manager.handleDetachOrRemoved(tabId, 'tabs.onRemoved');
    // The queue must survive so the already-queued operation can still run.
    expect(manager.tabQueues.has(tabId)).toBe(true);

    releaseGate();
    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
    expect(secondRan).toBe(true);
    // The tail removes the map entry only after it has settled.
    expect(manager.tabQueues.has(tabId)).toBe(false);
  });

  it('a stale predecessor cannot delete the queue entry owned by a newer tail', async () => {
    vi.useFakeTimers();
    const { cdpSessionManager } = await loadManager();
    const manager = cdpSessionManager as any;
    const tabId = 202;

    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = manager.serializeTabOp(tabId, async () => {
      await gate;
    });
    let secondDone = false;
    const second = manager.serializeTabOp(tabId, async () => {
      secondDone = true;
    });

    // While op1 is still running, op2 is the current tail.
    expect(manager.tabQueues.has(tabId)).toBe(true);
    releaseFirst();
    await first;
    // op1's finally must NOT have removed op2's entry.
    expect(manager.tabQueues.has(tabId)).toBe(true);
    await second;
    expect(secondDone).toBe(true);
    expect(manager.tabQueues.has(tabId)).toBe(false);
  });
});

describe('Wave 4 lifecycle: tabEpochs cleanup', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('removes the epoch for a closed tab while keeping epochs monotonic and unique', async () => {
    const { chrome, cdpSessionManager } = await loadManager();
    const manager = cdpSessionManager as any;
    const onRemoved = chrome.tabs.onRemoved.addListener.mock.calls[0][0];
    const tabId = 301;

    const before = manager.getTabEpoch(tabId);
    expect(manager.tabEpochs.has(tabId)).toBe(true);
    // Repeated lookups for an open tab are stable.
    expect(manager.getTabEpoch(tabId)).toBe(before);

    onRemoved(tabId, {});
    expect(manager.tabEpochs.has(tabId)).toBe(false);

    // A freshly observed tab gets a globally unique, strictly larger epoch, so
    // any operation holding the old value still fails its staleness check.
    const after = manager.getTabEpoch(tabId);
    expect(after).toBeGreaterThan(before);
  });

  it('keeps the epoch map bounded as tabs open and close', async () => {
    const { chrome, cdpSessionManager } = await loadManager();
    const manager = cdpSessionManager as any;
    const onRemoved = chrome.tabs.onRemoved.addListener.mock.calls[0][0];

    for (let i = 0; i < 40; i++) {
      manager.getTabEpoch(400 + i);
    }
    expect(manager.tabEpochs.size).toBe(40);
    for (let i = 0; i < 40; i++) {
      onRemoved(400 + i, {});
    }
    expect(manager.tabEpochs.size).toBe(0);
  });
});
