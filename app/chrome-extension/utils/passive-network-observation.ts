import type { CaptureNetworkOptions } from 'chrome-mcp-shared';
import {
  isTelemetryUrl,
  matchesUrlPattern,
  startActionNetworkCapture,
} from './action-network-capture';
import { throwIfAborted, waitWithAbort } from './action-abort';

const QUIET_WINDOW_MS = 120;
const MAX_TRACKED_REQUESTS = 256;
const MAX_OBSERVED_URL_CHARS = 2048;
const MAX_RESPONSE_PATTERN_CHARS = 256;

interface ResponseObservation {
  url: string;
  status: number;
  timingMs: number;
}

export function responsePatternMatcher(pattern: string): (url: string) => boolean {
  if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > MAX_RESPONSE_PATTERN_CHARS)
    throw new Error('Response pattern must have 1 to 256 characters.');
  if (pattern.length >= 2 && pattern.startsWith('/') && pattern.endsWith('/')) {
    const expression = pattern.slice(1, -1);
    if (!expression) throw new Error('Response regular expression cannot be empty.');
    try {
      const regex = new RegExp(expression);
      return (url) => regex.test(url.slice(0, MAX_OBSERVED_URL_CHARS));
    } catch {
      throw new Error('Invalid response regular expression.');
    }
  }
  return (url) => url.includes(pattern);
}

function responseUrl(value: string): string {
  const url = new URL(value);
  return (url.origin + url.pathname).slice(0, MAX_OBSERVED_URL_CHARS);
}

export function startPassiveNetworkObservation(
  tabId: number,
  acceptsResponse?: (
    details: chrome.webRequest.WebResponseCacheDetails,
    tracked: boolean,
  ) => boolean,
) {
  const startedAt = Date.now();
  const trackedRequests = new Map<string, number>();
  const filter = { tabId, urls: ['http://*/*', 'https://*/*'] };
  let trackingOverflow = false;
  let lastActivity = startedAt;
  let available = false;
  let disposed = false;
  let foundResponse: ResponseObservation | undefined;
  let finishWaiting: ((result?: ResponseObservation) => void) | undefined;

  const beforeRequest = (details: chrome.webRequest.WebRequestBodyDetails) => {
    if (details.tabId !== tabId || disposed) return;
    lastActivity = Date.now();
    if (trackedRequests.has(details.requestId)) return;
    if (trackedRequests.size >= MAX_TRACKED_REQUESTS) {
      trackingOverflow = true;
      return;
    }
    trackedRequests.set(details.requestId, lastActivity);
  };
  const errorOccurred = (details: chrome.webRequest.WebResponseErrorDetails) => {
    if (details.tabId !== tabId || disposed) return;
    if (trackedRequests.delete(details.requestId)) lastActivity = Date.now();
  };
  const completed = (details: chrome.webRequest.WebResponseCacheDetails) => {
    if (details.tabId !== tabId || disposed) return;
    const requestStartedAt = trackedRequests.get(details.requestId);
    trackedRequests.delete(details.requestId);
    lastActivity = Date.now();
    if (foundResponse || !acceptsResponse?.(details, requestStartedAt !== undefined)) return;
    foundResponse = {
      url: responseUrl(details.url),
      status: details.statusCode,
      timingMs: Math.max(0, lastActivity - (requestStartedAt ?? startedAt)),
    };
    finishWaiting?.(foundResponse);
  };
  const removeListeners = () => {
    chrome.webRequest?.onBeforeRequest?.removeListener(beforeRequest);
    chrome.webRequest?.onCompleted?.removeListener(completed);
    chrome.webRequest?.onErrorOccurred?.removeListener(errorOccurred);
  };
  try {
    chrome.webRequest.onBeforeRequest.addListener(beforeRequest, filter);
    chrome.webRequest.onCompleted.addListener(completed, filter);
    chrome.webRequest.onErrorOccurred.addListener(errorOccurred, filter);
    available = true;
  } catch {
    removeListeners();
  }

  return {
    available,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (available) removeListeners();
      trackedRequests.clear();
      finishWaiting?.();
    },
    async waitForQuiet(timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
      const waitStartedAt = Date.now();
      const deadline = waitStartedAt + timeoutMs;
      while (available && !disposed && !trackingOverflow) {
        throwIfAborted(signal, 'while waiting for network activity');
        const now = Date.now();
        if (
          !trackedRequests.size &&
          Math.min(now, deadline) - Math.max(lastActivity, waitStartedAt) >= QUIET_WINDOW_MS
        ) {
          return true;
        }
        if (now >= deadline) break;
        await waitWithAbort(
          Math.min(25, deadline - now),
          signal,
          'while waiting for network activity',
        );
      }
      return false;
    },
    async waitForResponse(timeoutMs: number, signal?: AbortSignal) {
      throwIfAborted(signal, 'before waiting for a response');
      if (foundResponse || !available || disposed || timeoutMs <= 0) return foundResponse;
      const result = await new Promise<ResponseObservation | undefined>((resolve) => {
        const aborted = () => finishWaiting?.();
        const timer = setTimeout(() => finishWaiting?.(), timeoutMs);
        finishWaiting = (response) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', aborted);
          finishWaiting = undefined;
          resolve(response);
        };
        signal?.addEventListener('abort', aborted, { once: true });
      });
      throwIfAborted(signal, 'while waiting for a response');
      return result;
    },
  };
}

export function startActionNetworkObservation(
  tabId: number,
  args: {
    waitForNetworkQuiescence?: boolean;
    quiescenceTimeoutMs?: number;
    captureNetwork?: CaptureNetworkOptions;
  },
  signal?: AbortSignal,
) {
  const { captureNetwork, waitForNetworkQuiescence, quiescenceTimeoutMs } = args;
  const passiveCapture = captureNetwork?.metadataOnly === true ? captureNetwork : undefined;
  const deadline = Date.now() + Math.min(5000, passiveCapture?.timeoutMs ?? 5000);
  const passive =
    waitForNetworkQuiescence || passiveCapture
      ? startPassiveNetworkObservation(
          tabId,
          passiveCapture
            ? (response, tracked) =>
                tracked &&
              Date.now() <= deadline &&
                !isTelemetryUrl(response.url, passiveCapture.urlPattern) &&
                matchesUrlPattern(response.url, passiveCapture.urlPattern) &&
                (!passiveCapture.method ||
                  passiveCapture.method.toUpperCase() === response.method) &&
                (!passiveCapture.statusCodes?.length ||
                  passiveCapture.statusCodes.includes(response.statusCode))
            : undefined,
        )
      : undefined;
  const legacyCapture =
    captureNetwork && !passiveCapture
      ? startActionNetworkCapture(tabId, captureNetwork)
      : undefined;
  return {
    waitForQuiet: () =>
      waitForNetworkQuiescence
        ? passive?.waitForQuiet(Math.min(30000, quiescenceTimeoutMs ?? 2000), signal)
        : undefined,
    async waitForResult() {
      if (!passiveCapture) return legacyCapture?.waitForResult();
      const response = await passive?.waitForResponse(deadline - Date.now(), signal);
      return response ? { ...response, data: null, metadataOnly: true as const } : undefined;
    },
    dispose() {
      passive?.dispose();
      legacyCapture?.dispose();
    },
  };
}
