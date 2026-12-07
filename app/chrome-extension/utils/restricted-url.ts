import {
  errorPageInjectionErrorMessage,
  isChromiumErrorPageUrl,
  isCloudMetadataUrl,
  isErrorPageInjectionError,
  isRestrictedChromeUrl,
  restrictedUrlErrorMessage,
} from 'chrome-mcp-shared';

/**
 * Single source of truth for pages Chrome blocks extension content scripts /
 * CDP input from (browser internal pages, web store, etc.).
 *
 * Pure URL and cloud-metadata predicates live in packages/shared so both
 * chrome-extension and native-server webfetch share identical guards.
 */
export {
  errorPageInjectionErrorMessage,
  isChromiumErrorPageUrl,
  isCloudMetadataUrl,
  isErrorPageInjectionError,
  isRestrictedChromeUrl,
  restrictedUrlErrorMessage,
};

export class ExpectedPageRestrictionError extends Error {
  readonly code = 'page_restriction';

  constructor(message: string) {
    super(message);
    this.name = 'ExpectedPageRestrictionError';
  }
}

export function isExpectedPageRestrictionError(error: unknown): boolean {
  if (error instanceof ExpectedPageRestrictionError) return true;
  if (!error) return false;
  const message = error instanceof Error ? error.message : String(error);
  return (
    isErrorPageInjectionError(error) ||
    /Cannot operate on this browser internal page or web store page/i.test(message) ||
    /Security Restriction: Navigation or requests to cloud instance metadata service/i.test(message)
  );
}

export function logUnexpectedToolError(message: string, error: unknown): void {
  if (isExpectedPageRestrictionError(error)) return;
  console.error(message, error);
}

/**
 * Throw the friendly restricted-page error when the tab cannot be scripted.
 *
 * Every chrome.scripting.executeScript call site funnels through this so the
 * raw "Cannot access a chrome:// URL" exception never reaches the extension
 * error panel — previously only the content-script injection and in-page
 * engine entry points were guarded, while javascript / scroll_to_text /
 * upload_file / batch_actions / computer hover still leaked the raw error.
 */
export async function assertTabInjectable(tabId: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (isRestrictedChromeUrl(tab?.url)) {
    throw new ExpectedPageRestrictionError(restrictedUrlErrorMessage(tab?.url));
  }
  if (isRestrictedChromeUrl(tab?.pendingUrl)) {
    throw new ExpectedPageRestrictionError(restrictedUrlErrorMessage(tab?.pendingUrl));
  }
}

export async function assertFrameInjectable(tabId: number, frameId: number): Promise<void> {
  if (!Number.isInteger(frameId) || frameId <= 0) return;
  const getFrame = chrome?.webNavigation?.getFrame;
  if (typeof getFrame !== 'function') return;
  const frame = await getFrame({ tabId, frameId }).catch(() => null);
  if (isRestrictedChromeUrl(frame?.url)) {
    throw new ExpectedPageRestrictionError(restrictedUrlErrorMessage(frame?.url));
  }
}

/**
 * Derive the ping action for a set of injected files.
 *
 * The previous per-tool ping (`${this.name}_ping`) could never match helpers
 * that answer a fixed action: accessibility-tree-helper answers
 * chrome_read_page_ping but is also injected by computer / interaction /
 * keyboard, keyboard-helper answers its file-set ping. Every mismatch cost a 300ms ping timeout plus a
 * "ping content script failed" log line before the script was re-injected
 * anyway. Keying the ping on the injected file set makes the answer depend on
 * what was actually injected, not on who asked.
 */
export const PING_ACTION_PREFIX = 'mcp_ping_';

const HELPER_PING_ACTIONS: Record<string, string> = {
  'inject-scripts/accessibility-tree-helper.js': `${PING_ACTION_PREFIX}accessibility_tree_helper`,
  'inject-scripts/keyboard-helper.js': `${PING_ACTION_PREFIX}keyboard_helper`,
  'inject-scripts/network-helper.js': `${PING_ACTION_PREFIX}network_helper`,
  'inject-scripts/screenshot-helper.js': `${PING_ACTION_PREFIX}screenshot_helper`,
};

export function pingActionForFiles(files: string[]): string {
  if (files.length === 1 && HELPER_PING_ACTIONS[files[0]]) {
    return HELPER_PING_ACTIONS[files[0]];
  }
  let hash = 5381;
  const key = files.join(',');
  for (let i = 0; i < key.length; i++) {
    hash = ((hash << 5) + hash + key.charCodeAt(i)) >>> 0;
  }
  return `${PING_ACTION_PREFIX}${hash.toString(36)}`;
}
