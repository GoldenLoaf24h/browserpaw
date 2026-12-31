import type { BrowserCall, BrowserTask, BrowserTaskManagerOptions } from './browser-task-types';
import { reserveCommandTab, type CommandTabReserver } from './command-tab-reservation';
import { readBrowserInventory, type BrowserInventoryScope } from './browser-task-inventory';
import { BrowserTaskLedger, hasTask, isForbiddenTaskId } from './browser-task-ledger';
import { requiredString } from './browser-task-results';

/**
 * Shared task runtime state and serialization primitives. This is the only
 * layer that owns the ledger, invocation bridge, queues, and tab reservations.
 */
export class BrowserTaskRuntime {
  protected readonly call: BrowserCall;
  protected readonly getProfileScope?: () => string | undefined;
  protected readonly ledgerStore: BrowserTaskLedger;
  protected lastKnownBrowserInstanceId?: string;
  protected readonly readInventory = async (
    sessionId?: string,
    signal?: AbortSignal,
    scope?: BrowserInventoryScope,
  ) => {
    const inventory = await readBrowserInventory(this.call.bind(this), sessionId, signal, scope);
    this.lastKnownBrowserInstanceId = inventory.browserInstanceId;
    return inventory;
  };

  protected taskInventoryScope(
    task: BrowserTask,
    options?: { extraTabIds?: Iterable<number>; includeRelated?: boolean },
  ): BrowserInventoryScope | undefined {
    const tabIds = new Set<number>();
    const relatedToTabIds = new Set<number>();
    for (const page of task.pages) {
      tabIds.add(page.tabId);
      if (options?.includeRelated && page.ownership === 'owned' && page.state === 'active') {
        relatedToTabIds.add(page.tabId);
      }
    }
    const pendingOpeners = this.pendingPopupOpeners.get(task.id);
    if (pendingOpeners) {
      for (const popupTabId of pendingOpeners.keys()) {
        tabIds.add(popupTabId);
      }
    }
    if (options?.extraTabIds) {
      for (const tabId of options.extraTabIds) {
        if (typeof tabId === 'number' && Number.isInteger(tabId) && tabId > 0) {
          tabIds.add(tabId);
        }
      }
    }
    if (tabIds.size === 0 && relatedToTabIds.size === 0) return undefined;
    return {
      ...(tabIds.size > 0 ? { tabIds: [...tabIds] } : {}),
      ...(relatedToTabIds.size > 0 ? { relatedToTabIds: [...relatedToTabIds] } : {}),
    };
  }
  protected readonly taskQueues = new Map<string, Promise<unknown>>();
  protected readonly activeTaskCalls = new Map<string, Set<AbortController>>();
  protected readonly pendingPopupOpeners = new Map<string, Map<number, number | undefined>>();
  protected readonly reserveTab: CommandTabReserver;

  constructor(options: BrowserTaskManagerOptions) {
    this.call = options.call;
    this.getProfileScope = options.getProfileScope;
    this.ledgerStore = new BrowserTaskLedger(options.storageDir);
    this.reserveTab = options.reserveTab ?? reserveCommandTab;
  }

  protected async withTaskLock<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.taskQueues.get(taskId) || Promise.resolve();
    const run = previous.then(operation, operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.taskQueues.set(taskId, tail);
    try {
      return await run;
    } finally {
      if (this.taskQueues.get(taskId) === tail) this.taskQueues.delete(taskId);
    }
  }

  protected requireTask(taskId: unknown): BrowserTask {
    return this.resolveTask(requiredString(taskId, 'taskId'));
  }

  private resolveTask(taskId: string): BrowserTask {
    if (isForbiddenTaskId(taskId)) throw new Error(`Invalid task id: ${taskId}`);
    const ledger = this.ledgerStore.current;
    if (!hasTask(ledger, taskId)) throw new Error(`Unknown task: ${taskId}`);
    return ledger.tasks[taskId];
  }

  protected async loadTask(taskId: string): Promise<BrowserTask> {
    await this.ledgerStore.ensureLoaded();
    return this.requireTask(taskId);
  }

  protected assertTaskAccess(task: BrowserTask, sessionId?: string): void {
    if (task.ownerSessionId && sessionId !== task.ownerSessionId) {
      throw new Error(`Task ${task.id} is owned by another MCP session`);
    }
  }

  protected async withAuthorizedTask<T>(
    taskId: string,
    sessionId: string | undefined,
    operation: (task: BrowserTask) => Promise<T> | T,
  ): Promise<T> {
    return this.withTaskLock(taskId, () =>
      this.ledgerStore.withLock(async () => {
        return operation(await this.loadAuthorizedTask(taskId, sessionId));
      }),
    );
  }

  protected async withTaskSession<T>(
    taskId: string,
    sessionId: string | undefined,
    operation: (task: BrowserTask) => Promise<T>,
  ): Promise<T> {
    return this.withTaskLock(taskId, async () =>
      operation(await this.loadAuthorizedTask(taskId, sessionId)),
    );
  }

  protected async withLedgerTask<T>(
    taskId: string,
    sessionId: string | undefined,
    operation: (task: BrowserTask) => Promise<T> | T,
  ): Promise<T> {
    return this.ledgerStore.withLock(async () =>
      operation(await this.loadAuthorizedTask(taskId, sessionId)),
    );
  }

  protected async loadAuthorizedTask(taskId: string, sessionId?: string): Promise<BrowserTask> {
    const task = await this.loadTask(taskId);
    this.assertTaskAccess(task, sessionId);
    return task;
  }

  protected async persistOrRollback(
    mutate: () => () => void,
    wrapError?: (error: unknown) => Error,
  ): Promise<void> {
    const rollback = mutate();
    try {
      await this.ledgerStore.persist();
    } catch (error) {
      rollback();
      throw wrapError ? wrapError(error) : error;
    }
  }
}
