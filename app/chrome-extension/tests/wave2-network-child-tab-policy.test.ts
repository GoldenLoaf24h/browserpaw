import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { networkDebuggerStartTool } from '../entrypoints/background/tools/browser/network-capture-debugger';
import { networkCaptureStartTool } from '../entrypoints/background/tools/browser/network-capture-web-request';

const WEB_REQUEST_EVENTS = [
  'onBeforeRequest',
  'onSendHeaders',
  'onHeadersReceived',
  'onCompleted',
  'onErrorOccurred',
] as const;

function installChrome(sitePolicy?: unknown): void {
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async () => (sitePolicy === undefined ? {} : { agentSitePolicy: sitePolicy })),
      },
      session: { get: vi.fn(async () => ({})) },
    },
    tabs: {
      get: vi.fn(async (id: number) => ({
        id,
        url: 'https://allowed.test/child',
        title: 'Child',
      })),
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      onCreated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    windows: { update: vi.fn() },
    webRequest: Object.fromEntries(
      WEB_REQUEST_EVENTS.map((name) => [name, { addListener: vi.fn(), removeListener: vi.fn() }]),
    ),
  });
}

const captureTools = [
  ['debugger', networkDebuggerStartTool],
  ['webRequest', networkCaptureStartTool],
] as const;

describe.each(captureTools)('Wave 2 %s child-tab auto-capture site policy', (_name, tool) => {
  beforeEach(() => {
    vi.useFakeTimers();
    (tool as any).captureData.clear();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    (tool as any).captureData.clear();
  });

  const run = async (tab: any) => {
    const start = vi.spyOn(tool as any, 'startCaptureForTab').mockResolvedValue(undefined);
    (chrome.tabs.get as any).mockImplementation(async (id: number) => ({
      id,
      url: tab.url,
      pendingUrl: tab.pendingUrl,
      title: 'Child',
    }));
    (tool as any).captureData.set(1, {
      maxCaptureTime: 0,
      inactivityTimeout: 0,
      includeStatic: false,
      requestUrlPattern: undefined,
    });
    const promise = (tool as any).handleTabCreated({ id: 2, openerTabId: 1, ...tab });
    await vi.advanceTimersByTimeAsync(500);
    await promise;
    return start;
  };

  it('skips attaching a child tab blocked by the site policy', async () => {
    installChrome({ mode: 'blocklist', hosts: ['blocked.test'] });

    const start = await run({ url: 'https://blocked.test/popup' });

    expect(start).not.toHaveBeenCalled();
    expect((tool as any).captureData.has(2)).toBe(false);
  });

  it('still attaches a child tab allowed by the site policy', async () => {
    installChrome({ mode: 'blocklist', hosts: ['blocked.test'] });

    const start = await run({ url: 'https://allowed.test/popup' });

    expect(start).toHaveBeenCalledWith(2, expect.objectContaining({ includeStatic: false }));
  });

  it('keeps default mode (no site policy) auto-capture working', async () => {
    installChrome(undefined);

    const start = await run({ url: 'https://anything.test/popup' });

    expect(start).toHaveBeenCalledTimes(1);
  });

  it('does not block an about:blank child tab before it navigates', async () => {
    installChrome({ mode: 'blocklist', hosts: ['blocked.test'] });

    const start = await run({ url: 'about:blank' });

    expect(start).toHaveBeenCalledTimes(1);
  });

  it('checks pendingUrl when the committed url is still empty', async () => {
    installChrome({ mode: 'blocklist', hosts: ['blocked.test'] });

    const start = await run({ url: '', pendingUrl: 'https://blocked.test/popup' });

    expect(start).not.toHaveBeenCalled();
  });

  it('does not start a child capture when the opener stops during the 500ms wait', async () => {
    installChrome(undefined);

    const start = vi.spyOn(tool as any, 'startCaptureForTab').mockResolvedValue(undefined);
    (chrome.tabs.get as any).mockImplementation(async (id: number) => ({
      id,
      url: 'https://allowed.test/child',
      title: 'Child',
    }));
    (tool as any).captureData.set(1, {
      maxCaptureTime: 0,
      inactivityTimeout: 0,
      includeStatic: false,
      requestUrlPattern: undefined,
    });

    const promise = (tool as any).handleTabCreated({
      id: 2,
      openerTabId: 1,
      url: 'https://allowed.test/popup',
    });

    // The opener is stopped/removed while the child is waiting to settle.
    (tool as any).captureData.delete(1);

    await vi.advanceTimersByTimeAsync(500);
    await promise;

    // No orphan child capture may be started after the opener disappeared.
    expect(start).not.toHaveBeenCalled();
    expect((tool as any).captureData.has(2)).toBe(false);
  });
});
