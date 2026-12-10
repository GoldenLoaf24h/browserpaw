import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { tabFaviconManager } from '../entrypoints/background/tools/browser/tab-favicon';

/**
 * Wave 2 P1: a task-scoped call is bound to the guarded tab, and the task
 * domain policy covers every target subframe plus raw CDP execution contexts.
 */
describe('Wave 2 task guard tab binding', () => {
  const guard = {
    tabId: 12,
    documentId: 'doc-a',
    browserInstanceId: 'browser-a',
  };

  const chromeStub = () => globalThis.chrome as any;

  const parse = (result: any) => {
    const text = result.content?.[0]?.type === 'text' ? result.content[0].text : '';
    return JSON.parse(text);
  };

  beforeEach(() => {
    vi.resetModules();
    const chrome = chromeStub();
    chrome.storage.local.get = vi.fn().mockResolvedValue({});
    chrome.storage.session.get = vi.fn(async (key: unknown) => {
      if (key === 'agentControlEnabled') return { agentControlEnabled: true };
      if (key === 'browserpaw_browser_instance_id') {
        return { browserpaw_browser_instance_id: 'browser-a' };
      }
      return {};
    });
    chrome.storage.session.set = vi.fn(async () => undefined);
    chrome.webNavigation.getFrame = vi.fn(async ({ frameId }: { frameId: number }) =>
      frameId === 0
        ? { documentId: 'doc-a', url: 'https://example.com/' }
        : { documentId: `doc-${frameId}`, url: 'https://sub.example.com/' },
    );
    chrome.webNavigation.getAllFrames = vi.fn(async () => [
      { frameId: 0, url: 'https://example.com/' },
      { frameId: 2, url: 'https://sub.example.com/' },
    ]);
    chrome.tabs.get = vi.fn(async (tabId: number) => ({
      id: tabId,
      url: 'https://example.com/',
    }));
    chrome.tabs.query = vi.fn(async () => [{ id: 12, url: 'https://example.com/' }]);
  });

  afterEach(() => {
    tabFaviconManager.resetForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('rejects an explicit tabId outside the guarded tab', async () => {
    const { handleCallTool } = await import('../entrypoints/background/tools');
    const result = await handleCallTool(
      { name: TOOL_NAMES.BROWSER.READ_DOM, args: { tabId: 99 } },
      { taskExecutionGuard: guard },
    );

    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({
      success: false,
      code: 'tab_scope_violation',
      status: 'blocked',
      dispatched: false,
      requestedTabId: 99,
      tabId: 12,
    });
  });

  it('rejects a CDP target.tabId outside the guarded tab', async () => {
    const { handleCallTool } = await import('../entrypoints/background/tools');
    const result = await handleCallTool(
      {
        name: TOOL_NAMES.BROWSER.CDP_EXECUTE,
        args: { method: 'Runtime.evaluate', target: { tabId: 99 } },
      },
      { taskExecutionGuard: guard },
    );

    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({
      code: 'tab_scope_violation',
      requestedTabId: 99,
      tabId: 12,
    });
  });

  it('rejects a CDP target.targetId even without a domain policy', async () => {
    const { handleCallTool } = await import('../entrypoints/background/tools');
    const result = await handleCallTool(
      {
        name: TOOL_NAMES.BROWSER.CDP_EXECUTE,
        args: {
          method: 'Runtime.evaluate',
          target: { targetId: 'other-target' },
          params: { expression: '1' },
        },
      },
      { taskExecutionGuard: guard },
    );

    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({
      code: 'tab_scope_violation',
      tabId: 12,
      requestedTabId: 'other-target',
    });
  });

  it('rejects a CDP target.sessionId even without a domain policy', async () => {
    const { handleCallTool } = await import('../entrypoints/background/tools');
    const result = await handleCallTool(
      {
        name: TOOL_NAMES.BROWSER.CDP_EXECUTE,
        args: {
          method: 'Runtime.evaluate',
          target: { sessionId: 'other-session' },
          params: { expression: '1' },
        },
      },
      { taskExecutionGuard: guard },
    );

    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({
      code: 'tab_scope_violation',
      tabId: 12,
      requestedTabId: 'other-session',
    });
  });

  it('binds an omitted tabId to the guarded tab before execution', async () => {
    const { readDOMTool } = await import('../entrypoints/background/tools/browser/read-dom');
    const execute = vi.spyOn(readDOMTool, 'execute').mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });
    const { handleCallTool } = await import('../entrypoints/background/tools');

    const result = await handleCallTool(
      { name: TOOL_NAMES.BROWSER.READ_DOM, args: {} },
      { taskExecutionGuard: guard },
    );

    expect(result.isError).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0]).toMatchObject({ tabId: 12 });
  });

  it('leaves window and tab-group tools on their own explicit targets', async () => {
    const { switchTabTool } = await import('../entrypoints/background/tools/browser/common');
    const switchExecute = vi.spyOn(switchTabTool, 'execute').mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });
    const { windowTool } = await import('../entrypoints/background/tools/browser/window');
    const windowExecute = vi.spyOn(windowTool, 'execute').mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });
    const { handleCallTool } = await import('../entrypoints/background/tools');

    await handleCallTool(
      { name: TOOL_NAMES.BROWSER.SWITCH_TAB, args: { tabId: 99 } },
      { taskExecutionGuard: guard },
    );
    await handleCallTool(
      { name: TOOL_NAMES.BROWSER.GET_WINDOWS_AND_TABS, args: {} },
      { taskExecutionGuard: guard },
    );

    expect(switchExecute.mock.calls[0][0]).toMatchObject({ tabId: 99 });
    expect(windowExecute.mock.calls[0][0]).not.toHaveProperty('tabId');
  });
});

describe('Wave 2 task guard domain policy subframes', () => {
  const guard = {
    tabId: 12,
    documentId: 'doc-a',
    browserInstanceId: 'browser-a',
    domainPolicy: { allowDomains: ['example.com'], denyDomains: [] },
  };

  const chromeStub = () => globalThis.chrome as any;
  const parse = (result: any) => JSON.parse(result.content[0].text);

  beforeEach(() => {
    vi.resetModules();
    const chrome = chromeStub();
    chrome.storage.local.get = vi.fn().mockResolvedValue({});
    chrome.storage.session.get = vi.fn(async (key: unknown) => {
      if (key === 'agentControlEnabled') return { agentControlEnabled: true };
      if (key === 'browserpaw_browser_instance_id') {
        return { browserpaw_browser_instance_id: 'browser-a' };
      }
      return {};
    });
    chrome.storage.session.set = vi.fn(async () => undefined);
    chrome.webNavigation.getFrame = vi.fn(async ({ frameId }: { frameId: number }) =>
      frameId === 0
        ? { documentId: 'doc-a', url: 'https://example.com/' }
        : frameId === 7
          ? { documentId: 'doc-evil', url: 'https://evil.test/' }
          : { documentId: `doc-${frameId}`, url: 'https://sub.example.com/' },
    );
    chrome.webNavigation.getAllFrames = vi.fn(async () => [
      { frameId: 0, url: 'https://example.com/' },
      { frameId: 2, url: 'https://evil.test/' },
    ]);
    chrome.tabs.get = vi.fn(async (tabId: number) => ({
      id: tabId,
      url: 'https://example.com/',
    }));
    chrome.tabs.query = vi.fn(async () => [{ id: 12, url: 'https://example.com/' }]);
  });

  afterEach(() => {
    tabFaviconManager.resetForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('blocks a frameId target outside the task domain policy', async () => {
    const { handleCallTool } = await import('../entrypoints/background/tools');
    const result = await handleCallTool(
      { name: TOOL_NAMES.BROWSER.FILL_INDEX, args: { frameId: 7, fields: [] } },
      { taskExecutionGuard: guard },
    );

    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({
      code: 'domain_policy_blocked',
      status: 'blocked',
      dispatched: false,
    });
  });

  it('blocks a submitTarget subframe outside the task domain policy', async () => {
    const { handleCallTool } = await import('../entrypoints/background/tools');
    const result = await handleCallTool(
      {
        name: TOOL_NAMES.BROWSER.INTERACT_INDEX,
        args: { index: 1, action: 'click', submitTarget: { frameId: 7 } },
      },
      { taskExecutionGuard: guard },
    );

    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({ code: 'domain_policy_blocked' });
  });

  it('blocks a batch action subframe outside the task domain policy', async () => {
    const { handleCallTool } = await import('../entrypoints/background/tools');
    const result = await handleCallTool(
      {
        name: TOOL_NAMES.BROWSER.BATCH_ACTIONS,
        args: { actions: [{ action: 'click', index: 1, frameId: 7 }] },
      },
      { taskExecutionGuard: guard },
    );

    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({ code: 'domain_policy_blocked' });
  });

  it('checks every frame for wide-frame tools', async () => {
    const { handleCallTool } = await import('../entrypoints/background/tools');
    const result = await handleCallTool(
      { name: TOOL_NAMES.BROWSER.READ_DOM, args: {} },
      { taskExecutionGuard: guard },
    );

    expect(chromeStub().webNavigation.getAllFrames).toHaveBeenCalledWith({ tabId: 12 });
    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({ code: 'domain_policy_blocked' });
  });

  it('allows inherited/opaque subframes for an all-frames domain check', async () => {
    const chrome = chromeStub();
    chrome.webNavigation.getAllFrames = vi.fn(async () => [
      { frameId: 0, url: 'https://example.com/' },
      { frameId: 2, url: 'about:blank' },
      { frameId: 3, url: 'data:text/html,<p>inline</p>' },
      { frameId: 4, url: 'blob:https://example.com/abcd-1234' },
      { frameId: 5, url: '' },
      { frameId: 6, url: 'about:srcdoc' },
    ]);
    const { readDOMTool } = await import('../entrypoints/background/tools/browser/read-dom');
    const execute = vi.spyOn(readDOMTool, 'execute').mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });
    const { handleCallTool } = await import('../entrypoints/background/tools');

    const result = await handleCallTool(
      { name: TOOL_NAMES.BROWSER.READ_DOM, args: {} },
      { taskExecutionGuard: guard },
    );

    expect(result.isError).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('blocks contextId when the task domain policy is active', async () => {
    const { handleCallTool } = await import('../entrypoints/background/tools');
    const result = await handleCallTool(
      { name: TOOL_NAMES.BROWSER.JAVASCRIPT, args: { code: 'return 1;', contextId: 5 } },
      { taskExecutionGuard: guard },
    );

    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({
      code: 'domain_policy_blocked',
      dispatched: false,
    });
    expect(parse(result).reason).toMatch(/execution context/i);
  });

  it('lets an allowed subframe through', async () => {
    const { fillIndexTool } = await import('../entrypoints/background/tools/browser/fill-index');
    const execute = vi.spyOn(fillIndexTool, 'execute').mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });
    const { handleCallTool } = await import('../entrypoints/background/tools');

    const result = await handleCallTool(
      { name: TOOL_NAMES.BROWSER.FILL_INDEX, args: { frameId: 2, fields: [] } },
      { taskExecutionGuard: guard },
    );

    expect(result.isError).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0]).toMatchObject({ tabId: 12, frameId: 2 });
  });

  it('ignores non-active prerender and BFCache frames while still blocking active out-of-policy subframes', async () => {
    const { readDOMTool } = await import('../entrypoints/background/tools/browser/read-dom');
    const execute = vi.spyOn(readDOMTool, 'execute').mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    });
    chromeStub().webNavigation.getAllFrames = vi.fn(async () => [
      { frameId: 0, documentLifecycle: 'active', url: 'https://example.com/' },
      {
        frameId: 16,
        documentLifecycle: 'prerender',
        url: 'https://www.google.com/search/warmup.html',
      },
      { frameId: 17, documentLifecycle: 'cached', url: 'https://blocked.example.org/' },
    ]);
    const { handleCallTool } = await import('../entrypoints/background/tools');

    const allowed = await handleCallTool(
      { name: TOOL_NAMES.BROWSER.READ_DOM, args: {} },
      { taskExecutionGuard: guard },
    );
    expect(allowed.isError).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);

    chromeStub().webNavigation.getAllFrames = vi.fn(async () => [
      { frameId: 0, documentLifecycle: 'active', url: 'https://example.com/' },
      { frameId: 18, documentLifecycle: 'active', url: 'https://blocked.example.org/' },
    ]);
    const blocked = await handleCallTool(
      { name: TOOL_NAMES.BROWSER.READ_DOM, args: {} },
      { taskExecutionGuard: guard },
    );
    expect(blocked.isError).toBe(true);
    expect(parse(blocked)).toMatchObject({
      code: 'domain_policy_blocked',
      dispatched: false,
    });
  });
});

describe('Wave 2 javascript contextId policy guard', () => {
  it('rejects contextId for a task domain policy at the tool boundary', async () => {
    const { javascriptTool } = await import('../entrypoints/background/tools/browser/javascript');
    const result = await javascriptTool.execute(
      { code: 'return 1;', contextId: 5 },
      {
        taskExecutionGuard: {
          tabId: 12,
          documentId: 'doc-a',
          browserInstanceId: 'browser-a',
          domainPolicy: { allowDomains: ['example.com'], denyDomains: [] },
        },
      },
    );

    expect(result.isError).toBe(true);
    const text = result.content[0].type === 'text' ? result.content[0].text : '';
    expect(text).toMatch(/execution context cannot be verified/i);
  });
});
