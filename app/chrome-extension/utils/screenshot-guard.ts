import { screenshotContextManager } from './screenshot-context';

function hostnameOf(url: string | undefined): string {
  try {
    return new URL(url || '').hostname;
  } catch {
    return '';
  }
}

function originOf(url: string | undefined): string {
  try {
    const origin = new URL(url || '').origin;
    return origin && origin !== 'null' ? origin : '';
  } catch {
    return '';
  }
}

export function screenshotOriginViolation(
  tabId: number,
  tabUrl: string | undefined,
  action: string,
): string | null {
  const ctx = screenshotContextManager.getContext(tabId);
  if (!ctx) return null;
  const contextOrigin = originOf(ctx.origin ?? ctx.url);
  if (contextOrigin) {
    const currentOrigin = originOf(tabUrl);
    if (contextOrigin !== currentOrigin) {
      return `Security check failed: Domain changed since last screenshot (from ${contextOrigin} to ${currentOrigin || 'unknown'}) during ${action}. Capture a new screenshot or use ref/selector.`;
    }
    return null;
  }
  const contextHostname = ctx.hostname;
  const currentHostname = hostnameOf(tabUrl);
  if (contextHostname && contextHostname !== currentHostname) {
    return `Security check failed: Domain changed since last screenshot (from ${contextHostname} to ${currentHostname}) during ${action}. Capture a new screenshot or use ref/selector.`;
  }
  return null;
}

export function dwell(ms: number | undefined): Promise<void> {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, Math.min(ms, 2000)));
}
