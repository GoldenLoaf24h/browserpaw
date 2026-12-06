import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_TRACE_EVENTS,
  MAX_TRACE_EVENT_BYTES,
  performanceStartTraceTool,
  performanceStopTraceTool,
  cleanupTabPerformanceData,
  sessions as perfSessions,
  LAST_RESULTS as perfLastResults,
  SESSION_LAST_RESULTS as perfSessionLastResults,
} from '../entrypoints/background/tools/browser/performance';
import { cdpSessionManager } from '@/utils/cdp-session-manager';

/**
 * Wave 2 P2: Tracing.dataCollected is unbounded. The session must stop at a
 * generous event ceiling, finalize cleanly, and report that it was capped.
 */
describe('Wave 2 performance trace event cap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    perfSessions.clear();
    perfLastResults.clear();
    perfSessionLastResults.clear();

    (globalThis as any).chrome = {
      runtime: { id: 'test-ext-id' },
      tabs: {
        get: vi.fn(async (id: number) => ({
          id,
          windowId: 1,
          url: 'https://tab' + id + '.test',
          status: 'complete',
        })),
        query: vi.fn(async (queryInfo: any) =>
          queryInfo.active
            ? [{ id: 99, windowId: 1, url: 'https://active.test', status: 'complete' }]
            : [],
        ),
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
        onCreated: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      debugger: {
        attach: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        sendCommand: vi.fn(async () => ({})),
        onEvent: { addListener: vi.fn(), removeListener: vi.fn() },
        onDetach: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    };
  });

  afterEach(() => {
    for (const session of perfSessions.values()) {
      if (session.autoStopTimer) clearTimeout(session.autoStopTimer);
      if (session.safetyStopTimer) clearTimeout(session.safetyStopTimer);
    }
    perfSessions.clear();
    perfLastResults.clear();
    perfSessionLastResults.clear();
    vi.restoreAllMocks();
  });

  it('caps collected events, finalizes, and marks the trace as capped', async () => {
    let debuggerListener: any;
    (chrome.debugger.onEvent.addListener as any).mockImplementation((fn: any) => {
      debuggerListener = fn;
    });
    vi.spyOn(cdpSessionManager, 'attach').mockResolvedValue(undefined);
    vi.spyOn(cdpSessionManager, 'detach').mockResolvedValue(undefined);
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(
      async (tabId: number, method: string) => {
        if (method === 'Tracing.end' && debuggerListener) {
          debuggerListener({ tabId }, 'Tracing.tracingComplete', {});
        }
        return {};
      },
    );

    const start = await performanceStartTraceTool.execute({} as any);
    expect(start.isError).toBe(false);
    const session = perfSessions.get(99)!;
    expect(session.safetyStopTimer).toBeDefined();

    debuggerListener({ tabId: 99 }, 'Tracing.dataCollected', {
      value: Array.from({ length: MAX_TRACE_EVENTS + 1 }, (_, index) => ({
        name: 'evt',
        index,
      })),
    });

    await vi.waitFor(() => expect(perfSessions.has(99)).toBe(false), { timeout: 5000 });

    const result = perfLastResults.get(99);
    expect(result).toMatchObject({ capped: true, capReason: 'event_limit' });
    expect(result?.events).toHaveLength(MAX_TRACE_EVENTS);
  });

  it('a single oversized dataCollected batch never exceeds MAX_TRACE_EVENT_BYTES', async () => {
    let debuggerListener: any;
    (chrome.debugger.onEvent.addListener as any).mockImplementation((fn: any) => {
      debuggerListener = fn;
    });
    vi.spyOn(cdpSessionManager, 'attach').mockResolvedValue(undefined);
    vi.spyOn(cdpSessionManager, 'detach').mockResolvedValue(undefined);
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(
      async (tabId: number, method: string) => {
        if (method === 'Tracing.end' && debuggerListener) {
          debuggerListener({ tabId }, 'Tracing.tracingComplete', {});
        }
        return {};
      },
    );

    const start = await performanceStartTraceTool.execute({} as any);
    expect(start.isError).toBe(false);

    // First a tiny retainable event, then a single event whose serialized size on
    // its own exceeds the hard byte cap. The per-event loop must reject the big
    // one so the retained payload stays at/under MAX_TRACE_EVENT_BYTES instead of
    // being pushed whole (which the old `push(...incoming)` + batch check allowed).
    const smallEvent = { name: 'small', i: 0 };
    const hugeEvent = { name: 'huge', data: 'x'.repeat(MAX_TRACE_EVENT_BYTES) };

    debuggerListener({ tabId: 99 }, 'Tracing.dataCollected', {
      value: [smallEvent, hugeEvent],
    });

    await vi.waitFor(() => expect(perfSessions.has(99)).toBe(false), { timeout: 5000 });

    const result = perfLastResults.get(99);
    expect(result).toMatchObject({ capped: true, capReason: 'byte_limit' });
    const retained = result?.events || [];
    // Only the small event fit under the cap; the huge one was rejected.
    expect(retained).toHaveLength(1);
    const retainedBytes = retained.reduce((sum, ev) => sum + JSON.stringify(ev).length, 0);
    expect(retainedBytes).toBeLessThanOrEqual(MAX_TRACE_EVENT_BYTES);
  });

  it('cleanup clears safetyStopTimer so a stale timer cannot cap/kill a new trace', async () => {
    let debuggerListener: any;
    (chrome.debugger.onEvent.addListener as any).mockImplementation((fn: any) => {
      debuggerListener = fn;
    });
    vi.spyOn(cdpSessionManager, 'attach').mockResolvedValue(undefined);
    const detachSpy = vi.spyOn(cdpSessionManager, 'detach').mockResolvedValue(undefined);
    vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({});

    // The manual-trace safety timer is uniquely identified by MAX_TRACE_DURATION_MS.
    // Capture its callback so we can prove a stale invocation is inert.
    const SAFETY_MS = 5 * 60 * 1000;
    const safetyCallbacks: Array<() => Promise<void>> = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms?: number) => {
      if (ms === SAFETY_MS && typeof fn === 'function') safetyCallbacks.push(fn);
      return realSetTimeout(fn as any, ms as any) as any;
    }) as any);

    await performanceStartTraceTool.execute({} as any);
    const sessionA = perfSessions.get(99)!;
    expect(sessionA.safetyStopTimer).toBeDefined();
    expect(safetyCallbacks.length).toBe(1);
    const staleSafety = safetyCallbacks[0];

    cleanupTabPerformanceData(99);
    expect(sessionA.safetyStopTimer).toBeUndefined();
    expect(sessionA.recording).toBe(false);
    expect(perfSessions.has(99)).toBe(false);

    // Start a fresh trace on the same tab after cleanup.
    await performanceStartTraceTool.execute({} as any);
    const sessionB = perfSessions.get(99)!;
    expect(sessionB).not.toBe(sessionA);
    detachSpy.mockClear();

    // Firing the old (stale) safety callback must not touch the new trace.
    await staleSafety();
    expect(perfSessions.get(99)).toBe(sessionB);
    expect(sessionB.capped).toBeFalsy();
    expect(sessionB.recording).toBe(true);
    expect(detachSpy).not.toHaveBeenCalled();
    expect(perfLastResults.has(99)).toBe(false);
  });

  it('does not call detach when finalizing an already-invalidated session', async () => {
    let debuggerListener: any;
    (chrome.debugger.onEvent.addListener as any).mockImplementation((fn: any) => {
      debuggerListener = fn;
    });
    vi.spyOn(cdpSessionManager, 'attach').mockResolvedValue(undefined);
    const detachSpy = vi.spyOn(cdpSessionManager, 'detach').mockResolvedValue(undefined);
    vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({});

    await performanceStartTraceTool.execute({} as any);
    const session = perfSessions.get(99)!;
    detachSpy.mockClear();

    // Simulate invalidation racing a stop request while the session is still in
    // the map. Finalize must short-circuit and never release the CDP lease.
    session.invalidated = true;
    const stop = await performanceStopTraceTool.execute({ tabId: 99 } as any);
    expect(stop.isError).toBe(false);
    expect(detachSpy).not.toHaveBeenCalled();
  });
});
