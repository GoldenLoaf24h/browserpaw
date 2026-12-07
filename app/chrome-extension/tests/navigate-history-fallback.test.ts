import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { navigateTool } from '../entrypoints/background/tools/browser/common';
import { cdpSessionManager } from '../utils/cdp-session-manager';
import * as browserIdentity from '../utils/browser-identity';
import { tabGroupManager } from '../entrypoints/background/tools/browser/tab-group-manager';

describe('NavigateTool history back/forward fallback', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function stubBaseChrome(overrides: Record<string, any> = {}) {
    const tabState = {
      id: 201,
      windowId: 12,
      url: 'http://127.0.0.1:4000/second',
      title: 'Second',
      active: false,
      status: 'complete',
    };
    const tabs = {
      get: vi.fn(async () => ({ ...tabState })),
      query: vi.fn(async () => [{ ...tabState }]),
      goBack: vi.fn(async () => {
        throw new Error('Cannot find a next page in history.');
      }),
      goForward: vi.fn(async () => {
        throw new Error('Cannot find a next page in history.');
      }),
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      ...overrides.tabs,
    };
    const chromeMock: Record<string, any> = {
      runtime: { id: 'test-ext-id' },
      tabs,
      windows: { get: vi.fn(async () => ({ id: 12, focused: false })) },
      storage: {
        local: { get: vi.fn(async () => ({})) },
        session: { get: vi.fn(async () => ({})), set: vi.fn(async () => ({})) },
      },
      debugger: {
        attach: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        sendCommand: vi.fn(async () => ({})),
        ...overrides.debugger,
      },
      ...overrides.extra,
    };
    if (overrides.noDebugger) {
      delete chromeMock.debugger;
    }
    vi.stubGlobal('chrome', chromeMock);
    return { tabState, tabs, chromeMock };
  }

  it('falls back to CDP Page.navigateToHistoryEntry when tabs.goBack hits Chromium history intervention', async () => {
    const { tabState } = stubBaseChrome();
    const attachSpy = vi.spyOn(cdpSessionManager, 'attach').mockResolvedValue(undefined);
    const detachSpy = vi.spyOn(cdpSessionManager, 'detach').mockResolvedValue(undefined);
    const sendSpy = vi
      .spyOn(cdpSessionManager, 'sendCommand')
      .mockImplementation(async (_tabId, method, params: any) => {
        if (method === 'Page.getNavigationHistory') {
          return {
            currentIndex: 1,
            entries: [
              { id: 10, url: 'http://127.0.0.1:4000/fixture' },
              { id: 11, url: 'http://127.0.0.1:4000/second' },
            ],
          };
        }
        if (method === 'Page.navigateToHistoryEntry') {
          expect(params).toEqual({ entryId: 10 });
          tabState.url = 'http://127.0.0.1:4000/fixture';
          tabState.title = 'Fixture';
          return {};
        }
        throw new Error(`Unexpected CDP method: ${method}`);
      });

    const res = await navigateTool.execute({ url: 'back', tabId: 201 });

    expect(res.isError).toBe(false);
    const payload = JSON.parse((res.content[0] as any).text);
    expect(payload).toMatchObject({
      success: true,
      action: 'back',
      tabId: 201,
      url: 'http://127.0.0.1:4000/fixture',
    });
    expect(attachSpy).toHaveBeenCalledWith(201, 'navigate-history');
    expect(detachSpy).toHaveBeenCalledWith(201, 'navigate-history');
    expect(sendSpy).toHaveBeenCalledWith(201, 'Page.navigateToHistoryEntry', { entryId: 10 });
  });

  it('falls back to CDP Page.navigateToHistoryEntry for forward history entries', async () => {
    const { tabState } = stubBaseChrome();
    tabState.url = 'http://127.0.0.1:4000/fixture';
    vi.spyOn(cdpSessionManager, 'attach').mockResolvedValue(undefined);
    vi.spyOn(cdpSessionManager, 'detach').mockResolvedValue(undefined);
    const sendSpy = vi
      .spyOn(cdpSessionManager, 'sendCommand')
      .mockImplementation(async (_tabId, method, params: any) => {
        if (method === 'Page.getNavigationHistory') {
          return {
            currentIndex: 0,
            entries: [
              { id: 10, url: 'http://127.0.0.1:4000/fixture' },
              { id: 11, url: 'http://127.0.0.1:4000/second' },
            ],
          };
        }
        if (method === 'Page.navigateToHistoryEntry') {
          expect(params).toEqual({ entryId: 11 });
          tabState.url = 'http://127.0.0.1:4000/second';
          return {};
        }
        throw new Error(`Unexpected CDP method: ${method}`);
      });

    const res = await navigateTool.execute({ url: 'forward', tabId: 201 });

    expect(res.isError).toBe(false);
    expect(JSON.parse((res.content[0] as any).text)).toMatchObject({
      success: true,
      action: 'forward',
      url: 'http://127.0.0.1:4000/second',
    });
    expect(sendSpy).toHaveBeenCalledWith(201, 'Page.navigateToHistoryEntry', { entryId: 11 });
  });

  it('uses CDP single-step history navigation first so tabs.goForward cannot skip intermediate entries', async () => {
    const { tabState, tabs } = stubBaseChrome({
      tabs: {
        goForward: vi.fn(async () => {
          tabState.url = 'http://127.0.0.1:4000/third';
        }),
      },
    });
    tabState.url = 'http://127.0.0.1:4000/first';
    vi.spyOn(cdpSessionManager, 'attach').mockResolvedValue(undefined);
    vi.spyOn(cdpSessionManager, 'detach').mockResolvedValue(undefined);
    const sendSpy = vi
      .spyOn(cdpSessionManager, 'sendCommand')
      .mockImplementation(async (_tabId, method, params: any) => {
        if (method === 'Page.getNavigationHistory') {
          return {
            currentIndex: 0,
            entries: [
              { id: 10, url: 'http://127.0.0.1:4000/first' },
              { id: 11, url: 'http://127.0.0.1:4000/second' },
              { id: 12, url: 'http://127.0.0.1:4000/third' },
            ],
          };
        }
        if (method === 'Page.navigateToHistoryEntry') {
          expect(params).toEqual({ entryId: 11 });
          tabState.url = 'http://127.0.0.1:4000/second';
          return {};
        }
        throw new Error(`Unexpected CDP method: ${method}`);
      });

    const res = await navigateTool.execute({ url: 'forward', tabId: 201 });

    expect(res.isError).toBe(false);
    expect(tabs.goForward).not.toHaveBeenCalled();
    expect(sendSpy).toHaveBeenCalledWith(201, 'Page.navigateToHistoryEntry', { entryId: 11 });
    expect(JSON.parse((res.content[0] as any).text)).toMatchObject({
      success: true,
      action: 'forward',
      url: 'http://127.0.0.1:4000/second',
    });
  });

  it('returns clear beginning/end diagnostic for real Chrome boundary errors', async () => {
    stubBaseChrome();
    vi.spyOn(cdpSessionManager, 'attach').mockResolvedValue(undefined);
    vi.spyOn(cdpSessionManager, 'detach').mockResolvedValue(undefined);
    vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({
      currentIndex: 0,
      entries: [{ id: 10, url: 'http://127.0.0.1:4000/fixture' }],
    });

    const backRes = await navigateTool.execute({ url: 'back', tabId: 201 });
    expect(backRes.isError).toBe(true);
    expect((backRes.content[0] as any).text).toContain(
      'Cannot navigate back: tab is already at the beginning of browsing history',
    );

    const fwdRes = await navigateTool.execute({ url: 'forward', tabId: 201 });
    expect(fwdRes.isError).toBe(true);
    expect((fwdRes.content[0] as any).text).toContain(
      'Cannot navigate forward: tab is already at the end of browsing history',
    );
  });

  it.each([
    ['chrome-extension://ext-id/popup.html', 'popup.html'],
    ['http://169.254.169.254/latest/meta-data/', 'metadata'],
    ['chrome://settings', 'privileged internal scheme'],
  ])(
    'blocks restricted history destination %s during CDP fallback',
    async (blockedUrl, expected) => {
      stubBaseChrome();
      vi.spyOn(cdpSessionManager, 'attach').mockResolvedValue(undefined);
      vi.spyOn(cdpSessionManager, 'detach').mockResolvedValue(undefined);
      const sendSpy = vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({
        currentIndex: 1,
        entries: [
          { id: 10, url: blockedUrl },
          { id: 11, url: 'http://127.0.0.1:4000/second' },
        ],
      });

      const res = await navigateTool.execute({ url: 'back', tabId: 201 });

      expect(res.isError).toBe(true);
      expect((res.content[0] as any).text.toLowerCase()).toContain(expected.toLowerCase());
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).toHaveBeenCalledWith(201, 'Page.getNavigationHistory', {});
    },
  );

  it('enforces task document identity before CDP history fallback navigation', async () => {
    const getFrame = vi
      .fn()
      .mockResolvedValueOnce({ documentId: 'doc-changed', url: 'http://127.0.0.1:4000/other' });
    stubBaseChrome({ extra: { webNavigation: { getFrame } } });
    vi.spyOn(browserIdentity, 'getBrowserInstanceId').mockResolvedValue('browser-1');
    vi.spyOn(tabGroupManager, 'ensureStorageLoaded').mockResolvedValue(undefined);
    vi.spyOn(tabGroupManager, 'isAgentTab').mockReturnValue(true);
    vi.spyOn(cdpSessionManager, 'attach').mockResolvedValue(undefined);
    vi.spyOn(cdpSessionManager, 'detach').mockResolvedValue(undefined);
    const sendSpy = vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({
      currentIndex: 1,
      entries: [
        { id: 10, url: 'http://127.0.0.1:4000/fixture' },
        { id: 11, url: 'http://127.0.0.1:4000/second' },
      ],
    });

    const res = await navigateTool.execute(
      { url: 'back', tabId: 201 },
      {
        taskNavigationTarget: {
          tabId: 201,
          documentId: 'doc-second',
          browserInstanceId: 'browser-1',
          agentManaged: true,
        },
      },
    );

    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toContain('document identity changed');
    expect(sendSpy).not.toHaveBeenCalledWith(201, 'Page.navigateToHistoryEntry', expect.anything());
  });

  it('falls back to in-page history.go when CDP attach fails and reports ambiguous cross-origin honestly', async () => {
    const executeScript = vi
      .fn()
      .mockResolvedValueOnce([{ result: { canMove: true, length: 2 } }])
      .mockResolvedValueOnce([{ result: undefined }]);
    stubBaseChrome({ extra: { scripting: { executeScript } } });
    vi.spyOn(cdpSessionManager, 'attach').mockRejectedValue(
      new Error('Another debugger is already attached to the tab'),
    );

    const okRes = await navigateTool.execute({ url: 'back', tabId: 201 });
    expect(okRes.isError).toBe(false);
    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({ target: { tabId: 201 }, args: ['back'] }),
    );
    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({ target: { tabId: 201 }, args: [-1] }),
    );

    executeScript.mockReset();
    executeScript.mockResolvedValueOnce([{ result: { canMove: false, length: 2 } }]);
    const ambiguousRes = await navigateTool.execute({ url: 'back', tabId: 201 });
    expect(ambiguousRes.isError).toBe(true);
    expect((ambiguousRes.content[0] as any).text).toContain('CDP fallback unavailable');
    expect((ambiguousRes.content[0] as any).text).not.toContain('already at the beginning');

    executeScript.mockReset();
    executeScript.mockResolvedValueOnce([{ result: { canMove: false, length: 1 } }]);
    const boundaryRes = await navigateTool.execute({ url: 'back', tabId: 201 });
    expect(boundaryRes.isError).toBe(true);
    expect((boundaryRes.content[0] as any).text).toContain(
      'already at the beginning of browsing history',
    );
  });

  it('blocks history navigation with unified dialog receipt when a JS dialog is pending', async () => {
    const { tabs } = stubBaseChrome();
    vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue({
      type: 'alert',
      message: 'Confirm first',
      defaultPrompt: '',
    });

    const res = await navigateTool.execute({ url: 'back', tabId: 201 });

    expect(res.isError).toBe(false);
    expect(tabs.goBack).not.toHaveBeenCalled();
    const payload = JSON.parse((res.content[0] as any).text);
    expect(payload).toMatchObject({
      success: false,
      retry: false,
      requiresDialogAction: true,
      interaction: {
        execution: {
          status: 'not_dispatched',
          reason: 'dialog_opened',
        },
      },
    });
  });
});
