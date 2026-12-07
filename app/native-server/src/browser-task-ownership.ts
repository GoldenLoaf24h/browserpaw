import type {
  BrowserInventory,
  BrowserTask,
  BrowserTaskInventory,
  BrowserTaskPageInventory,
  BrowserTaskSummary,
  TaskLedger,
  TaskPage,
  TaskActionEvent,
  TaskTelemetrySummary,
} from './browser-task-types';

export type PageLeaseConflictKind = 'other_task' | 'same_task_duplicate' | 'same_task_existing';

export interface PageLeaseConflict {
  kind: PageLeaseConflictKind;
  taskId: string;
  tabId: number;
  browserInstanceId: string;
  documentId?: string;
}

export function pageInventory(page: TaskPage): BrowserTaskPageInventory {
  return {
    tabId: page.tabId,
    ...(page.openerTabId !== undefined ? { openerTabId: page.openerTabId } : {}),
    ownership: page.ownership,
    state: page.state,
    url: page.url,
    documentId: page.documentId,
    browserInstanceId: page.browserInstanceId,
    ...(page.pendingDocumentId ? { pendingDocumentId: page.pendingDocumentId } : {}),
    ...(page.lastEvalNavigationAdoption
      ? { lastEvalNavigationAdoption: page.lastEvalNavigationAdoption }
      : {}),
    ...(page.viewport ? { viewport: page.viewport } : {}),
    ...(page.recovery ? { recovery: page.recovery } : {}),
  };
}

export function taskInventory(
  task: BrowserTask,
  onlineBrowserInstanceId?: string,
): BrowserTaskInventory {
  const timeline = task.timeline || [];
  const status = taskStaleness(task, Date.now(), onlineBrowserInstanceId);
  return {
    id: task.id,
    name: task.name,
    ...(task.goal ? { goal: task.goal } : {}),
    ...(task.browser ? { browser: task.browser } : {}),
    ...(task.browserInstanceId ? { browserInstanceId: task.browserInstanceId } : {}),
    status: task.status,
    maxPages: task.maxPages,
    ...(task.policy ? { policy: task.policy } : {}),
    ...(task.currentTabId !== undefined ? { currentTabId: task.currentTabId } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
    ...(task.cancelledAt !== undefined ? { cancelledAt: task.cancelledAt } : {}),
    pages: task.pages.map(pageInventory),
    pendingCreations: task.pendingCreations,
    downloads: task.downloads || [],
    timeline,
    telemetrySummary: summarizeTaskTimeline(timeline),
    ageMs: status.ageMs,
    ...(status.stale ? { stale: true, staleReason: status.reason } : {}),
  };
}

export function summarizeTaskTimeline(events: TaskActionEvent[]): TaskTelemetrySummary {
  let failedCount = 0;
  let unknownCount = 0;
  let totalActionMs = 0;
  let slowest: TaskTelemetrySummary['slowestAction'];
  for (const event of events) {
    totalActionMs += Math.max(0, event.durationMs || 0);
    if (event.outcome === 'failed' || event.outcome === 'blocked') failedCount += 1;
    else if (event.outcome === 'unknown') unknownCount += 1;
    if (!slowest || event.durationMs > slowest.durationMs) {
      slowest = {
        requestId: event.requestId,
        action: event.action,
        durationMs: event.durationMs,
      };
    }
  }
  return {
    actionCount: events.length,
    failedCount,
    unknownCount,
    totalActionMs,
    ...(slowest ? { slowestAction: slowest } : {}),
  };
}

export function latestLedgerBrowserInstanceId(tasks: readonly BrowserTask[]): string | undefined {
  let latestId: string | undefined;
  let latestTimestamp = -1;
  for (const task of tasks) {
    for (const page of task.pages) {
      if (!page.browserInstanceId) continue;
      const ts = Math.max(page.lastVerifiedAt ?? 0, page.openedAt ?? 0);
      if (ts > latestTimestamp) {
        latestTimestamp = ts;
        latestId = page.browserInstanceId;
      }
    }
    if (task.browserInstanceId) {
      const ts =
        task.status === 'cancelled'
          ? task.createdAt
          : (task.finishedAt ?? task.updatedAt ?? task.createdAt);
      if (ts > latestTimestamp) {
        latestTimestamp = ts;
        latestId = task.browserInstanceId;
      }
    }
  }
  return latestId;
}

export function taskSummary(
  task: BrowserTask,
  onlineBrowserInstanceId?: string,
): BrowserTaskSummary {
  const status = taskStaleness(task, Date.now(), onlineBrowserInstanceId);
  return {
    id: task.id,
    name: task.name,
    ...(task.goal ? { goal: task.goal } : {}),
    status: task.status,
    ...(task.currentTabId !== undefined ? { currentTabId: task.currentTabId } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
    ...(task.cancelledAt !== undefined ? { cancelledAt: task.cancelledAt } : {}),
    pageCount: task.pages.length,
    downloadCount: task.downloads?.length ?? 0,
    ...(task.pendingCreations.length > 0
      ? { pendingCreationCount: task.pendingCreations.length }
      : {}),
    ageMs: status.ageMs,
    ...(status.stale ? { stale: true, staleReason: status.reason } : {}),
  };
}

export function taskStaleness(
  task: BrowserTask,
  now = Date.now(),
  onlineBrowserInstanceId?: string,
): { ageMs: number; stale: boolean; reason?: string } {
  const anchor =
    task.status === 'finished'
      ? (task.finishedAt ?? task.updatedAt ?? task.createdAt)
      : task.status === 'cancelled'
        ? (task.cancelledAt ?? task.updatedAt ?? task.createdAt)
        : (task.updatedAt ?? task.createdAt);
  const ageMs = Math.max(0, now - anchor);
  if (task.status === 'active') {
    if (
      onlineBrowserInstanceId &&
      task.browserInstanceId &&
      task.browserInstanceId !== onlineBrowserInstanceId
    ) {
      return { ageMs, stale: true, reason: 'active_on_inactive_browser_instance' };
    }
    if (ageMs > 24 * 60 * 60 * 1000) {
      return { ageMs, stale: true, reason: 'active_without_recent_activity' };
    }
    if (
      !task.browserInstanceId &&
      task.pages.length === 0 &&
      ageMs > 60 * 60 * 1000 &&
      (task.pendingCreations.length > 0 || Boolean(onlineBrowserInstanceId))
    ) {
      return { ageMs, stale: true, reason: 'active_without_browser_instance' };
    }
    return { ageMs, stale: false };
  }
  if (ageMs > 7 * 24 * 60 * 60 * 1000) {
    return { ageMs, stale: true, reason: 'terminal_older_than_7d' };
  }
  if (
    onlineBrowserInstanceId &&
    task.browserInstanceId &&
    task.browserInstanceId !== onlineBrowserInstanceId &&
    ageMs >= 60 * 60 * 1000
  ) {
    return { ageMs, stale: true, reason: 'terminal_on_inactive_browser_instance' };
  }
  if (!task.browserInstanceId && ageMs > 24 * 60 * 60 * 1000) {
    return { ageMs, stale: true, reason: 'missing_browser_instance' };
  }
  return { ageMs, stale: false };
}

export function activeOwnedPages(task: BrowserTask): TaskPage[] {
  return task.pages.filter((page) => page.ownership === 'owned' && page.state === 'active');
}

export function lastActiveTabId(task: BrowserTask): number | undefined {
  return task.pages
    .filter(
      (page) =>
        page.state === 'active' && (page.ownership === 'owned' || page.ownership === 'borrowed'),
    )
    .at(-1)?.tabId;
}

export function pageIdentityVerified(
  task: BrowserTask,
  page: TaskPage,
  inventory: BrowserInventory,
): boolean {
  const observed = inventory.tabs.find((candidate) => candidate.tabId === page.tabId);
  return Boolean(
    task.browserInstanceId === inventory.browserInstanceId &&
    page.browserInstanceId === inventory.browserInstanceId &&
    observed?.browserInstanceId === inventory.browserInstanceId &&
    observed.documentId === page.documentId &&
    (page.ownership !== 'owned' || observed.isAgentManaged === true),
  );
}

export function pendingIdentityCanBeAdopted(
  task: BrowserTask,
  page: TaskPage,
  inventory: BrowserInventory,
): boolean {
  const observed = inventory.tabs.find((candidate) => candidate.tabId === page.tabId);
  return Boolean(
    task.browserInstanceId === inventory.browserInstanceId &&
    page.browserInstanceId === inventory.browserInstanceId &&
    observed?.browserInstanceId === inventory.browserInstanceId &&
    observed.documentId &&
    page.pendingDocumentId === observed.documentId &&
    (page.ownership !== 'owned' || observed.isAgentManaged === true),
  );
}

export function knownPendingTabId(pending: { tabId?: number }): number | undefined {
  return typeof pending.tabId === 'number' && Number.isInteger(pending.tabId) && pending.tabId > 0
    ? pending.tabId
    : undefined;
}

export function isUnknownPending(pending: { tabId?: number; unknownId?: string }): boolean {
  return (
    knownPendingTabId(pending) === undefined &&
    typeof pending.unknownId === 'string' &&
    pending.unknownId.trim().length > 0
  );
}

export function findPageLeaseConflict(
  ledger: TaskLedger,
  taskId: string,
  tabId: number,
  browserInstanceId: string,
  documentId: string | undefined,
  options: {
    ignorePage?: Pick<TaskPage, 'tabId' | 'browserInstanceId'>;
    rejectSameTaskExisting?: boolean;
  } = {},
): PageLeaseConflict | undefined {
  for (const task of Object.values(ledger.tasks)) {
    if (task.status !== 'active') continue;
    const page = task.pages.find(
      (candidate) =>
        candidate.state === 'active' &&
        candidate.tabId === tabId &&
        candidate.browserInstanceId === browserInstanceId &&
        candidate !== options.ignorePage,
    );
    if (!page) continue;
    const sameDocument = documentId !== undefined && page.documentId === documentId;
    if (task.id !== taskId) {
      return {
        kind: 'other_task',
        taskId: task.id,
        tabId,
        browserInstanceId,
        documentId: page.documentId,
      };
    }
    if (!sameDocument || options.rejectSameTaskExisting) {
      return {
        kind: sameDocument ? 'same_task_existing' : 'same_task_duplicate',
        taskId: task.id,
        tabId,
        browserInstanceId,
        documentId: page.documentId,
      };
    }
  }
  return undefined;
}
