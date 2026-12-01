import { afterEach, describe, expect, it, vi } from 'vitest';
import { networkCaptureTool } from '@/entrypoints/background/tools/browser/network-capture';
import {
  startActionNetworkObservation,
  startPassiveNetworkObservation,
} from '@/utils/passive-network-observation';

function requestEvent() {
  const listeners = new Set<(details: any) => void>();
  return {
    addListener: vi.fn((listener: (details: any) => void) => listeners.add(listener)),
    removeListener: vi.fn((listener: (details: any) => void) => listeners.delete(listener)),
    emit: (details: any) => listeners.forEach((listener) => listener(details)),
    listeners,
  };
}

function fakeWebRequest() {
  const webRequest = {
    onBeforeRequest: requestEvent(),
    onCompleted: requestEvent(),
    onErrorOccurred: requestEvent(),
  };
  vi.stubGlobal('chrome', {
    ...chrome,
    webRequest,
    tabs: { ...chrome.tabs, get: vi.fn(async (id) => ({ id, url: 'https://example.test/' })) },
  });
  return webRequest;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('passive tab-scoped network observation', () => {
  it('waits for a matching HTTP status and reports only sanitized response metadata', async () => {
    const api = fakeWebRequest();
    const expected = networkCaptureTool.execute({
      action: 'wait',
      tabId: 2,
      responsePattern: '/jobs[.]json/',
      status: 201,
      timeoutMs: 300,
    });
    await vi.waitFor(() => expect(api.onCompleted.addListener).toHaveBeenCalledTimes(1));
    expect(api.onCompleted.addListener).toHaveBeenCalledWith(expect.any(Function), {
      tabId: 2,
      urls: ['http://*/*', 'https://*/*'],
    });
    const response = {
      requestId: 'job',
      url: 'https://user:password@example.test/jobs.json?token=query-secret#fragment-secret',
      statusCode: 201,
    };
    api.onCompleted.emit({ ...response, tabId: 1 });
    api.onCompleted.emit({ ...response, statusCode: 200, tabId: 2 });
    expect(api.onCompleted.listeners.size).toBe(1);
    api.onCompleted.emit({ ...response, tabId: 2 });
    expect((await expected).structuredContent).toEqual({
      matched: true,
      conditionMet: true,
      url: 'https://example.test/jobs.json',
      status: 201,
      timingMs: expect.any(Number),
    });
    expect(api.onCompleted.listeners.size).toBe(0);
  });

  it('captures only requests that start during the action and waits for the quiet window', async () => {
    const api = fakeWebRequest();
    vi.useFakeTimers();
    const observation = startActionNetworkObservation(2, {
      waitForNetworkQuiescence: true,
      quiescenceTimeoutMs: 1000,
      captureNetwork: { urlPattern: '*', metadataOnly: true },
    });
    const unrelated = {
      tabId: 2,
      requestId: 'old',
      url: 'https://example.test/old',
      statusCode: 200,
    };
    api.onCompleted.emit(unrelated);
    const request = {
      ...unrelated,
      requestId: 'new',
      url: 'https://example.test/new?data=private',
    };
    api.onBeforeRequest.emit(request);
    const quietCallback = vi.fn();
    const quiet = observation.waitForQuiet()?.then(quietCallback);
    await vi.advanceTimersByTimeAsync(250);
    expect(quietCallback).not.toHaveBeenCalled();
    api.onCompleted.emit(request);
    await vi.advanceTimersByTimeAsync(130);
    await quiet;
    expect(quietCallback).toHaveBeenCalledWith(true);
    expect(await observation.waitForResult()).toEqual({
      url: 'https://example.test/new',
      status: 200,
      timingMs: 250,
      metadataOnly: true,
      data: null,
    });
    observation.dispose();
    expect(api.onBeforeRequest.listeners.size).toBe(0);
  });

  it('times out when activity does not settle, and cleans up a cancelled response wait', async () => {
    const api = fakeWebRequest();
    vi.useFakeTimers();
    const observation = startPassiveNetworkObservation(2);
    api.onBeforeRequest.emit({ tabId: 2, requestId: 'pending' });
    const result = observation.waitForQuiet(100);
    await vi.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toBe(false);

    const controller = new AbortController();
    const waiting = observation.waitForResponse(500, controller.signal);
    const cancelled = expect(waiting).rejects.toThrow('Task cancelled');
    controller.abort();
    await cancelled;
    observation.dispose();
    expect(api.onCompleted.listeners.size).toBe(0);
    expect(api.onErrorOccurred.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
