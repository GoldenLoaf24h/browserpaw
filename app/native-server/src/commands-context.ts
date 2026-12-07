import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';
import { isRecord, tryParseCallResult } from './browser-task-results';
import type { CommandContext } from './command-context';
import { argumentCount, CommandError, integer } from './command-utils';
import { redactDiagnosticText } from './diagnostic-redaction';
import { computeInsights, readRecentEvents } from './event-log';
import {
  browserPawHome,
  domainMatchesHost,
  loadLearnedWorkflows,
  matchLearnedWorkflows,
} from './learned-recipes';
import {
  MAX_SITE_MEMORY_ENTRIES,
  clearSiteMemory,
  listSiteMemory,
  normalizeSiteHost,
  type SiteMemoryEntry,
  type SiteMemoryVerdict,
} from './site-memory';

const DEFAULT_CONTEXT_LIMIT = 10;
const MAX_CONTEXT_LIMIT = 50;
const DEFAULT_MEMORY_LIMIT = 50;
const MAX_TITLE_CHARS = 160;
const MAX_MATCHING_RECIPES = 5;
const MAX_RECIPE_SUGGESTIONS = 3;
const RECIPE_SUGGESTION_MIN_DOMAIN_COUNT = 5;

export type TabIntent =
  | 'browser'
  | 'local'
  | 'code'
  | 'docs'
  | 'search'
  | 'social'
  | 'media'
  | 'mail'
  | 'work'
  | 'shopping'
  | 'web';

export type RelatedTabRelation =
  'same_group' | 'opener' | 'opened_from' | 'same_domain' | 'same_window';

interface NormalizedTab {
  tabId: number;
  windowId: number;
  windowFocused: boolean;
  title: string;
  url: string;
  domain?: string;
  active: boolean;
  status: string;
  discarded: boolean;
  isAgentManaged: boolean;
  openerTabId?: number;
  groupId?: number;
  pinned?: boolean;
}

const RELATION_PRIORITY: Record<RelatedTabRelation, number> = {
  same_group: 0,
  opener: 1,
  opened_from: 2,
  same_domain: 3,
  same_window: 4,
};

function jsonResult(payload: Record<string, unknown>, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError,
  };
}

function parseBareDomainOption(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new CommandError('--domain must be a bare public hostname (for example, example.com).');
  }
  const trimmed = value.trim();
  if (!trimmed || /:\/\/|[/?#@\s]/.test(trimmed)) {
    throw new CommandError('--domain must be a bare public hostname (for example, example.com).');
  }
  const normalized = normalizeSiteHost(trimmed);
  if (!normalized) {
    throw new CommandError('--domain must be a bare public hostname (for example, example.com).');
  }
  return normalized;
}

function parseVerdictOption(value: unknown): SiteMemoryVerdict | undefined {
  if (value === undefined) return undefined;
  if (value === 'browser_required' || value === 'http_ok') return value;
  throw new CommandError('--verdict must be browser_required or http_ok.');
}

function sanitizeTabUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      parsed.username = '';
      parsed.password = '';
      return redactDiagnosticText(parsed.href);
    }
  } catch {
    // Non-standard or partial URL; still redact sensitive tokens below.
  }
  return redactDiagnosticText(trimmed);
}

function sanitizeTabTitle(rawTitle: string): string {
  return redactDiagnosticText(rawTitle).replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS);
}

function extractDisplayDomain(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    const host = parsed.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.+$/, '');
    return host || undefined;
  } catch {
    return undefined;
  }
}

function matchesAnyHost(host: string, candidates: readonly string[]): boolean {
  return candidates.some((candidate) => host === candidate || host.endsWith(`.${candidate}`));
}

export function classifyTabIntent(url: string, title = ''): TabIntent {
  const lowerUrl = url.trim().toLowerCase();
  if (
    !lowerUrl ||
    lowerUrl.startsWith('chrome://') ||
    lowerUrl.startsWith('edge://') ||
    lowerUrl.startsWith('about:') ||
    lowerUrl.startsWith('chrome-extension://')
  ) {
    return 'browser';
  }
  if (lowerUrl.startsWith('file://')) return 'local';

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'web';
  }
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  const pathname = parsed.pathname.toLowerCase();
  const lowerTitle = title.toLowerCase();

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '127.0.0.1' ||
    host === '::1'
  ) {
    return 'local';
  }
  if (
    matchesAnyHost(host, ['perplexity.ai', 'duckduckgo.com', 'search.brave.com', 'kagi.com']) ||
    (matchesAnyHost(host, ['google.com', 'google.co.jp', 'bing.com', 'yahoo.com']) &&
      pathname.startsWith('/search')) ||
    (matchesAnyHost(host, ['baidu.com']) && pathname === '/s')
  ) {
    return 'search';
  }
  if (
    matchesAnyHost(host, [
      'github.com',
      'gitlab.com',
      'bitbucket.org',
      'codeberg.org',
      'npmjs.com',
      'pypi.org',
      'crates.io',
      'stackoverflow.com',
      'stackexchange.com',
    ])
  ) {
    return 'code';
  }
  if (
    host.startsWith('docs.') ||
    host.startsWith('developer.') ||
    matchesAnyHost(host, [
      'developer.mozilla.org',
      'devdocs.io',
      'readthedocs.io',
      'readthedocs.org',
      'wikipedia.org',
    ]) ||
    /^\/(?:docs|api|reference|guide|manual)(?:\/|$)/.test(pathname) ||
    /\b(?:documentation|api reference)\b/.test(lowerTitle)
  ) {
    return 'docs';
  }
  if (
    matchesAnyHost(host, ['mail.google.com', 'outlook.live.com', 'outlook.office.com']) ||
    host.startsWith('mail.')
  ) {
    return 'mail';
  }
  if (
    matchesAnyHost(host, [
      'notion.so',
      'linear.app',
      'atlassian.net',
      'figma.com',
      'docs.google.com',
      'feishu.cn',
      'larksuite.com',
      'slack.com',
    ])
  ) {
    return 'work';
  }
  if (
    matchesAnyHost(host, [
      'x.com',
      'twitter.com',
      'reddit.com',
      'news.ycombinator.com',
      'zhihu.com',
      'weibo.com',
      'xiaohongshu.com',
      'v2ex.com',
      'discord.com',
    ])
  ) {
    return 'social';
  }
  if (
    matchesAnyHost(host, [
      'youtube.com',
      'bilibili.com',
      'twitch.tv',
      'vimeo.com',
      'spotify.com',
      'netflix.com',
    ])
  ) {
    return 'media';
  }
  if (
    matchesAnyHost(host, [
      'amazon.com',
      'amazon.co.jp',
      'taobao.com',
      'tmall.com',
      'jd.com',
      'ebay.com',
    ])
  ) {
    return 'shopping';
  }
  return 'web';
}

function extractLiveTabs(inventory: Record<string, unknown>): {
  windowCount: number;
  focusedWindowId?: number;
  tabs: NormalizedTab[];
} {
  const rawWindows = Array.isArray(inventory.windows) ? inventory.windows : [];
  const tabs: NormalizedTab[] = [];
  let focusedWindowId: number | undefined;

  for (const rawWindow of rawWindows) {
    if (!isRecord(rawWindow)) continue;
    const windowId = typeof rawWindow.windowId === 'number' ? rawWindow.windowId : 0;
    const windowFocused = rawWindow.focused === true;
    if (windowFocused && focusedWindowId === undefined && windowId > 0) {
      focusedWindowId = windowId;
    }
    const rawTabs = Array.isArray(rawWindow.tabs) ? rawWindow.tabs : [];
    for (const rawTab of rawTabs) {
      if (!isRecord(rawTab)) continue;
      const tabId = rawTab.tabId;
      if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId <= 0) continue;
      const rawUrl = typeof rawTab.url === 'string' ? rawTab.url : '';
      const url = sanitizeTabUrl(rawUrl);
      const title = sanitizeTabTitle(typeof rawTab.title === 'string' ? rawTab.title : '');
      const domain = extractDisplayDomain(url);
      tabs.push({
        tabId,
        windowId: typeof rawTab.windowId === 'number' ? rawTab.windowId : windowId,
        windowFocused,
        title,
        url,
        ...(domain ? { domain } : {}),
        active: rawTab.active === true,
        status: typeof rawTab.status === 'string' ? rawTab.status : 'unknown',
        discarded: rawTab.discarded === true,
        isAgentManaged: rawTab.isAgentManaged === true,
        ...(typeof rawTab.openerTabId === 'number' && rawTab.openerTabId > 0
          ? { openerTabId: rawTab.openerTabId }
          : {}),
        ...(typeof rawTab.groupId === 'number' && rawTab.groupId >= 0
          ? { groupId: rawTab.groupId }
          : {}),
        ...(rawTab.pinned === true ? { pinned: true } : {}),
      });
    }
  }

  return {
    windowCount: rawWindows.length,
    ...(focusedWindowId !== undefined ? { focusedWindowId } : {}),
    tabs,
  };
}

function selectActiveTab(
  tabs: readonly NormalizedTab[],
  explicitTabId?: number,
  taskTabId?: number,
): {
  tab?: NormalizedTab;
  selectionSource?: 'tab_option' | 'task_page' | 'focused_window' | 'first_active' | 'first_tab';
} {
  if (explicitTabId !== undefined) {
    const found = tabs.find((tab) => tab.tabId === explicitTabId);
    if (!found) throw new CommandError(`Tab ${explicitTabId} was not found.`);
    return { tab: found, selectionSource: 'tab_option' };
  }
  if (taskTabId !== undefined) {
    const taskTab = tabs.find((tab) => tab.tabId === taskTabId);
    if (taskTab) return { tab: taskTab, selectionSource: 'task_page' };
  }
  const focusedActive = tabs.find((tab) => tab.windowFocused && tab.active);
  if (focusedActive) return { tab: focusedActive, selectionSource: 'focused_window' };
  const anyActive = tabs.find((tab) => tab.active);
  if (anyActive) return { tab: anyActive, selectionSource: 'first_active' };
  if (tabs.length > 0) return { tab: tabs[0], selectionSource: 'first_tab' };
  return {};
}

function collectRelatedTabs(
  activeTab: NormalizedTab,
  tabs: readonly NormalizedTab[],
  limit: number,
) {
  const related: Array<{ tab: NormalizedTab; relation: RelatedTabRelation }> = [];
  for (const candidate of tabs) {
    if (candidate.tabId === activeTab.tabId) continue;
    let relation: RelatedTabRelation | undefined;
    if (activeTab.groupId !== undefined && candidate.groupId === activeTab.groupId) {
      relation = 'same_group';
    } else if (activeTab.openerTabId !== undefined && candidate.tabId === activeTab.openerTabId) {
      relation = 'opener';
    } else if (candidate.openerTabId === activeTab.tabId) {
      relation = 'opened_from';
    } else if (activeTab.domain && candidate.domain === activeTab.domain) {
      relation = 'same_domain';
    } else if (candidate.windowId === activeTab.windowId) {
      relation = 'same_window';
    }
    if (relation) related.push({ tab: candidate, relation });
  }

  related.sort(
    (left, right) =>
      RELATION_PRIORITY[left.relation] - RELATION_PRIORITY[right.relation] ||
      Number(right.tab.active) - Number(left.tab.active) ||
      left.tab.tabId - right.tab.tabId,
  );

  return related.slice(0, limit).map(({ tab, relation }) => ({
    tabId: tab.tabId,
    windowId: tab.windowId,
    title: tab.title,
    url: tab.url,
    ...(tab.domain ? { domain: tab.domain } : {}),
    active: tab.active,
    isAgentManaged: tab.isAgentManaged,
    ...(tab.groupId !== undefined ? { groupId: tab.groupId } : {}),
    ...(tab.pinned ? { pinned: true } : {}),
    relation,
  }));
}

export function dispatchContextMemory(command: ParsedCommand): CallToolResult {
  argumentCount(command, 0);
  const domain = parseBareDomainOption(command.options.domain);
  const verdict = parseVerdictOption(command.options.verdict);
  const limit =
    command.options.limit === undefined
      ? DEFAULT_MEMORY_LIMIT
      : integer(command.options.limit, 'Limit', 1, MAX_SITE_MEMORY_ENTRIES);
  const listed = listSiteMemory({ domain, verdict, limit });
  return jsonResult({
    ok: true,
    path: listed.path,
    total: listed.total,
    returned: listed.entries.length,
    expiredPruned: listed.expiredPruned,
    summary: listed.summary,
    entries: listed.entries,
  });
}

export function dispatchContextClear(command: ParsedCommand): CallToolResult {
  argumentCount(command, 0);
  const domain = parseBareDomainOption(command.options.domain);
  if (!domain && command.options.yes !== true) {
    throw new CommandError('Pass --yes to clear all local site memory, or specify --domain HOST.');
  }
  const cleared = clearSiteMemory({ domain });
  return jsonResult({
    ok: true,
    scope: domain ? 'domain' : 'all',
    ...(domain ? { domain } : {}),
    path: cleared.path,
    clearedCount: cleared.clearedCount,
    remainingCount: cleared.remainingCount,
    clearedDomains: cleared.clearedDomains,
  });
}

export async function dispatchContext(
  command: ParsedCommand,
  context: CommandContext,
  signal: AbortSignal,
): Promise<CallToolResult> {
  argumentCount(command, 0);
  const limit =
    command.options.limit === undefined
      ? DEFAULT_CONTEXT_LIMIT
      : integer(command.options.limit, 'Limit', 1, MAX_CONTEXT_LIMIT);
  const noBrowser = command.options['no-browser'] === true;
  if (noBrowser && context.tabId !== undefined) {
    throw new CommandError('--tab cannot be combined with --no-browser.');
  }

  const homeDir = browserPawHome();
  const memory = listSiteMemory({ homeDir, limit: MAX_SITE_MEMORY_ENTRIES });
  const memoryByDomain = new Map<string, SiteMemoryEntry>(
    memory.entries.map((entry) => [entry.domain, entry]),
  );

  let taskListData: Record<string, unknown> | undefined;
  try {
    const taskResult = await context.task('list');
    const parsed = tryParseCallResult(taskResult);
    if (!taskResult.isError && parsed && isRecord(parsed)) {
      taskListData = parsed;
    }
  } catch (error) {
    if (signal.aborted) throw error;
  }

  const allTasks = Array.isArray(taskListData?.tasks)
    ? taskListData.tasks.filter((item): item is Record<string, unknown> => isRecord(item))
    : [];
  const focusedTask = context.taskId
    ? allTasks.find((task) => task.id === context.taskId)
    : undefined;
  const taskTabId =
    typeof focusedTask?.currentTabId === 'number' &&
    Number.isInteger(focusedTask.currentTabId) &&
    focusedTask.currentTabId > 0
      ? focusedTask.currentTabId
      : undefined;

  const activeTasks = allTasks
    .filter((task) => task.status === 'active')
    .sort((left, right) => Number(right.updatedAt ?? 0) - Number(left.updatedAt ?? 0))
    .slice(0, limit)
    .map((task) => ({
      id: String(task.id ?? ''),
      name: String(task.name ?? ''),
      ...(typeof task.goal === 'string' && task.goal ? { goal: task.goal } : {}),
      status: String(task.status ?? 'active'),
      pageCount: typeof task.pageCount === 'number' ? task.pageCount : 0,
      ...(typeof task.currentTabId === 'number' ? { currentTabId: task.currentTabId } : {}),
      ...(task.stale === true ? { stale: true } : {}),
      ...(typeof task.staleReason === 'string' ? { staleReason: task.staleReason } : {}),
      ...(typeof task.updatedAt === 'number'
        ? { updatedAt: new Date(task.updatedAt).toISOString() }
        : {}),
    }));

  let browser: Record<string, unknown> = {
    connected: false,
    ...(noBrowser ? { skipped: true } : {}),
    windowCount: 0,
    tabCount: 0,
    agentTabCount: 0,
  };
  let selectedTab: NormalizedTab | undefined;
  let selectionSource:
    'tab_option' | 'task_page' | 'focused_window' | 'first_active' | 'first_tab' | undefined;
  let relatedTabs: ReturnType<typeof collectRelatedTabs> = [];

  if (!noBrowser) {
    try {
      const inventoryResult = await context.run('get_windows_and_tabs', {}, false);
      const inventoryData = tryParseCallResult(inventoryResult);
      if (
        inventoryResult.isError ||
        !inventoryData ||
        inventoryData.ok === false ||
        inventoryData.success === false ||
        !Array.isArray(inventoryData.windows)
      ) {
        const reason =
          (typeof inventoryData?.error === 'string' && inventoryData.error) ||
          'Browser inventory unavailable.';
        browser = {
          connected: false,
          windowCount: 0,
          tabCount: 0,
          agentTabCount: 0,
          error: redactDiagnosticText(reason).slice(0, 200),
        };
      } else {
        const extracted = extractLiveTabs(inventoryData);
        const agentTabCount = extracted.tabs.filter((tab) => tab.isAgentManaged).length;
        browser = {
          connected: true,
          ...(typeof inventoryData.browserInstanceId === 'string'
            ? { browserInstanceId: inventoryData.browserInstanceId }
            : {}),
          windowCount: extracted.windowCount,
          tabCount: extracted.tabs.length,
          agentTabCount,
          ...(extracted.focusedWindowId !== undefined
            ? { focusedWindowId: extracted.focusedWindowId }
            : {}),
        };
        const chosen = selectActiveTab(extracted.tabs, context.tabId, taskTabId);
        selectedTab = chosen.tab;
        selectionSource = chosen.selectionSource;
        if (selectedTab) {
          relatedTabs = collectRelatedTabs(selectedTab, extracted.tabs, limit);
        }
      }
    } catch (error) {
      if (signal.aborted || error instanceof CommandError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      browser = {
        connected: false,
        windowCount: 0,
        tabCount: 0,
        agentTabCount: 0,
        error: redactDiagnosticText(message).slice(0, 200),
      };
    }
  }

  const allWorkflows = loadLearnedWorkflows(homeDir, { includeCandidates: true });
  const activeWorkflowCount = allWorkflows.filter(
    (workflow) => workflow.status === 'active' || workflow.status === 'bundled',
  ).length;
  const candidateWorkflowCount = allWorkflows.filter(
    (workflow) => workflow.status === 'candidate',
  ).length;

  let activeTabPayload: Record<string, unknown> | null = null;
  if (selectedTab) {
    const normalizedMemoryHost = selectedTab.domain
      ? normalizeSiteHost(selectedTab.domain)
      : undefined;
    const siteMemoryEntry = normalizedMemoryHost
      ? memoryByDomain.get(normalizedMemoryHost)
      : undefined;
    let matchingRecipes: Array<{
      id: string;
      name: string;
      kind: string;
      status: string;
      command: string;
      domains: string[];
    }> = [];
    if (selectedTab.url && /^https?:\/\//i.test(selectedTab.url)) {
      try {
        matchingRecipes = matchLearnedWorkflows(allWorkflows, { url: selectedTab.url })
          .slice(0, MAX_MATCHING_RECIPES)
          .map((workflow) => ({
            id: workflow.id,
            name: workflow.name,
            kind: workflow.kind,
            status: workflow.status,
            command: workflow.command,
            domains: workflow.domains,
          }));
      } catch {
        matchingRecipes = [];
      }
    }
    activeTabPayload = {
      tabId: selectedTab.tabId,
      windowId: selectedTab.windowId,
      title: selectedTab.title,
      url: selectedTab.url,
      ...(selectedTab.domain ? { domain: selectedTab.domain } : {}),
      status: selectedTab.status,
      discarded: selectedTab.discarded,
      isAgentManaged: selectedTab.isAgentManaged,
      ...(selectedTab.groupId !== undefined ? { groupId: selectedTab.groupId } : {}),
      ...(selectedTab.pinned ? { pinned: true } : {}),
      intent: classifyTabIntent(selectedTab.url, selectedTab.title),
      ...(selectionSource ? { selectionSource } : {}),
      ...(siteMemoryEntry ? { siteMemory: siteMemoryEntry } : {}),
      matchingRecipes,
    };
  }

  const insights = computeInsights(homeDir, 0);
  const frequentDomains = insights.topDomains.slice(0, limit).map((item) => {
    const remembered = memoryByDomain.get(item.domain);
    return {
      domain: item.domain,
      count: item.count,
      ...(remembered
        ? {
            siteMemory: {
              verdict: remembered.verdict,
              preferredMethod: remembered.preferredMethod,
              ...(remembered.vendor ? { vendor: remembered.vendor } : {}),
            },
          }
        : {}),
    };
  });

  const recipeSuggestions = insights.topDomains
    .filter((item) => {
      if (item.count < RECIPE_SUGGESTION_MIN_DOMAIN_COUNT) return false;
      return !allWorkflows.some(
        (workflow) =>
          workflow.domains.some((domain) => domainMatchesHost(item.domain, domain)) ||
          workflow.routes.some((route) => domainMatchesHost(item.domain, route.host)),
      );
    })
    .slice(0, MAX_RECIPE_SUGGESTIONS)
    .map((item) => ({
      domain: item.domain,
      count: item.count,
      suggestedCommand: 'browserpaw recipe record start --task <TASK_ID>',
    }));

  const recentActions = [...readRecentEvents(homeDir, limit)].reverse();

  const browserRequiredDomains = memory.entries
    .filter((entry) => entry.verdict === 'browser_required')
    .slice(0, limit)
    .map((entry) => entry.domain);

  return jsonResult({
    ok: true,
    generatedAt: new Date().toISOString(),
    browser,
    activeTab: activeTabPayload,
    relatedTabs,
    tasks: {
      total: allTasks.length,
      activeCount: allTasks.filter((task) => task.status === 'active').length,
      staleCount: typeof taskListData?.staleCount === 'number' ? taskListData.staleCount : 0,
      staleActiveCount:
        typeof taskListData?.staleActiveCount === 'number' ? taskListData.staleActiveCount : 0,
      ...(focusedTask
        ? {
            focusedTask: {
              id: String(focusedTask.id ?? ''),
              name: String(focusedTask.name ?? ''),
              status: String(focusedTask.status ?? ''),
              ...(typeof focusedTask.currentTabId === 'number'
                ? { currentTabId: focusedTask.currentTabId }
                : {}),
              pageCount: typeof focusedTask.pageCount === 'number' ? focusedTask.pageCount : 0,
            },
          }
        : {}),
      active: activeTasks,
      ...(typeof taskListData?.pruneHint === 'string' ? { pruneHint: taskListData.pruneHint } : {}),
    },
    frequentDomains,
    recentActions,
    recipes: {
      activeCount: activeWorkflowCount,
      candidateCount: candidateWorkflowCount,
      topWorkflows: insights.topWorkflows.slice(0, limit),
      ...(recipeSuggestions.length > 0 ? { suggestions: recipeSuggestions } : {}),
    },
    siteMemory: {
      total: memory.total,
      browserRequiredCount: memory.summary.browserRequired,
      httpOkCount: memory.summary.httpOk,
      browserRequiredDomains,
    },
  });
}
