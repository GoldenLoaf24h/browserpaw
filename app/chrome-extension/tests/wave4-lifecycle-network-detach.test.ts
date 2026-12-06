import { describe, expect, it, vi } from 'vitest';
import {
  networkDebuggerStartTool,
  networkDebuggerStopTool,
} from '../entrypoints/background/tools/browser/network-capture-debugger';

function seedCapture(tool: any, tabId: number) {
  tool.captureData.set(tabId, {
    tabUrl: 'https://example.com',
    tabTitle: 'Example',
    startTime: Date.now() - 20,
    requests: {
      'req-1': {
        requestId: 'req-1',
        url: 'https://example.com/api/items',
        method: 'GET',
        type: 'XHR',
        requestTime: 1,
        status: 'complete',
      },
    },
    maxCaptureTime: 0,
    inactivityTimeout: 0,
    includeStatic: false,
    limitReached: false,
    webSockets: {},
    webSocketFrameCount: 0,
  });
  tool.requestCounters.set(tabId, 1);
}

describe('Wave 4 lifecycle: network debugger detach preserves captured data', () => {
  it('finalizes already-captured requests into a retained result that stop can consume once', async () => {
    const startTool = networkDebuggerStartTool as any;
    const tabId = 9401;
    seedCapture(startTool, tabId);

    startTool.handleDebuggerDetach({ tabId }, 'target_closed');

    // Active capture state is torn down...
    expect(startTool.captureData.has(tabId)).toBe(false);
    // ...but the already-captured requests survive for inspection.
    const retained = startTool.terminalResults.get(tabId);
    expect(retained).toBeDefined();
    expect(retained.requestCount).toBe(1);
    expect(retained.stoppedBy).toBe('debugger_detached');
    expect(retained.autoStopped).toBe(true);

    const first = await networkDebuggerStopTool.execute({ tabId });
    const payload = JSON.parse(first.content[0].text as string);
    expect(first.isError).toBe(false);
    expect(payload).toMatchObject({
      success: true,
      requestCount: 1,
      autoStopped: true,
      stoppedReason: 'debugger_detached',
    });

    // Retained result is consumable exactly once.
    const second = await networkDebuggerStopTool.execute({ tabId });
    expect(second.isError).toBe(true);
  });

  it('ignores a detach for a tab that is not capturing', () => {
    const startTool = networkDebuggerStartTool as any;
    const tabId = 9402;
    const before = startTool.terminalResults.get(tabId);
    expect(() => startTool.handleDebuggerDetach({ tabId }, 'target_closed')).not.toThrow();
    expect(startTool.terminalResults.get(tabId)).toBe(before);
    expect(startTool.captureData.has(tabId)).toBe(false);
  });
});
