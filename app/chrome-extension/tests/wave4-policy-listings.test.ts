import { afterEach, describe, expect, it, vi } from 'vitest';
import { windowTool } from '../entrypoints/background/tools/browser/window';
import {
  bookmarksTool,
  cookiesTool,
  downloadsTool,
  historyTool,
  storageTool,
} from '../entrypoints/background/tools/browser/browser-data';
import { tabGroupListTool } from '../entrypoints/background/tools/browser/tab-group';
import { closeTabsTool } from '../entrypoints/background/tools/browser/common';
import { handleDownloadTool } from '../entrypoints/background/tools/browser/download';
import { tabGroupManager } from '../entrypoints/background/tools/browser/tab-group-manager';
import { downloadsWatchdog } from '../entrypoints/background/watchdogs/downloads-watchdog';
import * as browserIdentity from '../utils/browser-identity';

const allowlist = { mode: 'allowlist' as const, hosts: ['allowed.test'] };
const allowedUrl = 'https://sub.allowed.test/page';
const deniedUrl = 'https://denied.test/secret';

function textPayload(result: { content: Array<{ type: string; text?: string }> }) {
  const text = result.content.find((block) => block.type === 'text')?.text || '{}';
  return JSON.parse(text);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('wave4 site-policy listings', () => {
  it('filters disallowed tabs from get_windows_and_tabs', async () => {
    vi.stubGlobal('chrome', {
      windows: {
        getAll: vi.fn().mockResolvedValue([
          {
            id: 1,
            focused: true,
            state: 'normal',
            tabs: [
              {
                id: 10,
                url: allowedUrl,
                title: 'Allowed page',
                active: true,
                groupId: 42,
                pinned: true,
              },
              { id: 11, url: deniedUrl, title: 'Denied page', active: false },
              { id: 12, url: '', title: 'Blank', active: false },
            ],
          },
        ]),
      },
      webNavigation: {
        getFrame: vi.fn().mockResolvedValue({ documentId: 'doc-10' }),
      },
    });
    vi.spyOn(tabGroupManager, 'ensureStorageLoaded').mockResolvedValue(undefined);
    vi.spyOn(tabGroupManager, 'isAgentTab').mockReturnValue(false);
    vi.spyOn(downloadsWatchdog, 'ensureReady').mockResolvedValue(undefined);
    vi.spyOn(downloadsWatchdog, 'sourceTrackingAvailable', 'get').mockReturnValue(false);
    vi.spyOn(browserIdentity, 'getBrowserInstanceId').mockResolvedValue('browser-1');

    const payload = textPayload(await windowTool.execute({}, { agentSitePolicy: allowlist }));
    expect(payload.tabCount).toBe(1);
    expect(payload.windows[0].tabs).toHaveLength(1);
    expect(payload.windows[0].tabs[0]).toMatchObject({
      tabId: 10,
      url: allowedUrl,
      groupId: 42,
      pinned: true,
    });
    expect(payload.windows[0].tabs[0]).not.toHaveProperty('navigationError');
    expect(JSON.stringify(payload)).not.toContain('denied.test');
    expect(JSON.stringify(payload)).not.toContain('Denied page');
  });

  it('filters history search and top domains, and blocks direct denied URL visits', async () => {
    const getVisits = vi.fn().mockResolvedValue([{ visitTime: 5 }]);
    const deleteRange = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('chrome', {
      history: {
        search: vi.fn().mockResolvedValue([
          { url: allowedUrl, title: 'Allowed', visitCount: 3 },
          { url: deniedUrl, title: 'Denied', visitCount: 9 },
        ]),
        getVisits,
        deleteRange,
      },
    });

    const search = await historyTool.execute({ action: 'search' }, { agentSitePolicy: allowlist });
    expect(search.structuredContent?.items).toEqual([
      expect.objectContaining({ url: allowedUrl, title: 'Allowed' }),
    ]);

    const top = await historyTool.execute(
      { action: 'top', since: 0, until: 20 },
      { agentSitePolicy: allowlist },
    );
    expect(top.structuredContent?.domains).toEqual([
      { domain: 'sub.allowed.test', visits: 1, lastVisit: 5 },
    ]);
    expect(getVisits).toHaveBeenCalledWith({ url: allowedUrl });

    const denied = await historyTool.execute(
      { action: 'visits', url: deniedUrl },
      { agentSitePolicy: allowlist },
    );
    expect(denied.structuredContent).toMatchObject({ code: 'site_policy_blocked' });

    const deniedRange = await historyTool.execute(
      { action: 'rm', since: 0, until: 20 },
      { agentSitePolicy: allowlist },
    );
    expect(deniedRange.structuredContent).toMatchObject({ code: 'site_policy_blocked' });
    expect(deleteRange).not.toHaveBeenCalled();
  });

  it('filters bookmark search/tree and blocks adding a denied bookmark', async () => {
    const allowedBookmark = {
      id: '1',
      title: 'Allowed',
      url: allowedUrl,
      parentId: '2',
    };
    const deniedBookmark = {
      id: '2',
      title: 'Denied',
      url: deniedUrl,
      parentId: '2',
    };
    const folder = { id: '3', title: 'Folder', parentId: '2' };
    const create = vi.fn().mockResolvedValue({ id: '4' });
    vi.stubGlobal('chrome', {
      bookmarks: {
        search: vi.fn().mockResolvedValue([allowedBookmark, deniedBookmark, folder]),
        getTree: vi.fn().mockResolvedValue([
          {
            id: '0',
            title: 'root',
            children: [allowedBookmark, deniedBookmark, folder],
          },
        ]),
        create,
      },
    });

    const search = await bookmarksTool.execute(
      { action: 'search', query: 'e' },
      { agentSitePolicy: allowlist },
    );
    expect(search.structuredContent?.items).toEqual([allowedBookmark, folder]);

    const tree = await bookmarksTool.execute({ action: 'tree' }, { agentSitePolicy: allowlist });
    expect(tree.structuredContent?.nodes).toEqual([
      {
        id: '0',
        title: 'root',
        children: [allowedBookmark, folder],
      },
    ]);

    const add = await bookmarksTool.execute(
      { action: 'add', url: deniedUrl, title: 'Denied' },
      { agentSitePolicy: allowlist },
    );
    expect(add.structuredContent).toMatchObject({ code: 'site_policy_blocked' });
    expect(create).not.toHaveBeenCalled();
  });

  it('blocks cross-site cookie enumeration and filters cookie domains', async () => {
    const getAll = vi.fn().mockResolvedValue([
      { name: 'allowed', domain: 'allowed.test', value: 'a' },
      { name: 'denied', domain: 'denied.test', value: 'd' },
    ]);
    vi.stubGlobal('chrome', { cookies: { getAll } });

    const blocked = await cookiesTool.execute({ action: 'list' }, { agentSitePolicy: allowlist });
    expect(blocked.structuredContent).toMatchObject({ code: 'site_policy_blocked' });
    expect(getAll).not.toHaveBeenCalled();

    const filtered = await cookiesTool.execute(
      { action: 'list', url: allowedUrl },
      { agentSitePolicy: allowlist },
    );
    expect(filtered.structuredContent?.items).toEqual([
      { name: 'allowed', domain: 'allowed.test' },
    ]);
  });

  it('filters download listings and blocks revealing a denied download', async () => {
    const show = vi.fn();
    const items = [
      {
        id: 1,
        url: 'https://sub.allowed.test/file.pdf',
        finalUrl: 'https://sub.allowed.test/file.pdf',
        referrer: allowedUrl,
        state: 'complete',
        exists: true,
      },
      {
        id: 2,
        url: deniedUrl,
        finalUrl: deniedUrl,
        referrer: allowedUrl,
        state: 'complete',
        exists: true,
      },
      { id: 3, state: 'complete', exists: true },
    ];
    vi.stubGlobal('chrome', {
      downloads: {
        search: vi
          .fn()
          .mockImplementation(async (query: any) =>
            query?.id === undefined ? items : items.filter((item) => item.id === query.id),
          ),
        show,
      },
    });

    const list = await downloadsTool.execute({ action: 'list' }, { agentSitePolicy: allowlist });
    expect((list.structuredContent?.items as any[]).map((item) => item.id)).toEqual([1]);

    const reveal = await downloadsTool.execute(
      { action: 'reveal', id: 2 },
      { agentSitePolicy: allowlist },
    );
    expect(reveal.structuredContent).toMatchObject({ code: 'site_policy_blocked' });
    expect(show).not.toHaveBeenCalled();
  });

  it('blocks handle_download by downloadId when the item URL is denied', async () => {
    const search = vi.fn().mockResolvedValue([
      {
        id: 7,
        url: deniedUrl,
        finalUrl: deniedUrl,
        referrer: allowedUrl,
        state: 'complete',
        exists: true,
      },
    ]);
    vi.stubGlobal('chrome', { downloads: { search } });

    const result = await handleDownloadTool.execute(
      { downloadId: 7 },
      { agentSitePolicy: allowlist },
    );
    expect(result.structuredContent).toMatchObject({ code: 'site_policy_blocked' });
    expect(search).toHaveBeenCalledWith({ id: 7 });
  });

  it('filters tabs inside listed groups and omits fully denied groups', async () => {
    const allowedTab = { id: 21, index: 0, title: 'Allowed', url: allowedUrl, active: true };
    const deniedTab = { id: 22, index: 1, title: 'Denied', url: deniedUrl, active: false };
    vi.stubGlobal('chrome', {
      tabGroups: {
        query: vi.fn().mockResolvedValue([
          { id: 1, title: 'Mixed' },
          { id: 2, title: 'Denied only' },
        ]),
      },
      tabs: {
        query: vi
          .fn()
          .mockImplementation(async ({ groupId }: { groupId: number }) =>
            groupId === 1 ? [allowedTab, deniedTab] : [deniedTab],
          ),
      },
    });

    const payload = textPayload(await tabGroupListTool.execute({}, { agentSitePolicy: allowlist }));
    expect(payload.count).toBe(1);
    expect(payload.groups[0]).toMatchObject({
      id: 1,
      tabIds: [21],
      tabs: [expect.objectContaining({ id: 21, url: allowedUrl })],
    });
    expect(JSON.stringify(payload)).not.toContain('denied.test');
  });

  it('allows verified expectedTabs cleanup even when the tab URL is now blocked', async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('chrome', {
      tabs: {
        get: vi.fn().mockResolvedValue({ id: 304, url: deniedUrl }),
        remove,
      },
      webNavigation: {
        getFrame: vi.fn().mockResolvedValue({ documentId: 'doc-304' }),
      },
    });
    vi.spyOn(tabGroupManager, 'ensureStorageLoaded').mockResolvedValue(undefined);
    vi.spyOn(tabGroupManager, 'isAgentTab').mockReturnValue(true);
    vi.spyOn(browserIdentity, 'getBrowserInstanceId').mockResolvedValue('browser-1');

    const result = await closeTabsTool.execute(
      {
        tabIds: [304],
        expectedTabs: [{ tabId: 304, documentId: 'doc-304', browserInstanceId: 'browser-1' }],
      },
      { agentSitePolicy: { mode: 'blocklist', hosts: ['denied.test'] } },
    );
    expect(result.isError).toBe(false);
    expect(remove).toHaveBeenCalledWith([304]);
  });
});

describe('wave4 site-policy policy-hardening regressions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('bookmark search reports truncation from the policy-visible items', async () => {
    const allowed = [
      { id: '1', title: 'A', url: allowedUrl, parentId: '0' },
      { id: '2', title: 'B', url: 'https://allowed.test/two', parentId: '0' },
    ];
    const denied = { id: '3', title: 'D', url: deniedUrl, parentId: '0' };
    vi.stubGlobal('chrome', {
      bookmarks: { search: vi.fn().mockResolvedValue([...allowed, denied]) },
    });

    const res = await bookmarksTool.execute(
      { action: 'search', query: '', limit: 2 },
      { agentSitePolicy: allowlist },
    );
    // Two visible items with a limit of two is not truncated, even though the
    // raw (unfiltered) result was three items long.
    expect(res.structuredContent?.truncated).toBe(false);
    expect((res.structuredContent?.items as any[]).map((item) => item.id)).toEqual(['1', '2']);
  });

  it('blocks moving or renaming a folder that contains a disallowed bookmark', async () => {
    const folder = { id: 'folder-1', title: 'Mixed folder', parentId: '0' };
    const deniedChild = { id: 'child-1', title: 'Denied', url: deniedUrl, parentId: 'folder-1' };
    const move = vi.fn().mockResolvedValue({});
    const update = vi.fn().mockResolvedValue({});
    vi.stubGlobal('chrome', {
      bookmarks: {
        get: vi.fn().mockResolvedValue([folder]),
        getSubTree: vi.fn().mockResolvedValue([{ ...folder, children: [deniedChild] }]),
        move,
        update,
      },
    });

    const renamed = await bookmarksTool.execute(
      { action: 'rename', id: 'folder-1', title: 'Renamed' },
      { agentSitePolicy: allowlist },
    );
    expect(renamed.structuredContent).toMatchObject({ code: 'site_policy_blocked' });
    expect(update).not.toHaveBeenCalled();

    const moved = await bookmarksTool.execute(
      { action: 'mv', id: 'folder-1', folder: '0' },
      { agentSitePolicy: allowlist },
    );
    expect(moved.structuredContent).toMatchObject({ code: 'site_policy_blocked' });
    expect(move).not.toHaveBeenCalled();
  });

  it('history top marks truncation when more domains exist than the limit', async () => {
    const search = vi.fn().mockResolvedValue([
      { url: 'https://a.allowed.test/1', title: 'A' },
      { url: 'https://b.allowed.test/2', title: 'B' },
      { url: 'https://c.allowed.test/3', title: 'C' },
    ]);
    const getVisits = vi.fn().mockResolvedValue([{ visitTime: 5 }]);
    vi.stubGlobal('chrome', { history: { search, getVisits } });

    const res = await historyTool.execute(
      { action: 'top', since: 0, until: 20, limit: 1 },
      { agentSitePolicy: allowlist },
    );
    expect((res.structuredContent?.domains as any[]).length).toBe(1);
    expect(res.structuredContent?.truncated).toBe(true);
  });

  it('blocks cookie rm when a matched cookie belongs to a disallowed domain', async () => {
    const getAll = vi
      .fn()
      .mockResolvedValue([{ name: 'session', domain: 'denied.test', value: 'secret' }]);
    const remove = vi.fn();
    vi.stubGlobal('chrome', { cookies: { getAll, remove } });

    const res = await cookiesTool.execute(
      { action: 'rm', url: allowedUrl, name: 'session' },
      { agentSitePolicy: allowlist },
    );
    expect(res.structuredContent).toMatchObject({ code: 'site_policy_blocked' });
    expect(getAll).toHaveBeenCalledWith({ url: allowedUrl, name: 'session' });
    expect(remove).not.toHaveBeenCalled();
  });

  it('storage blocks a document outside the site policy before injection', async () => {
    const executeScript = vi.fn();
    vi.stubGlobal('chrome', {
      webNavigation: {
        getFrame: vi.fn().mockResolvedValue({ url: deniedUrl, documentId: 'doc-denied' }),
      },
      scripting: { executeScript },
    });

    const res = await storageTool.execute(
      { action: 'get', area: 'local', key: 'k', tabId: 5 },
      { agentSitePolicy: allowlist },
    );
    expect(res.structuredContent).toMatchObject({ code: 'site_policy_blocked' });
    expect(executeScript).not.toHaveBeenCalled();
  });

  it('storage re-checks the document after injection', async () => {
    const getFrame = vi
      .fn()
      .mockResolvedValueOnce({ url: allowedUrl, documentId: 'doc-allowed' })
      .mockResolvedValueOnce({ url: deniedUrl, documentId: 'doc-navigated' });
    const executeScript = vi.fn().mockResolvedValue([{ result: { changed: true, key: 'k' } }]);
    vi.stubGlobal('chrome', {
      webNavigation: { getFrame },
      scripting: { executeScript },
    });

    const res = await storageTool.execute(
      { action: 'set', area: 'local', key: 'k', value: 'v', tabId: 5 },
      { agentSitePolicy: allowlist },
    );
    expect(res.structuredContent).toMatchObject({ code: 'site_policy_blocked' });
    expect(executeScript).toHaveBeenCalledTimes(1);
  });

  it('scrubs query tokens from tab-group listing tab URLs', async () => {
    const tabWithToken = {
      id: 21,
      index: 0,
      title: 'Token page',
      url: 'https://allowed.test/page?token=super-secret',
      active: true,
    };
    vi.stubGlobal('chrome', {
      tabGroups: { query: vi.fn().mockResolvedValue([{ id: 1, title: 'G' }]) },
      tabs: { query: vi.fn().mockResolvedValue([tabWithToken]) },
    });

    const payload = textPayload(await tabGroupListTool.execute({}, {}));
    expect(payload.groups[0].tabs[0].url).toBe('https://allowed.test/page?token=REDACTED');
    expect(JSON.stringify(payload)).not.toContain('super-secret');
  });

  it('uses direct tab/window lookups without chrome.windows.getAll for tabIds-only narrow queries', async () => {
    const getAll = vi.fn().mockResolvedValue([]);
    const tabGet = vi.fn().mockResolvedValue({
      id: 42,
      windowId: 7,
      url: 'https://allowed.test/dashboard',
      title: 'Dashboard',
      active: true,
      status: 'complete',
    });
    const windowGet = vi.fn().mockResolvedValue({
      id: 7,
      focused: true,
      state: 'normal',
      left: 0,
      top: 0,
      width: 1280,
      height: 800,
    });
    const getFrame = vi.fn().mockResolvedValue({ documentId: 'doc-42', errorOccurred: true });
    vi.stubGlobal('chrome', {
      windows: { getAll, get: windowGet },
      tabs: { get: tabGet },
      webNavigation: { getFrame },
    });
    vi.spyOn(tabGroupManager, 'ensureStorageLoaded').mockResolvedValue(undefined);
    vi.spyOn(tabGroupManager, 'isAgentTab').mockReturnValue(false);
    vi.spyOn(downloadsWatchdog, 'ensureReady').mockResolvedValue(undefined);
    vi.spyOn(downloadsWatchdog, 'sourceTrackingAvailable', 'get').mockReturnValue(false);
    vi.spyOn(browserIdentity, 'getBrowserInstanceId').mockResolvedValue('browser-1');

    const payload = textPayload(
      await windowTool.execute({ tabIds: [42] }, { agentSitePolicy: allowlist }),
    );
    expect(getAll).not.toHaveBeenCalled();
    expect(tabGet).toHaveBeenCalledWith(42);
    expect(windowGet).toHaveBeenCalledWith(7);
    expect(getFrame).toHaveBeenCalledWith({ tabId: 42, frameId: 0 });
    expect(payload.tabCount).toBe(1);
    expect(payload.windows[0].tabs[0]).toMatchObject({
      tabId: 42,
      documentId: 'doc-42',
      navigationError: true,
      url: 'https://allowed.test/dashboard',
    });
  });
});
