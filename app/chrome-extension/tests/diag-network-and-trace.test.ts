import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { networkCaptureStartTool } from '../entrypoints/background/tools/browser/network-capture-web-request';
import { networkDebuggerStartTool } from '../entrypoints/background/tools/browser/network-capture-debugger';
import { historyTool } from '../entrypoints/background/tools/browser/browser-data';
import {
  MAX_SAFE_TRACE_BASE64_BYTES,
  MAX_SAFE_TRACE_JSON_BYTES,
  prepareSafeTraceForNativeWithStats,
} from '../entrypoints/background/tools/browser/performance';

const WEB_REQUEST_EVENTS = [
  'onBeforeRequest',
  'onSendHeaders',
  'onHeadersReceived',
  'onCompleted',
  'onErrorOccurred',
] as const;

function installNetworkChrome(): void {
  vi.stubGlobal('chrome', {
    tabs: {
      get: vi.fn(async (id: number) => ({ id, url: 'https://example.test/', title: 'Test' })),
      remove: vi.fn(),
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      onCreated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    webRequest: Object.fromEntries(
      WEB_REQUEST_EVENTS.map((name) => [name, { addListener: vi.fn(), removeListener: vi.fn() }]),
    ),
  });
}

describe('network URL filtering and capture counters', () => {
  beforeEach(() => installNetworkChrome());
  afterEach(() => vi.unstubAllGlobals());

  const makeWebCapture = (tabId: number, requestUrlPattern?: string) => {
    const tool = networkCaptureStartTool as any;
    tool.captureData.set(tabId, {
      tabUrl: 'https://example.test',
      tabTitle: 'Example',
      startTime: Date.now(),
      requests: {},
      maxCaptureTime: 0,
      inactivityTimeout: 0,
      includeStatic: false,
      requestUrlPattern,
      limitReached: false,
      capturedCount: 0,
      filteredOutCount: 0,
      limitDroppedCount: 0,
    });
    tool.requestCounters.set(tabId, 0);
    tool.setupListeners(tabId);
    const listener = (chrome.webRequest.onBeforeRequest as any).addListener.mock.calls[0][0];
    return { tool, capture: tool.captureData.get(tabId), listener };
  };

  it('does not treat a query-string hostname as an analytics URL', () => {
    const { tool, capture, listener } = makeWebCapture(9301);
    listener({
      tabId: 9301,
      requestId: 'query-only',
      url: 'https://example.test/api/status?provider=google-analytics.com',
      method: 'GET',
      type: 'xmlhttprequest',
      timeStamp: 1,
    });

    expect(capture.requests['query-only']).toBeDefined();
    expect(capture.filteredOutCount).toBe(0);
    tool.cleanupCapture(9301);
  });

  it('lets a positive URL filter override the ad/analytics denylist', () => {
    const { tool, capture, listener } = makeWebCapture(9302, 'example.test/api');
    listener({
      tabId: 9302,
      requestId: 'positive',
      url: 'https://example.test/api/status?provider=google-analytics.com',
      method: 'GET',
      type: 'xmlhttprequest',
      timeStamp: 1,
    });

    expect(capture.requests.positive).toBeDefined();
    tool.cleanupCapture(9302);
  });

  it('still drops real analytics hostnames and counts them', () => {
    const { tool, capture, listener } = makeWebCapture(9303);
    listener({
      tabId: 9303,
      requestId: 'analytics',
      url: 'https://www.google-analytics.com/collect',
      method: 'GET',
      type: 'xmlhttprequest',
      timeStamp: 1,
    });

    expect(capture.requests.analytics).toBeUndefined();
    expect(capture.filteredOutCount).toBe(1);
    tool.cleanupCapture(9303);
  });

  it('counts requests dropped by the capture limit', () => {
    const { tool, capture, listener } = makeWebCapture(9304);
    for (let index = 0; index < 101; index++) {
      listener({
        tabId: 9304,
        requestId: `request-${index}`,
        url: `https://example.test/api/${index}`,
        method: 'GET',
        type: 'xmlhttprequest',
        timeStamp: index,
      });
    }

    expect(Object.keys(capture.requests)).toHaveLength(100);
    expect(capture.capturedCount).toBe(100);
    expect(capture.limitDroppedCount).toBe(1);
    expect(capture.limitReached).toBe(true);
    tool.cleanupCapture(9304);
  });

  it('applies the same parsed-URL rules to the debugger backend', () => {
    const tool = networkDebuggerStartTool as any;
    const tabId = 9305;
    tool.captureData.set(tabId, {
      tabUrl: 'https://example.test',
      tabTitle: 'Example',
      startTime: Date.now(),
      requests: {},
      webSockets: {},
      webSocketFrameCount: 0,
      maxCaptureTime: 0,
      inactivityTimeout: 0,
      includeStatic: false,
      requestUrlPattern: 'example.test/api',
      limitReached: false,
      capturedCount: 0,
      filteredOutCount: 0,
      limitDroppedCount: 0,
    });
    tool.handleRequestWillBeSent(tabId, {
      requestId: 'positive',
      request: {
        url: 'https://example.test/api/status?provider=google-analytics.com',
        method: 'GET',
        headers: {},
      },
      timestamp: 1,
      type: 'XHR',
    });
    tool.handleRequestWillBeSent(tabId, {
      requestId: 'analytics',
      request: {
        url: 'https://www.google-analytics.com/collect',
        method: 'GET',
        headers: {},
      },
      timestamp: 2,
      type: 'XHR',
    });

    expect(Object.keys(tool.captureData.get(tabId).requests)).toEqual(['positive']);
    expect(tool.captureData.get(tabId).filteredOutCount).toBe(1);
    tool.cleanupCapture(tabId);
  });

  it('exposes capture counters in the unified network list', async () => {
    const { networkCaptureTool } =
      await import('../entrypoints/background/tools/browser/network-capture');
    const tabId = 9306;
    const started = await networkCaptureTool.execute({
      action: 'start',
      tabId,
      includeStatic: true,
    } as any);
    expect(started.isError).toBe(false);
    const listener = (chrome.webRequest.onBeforeRequest as any).addListener.mock.calls[0][0];
    listener({
      tabId,
      requestId: 'kept',
      url: 'https://example.test/api/kept',
      method: 'GET',
      type: 'xmlhttprequest',
      timeStamp: 1,
    });
    listener({
      tabId,
      requestId: 'dropped',
      url: 'https://www.google-analytics.com/collect',
      method: 'GET',
      type: 'xmlhttprequest',
      timeStamp: 2,
    });

    const list = await networkCaptureTool.execute({ action: 'list', tabId } as any);
    const payload = JSON.parse(list.content[0].text as string);
    expect(payload).toMatchObject({
      capturedCount: 1,
      filteredOutCount: 1,
      limitDroppedCount: 0,
      requestLimitReached: false,
    });
    await networkCaptureTool.execute({ action: 'stop', tabId } as any);
  });
});

describe('history top ranking scope', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('labels a 200-URL sample as truncated sample ranking', async () => {
    const items = Array.from({ length: 201 }, (_, index) => ({
      url: `https://site-${index}.example/`,
    }));
    vi.stubGlobal('chrome', {
      history: {
        search: vi.fn().mockResolvedValue(items),
        getVisits: vi.fn().mockResolvedValue([]),
      },
    });
    const response = await historyTool.execute({ action: 'top', since: 0, until: 20 });
    expect(response.structuredContent).toMatchObject({
      sampledUrls: 200,
      truncated: true,
      rankingScope: 'sample',
    });
  });

  it('labels a complete result set as complete ranking', async () => {
    const items = Array.from({ length: 200 }, (_, index) => ({
      url: `https://site-${index}.example/`,
    }));
    vi.stubGlobal('chrome', {
      history: {
        search: vi.fn().mockResolvedValue(items),
        getVisits: vi.fn().mockResolvedValue([]),
      },
    });
    const response = await historyTool.execute({ action: 'top', since: 0, until: 20 });
    expect(response.structuredContent).toMatchObject({
      sampledUrls: 200,
      truncated: false,
      rankingScope: 'complete',
    });
  });
});

describe('performance trace byte budget', () => {
  it('measures UTF-8 bytes and records trim counts', () => {
    const event = {
      name: 'CustomEvent',
      cat: 'test',
      ph: 'X',
      ts: 1,
      args: { payload: '中'.repeat(200_000) },
    };
    const rawJson = JSON.stringify({ traceEvents: [event] });
    expect(rawJson.length).toBeLessThan(MAX_SAFE_TRACE_JSON_BYTES);
    expect(new TextEncoder().encode(rawJson).byteLength).toBeGreaterThan(MAX_SAFE_TRACE_JSON_BYTES);

    const { json, stats } = prepareSafeTraceForNativeWithStats([event]);
    expect(stats.originalEventCount).toBe(1);
    expect(stats.retainedEventCount).toBeLessThan(stats.originalEventCount);
    expect(stats.truncated).toBe(true);

    const base64Bytes = Math.ceil(new TextEncoder().encode(json).byteLength / 3) * 4;
    expect(base64Bytes).toBeLessThanOrEqual(MAX_SAFE_TRACE_BASE64_BYTES);
  });

  it('does not mark a trace that fits as truncated', () => {
    const { stats } = prepareSafeTraceForNativeWithStats([{ name: 'Small', ph: 'X' }]);
    expect(stats).toMatchObject({
      originalEventCount: 1,
      retainedEventCount: 1,
      truncated: false,
    });
  });
});
