import { createErrorResponse, type ToolCallContext, type ToolResult } from '@/common/tool-handler';
import { raceInjection } from '../base-browser';
import {
  AgentSitePolicyError,
  agentSitePolicyResult,
  assertAgentSiteUrl,
  type AgentSitePolicy,
} from '@/common/agent-policy';

type BrowserDataApiName = 'history' | 'bookmarks' | 'downloads' | 'cookies';

const BROWSER_DATA_PERMISSIONS = {
  history: 'history',
  bookmarks: 'bookmarks',
  downloads: 'downloads',
  cookies: 'cookies',
} as const satisfies Record<BrowserDataApiName, chrome.runtime.ManifestPermissions>;

function browserDataPermissionError(
  apiName: BrowserDataApiName,
  reason: 'api_missing' | 'permission_denied',
): ToolResult {
  const permission = BROWSER_DATA_PERMISSIONS[apiName];
  const detail =
    reason === 'api_missing'
      ? `The required chrome.${apiName} API is unavailable.`
      : `Chrome has not granted the "${permission}" permission required by chrome_${apiName}.`;
  const data = {
    success: false,
    code: 'browser_permission_missing',
    api: `chrome.${apiName}`,
    permission,
    error: `${detail} Enable it in the BrowserPaw extension settings and reload the extension.`,
  };
  return {
    ...createErrorResponse(data.error),
    structuredContent: data,
  };
}

async function ensureBrowserDataApi(apiName: BrowserDataApiName): Promise<ToolResult | null> {
  if (typeof chrome === 'undefined') {
    return browserDataPermissionError(apiName, 'api_missing');
  }
  let api: unknown;
  switch (apiName) {
    case 'history':
      api = chrome.history;
      break;
    case 'bookmarks':
      api = chrome.bookmarks;
      break;
    case 'downloads':
      api = chrome.downloads;
      break;
    case 'cookies':
      api = chrome.cookies;
      break;
  }
  if (!api) return browserDataPermissionError(apiName, 'api_missing');

  const permissionsApi = chrome.permissions;
  if (permissionsApi && typeof permissionsApi.contains === 'function') {
    try {
      const granted = await permissionsApi.contains({
        permissions: [BROWSER_DATA_PERMISSIONS[apiName]],
      });
      if (granted === false) {
        return browserDataPermissionError(apiName, 'permission_denied');
      }
    } catch {
      return null;
    }
  }
  return null;
}

function result(data: Record<string, unknown>): ToolResult {
  return { content: [], structuredContent: data, isError: false };
}

function policyAllowsUrl(
  policy: AgentSitePolicy | undefined,
  url: string | null | undefined,
): boolean {
  if (!policy) return true;
  try {
    assertAgentSiteUrl(policy, url ?? undefined);
    return true;
  } catch {
    return false;
  }
}

function policyBlocked(error = new AgentSitePolicyError()): ToolResult {
  return agentSitePolicyResult(error);
}

function policyAllowsDownload(
  policy: AgentSitePolicy | undefined,
  item: chrome.downloads.DownloadItem,
): boolean {
  if (!policy) return true;
  const urls = [item.url, item.finalUrl, item.referrer].filter(
    (url): url is string => typeof url === 'string' && url.length > 0,
  );
  return urls.length > 0 && urls.every((url) => policyAllowsUrl(policy, url));
}

async function removeEach(ids: string[], remove: (id: string) => Promise<void>) {
  const removed: string[] = [];
  for (const id of ids) {
    try {
      await remove(id);
      removed.push(id);
    } catch (error) {
      return {
        ...result({ success: false, removed, failedId: id, error: String(error) }),
        isError: true,
      };
    }
  }
  return result({ removed });
}

export const historyTool = {
  name: 'chrome_history',
  async execute(
    args: {
      action: string;
      since?: number;
      until?: number;
      limit?: number;
      query?: string;
      url?: string;
      urls?: string[];
    },
    context?: ToolCallContext,
  ): Promise<ToolResult> {
    const accessError = await ensureBrowserDataApi('history');
    if (accessError) return accessError;
    const { action, since, until, limit = 50 } = args;
    const sitePolicy = context?.agentSitePolicy;
    if (action === 'rm') {
      if (args.urls?.length && !args.urls.every((url) => policyAllowsUrl(sitePolicy, url))) {
        return policyBlocked();
      }
      if (since !== undefined && until !== undefined && since < until) {
        if (sitePolicy) return policyBlocked();
        await chrome.history.deleteRange({ startTime: since, endTime: until });
        return result({ since, until });
      }
      if (!args.urls?.length)
        return createErrorResponse('Select exact URLs or a bounded time range.');
      return removeEach(args.urls, (url) => chrome.history.deleteUrl({ url }));
    }
    const endTime = until ?? Date.now();
    const startTime =
      since ??
      (action === 'visits' ? 0 : Math.max(0, endTime - (action === 'top' ? 7 : 1) * 86400000));
    const visitsWithinRange = async (url: string) =>
      (await chrome.history.getVisits({ url })).filter(
        ({ visitTime }) =>
          visitTime !== undefined && visitTime >= startTime && visitTime <= endTime,
      );
    if (action === 'visits' && args.url) {
      if (!policyAllowsUrl(sitePolicy, args.url)) return policyBlocked();
      const visits = await visitsWithinRange(args.url);
      return result({
        url: args.url,
        visits: visits.sort((a, b) => (b.visitTime ?? 0) - (a.visitTime ?? 0)).slice(0, limit),
        startTime,
        endTime,
        truncated: visits.length > limit,
      });
    }
    if (action !== 'search' && action !== 'top')
      return createErrorResponse('Unknown history action.');
    const maxResults = action === 'top' ? 201 : limit + 1;
    const items = await chrome.history.search({
      text: args.query ?? '',
      startTime,
      endTime,
      maxResults,
    });
    const visibleItems = sitePolicy
      ? items.filter((item) => policyAllowsUrl(sitePolicy, item.url))
      : items;
    if (action === 'search')
      return result({
        items: visibleItems.slice(0, limit),
        startTime,
        endTime,
        truncated: items.length >= maxResults,
      });

    // Count visits inside the range. HistoryItem.visitCount is an all-time total.
    const selected = visibleItems.slice(0, 200);
    const domains = new Map<string, { domain: string; visits: number; lastVisit: number }>();
    for (let index = 0; index < selected.length; index += 10) {
      await Promise.all(
        selected.slice(index, index + 10).map(async ({ url }) => {
          if (!url) return;
          const domain = URL.parse(url)?.hostname;
          if (!domain) return;
          const visits = await visitsWithinRange(url);
          if (!visits.length) return;
          const row = domains.get(domain) ?? { domain, visits: 0, lastVisit: 0 };
          row.visits += visits.length;
          for (const entry of visits) row.lastVisit = Math.max(row.lastVisit, entry.visitTime ?? 0);
          domains.set(domain, row);
        }),
      );
    }
    const rows = [...domains.values()].sort(
      (a, b) => b.visits - a.visits || a.domain.localeCompare(b.domain),
    );
    return result({
      domains: rows.slice(0, limit),
      sampledUrls: selected.length,
      truncated: items.length >= maxResults || rows.length > limit,
      rankingScope: items.length >= maxResults ? 'sample' : 'complete',
      startTime,
      endTime,
    });
  },
};

type Bookmark = chrome.bookmarks.BookmarkTreeNode;

function filterBookmarkNodes(nodes: Bookmark[], policy: AgentSitePolicy | undefined): Bookmark[] {
  if (!policy) return nodes;
  return nodes.flatMap((node) => {
    if (node.url) return policyAllowsUrl(policy, node.url) ? [node] : [];
    if (node.children) return [{ ...node, children: filterBookmarkNodes(node.children, policy) }];
    return [node];
  });
}

function bookmarkTreeAllowed(nodes: Bookmark[], policy: AgentSitePolicy | undefined): boolean {
  if (!policy) return true;
  return nodes.every(
    (node) =>
      (!node.url || policyAllowsUrl(policy, node.url)) &&
      (!node.children || bookmarkTreeAllowed(node.children, policy)),
  );
}

/**
 * A bookmark mutation is blocked when its target is a disallowed bookmark, or
 * when it is a folder whose subtree contains a disallowed bookmark (so moving or
 * renaming a folder cannot launder a blocked URL out of policy scope).
 */
async function bookmarkMutationBlocked(
  policy: AgentSitePolicy,
  node: Bookmark | undefined,
): Promise<boolean> {
  if (!node) return false;
  if (node.url) return !policyAllowsUrl(policy, node.url);
  const subtree = await chrome.bookmarks.getSubTree(node.id);
  return !bookmarkTreeAllowed(subtree, policy);
}

async function childFolder(parentId: string, title: string) {
  const matches = (await chrome.bookmarks.getChildren(parentId)).filter(
    (node) => !node.url && node.title === title,
  );
  if (matches.length > 1) throw new Error('Bookmark folder path is ambiguous. Use its ID.');
  return matches[0];
}

async function folderId(folder: string) {
  if (!folder.startsWith('/')) {
    const [node] = await chrome.bookmarks.get(folder);
    if (!node || node.url) throw new Error('Expected a bookmark folder ID.');
    return node.id;
  }
  const [root] = await chrome.bookmarks.getTree();
  let id = root.id;
  for (const part of folder.split('/').filter(Boolean)) {
    const child = await childFolder(id, part);
    if (!child) throw new Error('Bookmark folder not found: ' + folder);
    id = child.id;
  }
  return id;
}

export function bookmarkDuplicates(nodes: Bookmark[]) {
  const groups: { folderId?: string; url: string; keep: string; remove: string[] }[] = [];
  function walk(children: Bookmark[]) {
    const byUrl = new Map<string, Bookmark[]>();
    for (const child of children) {
      if (child.children) walk(child.children);
      if (!child.url) continue;
      const matches = byUrl.get(child.url) ?? [];
      matches.push(child);
      byUrl.set(child.url, matches);
    }
    for (const [url, entries] of byUrl) {
      if (entries.length < 2) continue;
      const [keep, ...duplicates] = entries
        .slice()
        .sort((a, b) => (a.dateAdded ?? Infinity) - (b.dateAdded ?? Infinity));
      groups.push({
        folderId: keep.parentId,
        url,
        keep: keep.id,
        remove: duplicates.map((node) => node.id),
      });
    }
  }
  walk(nodes);
  return groups;
}

function bookmarkHtml(nodes: Bookmark[]): string {
  const escape = (value: string) =>
    value.replace(
      /[&<>"']/g,
      (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
    );
  const tree = (entries: Bookmark[]): string =>
    '<DL><p>\n' +
    entries
      .map((item) =>
        item.url
          ? '<DT><A HREF="' + escape(item.url) + '">' + escape(item.title) + '</A>\n'
          : '<DT><H3>' + escape(item.title) + '</H3>\n' + tree(item.children ?? []),
      )
      .join('') +
    '</DL><p>\n';
  return (
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n' +
    tree(nodes)
  );
}

export const bookmarksTool = {
  name: 'chrome_bookmarks',
  async execute(
    args: {
      action: string;
      folder?: string;
      id?: string;
      ids?: string[];
      url?: string;
      title?: string;
      path?: string;
      index?: number;
      limit?: number;
      query?: string;
      recursive?: boolean;
      apply?: boolean;
      format?: 'html' | 'json';
    },
    context?: ToolCallContext,
  ): Promise<ToolResult> {
    const accessError = await ensureBrowserDataApi('bookmarks');
    if (accessError) return accessError;
    const { action, id, title } = args;
    const api = chrome.bookmarks;
    const sitePolicy = context?.agentSitePolicy;
    const parentId = args.folder === undefined ? undefined : await folderId(args.folder);
    switch (action) {
      case 'search': {
        const items = await api.search(args.query ?? '');
        const visibleItems = sitePolicy
          ? items.filter((item) => !item.url || policyAllowsUrl(sitePolicy, item.url))
          : items;
        const limit = args.limit ?? 50;
        return result({
          items: visibleItems.slice(0, limit),
          truncated: visibleItems.length > limit,
        });
      }
      case 'add':
        if (!args.url) return createErrorResponse('Expected a bookmark URL.');
        if (!policyAllowsUrl(sitePolicy, args.url)) return policyBlocked();
        return result({ bookmark: await api.create({ parentId, title, url: args.url }) });
      case 'mkdir': {
        const parts = args.path?.split('/').filter(Boolean) ?? [];
        if (!parts.length) return createErrorResponse('Expected a nonempty folder path.');
        let parent = parentId;
        if (args.path?.startsWith('/')) {
          if (parent !== undefined || parts.length < 2)
            return createErrorResponse(
              'Absolute paths start at an existing Chrome folder. Omit --folder.',
            );
          parent = await folderId('/' + parts.shift());
        }
        const created: string[] = [];
        for (const name of parts) {
          try {
            const existing = parent === undefined ? undefined : await childFolder(parent, name);
            const node: Bookmark =
              existing ?? (await api.create({ parentId: parent, title: name }));
            if (!existing) created.push(node.id);
            parent = node.id;
          } catch (error) {
            return { ...result({ success: false, created, error: String(error) }), isError: true };
          }
        }
        return result({ id: parent, created });
      }
      case 'mv':
        if (!id || !parentId) return createErrorResponse('Select a bookmark and destination.');
        if (sitePolicy) {
          const [node] = await api.get(id);
          if (await bookmarkMutationBlocked(sitePolicy, node)) return policyBlocked();
        }
        return result({ bookmark: await api.move(id, { parentId, index: args.index }) });
      case 'rename':
        if (!id || title === undefined) return createErrorResponse('Select a bookmark and title.');
        if (sitePolicy) {
          const [node] = await api.get(id);
          if (await bookmarkMutationBlocked(sitePolicy, node)) return policyBlocked();
        }
        return result({ bookmark: await api.update(id, { title }) });
      case 'rm': {
        if (!args.ids?.length) return createErrorResponse('Select bookmark IDs.');
        const [first, ...rest] = args.ids;
        const nodes = await api.get([first, ...rest]);
        if (nodes.some((node) => !node.parentId || node.parentId === '0' || node.unmodifiable))
          return createErrorResponse('Chrome root and managed folders cannot be removed.');
        if (sitePolicy) {
          for (const node of nodes) {
            if (node.url && !policyAllowsUrl(sitePolicy, node.url)) return policyBlocked();
            if (!node.url && args.recursive) {
              const subtree = await api.getSubTree(node.id);
              if (!bookmarkTreeAllowed(subtree, sitePolicy)) return policyBlocked();
            }
          }
        }
        // Do not delete a child again after removing one of its ancestors.
        const selected = new Set(args.ids);
        const ids: string[] = [];
        for (const node of nodes) {
          let parent = node.parentId;
          while (args.recursive && parent && parent !== '0' && !selected.has(parent)) {
            const [ancestor] = await api.get(parent);
            parent = ancestor?.parentId;
          }
          if (!args.recursive || !parent || !selected.has(parent)) ids.push(node.id);
          if (!args.recursive && !node.url && (await api.getChildren(node.id)).length)
            return createErrorResponse('Nonempty folders require --recursive.');
        }
        return removeEach(ids, (target) =>
          args.recursive ? api.removeTree(target) : api.remove(target),
        );
      }
      case 'tree':
      case 'dedupe':
      case 'export': {
        const nodes = parentId === undefined ? await api.getTree() : await api.getSubTree(parentId);
        const visibleNodes = filterBookmarkNodes(nodes, sitePolicy);
        if (action === 'tree') return result({ nodes: visibleNodes });
        if (action === 'export') {
          const html = args.format === 'html';
          const body = html
            ? bookmarkHtml(
                visibleNodes[0]?.id === '0' ? (visibleNodes[0].children ?? []) : visibleNodes,
              )
            : JSON.stringify(visibleNodes, null, 2) + '\n';
          return {
            ...result({ format: html ? 'html' : 'json' }),
            content: [{ type: 'text', text: body }],
          };
        }
        const groups = bookmarkDuplicates(visibleNodes);
        if (!args.apply) return result({ groups });
        if (!parentId || parentId === '0')
          return createErrorResponse('Apply deduplication to a specific non-root folder.');
        return removeEach(
          groups.flatMap((group) => group.remove),
          (id) => api.remove(id),
        );
      }
      default:
        return createErrorResponse('Unknown bookmark action.');
    }
  },
};

export const downloadsTool = {
  name: 'chrome_downloads',
  async execute(
    args: {
      action: string;
      id?: number;
      file?: boolean;
      limit?: number;
      state?: 'in_progress' | 'interrupted' | 'complete';
    },
    context?: ToolCallContext,
  ): Promise<ToolResult> {
    const accessError = await ensureBrowserDataApi('downloads');
    if (accessError) return accessError;
    const api = chrome.downloads;
    const sitePolicy = context?.agentSitePolicy;
    if (args.action === 'list') {
      const limit = args.limit ?? 50;
      const items = await api.search({
        state: args.state,
        orderBy: ['-startTime'],
        limit: limit + 1,
      });
      const visibleItems = sitePolicy
        ? items.filter((item) => policyAllowsDownload(sitePolicy, item))
        : items;
      return result({
        items: visibleItems.slice(0, limit),
        truncated: items.length > limit,
      });
    }
    if (typeof args.id !== 'number') return createErrorResponse('Select a download ID.');
    const id = args.id;
    const [item] = await api.search({ id });
    if (!item) return createErrorResponse('Download not found.');
    if (!policyAllowsDownload(sitePolicy, item)) return policyBlocked();
    if (args.action === 'reveal') {
      if (item.state !== 'complete' || !item.exists)
        return createErrorResponse('The downloaded file is unavailable.');
      api.show(id);
      return result({ id, revealRequested: true });
    }
    if (args.action !== 'rm') return createErrorResponse('Unknown downloads action.');
    if (args.file) await api.removeFile(id);
    try {
      const erased = await api.erase({ id });
      return result({ id, erased, fileRemoved: !!args.file });
    } catch (error) {
      return {
        ...result({ success: false, id, fileRemoved: !!args.file, error: String(error) }),
        isError: true,
      };
    }
  },
};

function cookieSummary({ value: _value, ...metadata }: chrome.cookies.Cookie) {
  return metadata;
}

function cookieDomainUrl(domain: string | undefined): string | undefined {
  if (!domain) return undefined;
  const host = domain.replace(/^\./, '').trim();
  if (!host) return undefined;
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  try {
    return new URL(`https://${bracketed}/`).href;
  } catch {
    return undefined;
  }
}

export const cookiesTool = {
  name: 'chrome_cookies',
  async execute(
    args: {
      action: string;
      url?: string;
      domain?: string;
      name?: string;
      value?: string;
      values?: boolean;
      limit?: number;
      path?: string;
      secure?: boolean;
      httpOnly?: boolean;
      sameSite?: chrome.cookies.SameSiteStatus;
      expirationDate?: number;
    },
    context?: ToolCallContext,
  ): Promise<ToolResult> {
    const accessError = await ensureBrowserDataApi('cookies');
    if (accessError) return accessError;
    const { action, url, domain, name, value, path, secure, httpOnly, sameSite, expirationDate } =
      args;
    const sitePolicy = context?.agentSitePolicy;
    if (action === 'list') {
      if (sitePolicy) {
        const verifiedUrl = url ?? cookieDomainUrl(domain);
        if (!verifiedUrl || !policyAllowsUrl(sitePolicy, verifiedUrl)) return policyBlocked();
      }
      const items = await chrome.cookies.getAll({ url, domain });
      const visibleItems = sitePolicy
        ? items.filter((cookie) => {
            const cookieUrl = cookieDomainUrl(cookie.domain);
            return cookieUrl ? policyAllowsUrl(sitePolicy, cookieUrl) : false;
          })
        : items;
      const limit = args.limit ?? 50;
      return result({
        items: visibleItems
          .slice(0, limit)
          .map((cookie) => (args.values ? cookie : cookieSummary(cookie))),
        truncated: visibleItems.length > limit,
      });
    }
    if (!url || !name) return createErrorResponse('Select a URL and cookie name.');
    if (!policyAllowsUrl(sitePolicy, url)) return policyBlocked();
    if (action === 'rm') {
      if (sitePolicy) {
        // Deleting via a permitted sub-domain URL can reach a parent-domain
        // cookie, so verify each matched cookie's own domain before removal.
        const matches = await chrome.cookies.getAll({ url, name });
        const blocked = matches.some((cookie) => {
          const cookieUrl = cookieDomainUrl(cookie.domain);
          return !cookieUrl || !policyAllowsUrl(sitePolicy, cookieUrl);
        });
        if (blocked) return policyBlocked();
      }
      return result({ removed: await chrome.cookies.remove({ url, name }) });
    }
    if (action !== 'set' || value === undefined)
      return createErrorResponse('Expected a cookie value.');
    const item = await chrome.cookies.set({
      url,
      name,
      value,
      path,
      secure,
      httpOnly,
      sameSite,
      expirationDate,
    });
    return item
      ? result({ cookie: cookieSummary(item) })
      : createErrorResponse('Chrome did not set the cookie.');
  },
};

export const storageTool = {
  name: 'chrome_storage',
  async execute(
    args: {
      action: string;
      area: 'local' | 'session';
      tabId?: number;
      key?: string;
      value?: string;
    },
    context?: ToolCallContext,
  ): Promise<ToolResult> {
    const { tabId, action, area, key, value } = args;
    const sitePolicy = context?.agentSitePolicy;
    if (typeof tabId !== 'number') return createErrorResponse('Select a page for storage.');
    const document = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    if (!policyAllowsUrl(sitePolicy, document?.url)) return policyBlocked();
    const origin = document?.url && URL.parse(document.url)?.origin;
    if (!document?.documentId || !origin || origin === 'null')
      return createErrorResponse('Storage requires a verifiable page origin.');
    const [execution] = await raceInjection(
      chrome.scripting.executeScript({
        target: { tabId, documentIds: [document.documentId] },
        func: (expected, area, action, key, value) => {
          if (location.origin !== expected) return null;
          try {
            const store = area === 'session' ? sessionStorage : localStorage;
            if (action === 'get')
              return key === null
                ? { keys: Object.keys(store) }
                : { key, value: store.getItem(key) };
            if (action === 'clear') store.clear();
            else if (action === 'rm' && key !== null) store.removeItem(key);
            else if (action === 'set' && key !== null && value !== null) store.setItem(key, value);
            else return null;
            return key === null ? { changed: true } : { changed: true, key };
          } catch (error) {
            return { error: String(error) };
          }
        },
        args: [origin, area, action, key ?? null, value ?? null],
      }),
      2500,
    ).catch(() => []);
    if (sitePolicy) {
      const after = await chrome.webNavigation
        .getFrame({ tabId, frameId: 0 })
        .catch(() => undefined);
      if (!policyAllowsUrl(sitePolicy, after?.url)) return policyBlocked();
    }
    if (execution?.result === null)
      return createErrorResponse('The selected document changed before the storage action.');
    if (!execution?.result)
      return {
        ...result({
          success: false,
          status: action === 'get' ? 'failed' : 'unknown',
          requestDispatched: true,
          retry: false,
          error: 'Chrome returned no storage receipt.',
        }),
        isError: true,
      };
    if ('error' in execution.result) return createErrorResponse(execution.result.error!);
    return result({ origin, area, ...execution.result });
  },
};
