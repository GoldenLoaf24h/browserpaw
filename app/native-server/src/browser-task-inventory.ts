import type { DownloadObservation } from 'chrome-mcp-shared';
import type {
  BrowserCall,
  BrowserInventory,
  BrowserTabSnapshot,
  BrowserTask,
  BrowserTaskInventory,
  BrowserTaskPageInventory,
  TaskPage,
} from './browser-task-types';
import {
  pageIdentityVerified as basePageIdentityVerified,
  pageInventory as basePageInventory,
  pendingIdentityCanBeAdopted as basePendingIdentityCanBeAdopted,
  taskInventory as baseTaskInventory,
} from './browser-task-ownership';
import { isDownloadObservation } from './browser-task-downloads';
import { isRecord, parseCallResult, requiredString } from './browser-task-results';

export function pageInventory(page: TaskPage): BrowserTaskPageInventory {
  return {
    ...basePageInventory(page),
    ...(page.navigationPending ? { navigationPending: true } : {}),
    ...(page.pendingUrl ? { pendingUrl: page.pendingUrl } : {}),
  };
}

export function taskInventory(
  task: BrowserTask,
  onlineBrowserInstanceId?: string,
): BrowserTaskInventory {
  const inventory = baseTaskInventory(task, onlineBrowserInstanceId);
  return {
    ...inventory,
    pages: inventory.pages.map((page, index) => {
      const source = task.pages[index];
      return {
        ...page,
        ...(source?.navigationPending ? { navigationPending: true } : {}),
        ...(source?.pendingUrl ? { pendingUrl: source.pendingUrl } : {}),
      };
    }),
  };
}

export function pageIdentityVerified(
  task: BrowserTask,
  page: TaskPage,
  inventory: BrowserInventory,
): boolean {
  return !page.navigationPending && basePageIdentityVerified(task, page, inventory);
}

export function pendingIdentityCanBeAdopted(
  task: BrowserTask,
  page: TaskPage,
  inventory: BrowserInventory,
): boolean {
  if (!page.navigationPending) return basePendingIdentityCanBeAdopted(task, page, inventory);
  const observed = inventory.tabs.find((candidate) => candidate.tabId === page.tabId);
  return Boolean(
    task.browserInstanceId === inventory.browserInstanceId &&
    page.browserInstanceId === inventory.browserInstanceId &&
    observed?.browserInstanceId === inventory.browserInstanceId &&
    observed.documentId &&
    observed.documentId !== page.documentId &&
    (page.ownership !== 'owned' || observed.isAgentManaged === true) &&
    (!page.pendingUrl || observed.url === page.pendingUrl || observed.url !== 'about:blank'),
  );
}

export interface BrowserInventoryScope {
  tabIds?: readonly number[];
  relatedToTabIds?: readonly number[];
}

export async function readBrowserInventory(
  call: BrowserCall,
  sessionId?: string,
  signal?: AbortSignal,
  scope?: BrowserInventoryScope,
): Promise<BrowserInventory> {
  const queryArgs: Record<string, unknown> = {};
  if (scope?.tabIds && scope.tabIds.length > 0) {
    queryArgs.tabIds = [...new Set(scope.tabIds)];
  }
  if (scope?.relatedToTabIds && scope.relatedToTabIds.length > 0) {
    queryArgs.relatedToTabIds = [...new Set(scope.relatedToTabIds)];
  }
  const payload = parseCallResult(
    signal
      ? await call('get_windows_and_tabs', queryArgs, sessionId, signal)
      : await call('get_windows_and_tabs', queryArgs, sessionId),
  );
  const browserInstanceId = requiredString(
    payload.browserInstanceId,
    'browser inventory browserInstanceId',
  );
  if (!Array.isArray(payload.windows)) {
    throw new Error('Browser inventory did not contain windows');
  }
  const tabs: BrowserTabSnapshot[] = [];
  for (const window of payload.windows) {
    if (!isRecord(window) || !Array.isArray(window.tabs)) continue;
    for (const rawTab of window.tabs) {
      if (!isRecord(rawTab)) continue;
      const tabId = rawTab.tabId;
      if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId <= 0) continue;
      tabs.push({
        tabId,
        ...(typeof rawTab.incognito === 'boolean' ? { incognito: rawTab.incognito } : {}),
        ...(typeof rawTab.windowId === 'number'
          ? { windowId: rawTab.windowId }
          : typeof window.windowId === 'number'
            ? { windowId: window.windowId }
            : {}),
        ...(typeof rawTab.openerTabId === 'number' ? { openerTabId: rawTab.openerTabId } : {}),
        url: typeof rawTab.url === 'string' ? rawTab.url : '',
        ...(typeof rawTab.status === 'string' ? { status: rawTab.status } : {}),
        ...(rawTab.pendingUrl === null || typeof rawTab.pendingUrl === 'string'
          ? { pendingUrl: rawTab.pendingUrl }
          : {}),
        ...(typeof rawTab.documentId === 'string' ? { documentId: rawTab.documentId } : {}),
        ...(rawTab.navigationError === true && rawTab.documentId ? { navigationError: true } : {}),
        browserInstanceId:
          typeof rawTab.browserInstanceId === 'string'
            ? rawTab.browserInstanceId
            : browserInstanceId,
        ...(typeof rawTab.isAgentManaged === 'boolean'
          ? { isAgentManaged: rawTab.isAgentManaged }
          : {}),
        downloads: Array.isArray(rawTab.downloads)
          ? rawTab.downloads.filter(
              (item): item is DownloadObservation =>
                isDownloadObservation(item) && item.tabId === tabId,
            )
          : [],
      });
    }
  }
  return {
    browserInstanceId,
    tabs,
    exactTaskNavigation:
      isRecord(payload.capabilities) && payload.capabilities.exactTaskNavigation === true,
    sourceDownloads:
      isRecord(payload.capabilities) && payload.capabilities.sourceDownloads === true,
    taskDomainPolicy:
      isRecord(payload.capabilities) && payload.capabilities.taskDomainPolicy === true,
  };
}

export function assertObservedPage(
  task: BrowserTask,
  page: TaskPage,
  inventory: BrowserInventory,
): void {
  if (pageIdentityVerified(task, page, inventory)) return;

  const canAdopt = pendingIdentityCanBeAdopted(task, page, inventory);
  throw new Error(
    `Tab ${page.tabId} failed browser/document identity verification; refusing to mutate it` +
      (canAdopt
        ? `. Inspect the pending page with browserpaw observe --tab ${page.tabId} --task ${task.id}, then run browserpaw task resume --task ${task.id} --adopt to confirm it.`
        : ''),
  );
}
