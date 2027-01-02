import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CdpExecuteTool } from '../entrypoints/background/tools/browser/cdp-execute';
import { cdpSessionManager } from '@/utils/cdp-session-manager';

const allowExample = {
  agentSitePolicy: { mode: 'allowlist' as const, hosts: ['example.com'] },
};

describe('Wave 4 lifecycle: chrome_cdp_execute site-policy enforcement', () => {
  let tool: CdpExecuteTool;

  beforeEach(() => {
    tool = new CdpExecuteTool();
    (globalThis as any).chrome = {
      runtime: { id: 'test-extension-id' },
      storage: {
        local: { get: vi.fn().mockResolvedValue({}), set: vi.fn().mockResolvedValue(undefined) },
        session: { get: vi.fn().mockResolvedValue({}), set: vi.fn().mockResolvedValue(undefined) },
      },
      tabs: {
        get: vi.fn(async (id: number) => ({ id, windowId: 1, url: 'https://example.com/' })),
        query: vi.fn(async () => [{ id: 1, active: true, windowId: 1 }]),
      },
      debugger: {
        getTargets: vi.fn(async () => [{ targetId: 'target-page-1', type: 'page', tabId: 1 }]),
        sendCommand: vi.fn(async () => ({})),
        attach: vi.fn(async () => undefined),
        detach: vi.fn(async () => undefined),
      },
    };
  });

  it('keeps the historical unrestricted default when no policy is active', async () => {
    const res = await tool.execute({ method: 'Target.getTargets' });
    expect(res.isError).toBe(false);
  });

  it.each([
    ['Browser.getVersion', {}],
    ['Target.createTarget', { url: 'https://evil.example.net/' }],
    ['Network.getAllCookies', {}],
    ['Network.getCookies', {}],
    ['Storage.getCookies', {}],
    ['SystemInfo.getInfo', {}],
    ['Fetch.enable', {}],
  ])('blocks browser-wide command %s while a site policy is active', async (method, params) => {
    const res = await tool.execute({ method, params } as any, allowExample);
    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toMatch(/blocked|restriction/i);
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it('blocks cross-target and unverifiable execution-context commands under policy', async () => {
    const crossTarget = await tool.execute(
      {
        target: { targetId: 'target-page-1' },
        method: 'Runtime.evaluate',
        params: { expression: '1' },
      } as any,
      allowExample,
    );
    expect(crossTarget.isError).toBe(true);

    const unverifiedContext = await tool.execute(
      { tabId: 1, method: 'Runtime.evaluate', params: { expression: '1', contextId: 5 } } as any,
      allowExample,
    );
    expect(unverifiedContext.isError).toBe(true);

    const historyEntry = await tool.execute(
      { tabId: 1, method: 'Page.navigateToHistoryEntry', params: { entryId: 1 } } as any,
      allowExample,
    );
    expect(historyEntry.isError).toBe(true);
  });

  it.each([
    ['Page.goBack'],
    ['Page.goForward'],
    ['Page.addScriptToEvaluateOnNewDocument'],
    ['Page.setDocumentContent'],
    ['Page.createIsolatedWorld'],
    ['Runtime.callFunctionOn'],
    ['Runtime.evaluate'],
    ['Runtime.runScript'],
    ['Runtime.compileScript'],
  ])('blocks policy-bypass command %s while a site policy is active', async (method) => {
    const res = await tool.execute({ tabId: 1, method, params: {} } as any, allowExample);
    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toMatch(/blocked|restriction/i);
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['non-array urls', { requestId: 'request-1', urls: 'https://example.com/' }],
    ['non-string url item', { requestId: 'request-1', urls: ['https://example.com/', 42] }],
    ['disallowed url item', { requestId: 'request-1', urls: ['https://evil.example.net/'] }],
  ])('rejects %s under a site policy', async (_label, params) => {
    const res = await tool.execute(
      { tabId: 1, method: 'Network.getResponseBody', params } as any,
      allowExample,
    );
    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toMatch(/urls|destination|cannot be verified/i);
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it('rejects a disallowed urls entry under a task domain policy', async () => {
    const guard = {
      taskExecutionGuard: {
        tabId: 1,
        documentId: 'doc-1',
        browserInstanceId: 'browser-1',
        domainPolicy: { allowDomains: ['good.example'], denyDomains: [] },
      },
    };
    const res = await tool.execute(
      {
        tabId: 1,
        method: 'Network.getResponseBody',
        params: { requestId: 'request-1', urls: ['https://evil.example.net/'] },
      } as any,
      guard as any,
    );
    expect(res.isError).toBe(true);
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it('allows policy-approved urls entries for a non-blocked CDP method', async () => {
    vi.spyOn(cdpSessionManager, 'attach').mockResolvedValueOnce();
    const send = vi
      .spyOn(cdpSessionManager, 'sendCommand')
      .mockResolvedValueOnce({ body: 'ok', base64Encoded: false });
    vi.spyOn(cdpSessionManager, 'detach').mockResolvedValueOnce(undefined);

    const params = { requestId: 'request-1', urls: ['https://example.com/page'] };
    const res = await tool.execute(
      { tabId: 1, method: 'Network.getResponseBody', params } as any,
      allowExample,
    );

    expect(res.isError).toBe(false);
    expect(send).toHaveBeenCalledWith(1, 'Network.getResponseBody', params, 10000);
  });

  it('fails closed when stored agent policy cannot be read', async () => {
    vi.mocked(chrome.storage.local.get).mockRejectedValueOnce(
      new Error('policy storage unavailable'),
    );

    const res = await tool.execute({
      tabId: 1,
      method: 'Page.navigate',
      params: { url: 'https://example.com/next' },
    });

    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toMatch(/resolve BrowserPaw agent policy/i);
    expect((res.content[0] as any).text).toContain('policy storage unavailable');
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it('treats Runtime.addBinding as context-sensitive under policy', async () => {
    const res = await tool.execute(
      {
        tabId: 1,
        method: 'Runtime.addBinding',
        params: { name: 'browserpaw', executionContextId: 5 },
      } as any,
      allowExample,
    );
    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toMatch(/unverified execution context/i);
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it('filters Target.getTargets to policy-allowed http(s) targets', async () => {
    (chrome.debugger.getTargets as any).mockResolvedValueOnce([
      { targetId: 'ok', type: 'page', url: 'https://example.com/page' },
      { targetId: 'denied', type: 'page', url: 'https://evil.example.net/' },
      { targetId: 'worker', type: 'service_worker', url: 'chrome-extension://abc/worker.js' },
      { targetId: 'nourl', type: 'page' },
    ]);

    const res = await tool.execute({ method: 'Target.getTargets' } as any, allowExample);
    expect(res.isError).toBe(false);
    const parsed = JSON.parse((res.content[0] as any).text);
    expect(parsed.result.targetInfos.map((entry: any) => entry.targetId)).toEqual(['ok']);
  });

  it('returns every target for Target.getTargets when no policy is active', async () => {
    (chrome.debugger.getTargets as any).mockResolvedValueOnce([
      { targetId: 'a', type: 'page', url: 'https://example.com/page' },
      { targetId: 'b', type: 'page', url: 'https://other.test/' },
    ]);

    const res = await tool.execute({ method: 'Target.getTargets' } as any);
    expect(res.isError).toBe(false);
    const parsed = JSON.parse((res.content[0] as any).text);
    expect(parsed.result.targetInfos).toHaveLength(2);
  });

  it('blocks a navigation whose destination is outside the site policy', async () => {
    const res = await tool.execute(
      { tabId: 1, method: 'Page.navigate', params: { url: 'https://evil.example.net/' } } as any,
      allowExample,
    );
    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toMatch(/cannot be verified/i);
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it('blocks a destination outside an active task domain policy', async () => {
    const guard = {
      taskExecutionGuard: {
        tabId: 1,
        documentId: 'doc-1',
        browserInstanceId: 'browser-1',
        domainPolicy: { allowDomains: ['good.example'], denyDomains: [] },
      },
    };
    const res = await tool.execute(
      { tabId: 1, method: 'Page.navigate', params: { url: 'https://evil.example.net/' } } as any,
      guard as any,
    );
    expect(res.isError).toBe(true);
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it('still dispatches an in-policy tab-scoped command', async () => {
    vi.spyOn(cdpSessionManager, 'attach').mockResolvedValueOnce();
    const send = vi
      .spyOn(cdpSessionManager, 'sendCommand')
      .mockResolvedValueOnce({ frameId: 'root' });
    vi.spyOn(cdpSessionManager, 'detach').mockResolvedValueOnce(undefined as any);

    const res = await tool.execute(
      { tabId: 1, method: 'Page.navigate', params: { url: 'https://example.com/next' } } as any,
      allowExample,
    );
    expect(res.isError).toBe(false);
    expect(send).toHaveBeenCalledWith(
      1,
      'Page.navigate',
      { url: 'https://example.com/next' },
      10000,
    );
  });
});
