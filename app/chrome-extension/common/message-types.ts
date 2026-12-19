/**
 * Consolidated message type constants for Chrome extension communication
 * Note: Native message types are imported from the shared package
 */
import type { ProtocolNegotiationSummary } from 'chrome-mcp-shared';

// Background script message types
export const BACKGROUND_MESSAGE_TYPES = {
  GET_SERVER_STATUS: 'get_server_status',
  REFRESH_SERVER_STATUS: 'refresh_server_status',
  SERVER_STATUS_CHANGED: 'server_status_changed',
} as const;

// Opt-in human learning capture message types (content script -> background)
export const LEARNING_MESSAGE_TYPES = {
  CLICK_CANDIDATE: 'learning_click_candidate',
  SYNC: 'learning_sync',
} as const;

export const NATIVE_CONNECTION_STATUS_KEY = 'nativeConnectionStatus';

export type NativeConnectionIssue =
  | 'host_missing'
  | 'host_forbidden'
  | 'host_start_failed'
  | 'native_messaging_unavailable'
  | 'native_disconnected'
  | 'handshake_identity_mismatch'
  | 'handshake_timeout'
  | 'protocol_incompatible'
  | 'protocol_invalid'
  | 'server_stopped'
  | 'manual_disconnect';

export interface NativeConnectionStatus {
  connected: boolean;
  serverStatus: {
    isRunning: boolean;
    port?: number;
    lastUpdated: number;
    issue?: NativeConnectionIssue;
  };
  protocol?: ProtocolNegotiationSummary;
}

// Tool action message types (for chrome.runtime.sendMessage)
export const TOOL_MESSAGE_TYPES = {
  // Screenshot related
  SCREENSHOT_PREPARE_PAGE_FOR_CAPTURE: 'preparePageForCapture',
  SCREENSHOT_GET_PAGE_DETAILS: 'getPageDetails',
  SCREENSHOT_GET_ELEMENT_DETAILS: 'getElementDetails',
  SCREENSHOT_SCROLL_PAGE: 'scrollPage',
  SCREENSHOT_RESET_PAGE_AFTER_CAPTURE: 'resetPageAfterCapture',
  SCREENSHOT_PREPARE_SLICE: 'prepareSlice',
  SCREENSHOT_POP_SLICE_FIXED: 'popSliceFixed',
  SCREENSHOT_WARMUP_PAGE: 'warmupPage',

  // Web content fetching
  WEB_FETCHER_GET_HTML_CONTENT: 'getHtmlContent',
  WEB_FETCHER_GET_TEXT_CONTENT: 'getTextContent',

  // User interactions
  CLICK_ELEMENT: 'clickElement',
  FILL_ELEMENT: 'fillElement',
  SIMULATE_KEYBOARD: 'simulateKeyboard',

  // Interactive elements

  // Accessibility tree
  GENERATE_ACCESSIBILITY_TREE: 'generateAccessibilityTree',
  RESOLVE_REF: 'resolveRef',
  ENSURE_REF_FOR_SELECTOR: 'ensureRefForSelector',
  VERIFY_FINGERPRINT: 'verifyFingerprint',
  DISPATCH_HOVER_FOR_REF: 'dispatchHoverForRef',

  // Network requests
  NETWORK_SEND_REQUEST: 'sendPureNetworkRequest',

  // Wait helper
  WAIT_FOR_TEXT: 'waitForText',
} as const;

// Type unions for type safety
export type BackgroundMessageType =
  (typeof BACKGROUND_MESSAGE_TYPES)[keyof typeof BACKGROUND_MESSAGE_TYPES];
export type ToolMessageType = (typeof TOOL_MESSAGE_TYPES)[keyof typeof TOOL_MESSAGE_TYPES];
