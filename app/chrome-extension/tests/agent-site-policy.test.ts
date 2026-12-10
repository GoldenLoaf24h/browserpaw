import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { handleCallTool } from '../entrypoints/background/tools';
import {
  batchActionsTool,
  fillIndexTool,
  pageTool,
  readDOMTool,
  windowTool,
} from '../entrypoints/background/tools/browser';
import { normalizeAgentSitePolicy } from '../common/agent-policy';

const tools = TOOL_NAMES.BROWSER;
const allowedUrl = 'https://sub.allowed.test/';
const deniedUrl = 'https://denied.test/';
const receipt = { isError: false, content: [{ type: 'text' as const, text: 'result' }] };

describe('BrowserPaw site policy', () => {
  beforeEach(() => {
    vi.spyOn(chrome.storage.local, 'get').mockResolvedValue({
      agentSitePolicy: { mode: 'allowlist', hosts: ['allowed.test'] },
    });
    vi.spyOn(chrome.storage.session, 'get').mockResolvedValue({});
    vi.spyOn(chrome.tabs, 'get').mockResolvedValue({ id: 42, url: allowedUrl } as chrome.tabs.Tab);
    vi.stubGlobal('chrome', {
      ...chrome,
      webNavigation: {
        ...chrome.webNavigation,
        getAllFrames: vi.fn(async () => [{ frameId: 0, url: allowedUrl }]),
        getFrame: vi.fn(async ({ frameId }) => ({ frameId, url: allowedUrl })),
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('normalizes host rules and rejects schemes, ports and paths', () => {
    expect(
      normalizeAgentSitePolicy({
        mode: 'blocklist',
        hosts: [' ALLOWED.TEST. ', 'allowed.test'],
      }),
    ).toEqual({ mode: 'blocklist', hosts: ['allowed.test'] });
    for (const host of ['https://test.example', 'test.example:443', 'test.example/a']) {
      expect(() => normalizeAgentSitePolicy({ mode: 'blocklist', hosts: [host] })).toThrow();
    }
  });

  it('keeps persistent pause effective when the session switch is enabled', async () => {
    vi.mocked(chrome.storage.local.get).mockResolvedValue({ agentPausePersistent: true });
    vi.mocked(chrome.storage.session.get).mockResolvedValue({ agentControlEnabled: true });
    const execute = vi.spyOn(readDOMTool, 'execute').mockResolvedValue(receipt);
    const result = await handleCallTool({ name: tools.READ_DOM, args: { tabId: 42 } });
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('persistently paused') }],
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('blocks a denied navigation before creating a tab', async () => {
    const create = vi.spyOn(chrome.tabs, 'create');
    const result = await handleCallTool({ name: tools.NAVIGATE, args: { url: deniedUrl } });
    expect(result.structuredContent).toMatchObject({
      code: 'site_policy_blocked',
      requestDispatched: false,
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('fails closed for denied or unavailable frames in a wide observation', async () => {
    const execute = vi.spyOn(readDOMTool, 'execute').mockResolvedValue(receipt);
    const frames = vi.mocked(chrome.webNavigation.getAllFrames);
    frames.mockResolvedValueOnce([
      { frameId: 0, url: allowedUrl },
      { frameId: 5, url: deniedUrl },
    ] as chrome.webNavigation.GetAllFrameResultDetails[]);
    frames.mockResolvedValueOnce(null);

    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await handleCallTool({
        name: tools.READ_DOM,
        args: { tabId: 42, frameId: 0 },
      });
      expect(result.structuredContent).toMatchObject({
        code: 'site_policy_blocked',
        requestDispatched: false,
      });
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it('permits a verified explicit frame while blocking implicit lookup and denied nested targets', async () => {
    vi.mocked(chrome.webNavigation.getAllFrames).mockResolvedValue([
      { frameId: 0, url: allowedUrl },
      { frameId: 5, url: deniedUrl },
    ] as chrome.webNavigation.GetAllFrameResultDetails[]);
    vi.mocked(chrome.webNavigation.getFrame).mockImplementation(
      async ({ frameId }) =>
        ({
          url: frameId === 5 ? deniedUrl : allowedUrl,
        }) as chrome.webNavigation.GetFrameResultDetails,
    );
    const fill = vi.spyOn(fillIndexTool, 'execute').mockResolvedValue(receipt);
    const batch = vi.spyOn(batchActionsTool, 'execute').mockResolvedValue(receipt);
    const args = { tabId: 42, index: 1, text: 'example' };

    expect(await handleCallTool({ name: tools.FILL_INDEX, args: { ...args, frameId: 0 } })).toBe(
      receipt,
    );
    expect(fill).toHaveBeenCalledTimes(1);
    expect(await handleCallTool({ name: tools.FILL_INDEX, args })).toMatchObject({
      structuredContent: { code: 'site_policy_blocked', requestDispatched: false },
    });
    expect(
      await handleCallTool({
        name: tools.BATCH_ACTIONS,
        args: { tabId: 42, actions: [{ type: 'fill_form', frameId: 0, fields: [{ frameId: 5 }] }] },
      }),
    ).toMatchObject({
      structuredContent: { code: 'site_policy_blocked', requestDispatched: false },
    });
    expect(batch).not.toHaveBeenCalled();
  });

  it('ignores non-active prerender and cached frames during all-frame site policy checks', async () => {
    const execute = vi.spyOn(readDOMTool, 'execute').mockResolvedValue(receipt);
    vi.mocked(chrome.webNavigation.getAllFrames).mockResolvedValue([
      { frameId: 0, documentLifecycle: 'active', url: allowedUrl },
      { frameId: 16, documentLifecycle: 'prerender', url: deniedUrl },
      { frameId: 17, documentLifecycle: 'cached', url: deniedUrl },
    ] as chrome.webNavigation.GetAllFrameResultDetails[]);

    expect(await handleCallTool({ name: tools.READ_DOM, args: { tabId: 42 } })).toBe(receipt);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('withholds a dispatched receipt if the tab redirects outside the policy', async () => {
    vi.mocked(chrome.tabs.get).mockResolvedValueOnce({
      id: 42,
      url: allowedUrl,
    } as chrome.tabs.Tab);
    vi.mocked(chrome.tabs.get).mockResolvedValueOnce({ id: 42, url: deniedUrl } as chrome.tabs.Tab);
    const execute = vi.spyOn(readDOMTool, 'execute').mockResolvedValue(receipt);
    const result = await handleCallTool({ name: tools.READ_DOM, args: { tabId: 42 } });
    expect(result.structuredContent).toMatchObject({
      code: 'site_policy_blocked',
      status: 'unknown',
      requestDispatched: true,
      retry: false,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.content).not.toEqual(receipt.content);
  });

  it('filters denied tabs out of text search but keeps tab inventory available', async () => {
    const tabs = [
      { id: 42, url: allowedUrl, title: 'fixture match' },
      { id: 43, url: deniedUrl, title: 'fixture match' },
    ] as chrome.tabs.Tab[];
    vi.spyOn(chrome.tabs, 'query').mockResolvedValue(tabs);
    const inject = vi.spyOn(chrome.scripting, 'executeScript').mockResolvedValue([]);
    const result = await pageTool.execute(
      { action: 'tabs_search', query: 'fixture' },
      { agentSitePolicy: { mode: 'allowlist', hosts: ['allowed.test'] } },
    );
    expect(result.structuredContent?.tabs).toMatchObject([{ tabId: 42 }]);
    expect(inject).toHaveBeenCalledTimes(1);
    expect(inject).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: 42 } }));
    vi.spyOn(windowTool, 'execute').mockResolvedValue(receipt);
    expect(await handleCallTool({ name: tools.GET_WINDOWS_AND_TABS, args: {} })).toBe(receipt);
  });
});
