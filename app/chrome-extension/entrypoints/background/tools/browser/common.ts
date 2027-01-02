import { isCloudMetadataUrl, restrictedUrlErrorMessage } from '@/utils/restricted-url';
import { scrubUrl } from '@/utils/url-sanitizer';
import { tabGroupManager } from './tab-group-manager';
import { tabFaviconManager } from './tab-favicon';
import { createErrorResponse, type ToolCallContext, type ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor, raceInjection } from '../base-browser';
import {
  assertTaskDomainUrl,
  TaskDomainPolicyError,
  TOOL_NAMES,
  type TaskDomainPolicy,
} from 'chrome-mcp-shared';
import { sessionTabAffinity } from '@/utils/session-tab-affinity';
import { isPopupUrl } from '@/utils/popup-guard';
import { waitForPageSettle } from '@/utils/action-watchdog';
import { waitForReadiness } from '@/utils/action-readiness';
import { executeInPage } from './in-page-engine';
import { getBrowserInstanceId } from '@/utils/browser-identity';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { DialogOpenedError, createDialogInterruptResponse, raceCdp } from '@/utils/race-cdp';
import {
  AgentSitePolicyError,
  agentSitePolicyResult,
  assertAgentSiteTab,
  assertAgentSiteUrl,
} from '@/common/agent-policy';

export { isPopupUrl };

// Default window dimensions
export function tabReceipt(
  tab: chrome.tabs.Tab | undefined,
  created: boolean,
  details?: { windowId?: number; url?: string },
) {
  const rawUrl = details?.url ?? tab?.pendingUrl ?? tab?.url;
  return {
    created,
    tabId: tab?.id,
    windowId: details?.windowId ?? tab?.windowId,
    url: rawUrl !== undefined ? scrubUrl(rawUrl) : undefined,
    title: tab?.title,
  };
}

const DEFAULT_WINDOW_WIDTH = 1280;
const DEFAULT_WINDOW_HEIGHT = 720;

function isHistoryBoundaryError(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes('cannot go') || lower.includes('cannot find a next page in history');
}

function historyBoundaryMessage(direction: 'back' | 'forward'): string {
  return `Cannot navigate ${direction}: tab is already at the ${direction === 'back' ? 'beginning' : 'end'} of browsing history`;
}

interface NavigateToolParams {
  url?: string;
  action?: 'back' | 'forward' | string;
  newTab?: boolean;
  newWindow?: boolean;
  width?: number;
  height?: number;
  refresh?: boolean;
  tabId?: number;
  windowId?: number;
  background?: boolean; // when true, do not activate tab or focus window
  groupTitle?: string;
  groupColor?: 'grey' | 'blue' | 'red' | 'yellow' | 'green' | 'pink' | 'purple' | 'cyan' | 'orange';
  autoGroup?: boolean;
  dismissOverlays?: boolean;
  taskDomainPolicy?: TaskDomainPolicy;
}

export function hasIpOrCustomPort(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    if (u.port && u.port !== '80' && u.port !== '443') return true;
    const h = u.hostname.toLowerCase();
    if (h === 'localhost' || h === '127.0.0.1') return true;
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(h)) return true;
    if (h.includes(':') || h.startsWith('[')) return true;
  } catch {}
  return false;
}

/**
 * Tool for navigating to URLs in browser tabs or windows
 */
class NavigateTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.NAVIGATE;

  private getBlockedUrlError(trimmedUrl: string): string | null {
    if (isPopupUrl(trimmedUrl)) {
      return 'Access denied: popup.html cannot be opened or navigated to by agent code paths. Popup is reserved exclusively for user manual interaction.';
    }
    if (isCloudMetadataUrl(trimmedUrl)) {
      return restrictedUrlErrorMessage(trimmedUrl);
    }
    if (
      /^(chrome|edge|chrome-untrusted|chrome-search|devtools|chrome-extension):\/\//i.test(
        trimmedUrl,
      ) ||
      /^(view-source|data|blob):/i.test(trimmedUrl)
    ) {
      return `Access denied: navigation to privileged internal scheme "${trimmedUrl.split(':')[0]}" is blocked for security.`;
    }
    if (trimmedUrl.toLowerCase().startsWith('javascript:')) {
      return 'Access denied: "javascript:" URLs cannot be executed via chrome_navigate. Use chrome_javascript for script execution.';
    }
    return null;
  }

  private async navigateHistoryViaCdp(
    targetTabId: number,
    direction: 'back' | 'forward',
    context?: ToolCallContext,
  ): Promise<
    | { status: 'navigated' }
    | { status: 'boundary' }
    | { status: 'blocked'; error: string }
    | { status: 'unavailable'; attachError?: string }
  > {
    if (typeof chrome === 'undefined' || typeof chrome.debugger?.attach !== 'function') {
      return { status: 'unavailable' };
    }
    let attached = false;
    try {
      await cdpSessionManager.attach(targetTabId, 'navigate-history');
      attached = true;
    } catch (attachErr: any) {
      const attachError = attachErr instanceof Error ? attachErr.message : String(attachErr);
      return { status: 'unavailable', attachError };
    }
    try {
      const history = await raceCdp<{
        currentIndex?: number;
        entries?: Array<{ id?: number; url?: string }>;
      }>(targetTabId, 'Page.getNavigationHistory', {});
      const entries = Array.isArray(history?.entries) ? history.entries : [];
      const currentIndex = typeof history?.currentIndex === 'number' ? history.currentIndex : -1;
      const targetIndex = direction === 'forward' ? currentIndex + 1 : currentIndex - 1;
      if (currentIndex < 0 || targetIndex < 0 || targetIndex >= entries.length) {
        return { status: 'boundary' };
      }
      const targetEntry = entries[targetIndex];
      if (typeof targetEntry?.id !== 'number') {
        return { status: 'boundary' };
      }
      const entryUrl = typeof targetEntry.url === 'string' ? targetEntry.url.trim() : '';
      if (entryUrl) {
        const blockedError = this.getBlockedUrlError(entryUrl);
        if (blockedError) {
          return { status: 'blocked', error: blockedError };
        }
      }
      await this.navigateAndWait(
        targetTabId,
        () =>
          raceCdp(targetTabId, 'Page.navigateToHistoryEntry', {
            entryId: targetEntry.id,
          }),
        context,
      );
      return { status: 'navigated' };
    } finally {
      if (attached) {
        await cdpSessionManager.detach(targetTabId, 'navigate-history').catch(() => {});
      }
    }
  }

  private async navigateHistoryInPage(
    targetTabId: number,
    direction: 'back' | 'forward',
    context?: ToolCallContext,
  ): Promise<
    | { status: 'navigated' }
    | { status: 'boundary' }
    | { status: 'ambiguous' }
    | { status: 'unavailable' }
  > {
    if (typeof chrome === 'undefined' || typeof chrome.scripting?.executeScript !== 'function') {
      return { status: 'unavailable' };
    }
    let probe: { canMove: boolean | null; length: number } | undefined;
    try {
      const res = await raceInjection(
        this.safeExecuteScript(targetTabId, {
          target: { tabId: targetTabId },
          func: (dir: string) => {
            const nav = (globalThis as any).navigation;
            const canMove =
              dir === 'forward'
                ? typeof nav?.canGoForward === 'boolean'
                  ? nav.canGoForward
                  : null
                : typeof nav?.canGoBack === 'boolean'
                  ? nav.canGoBack
                  : null;
            return { canMove, length: history.length };
          },
          args: [direction],
        }),
      );
      probe = res?.[0]?.result;
    } catch {
      return { status: 'unavailable' };
    }
    if (!probe) return { status: 'unavailable' };
    if (probe.canMove === false) {
      return probe.length <= 1 ? { status: 'boundary' } : { status: 'ambiguous' };
    }
    if (probe.canMove !== true) {
      return probe.length <= 1 ? { status: 'boundary' } : { status: 'ambiguous' };
    }
    const delta = direction === 'forward' ? 1 : -1;
    await this.navigateAndWait(
      targetTabId,
      () =>
        raceInjection(
          this.safeExecuteScript(targetTabId, {
            target: { tabId: targetTabId },
            func: (step: number) => {
              history.go(step);
            },
            args: [delta],
          }),
        ),
      context,
    );
    return { status: 'navigated' };
  }

  private async navigateAndWait(
    tabId: number,
    action: () => Promise<any>,
    context?: ToolCallContext,
    timeoutMs = 15000,
  ): Promise<void> {
    const target = context?.taskNavigationTarget;
    if (target) {
      if ((await getBrowserInstanceId()) !== target.browserInstanceId) {
        throw new Error(`Refusing to navigate tab ${tabId}: browser identity changed`);
      }
      await tabGroupManager.ensureStorageLoaded();
      if (tabGroupManager.isAgentTab(tabId) !== target.agentManaged) {
        throw new Error(`Refusing to navigate tab ${tabId}: tab ownership changed`);
      }
      const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
      if (!frame?.documentId || frame.documentId !== target.documentId) {
        throw new Error(`Refusing to navigate tab ${tabId}: document identity changed`);
      }
      if (target.domainPolicy !== undefined) {
        assertTaskDomainUrl(target.domainPolicy, frame.url);
        const tab = await chrome.tabs.get(tabId);
        assertTaskDomainUrl(target.domainPolicy, tab.url);
        if (tab.pendingUrl) assertTaskDomainUrl(target.domainPolicy, tab.pendingUrl);
      }
    }
    context?.signal?.throwIfAborted();
    if (typeof chrome === 'undefined' || !chrome.tabs?.onUpdated?.addListener) {
      await action();
      return;
    }

    let cleanup: (() => void) | undefined;
    const navPromise = new Promise<void>((resolve) => {
      const listener = (
        updatedTabId: number,
        changeInfo: chrome.tabs.TabChangeInfo,
        updatedTab?: chrome.tabs.Tab,
      ) => {
        if (
          updatedTabId === tabId &&
          (changeInfo.status === 'complete' ||
            (Boolean(changeInfo.url) &&
              changeInfo.status !== 'loading' &&
              updatedTab?.status === 'complete'))
        ) {
          if (cleanup) cleanup();
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
      const timer = setTimeout(() => {
        if (cleanup) cleanup();
        resolve();
      }, timeoutMs);
      cleanup = () => {
        clearTimeout(timer);
        try {
          chrome.tabs.onUpdated.removeListener(listener);
        } catch {}
      };
    });

    try {
      await action();
      if (process.env.NODE_ENV !== 'test') {
        await navPromise;
      }
    } finally {
      if (cleanup) cleanup();
    }

    if (target?.domainPolicy === undefined && context?.agentSitePolicy === undefined) {
      await waitForReadiness(tabId, { tier: 'stable', timeoutMs: 1500 }).catch(() => {});
      void tabFaviconManager.markTabActive(tabId);
    }
  }

  private async waitForTabNavigationComplete(tabId: number, scoped = false): Promise<void> {
    if (typeof chrome === 'undefined' || !chrome.tabs?.onUpdated?.addListener) {
      return;
    }
    try {
      await new Promise<void>((resolve) => {
        let settled = false;
        const listener = (updatedTabId: number, changeInfo: chrome.tabs.TabChangeInfo) => {
          if (updatedTabId === tabId && changeInfo.status === 'complete') {
            finish();
          }
        };
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            chrome.tabs.onUpdated.removeListener(listener);
          } catch {}
          resolve();
        };
        const timer = setTimeout(finish, 15000);
        try {
          chrome.tabs.onUpdated.addListener(listener);
        } catch {
          finish();
          return;
        }
        void chrome.tabs
          .get(tabId)
          .then((tab) => {
            if (tab?.status === 'complete') finish();
          })
          .catch(() => {});
      });

      if (!scoped) {
        await waitForReadiness(tabId, { tier: 'stable', timeoutMs: 1500 }).catch(() => {});
        void tabFaviconManager.markTabActive(tabId);
      }
    } catch {
      // Non-blocking fallback
    }
  }

  private async createWindowQuietly(
    createData: chrome.windows.CreateData,
  ): Promise<chrome.windows.Window> {
    const previousFocused =
      createData.focused === false && typeof chrome.windows?.getLastFocused === 'function'
        ? await chrome.windows.getLastFocused({ populate: false }).catch(() => null)
        : null;
    const created = await chrome.windows.create(createData);
    if (
      createData.focused === false &&
      previousFocused?.focused === true &&
      typeof previousFocused.id === 'number' &&
      previousFocused.id !== created?.id &&
      typeof chrome.windows?.update === 'function'
    ) {
      await chrome.windows.update(previousFocused.id, { focused: true }).catch(() => {});
    }
    return created;
  }

  async execute(args: NavigateToolParams, context?: ToolCallContext): Promise<ToolResult> {
    const { newWindow = false, width, height, refresh = false, tabId, background, windowId } = args;
    const taskNavigation = context?.taskNavigationTarget;
    const domainPolicy = taskNavigation ? taskNavigation.domainPolicy : args.taskDomainPolicy;
    const sitePolicy = context?.agentSitePolicy;
    const scoped = domainPolicy !== undefined || sitePolicy !== undefined;
    let dispatchReceipt: Record<string, unknown> | undefined;
    const dispatched = (
      tab: chrome.tabs.Tab | undefined,
      created: boolean,
      createdWindowId?: number,
    ) => {
      dispatchReceipt = { created, tabId: tab?.id, windowId: createdWindowId ?? tab?.windowId };
    };
    const checkSiteTab = async (targetTabId: number | undefined, initialNavigation = false) => {
      if (!sitePolicy) return;
      try {
        const tab =
          typeof targetTabId === 'number' ? await chrome.tabs.get(targetTabId) : undefined;
        assertAgentSiteTab(sitePolicy, tab, initialNavigation);
        return tab;
      } catch {
        throw new AgentSitePolicyError();
      }
    };
    if (
      taskNavigation &&
      (typeof tabId !== 'number' ||
        !Number.isInteger(tabId) ||
        tabId <= 0 ||
        taskNavigation.tabId !== tabId ||
        newWindow ||
        args.newTab === true)
    ) {
      return createErrorResponse('Task navigation requires the exact existing task tab');
    }
    // A user's borrowed page stays outside the agent tab group.
    const autoGroup = args.autoGroup !== false && taskNavigation?.agentManaged !== false;
    const url =
      args.url || (args.action === 'back' || args.action === 'forward' ? args.action : undefined);

    console.log(
      `Attempting to ${refresh ? 'refresh current tab' : `open URL: ${url}`} with options:`,
      args,
    );

    const sessionId = (args as any)?.sessionId || (args as any)?.sessionContext;

    try {
      if (sitePolicy && !refresh) {
        if (url === 'back' || url === 'forward') {
          throw new AgentSitePolicyError(
            'History navigation has no verifiable destination under the BrowserPaw site policy. Use an explicit URL.',
          );
        }
        assertAgentSiteUrl(sitePolicy, url);
      }
      if (domainPolicy !== undefined && !refresh) assertTaskDomainUrl(domainPolicy, url);
      // Handle refresh option first
      if (refresh) {
        console.log('Refreshing current active tab');
        const targetTab = await this.resolveAffinityTab({ tabId, windowId, sessionId });
        if (!targetTab.id || (taskNavigation && targetTab.id !== tabId)) {
          return createErrorResponse('No target tab found to refresh');
        }
        const targetTabId = targetTab.id;

        await checkSiteTab(targetTabId);
        await this.navigateAndWait(
          targetTabId,
          () => {
            dispatched(targetTab, false);
            return chrome.tabs.reload(targetTabId);
          },
          context,
        );
        await checkSiteTab(targetTabId);

        if (autoGroup && typeof targetTab.windowId === 'number') {
          await tabGroupManager
            .ensureAgentTabGroup(targetTabId, {
              title: args.groupTitle,
              color: args.groupColor,
              windowId: targetTab.windowId,
            })
            .catch(() => {});
        }
        if (!scoped) void tabFaviconManager.setAgentFavicon(targetTabId).catch(() => {});

        if (args.dismissOverlays && !scoped) {
          try {
            const dismissRes = await executeInPage(
              { tabId: targetTabId },
              'inPageDismissOverlays',
              [],
            );
            const count = dismissRes?.[0]?.result?.dismissedCount ?? 0;
            if (count > 0) {
              await waitForPageSettle(targetTabId, { timeoutMs: 500 }).catch(() => {});
            } else {
              await new Promise((r) => setTimeout(r, 100));
            }
          } catch {}
        }

        console.log(`Refreshed and settled tab ID: ${targetTabId}`);

        // Get updated tab information
        const updatedTab = await chrome.tabs.get(targetTabId);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: 'Successfully refreshed current tab',
                ...tabReceipt(updatedTab, false),
              }),
            },
          ],
          isError: false,
        };
      }

      // Validate that url is provided when not refreshing
      if (!url) {
        return createErrorResponse('URL parameter is required when refresh is not true');
      }

      const trimmedUrl = url.trim();

      // Guard against popup.html (P1-5), cloud metadata, and privileged internal schemes ([ACT-02])
      const blockedUrlError = this.getBlockedUrlError(trimmedUrl);
      if (blockedUrlError) {
        return createErrorResponse(blockedUrlError);
      }

      // Pre-flight check for file:// scheme permissions
      if (trimmedUrl.toLowerCase().startsWith('file://')) {
        try {
          const isAllowed = await chrome.extension.isAllowedFileSchemeAccess();
          if (!isAllowed) {
            return createErrorResponse(
              `Navigation to 'file://' URLs is blocked by Chrome security policy. Please enable "Allow access to file URLs" for the Chrome MCP extension in chrome://extensions/?id=${chrome.runtime.id} and retry.`,
            );
          }
        } catch {
          // If extension check throws in test/mock environment, continue
        }
      }

      // Handle history navigation: url="back" or url="forward"
      if (url === 'back' || url === 'forward') {
        const targetTab = await this.resolveAffinityTab({ tabId, windowId, sessionId });
        const targetTabId = targetTab.id;
        if (!targetTabId || (taskNavigation && targetTabId !== tabId)) {
          return createErrorResponse('No target tab found for history navigation');
        }
        const existingDialog = cdpSessionManager.getPendingDialog(targetTabId);
        if (existingDialog) {
          return createDialogInterruptResponse(new DialogOpenedError(existingDialog, 'before'));
        }

        try {
          const cdpHistory = await this.navigateHistoryViaCdp(targetTabId, url, context);
          if (cdpHistory.status === 'blocked') {
            return createErrorResponse(cdpHistory.error);
          }
          if (cdpHistory.status === 'boundary') {
            return createErrorResponse(historyBoundaryMessage(url));
          }
          if (cdpHistory.status === 'unavailable') {
            try {
              if (url === 'forward') {
                await this.navigateAndWait(
                  targetTabId,
                  () => chrome.tabs.goForward(targetTabId),
                  context,
                );
              } else {
                await this.navigateAndWait(
                  targetTabId,
                  () => chrome.tabs.goBack(targetTabId),
                  context,
                );
              }
            } catch (historyErr: any) {
              if (historyErr instanceof DialogOpenedError) {
                return createDialogInterruptResponse(historyErr);
              }
              const errMsg = historyErr instanceof Error ? historyErr.message : String(historyErr);
              if (isHistoryBoundaryError(errMsg)) {
                const inPageFallback = await this.navigateHistoryInPage(targetTabId, url, context);
                if (inPageFallback.status === 'boundary') {
                  return createErrorResponse(historyBoundaryMessage(url));
                }
                if (inPageFallback.status === 'ambiguous' && cdpHistory.attachError) {
                  return createErrorResponse(
                    `History navigation failed: ${errMsg} (CDP fallback unavailable: ${cdpHistory.attachError})`,
                  );
                }
                if (inPageFallback.status !== 'navigated') {
                  return createErrorResponse(historyBoundaryMessage(url));
                }
              } else {
                return createErrorResponse(`History navigation failed: ${errMsg}`);
              }
            }
          }
          console.log(`Navigated ${url} in tab ID: ${targetTabId}`);
        } catch (historyErr: any) {
          if (historyErr instanceof DialogOpenedError) {
            return createDialogInterruptResponse(historyErr);
          }
          const errMsg = historyErr instanceof Error ? historyErr.message : String(historyErr);
          return createErrorResponse(`History navigation failed: ${errMsg}`);
        }

        const updatedTab = await chrome.tabs.get(targetTabId);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                action: url,
                message: `Successfully navigated ${url} in browser history`,
                ...tabReceipt(updatedTab, false),
              }),
            },
          ],
          isError: false,
        };
      }

      // 1. Check if URL is already open
      // Prefer Chrome's URL match patterns for robust matching (host/path variations)
      console.log(`Checking if URL is already open: ${url}`);

      // Build robust match patterns from the provided URL.
      // This mirrors the approach in CloseTabsTool: ensure wildcard path and
      // add common variants (www/no-www, http/https) to handle real-world redirects.
      const buildUrlPatterns = (input: string): string[] => {
        if (input.startsWith('file://')) {
          return [input];
        }
        const patterns = new Set<string>();
        try {
          if (!input.includes('*')) {
            const u = new URL(input);
            // Use host-level wildcard to include all paths; we'll do precise selection later
            const pathWildcard = '/*';

            const hostNoWww = u.host.replace(/^www\./, '');
            const hostWithWww = hostNoWww.startsWith('www.') ? hostNoWww : `www.${hostNoWww}`;

            // Keep original host
            patterns.add(`${u.protocol}//${u.host}${pathWildcard}`);
            // Add no-www variant
            patterns.add(`${u.protocol}//${hostNoWww}${pathWildcard}`);
            // Add www variant
            patterns.add(`${u.protocol}//${hostWithWww}${pathWildcard}`);

            // Add protocol variant to catch http↔https redirects
            const altProtocol = u.protocol === 'https:' ? 'http:' : 'https:';
            patterns.add(`${altProtocol}//${u.host}${pathWildcard}`);
            patterns.add(`${altProtocol}//${hostNoWww}${pathWildcard}`);
            patterns.add(`${altProtocol}//${hostWithWww}${pathWildcard}`);
          } else {
            patterns.add(input);
          }
        } catch {
          // Fallback: best-effort wildcard suffix
          patterns.add(input.endsWith('/') ? `${input}*` : `${input}/*`);
        }
        return Array.from(patterns);
      };

      let candidateTabs: chrome.tabs.Tab[] = [];
      if (!taskNavigation && (hasIpOrCustomPort(url) || url.startsWith('file://'))) {
        const allTabs = await chrome.tabs.query({});
        try {
          const targetUrl = new URL(url);
          const targetHost = targetUrl.host.toLowerCase();
          candidateTabs = allTabs.filter((t) => {
            if (!t.url) return false;
            try {
              const tu = new URL(t.url);
              return tu.host.toLowerCase() === targetHost;
            } catch {
              return false;
            }
          });
        } catch {
          const allTabs = (await chrome.tabs.query({})) || [];
          candidateTabs = allTabs.filter((t) => t.url && t.url.startsWith(url));
        }
        console.log(
          `Found ${candidateTabs.length} matching tabs via memory filter for IP/port URL: ${url}`,
        );
      } else if (!taskNavigation) {
        const urlPatterns = buildUrlPatterns(url);
        try {
          candidateTabs = (await chrome.tabs.query({ url: urlPatterns })) || [];
        } catch {
          const allTabs = (await chrome.tabs.query({})) || [];
          candidateTabs = allTabs || [];
        }
        if (!Array.isArray(candidateTabs)) candidateTabs = [];
        console.log(`Found ${candidateTabs.length} matching tabs with patterns:`, urlPatterns);
      }

      // Prefer strict match when user specifies a concrete path/query.
      // Only fall back to host-level activation when the target is site root.
      const pickBestMatch = (target: string, tabsToPick: chrome.tabs.Tab[]) => {
        let targetUrl: URL | undefined;
        try {
          targetUrl = new URL(target);
        } catch {
          // Not a fully-qualified URL; cannot do structured comparison
          return tabsToPick[0];
        }

        const normalizePath = (p: string) => {
          if (!p) return '/';
          // Ensure leading slash
          const withLeading = p.startsWith('/') ? p : `/${p}`;
          // Remove trailing slash except when root
          return withLeading !== '/' && withLeading.endsWith('/')
            ? withLeading.slice(0, -1)
            : withLeading;
        };

        const hostBase = (h: string) => h.replace(/^www\./, '').toLowerCase();
        const isRootTarget = normalizePath(targetUrl.pathname) === '/' && !targetUrl.search;
        const targetPath = normalizePath(targetUrl.pathname);
        const targetSearch = targetUrl.search || '';
        const targetHostBase = hostBase(targetUrl.host);

        let best: { tab?: chrome.tabs.Tab; score: number } = { score: -1 };

        for (const tab of tabsToPick) {
          const tabUrlStr = tab.url || '';
          let tabUrl: URL | undefined;
          try {
            tabUrl = new URL(tabUrlStr);
          } catch {
            continue;
          }

          const tabHostBase = hostBase(tabUrl.host);
          if (tabHostBase !== targetHostBase) continue;

          const tabPath = normalizePath(tabUrl.pathname);
          const tabSearch = tabUrl.search || '';

          // Scoring:
          // 3 - exact path match and (if target has query) exact query match
          // 2 - exact path match ignoring query (target without query)
          // 1 - same host, any path (only if target is root)
          let score = -1;
          const pathEqual = tabPath === targetPath;
          const searchEqual = tabSearch === targetSearch;

          if (pathEqual && (targetSearch ? searchEqual : true)) {
            score = 3;
          } else if (pathEqual && !targetSearch) {
            score = 2;
          }

          if (score > best.score) {
            best = { tab, score };
            if (score === 3) break; // Cannot do better
          }
        }

        return best.tab;
      };

      const explicitTab = await this.tryGetTab(tabId, sessionId);
      if (taskNavigation && explicitTab?.id !== taskNavigation.tabId) {
        return createErrorResponse(`Task tab ${taskNavigation.tabId} was not found`);
      }

      // Active Tab Protection Guard (P0 Non-Intrusive Human-First Coexistence):
      // If the caller specified a tabId that is currently active (user is actively looking at it)
      // AND that tab does NOT belong to an Agent-managed tab group,
      // it is a protected personal user tab! Never hijack or overwrite it in place.
      let protectedPersonalTab = false;
      if (!taskNavigation && explicitTab && explicitTab.active && background !== false) {
        const isManaged =
          typeof explicitTab.groupId === 'number' && explicitTab.groupId > 0
            ? await tabGroupManager.isManagedGroup(explicitTab.groupId)
            : false;
        if (!isManaged) {
          console.log(
            `[NavigateTool] Tab ID ${explicitTab.id} is user's active unmanaged personal tab. Protecting it from overwrite; opening in background instead.`,
          );
          protectedPersonalTab = true;
        }
      }

      const existingTab =
        newWindow || args.newTab === true || protectedPersonalTab
          ? null
          : explicitTab || pickBestMatch(url, candidateTabs);
      if (existingTab?.id !== undefined) {
        await checkSiteTab(existingTab.id);
        if (sessionId && typeof existingTab.id === 'number') {
          sessionTabAffinity.setAffinity(sessionId, existingTab.id);
        }
        console.log(
          `URL already open in Tab ID: ${existingTab.id}, Window ID: ${existingTab.windowId}`,
        );
        // Update URL when explicit tab specified or when existingTab URL differs from requested url
        if (typeof existingTab.id === 'number' && (explicitTab || existingTab.url !== url)) {
          const existingTabId = existingTab.id;
          await this.navigateAndWait(
            existingTabId,
            () => {
              dispatched(existingTab, false);
              return chrome.tabs.update(existingTabId, { url });
            },
            context,
          );
          const verifiedTab = await checkSiteTab(existingTabId);
          if (verifiedTab) Object.assign(existingTab, verifiedTab);
        }

        if (typeof existingTab.id === 'number') {
          if (autoGroup) {
            await tabGroupManager
              .ensureAgentTabGroup(existingTab.id, {
                title: args.groupTitle,
                color: args.groupColor,
                windowId: existingTab.windowId,
              })
              .catch(() => {});
          }
          if (!scoped) void tabFaviconManager.setAgentFavicon(existingTab.id).catch(() => {});

          if (args.dismissOverlays && !scoped) {
            try {
              const dismissRes = await executeInPage(
                { tabId: existingTab.id },
                'inPageDismissOverlays',
                [],
              );
              const count = dismissRes?.[0]?.result?.dismissedCount ?? 0;
              if (count > 0) {
                await waitForPageSettle(existingTab.id, { timeoutMs: 500 }).catch(() => {});
              } else {
                await new Promise((r) => setTimeout(r, 100));
              }
            } catch {}
          }
        }

        // Optionally bring to foreground only if background is explicitly false (P0-1)
        await this.ensureFocus(existingTab, {
          activate: background === false,
          focusWindow: background === false,
        });

        console.log(`Activated existing Tab ID: ${existingTab.id}`);
        // Get updated tab information and return it
        const updatedTab = await chrome.tabs.get(existingTab.id);
        const pendingUrl = updatedTab.pendingUrl;
        const navigationPending =
          updatedTab.status === 'loading' || Boolean(pendingUrl && pendingUrl !== updatedTab.url);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: navigationPending
                  ? 'Navigation started; page still loading'
                  : 'Activated existing tab',
                ...tabReceipt(updatedTab, false, { url: pendingUrl || updatedTab.url || url }),
                ...(navigationPending ? { navigationPending: true, status: 'loading' } : {}),
              }),
            },
          ],
          isError: false,
        };
      }

      // 2. If URL is not already open, decide how to open it based on options
      let agentWindowPreference: string | undefined;
      try {
        const stored = await chrome.storage.local.get('agentWindowMode');
        agentWindowPreference = stored?.agentWindowMode;
      } catch {}

      const openInNewWindow =
        newWindow ||
        agentWindowPreference === 'window' ||
        typeof width === 'number' ||
        typeof height === 'number';

      if (openInNewWindow) {
        console.log('Opening URL in a new window.');

        // Create new window (default focused: false to never steal user focus)
        const newWindow = await this.createWindowQuietly({
          url: url,
          width: typeof width === 'number' ? width : DEFAULT_WINDOW_WIDTH,
          height: typeof height === 'number' ? height : DEFAULT_WINDOW_HEIGHT,
          focused: background === false,
        });

        if (newWindow && newWindow.id !== undefined) {
          console.log(`URL opened in new Window ID: ${newWindow.id}`);

          let firstTab = newWindow.tabs?.[0];
          if (!firstTab?.id) {
            try {
              const queried = await chrome.tabs.query({ windowId: newWindow.id });
              firstTab = queried?.[0];
            } catch {}
          }
          dispatched(firstTab, true, newWindow.id);
          if (sitePolicy) {
            if (firstTab?.id) tabGroupManager.registerAgentTab(firstTab.id);
            if (firstTab?.id) await this.waitForTabNavigationComplete(firstTab.id, true);
            firstTab = await checkSiteTab(firstTab?.id, true);
          }
          if (firstTab?.id && sessionId) {
            sessionTabAffinity.setAffinity(sessionId, firstTab.id);
          }
          if (firstTab?.id) {
            tabGroupManager.registerAgentTab(firstTab.id);
            if (args.autoGroup !== false) {
              await tabGroupManager
                .ensureAgentTabGroup(firstTab.id, {
                  title: args.groupTitle,
                  color: args.groupColor,
                  windowId: newWindow.id,
                })
                .catch(() => {});
            }
            if (!scoped) void tabFaviconManager.setAgentFavicon(firstTab.id).catch(() => {});
            if (!sitePolicy) await this.waitForTabNavigationComplete(firstTab.id, scoped);
            if (args.dismissOverlays && !scoped) {
              try {
                const dismissRes = await executeInPage(
                  { tabId: firstTab.id },
                  'inPageDismissOverlays',
                  [],
                );
                const count = dismissRes?.[0]?.result?.dismissedCount ?? 0;
                if (count > 0) {
                  await waitForPageSettle(firstTab.id, { timeoutMs: 500 }).catch(() => {});
                } else {
                  await new Promise((r) => setTimeout(r, 100));
                }
              } catch {}
            }
          }

          let resolvedTabUrl = firstTab?.url || (firstTab as any)?.pendingUrl;
          if (!resolvedTabUrl && firstTab?.id !== undefined) {
            try {
              const freshTab = await chrome.tabs.get(firstTab.id);
              resolvedTabUrl = freshTab?.url || freshTab?.pendingUrl;
            } catch {}
          }
          const finalUrl = resolvedTabUrl || url;

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  message: 'Opened URL in new window',
                  ...tabReceipt(firstTab, true, { windowId: newWindow.id, url: finalUrl }),
                  tabs: newWindow.tabs
                    ? newWindow.tabs.map((tab) => ({
                        tabId: tab.id,
                        url:
                          (tab.id === firstTab?.id ? finalUrl : undefined) ||
                          tab.url ||
                          (tab as any).pendingUrl ||
                          url,
                      }))
                    : firstTab?.id !== undefined
                      ? [{ tabId: firstTab.id, url: finalUrl }]
                      : [],
                }),
              },
            ],
            isError: false,
          };
        }
      } else {
        console.log('Opening URL in the last active window.');
        // Try to open a new tab in the specified window, otherwise the most recently active window
        let targetWindow: chrome.windows.Window | null = null;
        if (typeof windowId === 'number') {
          targetWindow = await chrome.windows.get(windowId, { populate: false });
        }
        if (!targetWindow) {
          targetWindow = await chrome.windows.getLastFocused({ populate: false });
        }

        if (targetWindow && targetWindow.id !== undefined) {
          console.log(`Found target Window ID: ${targetWindow.id}`);

          tabGroupManager.beginAgentTabCreation();
          let newTab: chrome.tabs.Tab;
          try {
            newTab = await chrome.tabs.create({
              url: url,
              windowId: targetWindow.id,
              active: background === false,
            });
          } finally {
            tabGroupManager.endAgentTabCreation((newTab! as any)?.id);
          }
          dispatched(newTab, true, targetWindow.id);
          if (sitePolicy) {
            if (newTab.id) await this.waitForTabNavigationComplete(newTab.id, true);
            newTab = (await checkSiteTab(newTab.id, true)) ?? newTab;
          }
          if (newTab.id) {
            if (args.autoGroup !== false) {
              await tabGroupManager
                .ensureAgentTabGroup(newTab.id, {
                  title: args.groupTitle,
                  color: args.groupColor,
                  windowId: targetWindow.id,
                })
                .catch(() => {});
            }
            if (!scoped) void tabFaviconManager.setAgentFavicon(newTab.id).catch(() => {});
            if (!sitePolicy) await this.waitForTabNavigationComplete(newTab.id, scoped);
            if (args.dismissOverlays && !scoped) {
              try {
                const dismissRes = await executeInPage(
                  { tabId: newTab.id },
                  'inPageDismissOverlays',
                  [],
                );
                const count = dismissRes?.[0]?.result?.dismissedCount ?? 0;
                if (count > 0) {
                  await waitForPageSettle(newTab.id, { timeoutMs: 500 }).catch(() => {});
                } else {
                  await new Promise((r) => setTimeout(r, 100));
                }
              } catch {}
            }
          }
          if (sessionId && newTab.id) {
            sessionTabAffinity.setAffinity(sessionId, newTab.id);
          }
          if (background === false) {
            await chrome.windows.update(targetWindow.id, { focused: true });
          }

          console.log(
            `URL opened in new Tab ID: ${newTab.id} in existing Window ID: ${targetWindow.id}`,
          );

          let resolvedTabUrl = newTab.url || (newTab as any).pendingUrl;
          if (!resolvedTabUrl && newTab.id !== undefined) {
            try {
              const freshTab = await chrome.tabs.get(newTab.id);
              resolvedTabUrl = freshTab?.url || freshTab?.pendingUrl;
            } catch {}
          }
          const finalUrl = resolvedTabUrl || url;

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  message: 'Opened URL in new tab in existing window',
                  ...tabReceipt(newTab, true, { windowId: targetWindow.id, url: finalUrl }),
                }),
              },
            ],
            isError: false,
          };
        } else {
          // In rare cases, if there's no recently active window (e.g., browser just started with no windows)
          // Fall back to opening in a new window
          console.warn('No last focused window found, falling back to creating a new window.');

          const fallbackWindow = await this.createWindowQuietly({
            url: url,
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            focused: background === false,
          });

          if (fallbackWindow && fallbackWindow.id !== undefined) {
            console.log(`URL opened in fallback new Window ID: ${fallbackWindow.id}`);
            for (const createdTab of fallbackWindow.tabs || []) {
              if (typeof createdTab.id === 'number')
                tabGroupManager.registerAgentTab(createdTab.id);
            }
            let fallbackTab = fallbackWindow.tabs?.[0];
            dispatched(fallbackTab, true, fallbackWindow.id);
            if (sitePolicy) {
              if (fallbackTab?.id) await this.waitForTabNavigationComplete(fallbackTab.id, true);
              fallbackTab = await checkSiteTab(fallbackTab?.id, true);
            }
            const fallbackUrl = fallbackTab?.url || (fallbackTab as any)?.pendingUrl || url;

            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    success: true,
                    message: 'Opened URL in new window',
                    ...tabReceipt(fallbackTab, true, {
                      windowId: fallbackWindow.id,
                      url: fallbackUrl,
                    }),
                    tabs: fallbackWindow.tabs
                      ? fallbackWindow.tabs.map((tab) => ({
                          tabId: tab.id,
                          url: tab.url || (tab as any).pendingUrl || url,
                        }))
                      : [],
                  }),
                },
              ],
              isError: false,
            };
          }
        }
      }

      // If all attempts fail, return a generic error
      return createErrorResponse('Failed to open URL: Unknown error occurred');
    } catch (error) {
      if (error instanceof AgentSitePolicyError)
        return agentSitePolicyResult(error, dispatchReceipt !== undefined, dispatchReceipt);
      if (error instanceof TaskDomainPolicyError) {
        return createErrorResponse(
          JSON.stringify({
            success: false,
            code: error.code,
            status: 'blocked',
            dispatched: false,
            retry: false,
            error: error.message,
          }),
        );
      }
      if (chrome.runtime?.lastError) {
        console.error(`Chrome API Error: ${chrome.runtime.lastError.message}`, error);
        return createErrorResponse(`Chrome API Error: ${chrome.runtime.lastError.message}`);
      } else {
        console.error('Error in navigate:', error);
        return createErrorResponse(
          `Error navigating to URL: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}
export const navigateTool = new NavigateTool();

interface CloseTabsToolParams {
  tabIds?: number[];
  tabId?: number;
  url?: string;
  confirm?: boolean;
  sessionId?: string;
  sessionContext?: string;
  allManagedGroups?: boolean;
  expectedTabs?: Array<{
    tabId: number;
    documentId: string;
    browserInstanceId: string;
  }>;
}

/**
 * Tool for closing browser tabs
 */
class CloseTabsTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.CLOSE_TABS;

  private async removeTabsCleanly(target: number | number[], preservePage = false): Promise<void> {
    const tabIds = Array.isArray(target) ? target : [target];
    const settleBestEffort = (promise: Promise<unknown>, ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        promise.then(
          () => {
            clearTimeout(timer);
            resolve();
          },
          () => {
            clearTimeout(timer);
            resolve();
          },
        );
      });
    if (!preservePage)
      for (const tid of tabIds) await settleBestEffort(tabFaviconManager.restoreFavicon(tid), 500);
    await settleBestEffort(tabGroupManager.detachManagedTabsBeforeClose(tabIds), 1000);

    const tabSet = new Set(tabIds);
    const acceptBeforeUnload = (tid: number, sessionId?: string) => {
      void cdpSessionManager
        .sendFrameCommand(tid, sessionId, 'Page.handleJavaScriptDialog', { accept: true })
        .catch(() => {});
    };
    const observer = (tid: number, method: string, params: any, source?: any) => {
      if (
        tabSet.has(tid) &&
        method === 'Page.javascriptDialogOpening' &&
        params?.type === 'beforeunload'
      ) {
        acceptBeforeUnload(tid, source?.sessionId);
      }
    };

    cdpSessionManager.addCdpEventObserver(observer);
    for (const tid of tabIds) {
      for (const dlg of cdpSessionManager.getPendingDialogs(tid)) {
        if (dlg.type === 'beforeunload') {
          acceptBeforeUnload(tid, dlg.sessionId);
        }
      }
    }

    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const attachedForClose: number[] = [];
    try {
      const removePromise = Promise.resolve(chrome.tabs.remove(target as any));
      const timeoutPromise = new Promise<never>((_, reject) => {
        fallbackTimer = setTimeout(async () => {
          for (const tid of tabIds) {
            if (settled) return;
            if (cdpSessionManager.isAttached(tid)) {
              acceptBeforeUnload(tid);
              continue;
            }
            if (typeof chrome?.debugger?.attach !== 'function') continue;
            try {
              await chrome.debugger.attach({ tabId: tid }, '1.3');
              if (settled) {
                if (typeof chrome?.debugger?.detach === 'function') {
                  await settleBestEffort(
                    Promise.resolve(chrome.debugger.detach({ tabId: tid })),
                    500,
                  );
                }
                return;
              }
              attachedForClose.push(tid);
              await chrome.debugger.sendCommand({ tabId: tid }, 'Page.enable', {}).catch(() => {});
              await chrome.debugger
                .sendCommand({ tabId: tid }, 'Page.handleJavaScriptDialog', { accept: true })
                .catch(() => {});
            } catch {}
          }
        }, 600);
        timeoutTimer = setTimeout(() => {
          reject(
            new Error(
              `Timed out closing tab(s) ${tabIds.join(', ')} (blocked by beforeunload or native dialog)`,
            ),
          );
        }, 5000);
      });
      await Promise.race([removePromise, timeoutPromise]);
    } finally {
      settled = true;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      cdpSessionManager.removeCdpEventObserver(observer);
      for (const tid of attachedForClose) {
        if (typeof chrome?.debugger?.detach === 'function') {
          await settleBestEffort(Promise.resolve(chrome.debugger.detach({ tabId: tid })), 500);
        }
      }
    }

    await tabGroupManager.cleanupEmptyOrOrphanGroups().catch(() => {});
    setTimeout(() => {
      tabGroupManager.cleanupEmptyOrOrphanGroups().catch(() => {});
    }, 150);
  }

  async execute(args: CloseTabsToolParams, context?: ToolCallContext): Promise<ToolResult> {
    const rawTabIds = args.tabIds ?? (typeof args.tabId === 'number' ? [args.tabId] : undefined);
    const tabIds = Array.isArray(rawTabIds)
      ? rawTabIds
      : typeof rawTabIds === 'number'
        ? [rawTabIds]
        : undefined;
    const { url } = args;
    const sessionId = args.sessionId || args.sessionContext;
    let urlPattern = url;
    const sitePolicy = context?.agentSitePolicy;
    const checkSite = (tab: chrome.tabs.Tab | null) => {
      if (sitePolicy) assertAgentSiteTab(sitePolicy, tab ?? undefined);
    };
    console.log(`Attempting to close tabs with options:`, args);

    try {
      if (args.expectedTabs && (!tabIds?.length || url || args.allManagedGroups === true)) {
        return createErrorResponse(
          'Expected tab identities require explicit tabIds and cannot be combined with URL or managed-group selectors',
        );
      }
      if (args.allManagedGroups === true || (args as any).agentGroups === true) {
        if (sitePolicy)
          throw new AgentSitePolicyError(
            'Bulk tab closure has no verified target under the BrowserPaw site policy. Choose explicit tab IDs.',
          );
        const closedCount = await tabGroupManager.closeAllManagedGroups();
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: `Closed all Agent managed tab groups (${closedCount} groups closed)`,
                closedCount,
              }),
            },
          ],
          isError: false,
        };
      }

      // If URL is provided, close all tabs matching that URL
      if (urlPattern) {
        console.log(`Searching for tabs with URL: ${url}`);
        const isIpOrPort = (uStr: string) => {
          try {
            const u = new URL(uStr);
            if (u.port && u.port !== '80' && u.port !== '443') return true;
            const h = u.hostname.toLowerCase();
            return (
              h === 'localhost' ||
              h === '127.0.0.1' ||
              /^(\d{1,3}\.){3}\d{1,3}$/.test(h) ||
              h.includes(':')
            );
          } catch {
            return false;
          }
        };

        let tabs: chrome.tabs.Tab[] = [];
        if (isIpOrPort(urlPattern) || urlPattern.startsWith('file://')) {
          const allTabs = await chrome.tabs.query({});
          try {
            const targetUrl = new URL(urlPattern);
            const targetHost = targetUrl.host.toLowerCase();
            const targetPath = targetUrl.pathname.replace(/\/+$/, '');
            tabs = allTabs.filter((t) => {
              if (!t.url) return false;
              try {
                const tu = new URL(t.url);
                if (tu.host.toLowerCase() !== targetHost) return false;
                if (!targetPath || targetPath === '') return true;
                const tuPath = tu.pathname.replace(/\/+$/, '');
                return tuPath.startsWith(targetPath) || targetPath.startsWith(tuPath);
              } catch {
                return false;
              }
            });
          } catch {
            tabs = allTabs.filter(
              (t) => t.url && (t.url === urlPattern || t.url.startsWith(urlPattern!)),
            );
          }
        } else {
          try {
            if (!urlPattern.includes('*')) {
              try {
                const u = new URL(urlPattern);
                const basePath = u.pathname || '/';
                urlPattern = `${u.protocol}//${u.host}${basePath}*`;
              } catch {
                urlPattern = urlPattern.endsWith('*') ? urlPattern : `${urlPattern}*`;
              }
            }
          } catch {
            if (!urlPattern.startsWith('file://')) {
              urlPattern = urlPattern.endsWith('*') ? urlPattern : `${urlPattern}*`;
            }
          }

          try {
            tabs = await chrome.tabs.query({ url: urlPattern });
          } catch {
            tabs = [];
          }

          if (!tabs || tabs.length === 0) {
            const allTabs = await chrome.tabs.query({});
            const cleanPattern = urlPattern.replace(/\*+$/, '');
            tabs = allTabs.filter((t) => {
              if (!t.url) return false;
              if (t.url === cleanPattern || t.url.startsWith(cleanPattern)) {
                return true;
              }
              try {
                const tu = new URL(t.url);
                const pu = new URL(cleanPattern);
                return (
                  tu.origin === pu.origin &&
                  (tu.pathname === pu.pathname || tu.pathname.startsWith(pu.pathname))
                );
              } catch {
                return false;
              }
            });
          }
        }

        if ((!tabs || tabs.length === 0) && urlPattern && urlPattern.startsWith('file://')) {
          const targetPattern = urlPattern;
          const allTabs = await chrome.tabs.query({});
          tabs = allTabs.filter(
            (t) =>
              t.url &&
              (t.url === targetPattern ||
                (targetPattern.endsWith('*') && t.url.startsWith(targetPattern.slice(0, -1)))),
          );
        }

        if (!tabs || tabs.length === 0) {
          console.log(`No tabs found with URL pattern: ${urlPattern}`);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: false,
                  message: `No tabs found with URL pattern: ${urlPattern}`,
                  closedCount: 0,
                }),
              },
            ],
            isError: false,
          };
        }

        console.log(`Found ${tabs.length} tabs with URL pattern: ${urlPattern}`);
        const tabIdsToClose = tabs
          .map((tab) => tab.id)
          .filter((id): id is number => id !== undefined);

        if (tabIdsToClose.length === 0) {
          return createErrorResponse('Found tabs but could not get their IDs');
        }

        for (const tab of tabs) checkSite(tab);
        await this.removeTabsCleanly(tabIdsToClose);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: `Closed ${tabIdsToClose.length} tabs with URL: ${url}`,
                closedCount: tabIdsToClose.length,
                closedTabIds: tabIdsToClose,
              }),
            },
          ],
          isError: false,
        };
      }

      // If tabIds are provided, close those tabs
      if (tabIds && tabIds.length > 0) {
        console.log(`Closing tabs with IDs: ${tabIds.join(', ')}`);

        // Verify that all tabIds exist
        const existingTabs = await Promise.all(
          tabIds.map(async (tabId) => {
            try {
              return await chrome.tabs.get(tabId);
            } catch (error) {
              console.warn(`Tab with ID ${tabId} not found`);
              return null;
            }
          }),
        );

        const validTabIds = existingTabs
          .filter((tab): tab is chrome.tabs.Tab => tab !== null)
          .map((tab) => tab.id)
          .filter((id): id is number => id !== undefined);

        if (args.expectedTabs) {
          const expectedIds = new Set(args.expectedTabs.map((item) => item.tabId));
          if (
            expectedIds.size !== tabIds.length ||
            tabIds.some((tabId) => !expectedIds.has(tabId)) ||
            args.expectedTabs.length !== expectedIds.size
          ) {
            return createErrorResponse('Expected tab identities must exactly match tabIds');
          }
          await tabGroupManager.ensureStorageLoaded();
          const browserInstanceId = await getBrowserInstanceId();
          for (const expected of args.expectedTabs) {
            if (
              !Number.isInteger(expected.tabId) ||
              expected.tabId <= 0 ||
              !expected.documentId ||
              !expected.browserInstanceId
            ) {
              return createErrorResponse('Expected tab identity is malformed');
            }
            if (expected.browserInstanceId !== browserInstanceId) {
              return createErrorResponse(
                `Refusing to close tab ${expected.tabId}: browser identity changed`,
              );
            }
            if (!tabGroupManager.isAgentTab(expected.tabId)) {
              return createErrorResponse(
                `Refusing to close tab ${expected.tabId}: page is no longer agent-owned`,
              );
            }
            let frame: chrome.webNavigation.GetFrameResultDetails | null = null;
            try {
              frame =
                (await chrome.webNavigation.getFrame({
                  tabId: expected.tabId,
                  frameId: 0,
                })) || null;
            } catch {}
            if (!frame?.documentId || frame.documentId !== expected.documentId) {
              return createErrorResponse(
                `Refusing to close tab ${expected.tabId}: document identity changed`,
              );
            }
          }
        }

        if (validTabIds.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: false,
                  message: 'None of the provided tab IDs exist',
                  closedCount: 0,
                }),
              },
            ],
            isError: false,
          };
        }

        if (!args.expectedTabs) for (const tab of existingTabs) checkSite(tab);
        await this.removeTabsCleanly(validTabIds, Boolean(sitePolicy && args.expectedTabs));

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: `Closed ${validTabIds.length} tabs`,
                closedCount: validTabIds.length,
                closedTabIds: validTabIds,
                invalidTabIds: tabIds.filter((id) => !validTabIds.includes(id)),
              }),
            },
          ],
          isError: false,
        };
      }

      // If no tabIds or URL provided, protect active tab against accidental closure
      // Require either session tab affinity or explicit confirmation
      const affinityTab = sessionId ? await sessionTabAffinity.resolveSessionTab(sessionId) : null;
      let targetTabId = affinityTab?.id;
      if (!targetTabId) {
        if (args.confirm !== true) {
          return createErrorResponse(
            'No tabIds or url specified. To close the current active tab, pass confirm: true or specify tabIds explicitly to prevent unintended tab destruction.',
          );
        }
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!activeTab || !activeTab.id) {
          return createErrorResponse('No active tab found');
        }
        checkSite(activeTab);
        targetTabId = activeTab.id;
      } else {
        checkSite(affinityTab);
      }

      await this.removeTabsCleanly(targetTabId);
      if (sessionId && affinityTab?.id === targetTabId) {
        sessionTabAffinity.removeAffinity(sessionId);
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              message: `Closed ${affinityTab ? 'session tab' : 'active tab'}`,
              closedCount: 1,
              closedTabIds: [targetTabId],
            }),
          },
        ],
        isError: false,
      };
    } catch (error) {
      if (error instanceof AgentSitePolicyError) return agentSitePolicyResult(error);
      console.error('Error in CloseTabsTool.execute:', error);
      return createErrorResponse(
        `Error closing tabs: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const closeTabsTool = new CloseTabsTool();

interface SwitchTabToolParams {
  tabId: number;
  windowId?: number;
  background?: boolean;
  focusWindow?: boolean;
}

/**
 * Tool for switching the active tab
 */
class SwitchTabTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.SWITCH_TAB;

  async execute(args: SwitchTabToolParams): Promise<ToolResult> {
    const rawTabId = (args as any)?.tabId;
    const targetTabId =
      typeof rawTabId === 'number' && Number.isInteger(rawTabId)
        ? rawTabId
        : typeof rawTabId === 'string' && /^\d+$/.test(rawTabId.trim())
          ? parseInt(rawTabId.trim(), 10)
          : undefined;

    if (targetTabId === undefined) {
      return createErrorResponse('Valid integer tabId is required to switch tab.');
    }

    const rawWindowId = (args as any)?.windowId;
    const windowId =
      typeof rawWindowId === 'number' && Number.isInteger(rawWindowId)
        ? rawWindowId
        : typeof rawWindowId === 'string' && /^\d+$/.test(rawWindowId.trim())
          ? parseInt(rawWindowId.trim(), 10)
          : undefined;

    console.log(`Attempting to switch to tab ID: ${targetTabId} in window ID: ${windowId}`);

    try {
      const existingTab = await chrome.tabs.get(targetTabId).catch(() => null);
      if (!existingTab || !existingTab.id) {
        return createErrorResponse(`Tab with ID ${targetTabId} not found.`);
      }

      // Activation is the whole point of this tool: without it the call was a
      // no-op that still reported success, so agents could not tell that the
      // target tab was never brought forward (and CDP input kept going to the
      // previously active tab). Activate unless the caller explicitly opts out
      // with background: true.
      // Default is "activate": only an explicit background:true opts out.
      const keepBackground = args.background === true;
      if (!keepBackground) {
        await chrome.tabs.update(targetTabId, { active: true });
        // Only focus window if caller explicitly asked for it via focusWindow: true.
        // Never steal OS desktop focus by default.
        if (args.focusWindow === true) {
          const resolvedWindowId = windowId ?? existingTab.windowId;
          if (typeof resolvedWindowId === 'number') {
            try {
              const win = await chrome.windows.get(resolvedWindowId);
              if (win.state === 'minimized') {
                await chrome.windows.update(resolvedWindowId, {
                  state: 'maximized',
                  focused: true,
                });
              } else {
                await chrome.windows.update(resolvedWindowId, { focused: true });
              }
            } catch (focusErr) {
              console.warn('switch_tab: window focus failed (tab still activated):', focusErr);
            }
          }
        }
      }

      const updatedTab = (await chrome.tabs.get(targetTabId).catch(() => null)) ?? existingTab;
      const sessionId = (args as any)?.sessionId || (args as any)?.sessionContext;
      if (sessionId && updatedTab?.id) {
        sessionTabAffinity.setAffinity(sessionId, updatedTab.id);
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              message: keepBackground
                ? `Tab ID ${targetTabId} resolved (background: true, not activated)`
                : `Activated tab ID: ${targetTabId}`,
              ...tabReceipt(updatedTab, false),
              activated: !keepBackground,
              active: updatedTab.active ?? false,
            }),
          },
        ],
        isError: false,
      };
    } catch (error) {
      if (chrome.runtime.lastError) {
        console.warn(`Chrome API Error: ${chrome.runtime.lastError.message}`, error);
        return createErrorResponse(`Chrome API Error: ${chrome.runtime.lastError.message}`);
      } else {
        console.warn('Warning in SwitchTabTool.execute:', error);
        return createErrorResponse(
          `Error switching tab: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

export const switchTabTool = new SwitchTabTool();
