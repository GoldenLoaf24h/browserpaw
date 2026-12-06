import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { NETWORK_FILTERS } from '@/common/constants';
import { isPopupUrl } from '@/utils/popup-guard';
import { scrubUrl } from '@/utils/url-sanitizer';
import { truncateDiagnosticText, utf8Bytes } from '@/utils/diagnostic-budget';
import { assertAgentSiteUrl, readAgentControl } from '@/common/agent-policy';
import { matchesExcludedNetworkUrl, matchesRequestUrlPattern } from './network-url-matcher';
import {
  captureHeaders,
  MAX_NETWORK_TEXT_BYTES,
  MAX_REQUEST_BODY_BYTES,
  NetworkTerminalResults,
} from './network-capture-budget';

interface NetworkDebuggerStartToolParams {
  url?: string; // URL to navigate to or focus. If not provided, uses active tab.
  maxCaptureTime?: number;
  inactivityTimeout?: number; // Inactivity timeout (milliseconds)
  includeStatic?: boolean; // if include static resources
  requestUrlPattern?: string;
}

// Network request object interface
interface NetworkRequestInfo {
  requestId: string;
  url: string;
  method: string;
  requestHeaders?: Record<string, string>; // Will be removed after common headers extraction
  responseHeaders?: Record<string, string>; // Will be removed after common headers extraction
  requestTime?: number; // Timestamp of the request
  responseTime?: number; // Timestamp of the response
  type: string; // Resource type (e.g., Document, XHR, Fetch, Script, Stylesheet)
  status: string; // 'pending', 'complete', 'error'
  statusCode?: number;
  statusText?: string;
  requestBody?: string;
  requestBodyTruncated?: true;
  requestHeadersTruncated?: true;
  responseHeadersTruncated?: true;
  responseBody?: string;
  responseBodyTruncated?: true;
  base64Encoded?: boolean; // For responseBody
  encodedDataLength?: number; // Actual bytes received
  errorText?: string; // If loading failed
  canceled?: boolean; // If loading was canceled
  mimeType?: string;
  specificRequestHeaders?: Record<string, string>; // Headers unique to this request
  specificResponseHeaders?: Record<string, string>; // Headers unique to this response
  [key: string]: any; // Allow other properties from debugger events
}

const MAX_RESPONSE_BODY_SIZE_BYTES = 1 * 1024 * 1024; // 1MB
const MAX_AGGREGATE_RESPONSE_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_CAPTURE_TIME_MS = 3 * 60 * 1000; // 3 minutes
const DEFAULT_INACTIVITY_TIMEOUT_MS = 60 * 1000; // 1 minute

// WebSocket capture: frames are high-volume (a busy page can emit thousands),
// so cap per connection and per frame. Text frames are kept verbatim up to
// MAX_WS_FRAME_BYTES; binary payloads are recorded by size only — the base64
// blob would dominate the capture and is rarely useful to an agent.
const MAX_WS_FRAMES_PER_CONNECTION = 200;
const MAX_WS_FRAME_BYTES = 4000;
const MAX_WS_PAYLOAD_BYTES = 1024 * 1024;
const MAX_WS_CONNECTIONS = 100;
const MAX_TOTAL_WS_FRAMES = 2000;

function decodeTextBody(body: string, base64Encoded: boolean): string | undefined {
  if (!base64Encoded) return body;
  try {
    const binary = typeof Buffer !== 'undefined' ? Buffer.from(body, 'base64') : atob(body);
    const bytes =
      typeof binary === 'string' ? Uint8Array.from(binary, (c) => c.charCodeAt(0)) : binary;
    if (bytes.includes(0)) return undefined;
    return new TextDecoder('utf-8').decode(bytes);
  } catch {
    return undefined;
  }
}

function boundedNetworkText(value: string | undefined): string {
  return truncateDiagnosticText(value ?? '', MAX_NETWORK_TEXT_BYTES);
}

function captureDebuggerHeaders(headers: Record<string, string> | undefined) {
  return captureHeaders(Object.entries(headers ?? {}).map(([name, value]) => ({ name, value })));
}

interface WebSocketFrameInfo {
  requestId: string;
  direction: 'sent' | 'received';
  opcode: number;
  type: 'text' | 'binary' | 'close' | 'ping' | 'pong' | 'unknown';
  timestamp: number;
  payload?: string;
  payloadLength: number;
  truncated?: boolean;
}

interface WebSocketConnectionInfo {
  requestId: string;
  url: string;
  sentCount: number;
  receivedCount: number;
  frames: WebSocketFrameInfo[];
  framesTruncated?: boolean;
  framesTruncatedCount?: number;
  closed?: boolean;
}

function wsFrameType(opcode: number): WebSocketFrameInfo['type'] {
  switch (opcode) {
    case 1:
      return 'text';
    case 2:
      return 'binary';
    case 8:
      return 'close';
    case 9:
      return 'ping';
    case 10:
      return 'pong';
    default:
      return 'unknown';
  }
}

/**
 * Network capture start tool - uses Chrome Debugger API to start capturing network requests
 */
class NetworkDebuggerStartTool extends BaseBrowserToolExecutor {
  name = 'chrome_network_debugger_start';
  public captureData: Map<number, any> = new Map(); // tabId -> capture data
  public readonly terminalResults = new NetworkTerminalResults(
    'browserpaw-network-debugger-expiry',
  );

  public getTerminalResult(tabId: number) {
    return this.terminalResults.get(tabId);
  }
  private captureTimers: Map<number, NodeJS.Timeout> = new Map(); // tabId -> max capture timer
  private inactivityTimers: Map<number, NodeJS.Timeout> = new Map(); // tabId -> inactivity timer
  private lastActivityTime: Map<number, number> = new Map(); // tabId -> timestamp of last network activity
  private pendingResponseBodies: Map<string, Promise<any>> = new Map(); // requestId -> promise for getResponseBody
  public requestCounters: Map<number, number> = new Map(); // tabId -> count of captured requests (after filtering)
  private static MAX_REQUESTS_PER_CAPTURE = 100; // Max requests to store to prevent memory issues
  public static instance: NetworkDebuggerStartTool | null = null;
  public static listenersInitialized = false;

  public getRemainingCaptureTabIds(): number[] {
    return Array.from(this.captureData.keys());
  }

  constructor() {
    super();
    if (NetworkDebuggerStartTool.instance) {
      return NetworkDebuggerStartTool.instance;
    }
    NetworkDebuggerStartTool.instance = this;

    if (!NetworkDebuggerStartTool.listenersInitialized) {
      NetworkDebuggerStartTool.listenersInitialized = true;
      chrome.debugger.onEvent.addListener(this.handleDebuggerEvent.bind(this));
      chrome.debugger.onDetach.addListener(this.handleDebuggerDetach.bind(this));
      chrome.tabs.onRemoved.addListener(this.handleTabRemoved.bind(this));
      chrome.tabs.onReplaced?.addListener((_addedTabId, removedTabId) => {
        this.handleTabRemoved(removedTabId);
      });
      chrome.tabs.onCreated.addListener(this.handleTabCreated.bind(this));
    }
  }

  private handleTabRemoved(tabId: number) {
    if (this.captureData.has(tabId)) {
      console.log(`NetworkDebuggerStartTool: Tab ${tabId} was closed, cleaning up resources.`);
      this.cleanupCapture(tabId);
      void cdpSessionManager.detach(tabId, 'network-capture').catch(() => {});
    }
    this.terminalResults.delete(tabId);
  }

  /**
   * Auto-capture extends the opener's capture to a newly created child tab.
   * Respect the current BrowserPaw site policy so a blocked popup is never
   * attached to the debugger. Empty/about:blank creation URLs are allowed to
   * proceed because there is nothing to classify yet.
   */
  private async isChildTabAllowedBySitePolicy(tab: chrome.tabs.Tab): Promise<boolean> {
    let sitePolicy;
    try {
      sitePolicy = (await readAgentControl()).sitePolicy;
    } catch {
      console.warn(
        `NetworkDebuggerStartTool: Site policy could not be verified; skipping auto-capture for tab ${tab.id}.`,
      );
      return false;
    }
    if (!sitePolicy) return true;

    const urls = [tab.pendingUrl, tab.url].filter(
      (url): url is string => typeof url === 'string' && url.length > 0 && url !== 'about:blank',
    );
    try {
      for (const url of urls) assertAgentSiteUrl(sitePolicy, url);
      return true;
    } catch {
      console.log(
        `NetworkDebuggerStartTool: Tab ${tab.id} is blocked by the BrowserPaw site policy; skipping auto-capture.`,
      );
      return false;
    }
  }

  /**
   * Handle tab creation events
   * If a new tab is opened from a tab that is currently capturing, automatically start capturing the new tab's requests
   */
  private async handleTabCreated(tab: chrome.tabs.Tab) {
    try {
      // Check if there are any tabs currently capturing
      if (this.captureData.size === 0) return;

      // Get the openerTabId of the new tab (ID of the tab that opened this tab)
      const openerTabId = tab.openerTabId;
      if (!openerTabId) return;

      // Check if the opener tab is currently capturing
      if (!this.captureData.has(openerTabId)) return;

      // Get the new tab's ID
      const newTabId = tab.id;
      if (!newTabId) return;

      console.log(
        `NetworkDebuggerStartTool: New tab ${newTabId} created from capturing tab ${openerTabId}, will extend capture to it.`,
      );

      // Get the opener tab's capture settings
      const openerCaptureInfo = this.captureData.get(openerTabId);
      if (!openerCaptureInfo) return;

      // Wait a short time to ensure the tab is ready
      await new Promise((resolve) => setTimeout(resolve, 500));

      // The opener may have stopped or been removed during the wait. Re-read its
      // capture info so we never start an orphan child capture that outlives it.
      const latestOpenerInfo = this.captureData.get(openerTabId);
      if (!latestOpenerInfo) return;

      const childTab = await chrome.tabs.get(newTabId).catch(() => tab);
      if (!(await this.isChildTabAllowedBySitePolicy(childTab ?? tab))) return;

      // Start capturing requests for the new tab
      await this.startCaptureForTab(newTabId, {
        maxCaptureTime: latestOpenerInfo.maxCaptureTime,
        inactivityTimeout: latestOpenerInfo.inactivityTimeout,
        includeStatic: latestOpenerInfo.includeStatic,
        requestUrlPattern: latestOpenerInfo.requestUrlPattern,
      });

      console.log(`NetworkDebuggerStartTool: Successfully extended capture to new tab ${newTabId}`);
    } catch (error) {
      console.error(`NetworkDebuggerStartTool: Error extending capture to new tab:`, error);
    }
  }

  /**
   * Start network request capture for specified tab
   * @param tabId Tab ID
   * @param options Capture options
   */
  private async startCaptureForTab(
    tabId: number,
    options: {
      maxCaptureTime: number;
      inactivityTimeout: number;
      includeStatic: boolean;
      requestUrlPattern?: string;
    },
  ): Promise<void> {
    const { maxCaptureTime, inactivityTimeout, includeStatic, requestUrlPattern } = options;

    // If already capturing, stop first
    if (this.captureData.has(tabId)) {
      console.log(
        `NetworkDebuggerStartTool: Already capturing on tab ${tabId}. Stopping previous session.`,
      );
      await this.stopCapture(tabId);
    }

    try {
      // Get tab information
      const tab = await chrome.tabs.get(tabId);
      this.terminalResults.delete(tabId);

      // Attach via shared manager (handles conflicts and refcount)
      await cdpSessionManager.attach(tabId, 'network-capture');

      // Enable network tracking
      try {
        await cdpSessionManager.sendCommand(tabId, 'Network.enable');
      } catch (error: any) {
        await cdpSessionManager
          .detach(tabId, 'network-capture')
          .catch((e) => console.warn('Error detaching after failed enable:', e));
        throw error;
      }

      // Initialize capture data
      this.captureData.set(tabId, {
        startTime: Date.now(),
        tabUrl: boundedNetworkText(scrubUrl(tab.url)),
        tabTitle: boundedNetworkText(tab.title),
        maxCaptureTime,
        inactivityTimeout,
        includeStatic,
        requestUrlPattern,
        requests: Object.create(null),
        webSockets: Object.create(null),
        webSocketFrameCount: 0,
        webSocketFramesTruncated: 0,
        webSocketConnectionsTruncated: 0,
        responseBodyBytes: 0,
        limitReached: false,
        capturedCount: 0,
        filteredOutCount: 0,
        limitDroppedCount: 0,
      });

      // Initialize request counter
      this.requestCounters.set(tabId, 0);

      // Update last activity time
      this.updateLastActivityTime(tabId);

      console.log(
        `NetworkDebuggerStartTool: Started capture for tab ${tabId} (${tab.url}). Max requests: ${NetworkDebuggerStartTool.MAX_REQUESTS_PER_CAPTURE}, Max time: ${maxCaptureTime}ms, Inactivity: ${inactivityTimeout}ms.`,
      );

      // Set maximum capture time
      if (maxCaptureTime > 0) {
        this.captureTimers.set(
          tabId,
          setTimeout(async () => {
            console.log(
              `NetworkDebuggerStartTool: Max capture time (${maxCaptureTime}ms) reached for tab ${tabId}.`,
            );
            await this.stopCapture(tabId, true, 'max_capture_time');
          }, maxCaptureTime),
        );
      }
    } catch (error: any) {
      console.error(`NetworkDebuggerStartTool: Error starting capture for tab ${tabId}:`, error);

      // Clean up resources
      if (this.captureData.has(tabId)) {
        await cdpSessionManager
          .detach(tabId, 'network-capture')
          .catch((e) => console.warn('Cleanup detach error:', e));
        this.cleanupCapture(tabId);
      }

      throw error;
    }
  }

  private handleDebuggerEvent(source: chrome.debugger.Debuggee, method: string, params?: any) {
    if (!source.tabId) return;

    const tabId = source.tabId;
    const captureInfo = this.captureData.get(tabId);

    if (!captureInfo) return; // Not capturing for this tab

    // Update last activity time for any relevant network event
    this.updateLastActivityTime(tabId);

    switch (method) {
      case 'Network.requestWillBeSent':
        this.handleRequestWillBeSent(tabId, params);
        break;
      case 'Network.responseReceived':
        this.handleResponseReceived(tabId, params);
        break;
      case 'Network.loadingFinished':
        this.handleLoadingFinished(tabId, params);
        break;
      case 'Network.loadingFailed':
        this.handleLoadingFailed(tabId, params);
        break;
      case 'Network.webSocketCreated':
        this.handleWebSocketCreated(tabId, params);
        break;
      case 'Network.webSocketFrameReceived':
        this.handleWebSocketFrame(tabId, params, 'received');
        break;
      case 'Network.webSocketFrameSent':
        this.handleWebSocketFrame(tabId, params, 'sent');
        break;
      case 'Network.webSocketClosed':
        this.handleWebSocketClosed(tabId, params);
        break;
    }
  }

  /**
   * Register a WebSocket connection. The request that opened it is captured by
   * Network.requestWillBeSent, so this only records the URL and frame buffers.
   */
  private handleWebSocketCreated(tabId: number, params: any) {
    const captureInfo = this.captureData.get(tabId);
    if (!captureInfo) return;

    const { requestId, url } = params || {};
    if (!requestId) return;

    if (!captureInfo.webSockets) captureInfo.webSockets = Object.create(null);
    if (captureInfo.webSockets[requestId]) return;
    if (Object.keys(captureInfo.webSockets).length >= MAX_WS_CONNECTIONS) {
      captureInfo.webSocketConnectionsTruncated =
        (captureInfo.webSocketConnectionsTruncated || 0) + 1;
      return;
    }
    captureInfo.webSockets[requestId] = {
      requestId,
      url: boundedNetworkText(scrubUrl(url)),
      sentCount: 0,
      receivedCount: 0,
      frames: [],
    } as WebSocketConnectionInfo;
  }

  /** Record a single WebSocket frame (text kept, binary by size). */
  private handleWebSocketFrame(tabId: number, params: any, direction: 'sent' | 'received') {
    const captureInfo = this.captureData.get(tabId);
    if (!captureInfo || !captureInfo.webSockets) return;

    const { requestId, response, timestamp } = params || {};
    const connection: WebSocketConnectionInfo | undefined = captureInfo.webSockets[requestId];
    if (!connection) return;

    const opcode = typeof response?.opcode === 'number' ? response.opcode : -1;
    if (direction === 'sent') connection.sentCount += 1;
    else connection.receivedCount += 1;

    const totalFrames = captureInfo.webSocketFrameCount || 0;
    if (
      connection.frames.length < MAX_WS_FRAMES_PER_CONNECTION &&
      totalFrames < MAX_TOTAL_WS_FRAMES
    ) {
      const rawPayload = typeof response?.payloadData === 'string' ? response.payloadData : '';
      const frame: WebSocketFrameInfo = {
        requestId,
        direction,
        opcode,
        type: wsFrameType(opcode),
        timestamp: typeof timestamp === 'number' ? Math.round(timestamp * 1000) : Date.now(),
        payloadLength: rawPayload.length,
      };
      if (opcode === 1 && rawPayload) {
        const used = captureInfo.webSocketPayloadBytes ?? 0;
        const available = Math.min(MAX_WS_FRAME_BYTES, MAX_WS_PAYLOAD_BYTES - used);
        const payload = truncateDiagnosticText(rawPayload, available);
        if (payload) frame.payload = payload;
        captureInfo.webSocketPayloadBytes = used + utf8Bytes(payload);
        if (payload !== rawPayload) {
          frame.truncated = true;
          captureInfo.webSocketPayloadsTruncated =
            (captureInfo.webSocketPayloadsTruncated ?? 0) + 1;
        }
      }
      connection.frames.push(frame);
      captureInfo.webSocketFrameCount = totalFrames + 1;
    } else {
      connection.framesTruncated = true;
      connection.framesTruncatedCount = (connection.framesTruncatedCount || 0) + 1;
      captureInfo.webSocketFramesTruncated = (captureInfo.webSocketFramesTruncated || 0) + 1;
    }
  }

  private handleWebSocketClosed(tabId: number, params: any) {
    const captureInfo = this.captureData.get(tabId);
    if (!captureInfo || !captureInfo.webSockets) return;

    const connection = captureInfo.webSockets[params?.requestId];
    if (connection) connection.closed = true;
  }

  private handleDebuggerDetach(source: chrome.debugger.Debuggee, reason: string) {
    if (typeof source.tabId !== 'number') return;
    const captureInfo = this.captureData.get(source.tabId);
    if (!captureInfo) return;
    console.log(
      `NetworkDebuggerStartTool: Debugger detached from tab ${source.tabId}, reason: ${reason}. Retaining captured data.`,
    );
    // Chrome can detach the debugger (navigation, DevTools, target crash)
    // while a capture is active. Finalize the data already collected exactly
    // like an auto-stop so a later stop/list call can still inspect it.
    const resultData = this.buildCaptureResult(captureInfo, true, 'debugger_detached');
    const retainedForInspection = this.terminalResults.set(source.tabId, resultData);
    console.log(
      `NetworkDebuggerStartTool: Retained ${resultData.requestCount} requests after detach (retained=${retainedForInspection}).`,
    );
    this.cleanupCapture(source.tabId);
  }

  private updateLastActivityTime(tabId: number) {
    this.lastActivityTime.set(tabId, Date.now());
    const captureInfo = this.captureData.get(tabId);

    if (captureInfo && captureInfo.inactivityTimeout > 0) {
      if (this.inactivityTimers.has(tabId)) {
        clearTimeout(this.inactivityTimers.get(tabId)!);
      }
      this.inactivityTimers.set(
        tabId,
        setTimeout(() => this.checkInactivity(tabId), captureInfo.inactivityTimeout),
      );
    }
  }

  private checkInactivity(tabId: number) {
    const captureInfo = this.captureData.get(tabId);
    if (!captureInfo) return;

    const lastActivity = this.lastActivityTime.get(tabId) || captureInfo.startTime; // Use startTime if no activity yet
    const now = Date.now();
    const inactiveTime = now - lastActivity;

    if (inactiveTime >= captureInfo.inactivityTimeout) {
      console.log(
        `NetworkDebuggerStartTool: No activity for ${inactiveTime}ms (threshold: ${captureInfo.inactivityTimeout}ms), stopping capture for tab ${tabId}`,
      );
      this.stopCaptureByInactivity(tabId);
    } else {
      // Reschedule check for the remaining time, this handles system sleep or other interruptions
      const remainingTime = Math.max(0, captureInfo.inactivityTimeout - inactiveTime);
      this.inactivityTimers.set(
        tabId,
        setTimeout(() => this.checkInactivity(tabId), remainingTime),
      );
    }
  }

  private async stopCaptureByInactivity(tabId: number) {
    const captureInfo = this.captureData.get(tabId);
    if (!captureInfo) return;

    console.log(`NetworkDebuggerStartTool: Stopping capture due to inactivity for tab ${tabId}.`);
    // Potentially, we might want to notify the client/user that this happened.
    // For now, just stop and make the results available if StopTool is called.
    await this.stopCapture(tabId, true, 'inactivity_timeout');
  }

  /** Check if the parsed URL host/path matches EXCLUDED_DOMAINS patterns. */
  private shouldFilterRequestByUrl(url: string): boolean {
    if (!String(url || '').trim()) return false;
    return matchesExcludedNetworkUrl(url);
  }

  private shouldFilterRequestByExtension(url: string, includeStatic: boolean): boolean {
    if (includeStatic) return false;

    try {
      const urlObj = new URL(url);
      const path = urlObj.pathname.toLowerCase();
      return NETWORK_FILTERS.STATIC_RESOURCE_EXTENSIONS.some((ext) => path.endsWith(ext));
    } catch {
      return false;
    }
  }

  private shouldFilterByMimeType(mimeType: string, includeStatic: boolean): boolean {
    if (!mimeType) return false;

    // Never filter API MIME types
    if (NETWORK_FILTERS.API_MIME_TYPES.some((apiMime) => mimeType.startsWith(apiMime))) {
      return false;
    }

    // Filter static MIME types when not including static resources
    if (!includeStatic) {
      return NETWORK_FILTERS.STATIC_MIME_TYPES_TO_FILTER.some((staticMime) =>
        mimeType.startsWith(staticMime),
      );
    }

    return false;
  }

  private handleRequestWillBeSent(tabId: number, params: any) {
    const captureInfo = this.captureData.get(tabId);
    if (!captureInfo) return;

    const { requestId, request, timestamp, type, loaderId, frameId } = params;

    const hasPositiveFilter = Boolean(captureInfo.requestUrlPattern?.trim());
    if (
      hasPositiveFilter &&
      !matchesRequestUrlPattern(request.url, captureInfo.requestUrlPattern)
    ) {
      captureInfo.filteredOutCount = (captureInfo.filteredOutCount ?? 0) + 1;
      return;
    }

    // A positive user filter wins over the default ad/analytics denylist.
    const blockedByUrl = !hasPositiveFilter && this.shouldFilterRequestByUrl(request.url);
    if (
      blockedByUrl ||
      this.shouldFilterRequestByExtension(request.url, captureInfo.includeStatic)
    ) {
      captureInfo.filteredOutCount = (captureInfo.filteredOutCount ?? 0) + 1;
      return;
    }

    const currentCount = this.requestCounters.get(tabId) || 0;
    const existingRequest: NetworkRequestInfo | undefined = captureInfo.requests[requestId];
    if (!existingRequest && currentCount >= NetworkDebuggerStartTool.MAX_REQUESTS_PER_CAPTURE) {
      // console.log(`NetworkDebuggerStartTool: Request limit (${NetworkDebuggerStartTool.MAX_REQUESTS_PER_CAPTURE}) reached for tab ${tabId}. Ignoring: ${request.url}`);
      captureInfo.limitReached = true; // Mark that limit was hit
      captureInfo.limitDroppedCount = (captureInfo.limitDroppedCount ?? 0) + 1;
      return;
    }

    // Store initial request info
    // Ensure we don't overwrite if a redirect (same requestId) occurred, though usually loaderId changes
    if (!existingRequest) {
      // Or check based on loaderId as well if needed
      captureInfo.requests[requestId] = {
        requestId,
        url: boundedNetworkText(scrubUrl(request.url)),
        method: request.method,
        requestTime: timestamp * 1000, // Convert seconds to milliseconds
        type: type || 'Other',
        status: 'pending', // Initial status
        loaderId, // Useful for tracking redirects
        frameId, // Useful for context
      };

      this.requestCounters.set(tabId, currentCount + 1);
      captureInfo.capturedCount = (captureInfo.capturedCount ?? 0) + 1;
      // console.log(`NetworkDebuggerStartTool: Captured request for tab ${tabId}: ${request.method} ${request.url}`);
    } else {
      // This could be a redirect. Update URL and other relevant fields.
      // Chrome often issues a new `requestWillBeSent` for redirects with the same `requestId` but a new `loaderId`.
      // console.log(`NetworkDebuggerStartTool: Request ${requestId} updated (likely redirect) for tab ${tabId} to URL: ${request.url}`);
      existingRequest.url = boundedNetworkText(scrubUrl(request.url));
      existingRequest.requestTime = timestamp * 1000; // Update time for the redirected request
    }
    const requestInfo: NetworkRequestInfo = captureInfo.requests[requestId];
    const { headers, truncated } = captureDebuggerHeaders(request.headers);
    requestInfo.requestHeaders = headers;
    requestInfo.requestHeadersTruncated = truncated || undefined;
    requestInfo.requestBody =
      typeof request.postData === 'string'
        ? truncateDiagnosticText(request.postData, MAX_REQUEST_BODY_BYTES)
        : undefined;
    requestInfo.requestBodyTruncated = requestInfo.requestBody !== request.postData || undefined;
  }

  private handleResponseReceived(tabId: number, params: any) {
    const captureInfo = this.captureData.get(tabId);
    if (!captureInfo) return;

    const { requestId, response, timestamp, type } = params; // type here is resource type
    const requestInfo: NetworkRequestInfo = captureInfo.requests[requestId];

    if (!requestInfo) {
      // console.warn(`NetworkDebuggerStartTool: Received response for unknown requestId ${requestId} on tab ${tabId}`);
      return;
    }

    // Secondary filtering based on MIME type, now that we have it
    if (this.shouldFilterByMimeType(response.mimeType, captureInfo.includeStatic)) {
      // console.log(`NetworkDebuggerStartTool: Filtering request by MIME type (${response.mimeType}): ${requestInfo.url}`);
      delete captureInfo.requests[requestId]; // Remove from captured data
      captureInfo.filteredOutCount = (captureInfo.filteredOutCount ?? 0) + 1;
      this.requestCounters.set(tabId, Math.max(0, (this.requestCounters.get(tabId) ?? 0) - 1));
      return;
    }

    requestInfo.status = response.status === 0 ? 'pending' : 'complete'; // status 0 can mean pending or blocked
    requestInfo.statusCode = response.status;
    requestInfo.statusText = boundedNetworkText(response.statusText);
    const { headers, truncated } = captureDebuggerHeaders(response.headers);
    requestInfo.responseHeaders = headers;
    requestInfo.responseHeadersTruncated = truncated || undefined;
    requestInfo.mimeType = boundedNetworkText(response.mimeType);
    requestInfo.responseTime = timestamp * 1000; // Convert seconds to milliseconds
    if (type) requestInfo.type = type; // Update resource type if provided by this event

    // console.log(`NetworkDebuggerStartTool: Received response for ${requestId} on tab ${tabId}: ${response.status}`);
  }

  private async handleLoadingFinished(tabId: number, params: any) {
    const captureInfo = this.captureData.get(tabId);
    if (!captureInfo) return;

    const { requestId, encodedDataLength } = params;
    const requestInfo: NetworkRequestInfo = captureInfo.requests[requestId];

    if (!requestInfo) {
      // console.warn(`NetworkDebuggerStartTool: LoadingFinished for unknown requestId ${requestId} on tab ${tabId}`);
      return;
    }

    requestInfo.encodedDataLength = encodedDataLength;
    if (requestInfo.status === 'pending') requestInfo.status = 'complete'; // Mark as complete if not already
    // requestInfo.responseTime is usually set by responseReceived, but this timestamp is later.
    // timestamp here is when the resource finished loading. Could be useful for duration calculation.

    if (this.shouldCaptureResponseBody(requestInfo)) {
      try {
        if (requestInfo.responseBody !== undefined) return;
        if ((captureInfo.responseBodyBytes ?? 0) >= MAX_AGGREGATE_RESPONSE_BODY_BYTES) {
          requestInfo.bodyOmitted = 'aggregate response body limit reached';
          return;
        }
        // console.log(`NetworkDebuggerStartTool: Attempting to get response body for ${requestId} (${requestInfo.url})`);
        const responseBodyData = await this.getResponseBody(tabId, requestId);
        if (
          this.captureData.get(tabId) !== captureInfo ||
          captureInfo.requests[requestId] !== requestInfo
        )
          return;
        if (responseBodyData) {
          const text = decodeTextBody(responseBodyData.body, responseBodyData.base64Encoded);
          const used = captureInfo.responseBodyBytes ?? 0;
          if (text === undefined) {
            requestInfo.bodyOmitted = 'binary body omitted';
          } else if (used >= MAX_AGGREGATE_RESPONSE_BODY_BYTES) {
            requestInfo.bodyOmitted = 'aggregate response body limit reached';
          } else {
            const available = Math.min(
              MAX_RESPONSE_BODY_SIZE_BYTES,
              MAX_AGGREGATE_RESPONSE_BODY_BYTES - used,
            );
            const body = truncateDiagnosticText(text, available);
            requestInfo.responseBody = body;
            requestInfo.responseBodyTruncated = body !== text || undefined;
            captureInfo.responseBodyBytes = used + utf8Bytes(body);
          }
          // console.log(`NetworkDebuggerStartTool: Successfully got response body for ${requestId}, size: ${requestInfo.responseBody?.length || 0} bytes`);
        }
      } catch (error) {
        // console.warn(`NetworkDebuggerStartTool: Failed to get response body for ${requestId}:`, error);
        requestInfo.errorText = boundedNetworkText(
          (requestInfo.errorText || '') +
            ` Failed to get body: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private shouldCaptureResponseBody(requestInfo: NetworkRequestInfo): boolean {
    const mimeType = requestInfo.mimeType || '';

    // Prioritize API MIME types for body capture
    if (NETWORK_FILTERS.API_MIME_TYPES.some((type) => mimeType.startsWith(type))) {
      return true;
    }

    // Heuristics for other potential API calls not perfectly matching MIME types
    const url = requestInfo.url.toLowerCase();
    if (
      /\/(api|service|rest|graphql|query|data|rpc|v[0-9]+)\//i.test(url) ||
      url.includes('.json') ||
      url.includes('json=') ||
      url.includes('format=json')
    ) {
      // If it looks like an API call by URL structure, try to get body,
      // unless it's a known non-API MIME type that slipped through (e.g. a script from a /api/ path)
      if (
        mimeType &&
        NETWORK_FILTERS.STATIC_MIME_TYPES_TO_FILTER.some((staticMime) =>
          mimeType.startsWith(staticMime),
        )
      ) {
        return false; // e.g. a CSS file served from an /api/ path
      }
      return true;
    }

    return false;
  }

  private handleLoadingFailed(tabId: number, params: any) {
    const captureInfo = this.captureData.get(tabId);
    if (!captureInfo) return;

    const { requestId, errorText, canceled, type } = params;
    const requestInfo: NetworkRequestInfo = captureInfo.requests[requestId];

    if (!requestInfo) {
      // console.warn(`NetworkDebuggerStartTool: LoadingFailed for unknown requestId ${requestId} on tab ${tabId}`);
      return;
    }

    requestInfo.status = 'error';
    requestInfo.errorText = boundedNetworkText(errorText);
    requestInfo.canceled = canceled;
    if (type) requestInfo.type = type;
    // timestamp here is when loading failed.
    // console.log(`NetworkDebuggerStartTool: Loading failed for ${requestId} on tab ${tabId}: ${errorText}`);
  }

  public async getResponseBody(
    tabId: number,
    requestId: string,
  ): Promise<{ body: string; base64Encoded: boolean } | null> {
    const pendingKey = `${tabId}_${requestId}`;
    if (this.pendingResponseBodies.has(pendingKey)) {
      return this.pendingResponseBodies.get(pendingKey)!; // Return existing promise
    }

    const responseBodyPromise = (async () => {
      try {
        // Will attach temporarily if needed
        const result = (await cdpSessionManager.sendCommand(tabId, 'Network.getResponseBody', {
          requestId,
        })) as { body: string; base64Encoded: boolean };
        return result;
      } finally {
        this.pendingResponseBodies.delete(pendingKey); // Clean up after promise resolves or rejects
      }
    })();

    this.pendingResponseBodies.set(pendingKey, responseBodyPromise);
    return responseBodyPromise;
  }

  private cleanupCapture(tabId: number) {
    if (this.captureTimers.has(tabId)) {
      clearTimeout(this.captureTimers.get(tabId)!);
      this.captureTimers.delete(tabId);
    }
    if (this.inactivityTimers.has(tabId)) {
      clearTimeout(this.inactivityTimers.get(tabId)!);
      this.inactivityTimers.delete(tabId);
    }

    this.lastActivityTime.delete(tabId);
    this.captureData.delete(tabId);
    this.requestCounters.delete(tabId);

    // Abort pending getResponseBody calls for this tab
    // Note: Promises themselves cannot be "aborted" externally in a standard way once created.
    // We can delete them from the map, so new calls won't use them,
    // and the original promise will eventually resolve or reject.
    const keysToDelete: string[] = [];
    this.pendingResponseBodies.forEach((_, key) => {
      if (key.startsWith(`${tabId}_`)) {
        keysToDelete.push(key);
      }
    });
    keysToDelete.forEach((key) => this.pendingResponseBodies.delete(key));

    console.log(`NetworkDebuggerStartTool: Cleaned up resources for tab ${tabId}.`);
  }

  // isAutoStop is true if stop was triggered by timeout, false if by user/explicit call
  async stopCapture(
    tabId: number,
    isAutoStop: boolean = false,
    autoStopReason?: 'max_capture_time' | 'inactivity_timeout' | 'debugger_detached',
  ): Promise<any> {
    const captureInfo = this.captureData.get(tabId);
    if (!captureInfo) {
      return { success: false, message: 'No capture in progress for this tab.' };
    }

    console.log(
      `NetworkDebuggerStartTool: Stopping capture for tab ${tabId}. Auto-stop: ${isAutoStop}`,
    );

    try {
      // Attempt to disable network and detach via manager; it will no-op if others own the session
      try {
        await cdpSessionManager.sendCommand(tabId, 'Network.disable');
      } catch (e) {
        console.warn(
          `NetworkDebuggerStartTool: Error disabling network for tab ${tabId} (possibly already detached):`,
          e,
        );
      }
      try {
        await cdpSessionManager.detach(tabId, 'network-capture');
      } catch (e) {
        console.warn(
          `NetworkDebuggerStartTool: Error detaching debugger for tab ${tabId} (possibly already detached):`,
          e,
        );
      }
    } catch (error: any) {
      // Catch errors from getTargets or general logic
      console.error(
        'NetworkDebuggerStartTool: Error during debugger interaction in stopCapture:',
        error,
      );
      // Proceed to cleanup and data formatting
    }

    // Process data even if detach/disable failed, as some data might have been captured.
    const resultData = this.buildCaptureResult(captureInfo, isAutoStop, autoStopReason);
    const retainedForInspection = this.terminalResults.set(tabId, resultData);
    this.cleanupCapture(tabId); // Final cleanup of all internal states for this tab

    return {
      success: true,
      message: `Capture stopped. ${resultData.requestCount} requests.`,
      data: { ...resultData, retainedForInspection },
    };
  }

  private buildCaptureResult(
    captureInfo: any,
    isAutoStop: boolean,
    autoStopReason?: 'max_capture_time' | 'inactivity_timeout' | 'debugger_detached',
  ): any {
    const allRequests = Object.values(captureInfo.requests) as NetworkRequestInfo[];
    const commonRequestHeaders = this.analyzeCommonHeaders(allRequests, 'requestHeaders');
    const commonResponseHeaders = this.analyzeCommonHeaders(allRequests, 'responseHeaders');

    const processedRequests = allRequests.map((req) => {
      const finalReq: Partial<NetworkRequestInfo> &
        Pick<NetworkRequestInfo, 'requestId' | 'url' | 'method' | 'type' | 'status'> = { ...req };

      if (finalReq.requestHeaders) {
        finalReq.specificRequestHeaders = this.filterOutCommonHeaders(
          finalReq.requestHeaders,
          commonRequestHeaders,
        );
        delete finalReq.requestHeaders; // Remove original full headers
      } else {
        finalReq.specificRequestHeaders = {};
      }

      if (finalReq.responseHeaders) {
        finalReq.specificResponseHeaders = this.filterOutCommonHeaders(
          finalReq.responseHeaders,
          commonResponseHeaders,
        );
        delete finalReq.responseHeaders; // Remove original full headers
      } else {
        finalReq.specificResponseHeaders = {};
      }
      return finalReq as NetworkRequestInfo; // Cast back to full type
    });

    // Sort requests by requestTime
    processedRequests.sort((a, b) => (a.requestTime || 0) - (b.requestTime || 0));

    // WebSocket connections with their frame logs (text payloads only).
    const webSocketConnections = Object.values(
      captureInfo.webSockets || {},
    ) as WebSocketConnectionInfo[];
    const webSocketFrameCount = webSocketConnections.reduce((sum, c) => sum + c.frames.length, 0);

    const resultData = {
      captureStartTime: captureInfo.startTime,
      captureEndTime: Date.now(),
      totalDurationMs: Date.now() - captureInfo.startTime,
      commonRequestHeaders,
      commonResponseHeaders,
      requests: processedRequests,
      webSockets: webSocketConnections,
      webSocketCount: webSocketConnections.length,
      webSocketFrameCount,
      webSocketFramesTruncated: captureInfo.webSocketFramesTruncated || 0,
      webSocketConnectionsTruncated: captureInfo.webSocketConnectionsTruncated || 0,
      webSocketPayloadsTruncated: captureInfo.webSocketPayloadsTruncated || 0,
      requestCount: processedRequests.length, // Actual stored requests
      capturedCount: processedRequests.length,
      filteredOutCount: captureInfo.filteredOutCount ?? 0,
      limitDroppedCount: captureInfo.limitDroppedCount ?? 0,
      totalRequestsReceivedBeforeLimit: captureInfo.limitReached
        ? NetworkDebuggerStartTool.MAX_REQUESTS_PER_CAPTURE
        : processedRequests.length,
      requestLimitReached: !!captureInfo.limitReached,
      stoppedBy: isAutoStop ? autoStopReason || 'max_capture_time' : 'user_request',
      ...(isAutoStop
        ? {
            autoStopped: true,
            stoppedReason: autoStopReason || 'max_capture_time',
          }
        : {}),
      tabUrl: captureInfo.tabUrl,
      tabTitle: captureInfo.tabTitle,
    };

    return resultData;
  }

  private analyzeCommonHeaders(
    requests: NetworkRequestInfo[],
    headerTypeKey: 'requestHeaders' | 'responseHeaders',
  ): Record<string, string> {
    if (!requests || requests.length === 0) return {};

    const headerValueCounts = new Map<string, Map<string, number>>(); // headerName -> (headerValue -> count)
    let requestsWithHeadersCount = 0;

    for (const req of requests) {
      const headers = req[headerTypeKey] as Record<string, string> | undefined;
      if (headers && Object.keys(headers).length > 0) {
        requestsWithHeadersCount++;
        for (const name in headers) {
          // Normalize header name to lowercase for consistent counting
          const lowerName = name.toLowerCase();
          const value = headers[name];
          if (!headerValueCounts.has(lowerName)) {
            headerValueCounts.set(lowerName, new Map());
          }
          const values = headerValueCounts.get(lowerName)!;
          values.set(value, (values.get(value) || 0) + 1);
        }
      }
    }

    if (requestsWithHeadersCount === 0) return {};

    const commonHeaders: Record<string, string> = {};
    headerValueCounts.forEach((values, name) => {
      values.forEach((count, value) => {
        if (count === requestsWithHeadersCount) {
          // This (name, value) pair is present in all requests that have this type of headers.
          // We need to find the original casing for the header name.
          // This is tricky as HTTP headers are case-insensitive. Let's pick the first encountered one.
          // A more robust way would be to store original names, but lowercase comparison is standard.
          // For simplicity, we'll use the lowercase name for commonHeaders keys.
          // Or, find one original casing:
          let originalName = name;
          for (const req of requests) {
            const hdrs = req[headerTypeKey] as Record<string, string> | undefined;
            if (hdrs) {
              const foundName = Object.keys(hdrs).find((k) => k.toLowerCase() === name);
              if (foundName) {
                originalName = foundName;
                break;
              }
            }
          }
          commonHeaders[originalName] = value;
        }
      });
    });
    return commonHeaders;
  }

  private filterOutCommonHeaders(
    headers: Record<string, string>,
    commonHeaders: Record<string, string>,
  ): Record<string, string> {
    if (!headers || typeof headers !== 'object') return {};

    const specificHeaders: Record<string, string> = {};
    const commonHeadersLower: Record<string, string> = {};

    // Use Object.keys to avoid ESLint no-prototype-builtins warning
    Object.keys(commonHeaders).forEach((commonName) => {
      commonHeadersLower[commonName.toLowerCase()] = commonHeaders[commonName];
    });

    // Use Object.keys to avoid ESLint no-prototype-builtins warning
    Object.keys(headers).forEach((name) => {
      const lowerName = name.toLowerCase();
      // If the header (by name, case-insensitively) is not in commonHeaders OR
      // if its value is different from the common one, then it's specific.
      if (!(lowerName in commonHeadersLower) || headers[name] !== commonHeadersLower[lowerName]) {
        specificHeaders[name] = headers[name];
      }
    });

    return specificHeaders;
  }

  async execute(args: NetworkDebuggerStartToolParams): Promise<ToolResult> {
    const {
      url: targetUrl,
      maxCaptureTime = DEFAULT_MAX_CAPTURE_TIME_MS,
      inactivityTimeout = DEFAULT_INACTIVITY_TIMEOUT_MS,
      includeStatic = false,
      requestUrlPattern,
    } = args;

    console.log(
      `NetworkDebuggerStartTool: Executing with args: url=${targetUrl}, maxTime=${maxCaptureTime}, inactivityTime=${inactivityTimeout}, includeStatic=${includeStatic}`,
    );

    let tabToOperateOn: chrome.tabs.Tab | undefined;

    try {
      if (typeof (args as any)?.tabId === 'number') {
        const explicitTab = await chrome.tabs.get((args as any).tabId).catch(() => null);
        if (explicitTab?.id) {
          tabToOperateOn = explicitTab;
        } else {
          return createErrorResponse(`Tab ${(args as any).tabId} not found.`);
        }
      } else if (targetUrl) {
        if (isPopupUrl(targetUrl)) {
          return createErrorResponse(
            'Access denied: popup.html cannot be opened or navigated to by agent code paths. Popup is reserved exclusively for user manual interaction.',
          );
        }
        const existingTabs = await chrome.tabs.query({
          url: targetUrl.startsWith('http') ? targetUrl : `*://*/*${targetUrl}*`,
        }); // More specific query
        if (existingTabs.length > 0 && existingTabs[0]?.id) {
          tabToOperateOn = existingTabs[0];
          // P0-1: Protect user focus
          if ((args as any).background === false) {
            await chrome.windows.update(tabToOperateOn.windowId, { focused: true });
            await chrome.tabs.update(tabToOperateOn.id!, { active: true });
          }
        } else {
          tabToOperateOn = await chrome.tabs.create({
            url: targetUrl,
            active: (args as any).background === false,
          });
          // Wait for tab to be somewhat ready.
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      } else {
        const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
        if (activeTabs.length > 0 && activeTabs[0]?.id) {
          tabToOperateOn = activeTabs[0];
        } else {
          return createErrorResponse('No active tab found and no URL provided.');
        }
      }

      if (!tabToOperateOn?.id) {
        return createErrorResponse('Failed to identify or create a target tab.');
      }
      const tabId = tabToOperateOn.id;

      // Use startCaptureForTab method to start capture
      try {
        await this.startCaptureForTab(tabId, {
          maxCaptureTime,
          inactivityTimeout,
          includeStatic,
          requestUrlPattern,
        });
      } catch (error: any) {
        return createErrorResponse(
          `Failed to start capture for tab ${tabId}: ${error.message || String(error)}`,
        );
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              message: `Network capture started on tab ${tabId}. Waiting for stop command or timeout.`,
              tabId,
              url: tabToOperateOn.url,
              maxCaptureTime,
              inactivityTimeout,
              includeStatic,
              requestUrlPattern,
              maxRequests: NetworkDebuggerStartTool.MAX_REQUESTS_PER_CAPTURE,
            }),
          },
        ],
        isError: false,
      };
    } catch (error: any) {
      console.error('NetworkDebuggerStartTool: Critical error during execute:', error);
      // If a tabId was involved and debugger might be attached, try to clean up.
      const tabIdToClean = tabToOperateOn?.id;
      if (tabIdToClean && this.captureData.has(tabIdToClean)) {
        await cdpSessionManager
          .detach(tabIdToClean, 'network-capture')
          .catch((e) => console.warn('Cleanup detach error:', e));
        this.cleanupCapture(tabIdToClean);
      }
      return createErrorResponse(
        `Error in NetworkDebuggerStartTool: ${error.message || String(error)}`,
      );
    }
  }
}

/**
 * Network capture stop tool - stops capture and returns results for the active tab
 */
class NetworkDebuggerStopTool extends BaseBrowserToolExecutor {
  name = 'chrome_network_debugger_stop';
  public static instance: NetworkDebuggerStopTool | null = null;

  constructor() {
    super();
    if (NetworkDebuggerStopTool.instance) {
      return NetworkDebuggerStopTool.instance;
    }
    NetworkDebuggerStopTool.instance = this;
  }

  async execute(args?: { tabId?: number; keepResult?: boolean }): Promise<ToolResult> {
    console.log(`NetworkDebuggerStopTool: Executing command.`);

    const startTool = NetworkDebuggerStartTool.instance;
    if (!startTool) {
      return createErrorResponse(
        'NetworkDebuggerStartTool instance not available. Cannot stop capture.',
      );
    }

    // Get all tabs currently capturing
    const ongoingCaptures = Array.from(startTool['captureData'].keys());
    console.log(
      `NetworkDebuggerStopTool: Found ${ongoingCaptures.length} ongoing captures: ${ongoingCaptures.join(', ')}`,
    );

    let primaryTabId: number;

    if (typeof args?.tabId === 'number') {
      if (!startTool['captureData'].has(args.tabId)) {
        const retained = args.keepResult
          ? startTool.terminalResults.get(args.tabId)
          : startTool.terminalResults.take(args.tabId);
        if (retained) return this.makeStopResponse(startTool, args.tabId, retained);
        return createErrorResponse(`No active network captures found on tab ${args.tabId}.`);
      }
      primaryTabId = args.tabId;
    } else {
      const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const activeTabId = activeTabs[0]?.id;
      if (activeTabId && startTool['captureData'].has(activeTabId)) {
        primaryTabId = activeTabId;
      } else if (activeTabId && startTool.terminalResults.get(activeTabId)) {
        return this.makeStopResponse(
          startTool,
          activeTabId,
          startTool.terminalResults.take(activeTabId)!,
        );
      } else if (ongoingCaptures.length === 1) {
        primaryTabId = ongoingCaptures[0];
      } else if (ongoingCaptures.length > 1) {
        primaryTabId = ongoingCaptures[0];
      } else {
        const retainedTabId = Array.from(startTool.terminalResults.keys()).at(-1);
        if (retainedTabId === undefined) {
          return createErrorResponse('No active network captures found in any tab.');
        }
        return this.makeStopResponse(
          startTool,
          retainedTabId,
          startTool.terminalResults.take(retainedTabId)!,
        );
      }
    }

    // Stop capture for the primary tab
    const result = await this.performStop(startTool, primaryTabId);

    return result;
  }

  private async performStop(
    startTool: NetworkDebuggerStartTool,
    tabId: number,
  ): Promise<ToolResult> {
    console.log(`NetworkDebuggerStopTool: Attempting to stop capture for tab ${tabId}.`);
    const stopResult = await startTool.stopCapture(tabId);

    if (!stopResult?.success) {
      return createErrorResponse(
        stopResult?.message ||
          `Failed to stop network capture for tab ${tabId}. It might not have been capturing.`,
      );
    }

    const resultData = stopResult.data || {};

    // Sort requests by time
    if (resultData.requests && Array.isArray(resultData.requests)) {
      resultData.requests.sort(
        (a: NetworkRequestInfo, b: NetworkRequestInfo) =>
          (a.requestTime || 0) - (b.requestTime || 0),
      );
    }

    return this.makeStopResponse(startTool, tabId, resultData);
  }

  private makeStopResponse(
    startTool: NetworkDebuggerStartTool,
    tabId: number,
    resultData: any,
  ): ToolResult {
    const remainingCaptures = startTool.getRemainingCaptureTabIds();
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: true,
            message: `Capture for tab ${tabId} (${resultData.tabUrl || 'N/A'}) stopped. ${resultData.requestCount || 0} requests captured.`,
            tabId: tabId,
            tabUrl: resultData.tabUrl || 'N/A',
            tabTitle: resultData.tabTitle || 'Unknown Tab',
            requestCount: resultData.requestCount || 0,
            capturedCount: resultData.capturedCount ?? resultData.requestCount ?? 0,
            filteredOutCount: resultData.filteredOutCount ?? 0,
            limitDroppedCount: resultData.limitDroppedCount ?? 0,
            commonRequestHeaders: resultData.commonRequestHeaders || {},
            commonResponseHeaders: resultData.commonResponseHeaders || {},
            requests: resultData.requests || [],
            webSockets: resultData.webSockets || [],
            webSocketCount: resultData.webSocketCount || 0,
            webSocketFrameCount: resultData.webSocketFrameCount || 0,
            webSocketFramesTruncated: resultData.webSocketFramesTruncated || 0,
            webSocketConnectionsTruncated: resultData.webSocketConnectionsTruncated || 0,
            webSocketPayloadsTruncated: resultData.webSocketPayloadsTruncated || 0,
            captureStartTime: resultData.captureStartTime,
            captureEndTime: resultData.captureEndTime,
            totalDurationMs: resultData.totalDurationMs,
            settingsUsed: resultData.settingsUsed || {},
            remainingCaptures: remainingCaptures,
            totalRequestsReceived: resultData.totalRequestsReceived || resultData.requestCount || 0,
            requestLimitReached: resultData.requestLimitReached || false,
            autoStopped: resultData.autoStopped === true,
            stoppedReason: resultData.stoppedReason,
            retainedForInspection: resultData.retainedForInspection ?? true,
          }),
        },
      ],
      isError: false,
    };
  }
}

export const networkDebuggerStartTool = new NetworkDebuggerStartTool();
export const networkDebuggerStopTool = new NetworkDebuggerStopTool();
