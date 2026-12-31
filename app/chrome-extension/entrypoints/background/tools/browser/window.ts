import { createErrorResponse, type ToolCallContext, type ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { scrubUrl } from '@/utils/url-sanitizer';
import { tabGroupManager } from './tab-group-manager';
import { getBrowserInstanceId } from '@/utils/browser-identity';
import { downloadsWatchdog } from '../../watchdogs/downloads-watchdog';
import { assertAgentSiteTab, type AgentSitePolicy } from '@/common/agent-policy';

function isTabAllowed(policy: AgentSitePolicy | undefined, tab: chrome.tabs.Tab): boolean {
  if (!policy) return true;
  try {
    assertAgentSiteTab(policy, tab);
    return true;
  } catch {
    return false;
  }
}

interface WindowToolArgs {
  tabIds?: unknown;
  relatedToTabIds?: unknown;
}

function parseTabIdList(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const result: number[] = [];
  for (const item of raw) {
    if (typeof item === 'number' && Number.isInteger(item) && item > 0) {
      result.push(item);
    }
  }
  return result;
}

class WindowTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.GET_WINDOWS_AND_TABS;
  async execute(args?: unknown, context?: ToolCallContext): Promise<ToolResult> {
    try {
      let sourceDownloads = false;
      const typedArgs = (args && typeof args === 'object' ? args : {}) as WindowToolArgs;
      const requestedTabIds = parseTabIdList(typedArgs.tabIds);
      const requestedRelatedIds = parseTabIdList(typedArgs.relatedToTabIds);
      const scopedQuery = requestedTabIds.length > 0 || requestedRelatedIds.length > 0;
      const directTabLookup =
        requestedTabIds.length > 0 &&
        requestedRelatedIds.length === 0 &&
        typeof chrome.tabs?.get === 'function' &&
        typeof chrome.windows?.get === 'function';
      const uniqueRequestedTabIds = directTabLookup ? [...new Set(requestedTabIds)] : [];
      const sitePolicy = context?.agentSitePolicy;

      const documents = new Map<number, { documentId: string; navigationError?: true }>();
      const trackDocument = (
        tabId: number,
        frame: chrome.webNavigation.GetFrameResultDetails | null | undefined,
      ) => {
        if (!frame?.documentId) return;
        documents.set(tabId, {
          documentId: frame.documentId,
          ...(frame.errorOccurred === true ? { navigationError: true } : {}),
        });
      };
      const [, , browserInstanceId, windowsOrDirectTabs] = await Promise.all([
        tabGroupManager.ensureStorageLoaded(),
        downloadsWatchdog
          .ensureReady()
          .then(() => {
            sourceDownloads = downloadsWatchdog.sourceTrackingAvailable;
          })
          .catch(() => {
            // Inventory remains usable; source-scoped download calls must fail closed.
          }),
        getBrowserInstanceId(),
        directTabLookup
          ? Promise.all(
              uniqueRequestedTabIds.map(async (tabId) => {
                const [tab, frame] = await Promise.all([
                  chrome.tabs.get(tabId).catch(() => null),
                  typeof chrome.webNavigation?.getFrame === 'function'
                    ? Promise.resolve(chrome.webNavigation.getFrame({ tabId, frameId: 0 })).catch(
                        () => null,
                      )
                    : Promise.resolve(null),
                ]);
                if (tab && isTabAllowed(sitePolicy, tab)) trackDocument(tabId, frame);
                return tab;
              }),
            )
          : chrome.windows.getAll({ populate: true }),
      ]);

      let totalWindowCount = 0;
      let visibleWindows: chrome.windows.Window[];
      if (directTabLookup) {
        const allowedTabs = (windowsOrDirectTabs as Array<chrome.tabs.Tab | null>).filter(
          (tab): tab is chrome.tabs.Tab => tab !== null && isTabAllowed(sitePolicy, tab),
        );
        const tabsByWindow = new Map<number, chrome.tabs.Tab[]>();
        for (const tab of allowedTabs) {
          const windowId = typeof tab.windowId === 'number' ? tab.windowId : 0;
          let list = tabsByWindow.get(windowId);
          if (!list) {
            list = [];
            tabsByWindow.set(windowId, list);
          }
          list.push(tab);
        }
        const windowEntries = await Promise.all(
          Array.from(tabsByWindow.entries()).map(async ([windowId, tabs]) => {
            const windowInfo =
              windowId > 0 ? await chrome.windows.get(windowId).catch(() => null) : null;
            return {
              ...(windowInfo ?? { id: windowId, focused: false, state: 'normal' as const }),
              id: windowInfo?.id ?? windowId,
              tabs,
            } as chrome.windows.Window;
          }),
        );
        visibleWindows = windowEntries;
        totalWindowCount = visibleWindows.length;
      } else {
        const windows = windowsOrDirectTabs as chrome.windows.Window[];
        totalWindowCount = windows.length;
        visibleWindows = windows.map((window) => ({
          ...window,
          tabs: (window.tabs || []).filter((tab) => isTabAllowed(sitePolicy, tab)),
        }));

        if (scopedQuery) {
          const selectedTabIds = new Set<number>(requestedTabIds);
          const relatedOpenerIds = new Set<number>(requestedRelatedIds);
          if (relatedOpenerIds.size > 0) {
            let expanded = true;
            while (expanded) {
              expanded = false;
              for (const window of visibleWindows) {
                for (const tab of window.tabs || []) {
                  if (
                    typeof tab.id === 'number' &&
                    typeof tab.openerTabId === 'number' &&
                    relatedOpenerIds.has(tab.openerTabId) &&
                    !selectedTabIds.has(tab.id)
                  ) {
                    selectedTabIds.add(tab.id);
                    relatedOpenerIds.add(tab.id);
                    expanded = true;
                  }
                }
              }
            }
          }
          visibleWindows = visibleWindows
            .map((window) => ({
              ...window,
              tabs: (window.tabs || []).filter(
                (tab) => typeof tab.id === 'number' && selectedTabIds.has(tab.id),
              ),
            }))
            .filter((window) => window.tabs.length > 0);
        }

        await Promise.all(
          visibleWindows.flatMap((window) =>
            (window.tabs || []).map(async (tab) => {
              if (typeof tab.id !== 'number') return;
              try {
                const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
                trackDocument(tab.id, frame);
              } catch {
                // Restricted or closing pages have no verifiable document identity.
              }
            }),
          ),
        );
      }
      let tabCount = 0;

      const structuredWindows = visibleWindows.map((window) => {
        const tabs =
          window.tabs?.map((tab) => {
            tabCount++;
            return {
              tabId: tab.id || 0,
              ...documents.get(tab.id || 0),
              openerTabId: tab.openerTabId,
              url: scrubUrl(tab.url || ''),
              pendingUrl: tab.pendingUrl ? scrubUrl(tab.pendingUrl) : null,
              title: tab.title || '',
              active: tab.active || false,
              ...(typeof tab.groupId === 'number' && tab.groupId >= 0
                ? { groupId: tab.groupId }
                : {}),
              ...(tab.pinned ? { pinned: true } : {}),
              ...(typeof tab.incognito === 'boolean' ? { incognito: tab.incognito } : {}),
              // 'unloaded'/'loading'/'complete' distinguishes blank placeholders
              // from real pages when debugging why input silently misses a tab.
              status: tab.status || 'unknown',
              // discardable = tab dropped from memory; a strong hint that the
              // renderer is not live and CDP input will not be acked.
              discarded: tab.discarded ?? false,
              downloads: sourceDownloads ? downloadsWatchdog.getPageDownloads(tab.id || 0) : [],
              isAgentManaged:
                typeof tab.id === 'number' ? tabGroupManager.isAgentTab(tab.id) : false,
            };
          }) || [];

        return {
          windowId: window.id || 0,
          // Window geometry/state make occlusion observable: a minimized or
          // fully covered window is why CDP input can be dropped silently.
          focused: window.focused ?? false,
          state: window.state || 'normal',
          bounds: {
            left: window.left ?? null,
            top: window.top ?? null,
            width: window.width ?? null,
            height: window.height ?? null,
          },
          tabs: tabs,
        };
      });

      const result = {
        browserInstanceId,
        capabilities: { sourceDownloads, exactTaskNavigation: true, taskDomainPolicy: true },
        windowCount: scopedQuery ? structuredWindows.length : totalWindowCount,
        tabCount: tabCount,
        windows: structuredWindows,
      };

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result),
          },
        ],
        isError: false,
      };
    } catch (error) {
      console.error('Error in WindowTool.execute:', error);
      return createErrorResponse(
        `Error getting windows and tabs information: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const windowTool = new WindowTool();
