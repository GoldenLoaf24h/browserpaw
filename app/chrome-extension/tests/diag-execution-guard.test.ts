import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOL_NAMES } from 'chrome-mcp-shared';

/**
 * Regression for heuristic rule 11: a task-scoped call must verify the browser
 * instance and main-frame document at the extension execution point.
 */
describe('task execution document guard', () => {
  const guard = {
    tabId: 12,
    documentId: 'doc-a',
    browserInstanceId: 'browser-a',
  };

  const chromeStub = () => globalThis.chrome as any;

  beforeEach(() => {
    vi.resetModules();
    const chrome = chromeStub();
    chrome.storage.session.get = vi.fn(async (key: unknown) => {
      if (key === 'agentControlEnabled') return { agentControlEnabled: true };
      if (key === 'browserpaw_browser_instance_id') {
        return { browserpaw_browser_instance_id: 'browser-a' };
      }
      return {};
    });
    chrome.storage.session.set = vi.fn(async () => undefined);
    chrome.webNavigation.getFrame = vi.fn(async () => ({ documentId: 'doc-a' }));
    chrome.tabs.get = vi.fn(async (tabId: number) => ({ id: tabId }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('rejects before execution when the main-frame document changed', async () => {
    chromeStub().webNavigation.getFrame = vi.fn(async () => ({ documentId: 'doc-b' }));
    const { handleCallTool } = await import('../entrypoints/background/tools');

    const result = await handleCallTool(
      { name: TOOL_NAMES.BROWSER.JAVASCRIPT, args: { code: 'return 1;' } },
      { taskExecutionGuard: guard },
    );

    expect(result.isError).toBe(true);
    const text = result.content[0].type === 'text' ? result.content[0].text : '';
    expect(JSON.parse(text)).toMatchObject({
      success: false,
      code: 'document_changed',
      tabId: guard.tabId,
    });
    expect(text).toMatch(/document changed/i);
  });

  it('rejects before execution when the browser instance changed', async () => {
    chromeStub().storage.session.get = vi.fn(async (key: unknown) => {
      if (key === 'agentControlEnabled') return { agentControlEnabled: true };
      if (key === 'browserpaw_browser_instance_id') {
        return { browserpaw_browser_instance_id: 'browser-b' };
      }
      return {};
    });
    const { handleCallTool } = await import('../entrypoints/background/tools');

    const result = await handleCallTool(
      { name: TOOL_NAMES.BROWSER.JAVASCRIPT, args: { code: 'return 1;' } },
      { taskExecutionGuard: guard },
    );

    const text = result.content[0].type === 'text' ? result.content[0].text : '';
    expect(result.isError).toBe(true);
    expect(JSON.parse(text)).toMatchObject({ code: 'document_changed' });
    expect(text).toMatch(/browser instance changed/i);
  });

  it('fails closed when the guarded tab no longer exists', async () => {
    chromeStub().webNavigation.getFrame = vi.fn(async () => {
      throw new Error('No tab with id: 12');
    });
    const { assertTaskExecutionGuard } = await import('../entrypoints/background/tools');

    await expect(assertTaskExecutionGuard(guard)).rejects.toThrow(/no longer exists/i);
  });

  it('leaves navigation to taskNavigationTarget validation', async () => {
    const { handleCallTool } = await import('../entrypoints/background/tools');
    const { navigateTool } = await import('../entrypoints/background/tools/browser/common');
    const execute = vi.spyOn(navigateTool, 'execute').mockResolvedValue({
      content: [{ type: 'text', text: 'navigated' }],
      isError: false,
    });

    const result = await handleCallTool(
      { name: TOOL_NAMES.BROWSER.NAVIGATE, args: { url: 'https://example.com' } },
      { taskExecutionGuard: { ...guard, documentId: 'different-document' } },
    );

    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(false);
  });
});
