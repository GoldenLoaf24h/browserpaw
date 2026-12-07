import {
  assertTaskDomainUrl,
  MAX_TASK_PAGES,
  normalizeTaskDomains,
  TaskDomainPolicyError,
  type CallToolResult,
} from 'chrome-mcp-shared';
import * as crypto from 'node:crypto';
import {
  reserveCommandTab,
  withCommandTabReservation,
  type CommandTabReserver,
} from './command-tab-reservation';
import { compensateFailedOpenPage } from './browser-task-compensation';
import {
  assertSourceDownloadRequest,
  markDownloadsHandedOff,
  reconcileTaskDownloads,
  verifySourceDownloadResult,
} from './browser-task-downloads';
import {
  assertObservedPage,
  pageIdentityVerified,
  pageInventory,
  pendingIdentityCanBeAdopted,
  readBrowserInventory,
  taskInventory,
} from './browser-task-inventory';
import {
  BrowserTaskLedger,
  hasTask,
  isForbiddenTaskId,
  MAX_ACTIVE_TASKS,
} from './browser-task-ledger';
import {
  evalNavigationEvidence,
  isDelayedNavigationLoading,
  isInitialOpenNavigationPending,
  sameHttpOrigin,
  waitForDelayedNavigation,
  waitForInitialOpenNavigation,
  type EvalNavigationEvidence,
} from './browser-task-navigation';
import {
  activeOwnedPages,
  findPageLeaseConflict,
  isUnknownPending,
  knownPendingTabId,
  lastActiveTabId,
  latestLedgerBrowserInstanceId,
  taskSummary,
  type PageLeaseConflict,
} from './browser-task-ownership';
import { adoptOwnedPopups, popupReceiptOpeners } from './browser-task-popups';
import {
  blockedMutationResult,
  cancelledCallResult,
  errorMessage,
  errorPayload,
  isCallToolResult,
  isRecord,
  parseCallResult,
  postActionUnknownResult,
  requestNotSent,
  requiredString,
  resultText,
  tryParseCallResult,
  unknownActionResult,
  withStructuredPayload,
} from './browser-task-results';
import { MAX_RECORDED_RECIPE_STEPS, MAX_TASK_TIMELINE_EVENTS } from './browser-task-types';
import type {
  BrowserCall,
  BrowserInventory,
  BrowserTask,
  BrowserTaskBudgetDiagnostic,
  BrowserTaskInventory,
  BrowserTaskManagerOptions,
  BrowserTaskPendingCreation,
  BrowserTaskResult,
  BrowserTaskViewport,
  EvalNavigationAdoption,
  RecipeRecordingStep,
  RecipeRecordingWarning,
  TaskActionEvent,
  TaskActionOutcome,
  TaskPage,
} from './browser-task-types';
import { appendEventLog } from './event-log';

export { assertSourceDownloadRequest, verifySourceDownloadResult } from './browser-task-downloads';
export { tryParseCallResult, withStructuredPayload } from './browser-task-results';

export type {
  BrowserCall,
  BrowserTaskBudgetDiagnostic,
  BrowserTaskInventory,
  BrowserTaskManagerOptions,
  BrowserTaskPageCompensation,
  BrowserTaskPageInventory,
  BrowserTaskPageRecovery,
  BrowserTaskResult,
  BrowserTaskSummary,
  BrowserTaskViewport,
} from './browser-task-types';

const DEFAULT_MAX_PAGES = 8;
const OWN_TASK_TOOL_NAMES = new Set(['chrome_task']);
const TASK_FORBIDDEN_TOOLS = new Set([
  'chrome_tab_group_close',
  'chrome_tab_group_create',
  'chrome_tab_group_update',
  'chrome_tab_group_ungroup',
  'chrome_switch_tab',
  'chrome_cdp_execute',
]);
const CREATED_TAB_MESSAGE = 'Opened URL in new tab in existing window';
const OBSERVATION_TOOL_NAMES = new Set([
  'get_windows_and_tabs',
  'chrome_screenshot',
  'chrome_read_dom',
  'chrome_get_markdown',
  'chrome_grep',
  'chrome_inspect_media',
  'chrome_get_dropdown_options',
  'chrome_console',
  'chrome_network_capture',
  'chrome_doctor',
]);

class TaskPageLeaseConflictError extends Error {
  readonly code = 'tab_lease_conflict';

  constructor(readonly conflict: PageLeaseConflict) {
    super(leaseConflictMessage(conflict));
    this.name = 'TaskPageLeaseConflictError';
  }
}

function assertTaskPageDomain(task: BrowserTask, inventory: BrowserInventory, tabId: number): void {
  if (task.policy === undefined) return;
  if (!inventory.taskDomainPolicy) {
    throw new TaskDomainPolicyError(
      'Update and reload the BrowserPaw extension to use task domain policy.',
    );
  }
  const page = inventory.tabs.find((tab) => tab.tabId === tabId);
  assertTaskDomainUrl(task.policy, page?.url);
  if (page?.pendingUrl) assertTaskDomainUrl(task.policy, page.pendingUrl);
}

function leaseConflictMessage(conflict: PageLeaseConflict): string {
  if (conflict.kind === 'other_task')
    return `Tab ${conflict.tabId} is already leased by active task ${conflict.taskId}`;
  const document = conflict.documentId ? ` (document ${conflict.documentId})` : '';
  return conflict.kind === 'same_task_duplicate'
    ? `Tab ${conflict.tabId} is already recorded for task ${conflict.taskId}${document} with a different document identity; refusing to create a duplicate page lease`
    : `Tab ${conflict.tabId} is already recorded for task ${conflict.taskId}${document}; refusing to create a duplicate page lease`;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function requiredNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${field} must be a positive integer`);
  }
  return value;
}

function optionalPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

export class BrowserTaskManager {
  private readonly call: BrowserCall;
  private readonly ledgerStore: BrowserTaskLedger;
  private lastKnownBrowserInstanceId?: string;
  private readonly readInventory = async (sessionId?: string, signal?: AbortSignal) => {
    const inventory = await readBrowserInventory(this.call.bind(this), sessionId, signal);
    this.lastKnownBrowserInstanceId = inventory.browserInstanceId;
    return inventory;
  };
  private readonly taskQueues = new Map<string, Promise<unknown>>();
  private readonly activeTaskCalls = new Map<string, Set<AbortController>>();
  private readonly pendingPopupOpeners = new Map<string, Map<number, number | undefined>>();
  private readonly reserveTab: CommandTabReserver;

  constructor(options: BrowserTaskManagerOptions) {
    this.call = options.call;
    this.ledgerStore = new BrowserTaskLedger(options.storageDir);
    this.reserveTab = options.reserveTab ?? reserveCommandTab;
  }

  getLearningTaskPage(taskId: string, owner: string) {
    if (isForbiddenTaskId(taskId)) return undefined;
    const task = this.ledgerStore.current.tasks[taskId];
    if (task?.status !== 'active' || task.ownerSessionId !== owner) return undefined;
    const page = task.pages.find((candidate) => candidate.tabId === task.currentTabId);
    if (
      page?.ownership !== 'owned' ||
      page.incognito !== false ||
      page.state !== 'active' ||
      page.navigationPending
    ) {
      return undefined;
    }
    return { tabId: page.tabId, documentId: page.documentId, url: page.url };
  }

  async execute(
    args: Record<string, unknown> & { action?: string },
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<BrowserTaskResult> {
    return withCommandTabReservation(() => this.executeLocked(args, sessionId, signal));
  }

  private async executeLocked(
    args: Record<string, unknown> & { action?: string },
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<BrowserTaskResult> {
    const action = optionalString(args.action) || '';
    if (signal?.aborted)
      return {
        ok: false,
        action,
        status: 'cancelled',
        retry: false,
        dispatched: false,
        error: 'Browser request was cancelled',
      };
    try {
      switch (action) {
        case 'start':
          return await this.start(args, sessionId);
        case 'list':
          return await this.ledgerStore.withLock(async () => {
            await this.ledgerStore.ensureLoaded();
            const allTasks = Object.values(this.ledgerStore.current.tasks);
            const referenceBrowserInstanceId =
              this.lastKnownBrowserInstanceId ?? latestLedgerBrowserInstanceId(allTasks);
            const tasks = allTasks
              .filter(
                (task) => !task.ownerSessionId || !sessionId || task.ownerSessionId === sessionId,
              )
              .map((task) => taskSummary(task, referenceBrowserInstanceId));
            const staleTasks = tasks.filter((task) => task.stale === true);
            const staleActiveTasks = staleTasks.filter((task) => task.status === 'active');
            const pruneHint =
              staleActiveTasks.length > 0
                ? staleActiveTasks.some((task) => task.ageMs < 24 * 60 * 60 * 1000)
                  ? 'Preview stale task cleanup with: browserpaw task prune --older-than 1 --include-stale-active --dry-run'
                  : 'Preview stale task cleanup with: browserpaw task prune --include-stale-active --dry-run'
                : staleTasks.length > 0
                  ? 'Preview stale task cleanup with: browserpaw task prune --dry-run'
                  : undefined;
            return {
              ok: true,
              action,
              tasks,
              ...(staleTasks.length > 0 ? { staleCount: staleTasks.length } : {}),
              ...(staleActiveTasks.length > 0 ? { staleActiveCount: staleActiveTasks.length } : {}),
              ...(pruneHint ? { pruneHint } : {}),
            };
          });
        case 'status':
          return await this.status(args, sessionId);
        case 'resume':
          return await this.resume(args, sessionId, signal);
        case 'takeOver':
          return await this.takeOver(args, sessionId);
        case 'open':
          return await this.open(args, sessionId, signal);
        case 'borrow':
          return await this.borrow(args, sessionId, signal);
        case 'handOff':
          return await this.handOff(args, sessionId, signal);
        case 'finish':
          return await this.finish(args, sessionId, signal);
        case 'cancel':
          return await this.cancel(args, sessionId);
        case 'prune':
          return await this.prune(args, sessionId, signal);
        default:
          return { ok: false, action, error: `Unknown action: ${action || '(missing)'}` };
      }
    } catch (error) {
      if (error instanceof TaskDomainPolicyError) {
        return {
          ok: false,
          action,
          code: error.code,
          status: 'blocked',
          retry: false,
          dispatched: false,
          error: error.message,
        };
      }
      const detail = isRecord(error) ? error : {};
      const attached = isCallToolResult(detail.result) ? detail.result : undefined;
      if (attached || typeof detail.requestDispatched === 'boolean') {
        const failure = requestNotSent(error)
          ? blockedMutationResult(error, attached)
          : unknownActionResult(error, attached);
        return {
          ...tryParseCallResult(failure),
          ok: false,
          action,
          content: failure.content,
        };
      }
      return { ok: false, action, error: errorMessage(error) };
    }
  }

  async updateRecipeRecording(
    taskId: string,
    sessionId: string,
    action: 'start' | 'read' | 'clear' | RecipeRecordingStep | RecipeRecordingWarning,
  ): Promise<(NonNullable<BrowserTask['recipeRecording']> & { limitExceeded?: true }) | undefined> {
    return this.withAuthorizedTask(taskId, sessionId, async (task) => {
      const previous = task.recipeRecording;
      if (action === 'read') return previous;
      if (action === 'start') {
        this.requireActiveTask(task);
        if (previous)
          throw new Error('Finalize the existing recording before starting another one.');
        task.recipeRecording = { steps: [] };
      } else if (action === 'clear') {
        if (!previous) return undefined;
        delete task.recipeRecording;
      } else {
        if (task.status !== 'active' || !previous) return undefined;
        if (previous.steps.length >= MAX_RECORDED_RECIPE_STEPS)
          return { ...previous, limitExceeded: true };
        if (typeof action === 'object' && 'code' in action) {
          const warnings = previous.warnings ?? [];
          if (warnings.length >= MAX_RECORDED_RECIPE_STEPS) return previous;
          task.recipeRecording = { ...previous, warnings: [...warnings, action] };
        } else {
          task.recipeRecording = { ...previous, steps: [...previous.steps, action] };
        }
      }
      await this.persistOrRollback(() => () => {
        if (previous) task.recipeRecording = previous;
        else delete task.recipeRecording;
      });
      return action === 'clear' ? previous : task.recipeRecording;
    });
  }

  async callTool(
    taskId: string,
    name: string,
    args: Record<string, unknown> = {},
    sessionId?: string,
    signal?: AbortSignal,
    recordLocator = false,
  ): Promise<CallToolResult> {
    const startedAt = Date.now();
    let result: CallToolResult | undefined;
    let thrown: unknown;
    try {
      result = await withCommandTabReservation(() =>
        this.callToolLocked(taskId, name, args, sessionId, signal, recordLocator),
      );
      return result;
    } catch (error) {
      thrown = error;
      throw error;
    } finally {
      try {
        this.recordTaskAction(taskId, name, args, startedAt, result, thrown, signal);
      } catch (error) {
        console.warn('Task timeline recording failed:', errorMessage(error));
      }
    }
  }

  private recordTaskAction(
    taskId: string,
    name: string,
    args: Record<string, unknown>,
    startedAt: number,
    result: CallToolResult | undefined,
    thrown: unknown,
    signal?: AbortSignal,
  ): void {
    const endedAt = Date.now();
    const parsed = result ? tryParseCallResult(result) : undefined;
    const status = typeof parsed?.status === 'string' ? parsed.status : undefined;
    const code = typeof parsed?.code === 'string' ? parsed.code : undefined;
    let outcome: TaskActionOutcome = 'ok';
    if (thrown) {
      outcome = signal?.aborted ? 'cancelled' : 'failed';
    } else if (result?.isError) {
      if (
        status === 'blocked' ||
        code === 'extension_disconnected' ||
        code === 'domain_policy_blocked' ||
        code === 'site_policy_blocked'
      ) {
        outcome = 'blocked';
      } else if (status === 'unknown' || parsed?.outcome === 'unknown') {
        outcome = 'unknown';
      } else if (status === 'cancelled' || parsed?.cancelled === true) {
        outcome = 'cancelled';
      } else {
        outcome = 'failed';
      }
    } else if (status === 'cancelled') {
      outcome = 'cancelled';
    } else if (status === 'unknown') {
      outcome = 'unknown';
    } else if (status === 'blocked') {
      outcome = 'blocked';
    }

    const truncate = (value: unknown, max = 200) =>
      typeof value === 'string' && value ? value.slice(0, max) : undefined;
    const targetParts: string[] = [];
    if (typeof args.selector === 'string') targetParts.push(`css:${args.selector.slice(0, 120)}`);
    if (typeof args.index === 'number') targetParts.push(`ref:${args.index}`);
    if (typeof args.label === 'string') targetParts.push(`label:${args.label.slice(0, 80)}`);
    if (typeof args.role === 'string') {
      targetParts.push(
        `role:${args.role}${typeof args.targetText === 'string' ? `:${args.targetText.slice(0, 80)}` : ''}`,
      );
    } else if (typeof args.targetText === 'string') {
      targetParts.push(`text:${args.targetText.slice(0, 80)}`);
    }
    if (typeof args.url === 'string') {
      targetParts.push(`url:${args.url.split('?')[0].slice(0, 180)}`);
    }
    const parsedTarget = isRecord(parsed?.target) ? parsed.target : undefined;
    if (targetParts.length === 0 && parsedTarget) {
      const targetText =
        typeof parsedTarget.text === 'string' ? ` "${parsedTarget.text.slice(0, 60)}"` : '';
      if (typeof parsedTarget.tagName === 'string') {
        targetParts.push(`${parsedTarget.tagName}${targetText}`);
      }
    }
    const stages = Array.isArray(parsed?.stages)
      ? parsed.stages
          .filter((stage: unknown) => isRecord(stage) && typeof stage.stage === 'string')
          .slice(0, 20)
          .map((stage: any) => ({
            stage: String(stage.stage),
            ...(typeof stage.ms === 'number' ? { ms: stage.ms } : {}),
          }))
      : undefined;
    const event: TaskActionEvent = {
      requestId:
        typeof parsed?.requestId === 'string'
          ? parsed.requestId
          : `action-${startedAt.toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      action: name,
      tool: name,
      startedAt,
      endedAt,
      durationMs: Math.max(0, endedAt - startedAt),
      ...(typeof args.tabId === 'number' ? { tabId: args.tabId } : {}),
      ...(typeof args.frameId === 'number' ? { frameId: args.frameId } : {}),
      outcome,
      ...(code ? { code } : {}),
      ...(targetParts.length > 0 ? { targetSummary: targetParts.join(' ') } : {}),
      ...(stages && stages.length > 0 ? { stages } : {}),
      ...(thrown || parsed?.error
        ? {
            error: truncate(
              thrown instanceof Error ? thrown.message : (thrown ?? parsed?.error),
              500,
            ),
          }
        : {}),
      ...(typeof parsed?.resultPath === 'string' ? { resultPath: parsed.resultPath } : {}),
    };

    const apply = (task: BrowserTask) => {
      const timeline = task.timeline || [];
      if (
        !timeline.some(
          (item) => item.requestId === event.requestId && item.endedAt === event.endedAt,
        )
      ) {
        task.timeline = [...timeline, event].slice(-MAX_TASK_TIMELINE_EVENTS);
      }
      task.updatedAt = event.endedAt;
    };
    const current = hasTask(this.ledgerStore.current, taskId)
      ? this.ledgerStore.current.tasks[taskId]
      : undefined;
    if (current) apply(current);
    appendEventLog({ type: 'task_action', taskId, ...event });
    void this.ledgerStore
      .withLock(async () => {
        await this.ledgerStore.ensureLoaded();
        const task = hasTask(this.ledgerStore.current, taskId)
          ? this.ledgerStore.current.tasks[taskId]
          : undefined;
        if (!task) return;
        apply(task);
        try {
          await this.ledgerStore.persist();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
            console.warn('Task timeline persistence failed:', errorMessage(error));
        }
      })
      .catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          console.warn('Task timeline recording failed:', errorMessage(error));
      });
  }

  private async callToolLocked(
    taskId: string,
    name: string,
    args: Record<string, unknown> = {},
    sessionId?: string,
    signal?: AbortSignal,
    recordLocator = false,
  ): Promise<CallToolResult> {
    if (OWN_TASK_TOOL_NAMES.has(name) || /^(?:chrome|browser|browserpaw)_task(?:_|$)/.test(name)) {
      throw new Error(`Recursive task tool call is forbidden: ${name}`);
    }
    if (TASK_FORBIDDEN_TOOLS.has(name)) {
      throw new Error(`Task-scoped execution cannot call browser management tool: ${name}`);
    }

    return this.withTaskLock(taskId, async () => {
      await this.ledgerStore.ensureLoaded();
      const task = this.requireTask(taskId);
      this.assertTaskAccess(task, sessionId);
      if (task.status === 'cancelled') {
        return cancelledCallResult(undefined, {
          taskId,
          name,
          reason: 'task',
          requestDispatched: false,
        });
      }
      this.requireActiveTask(task);

      const target = this.resolveTargetPage(task, args);
      if (!this.reserveTab(target.tabId)) {
        return withStructuredPayload(undefined, {
          success: false,
          status: 'blocked',
          code: 'busy',
          requestDispatched: false,
          retry: false,
          error: `Another command is running on tab ${target.tabId}.`,
        });
      }
      const callArgs = { ...args };
      delete callArgs.taskId;
      delete callArgs._recordLocator;
      if (name === 'chrome_keyboard' || name === 'chrome_batch_actions') {
        callArgs._taskId = task.id;
      }
      const observationOnly =
        OBSERVATION_TOOL_NAMES.has(name) ||
        (name === 'chrome_page' && callArgs.action === 'text_links') ||
        (name === 'chrome_handle_download' && typeof callArgs.guid === 'string');

      if (callArgs.tabIds !== undefined) {
        const tabIds = Array.isArray(callArgs.tabIds) ? callArgs.tabIds : [callArgs.tabIds];
        for (const value of tabIds) {
          this.resolvePage(task, requiredNumber(value, 'tabIds entry'));
        }
      }
      callArgs.tabId = target.tabId;
      const evaluating = name === 'chrome_javascript';

      const taskNavigation = name === 'chrome_navigate';
      if (taskNavigation && (callArgs.newTab === true || callArgs.newWindow === true)) {
        throw new Error('Task navigation cannot create a new tab; use task action "open"');
      }
      if (name === 'chrome_close_tabs') {
        if (target.ownership !== 'owned') {
          throw new Error(`Cannot close borrowed/user task page ${target.tabId}`);
        }
        if (
          callArgs.url !== undefined ||
          callArgs.allManagedGroups !== undefined ||
          callArgs.groupIds !== undefined
        ) {
          throw new Error('Task close cannot use URL or tab-group selectors');
        }
        callArgs.tabIds = [target.tabId];
        delete callArgs.tabId;
        callArgs.expectedTabs = [
          {
            tabId: target.tabId,
            documentId: target.documentId,
            browserInstanceId: target.browserInstanceId,
          },
        ];
      }

      const cancellationReason = (): 'task' | 'signal' | undefined =>
        task.status === 'cancelled' ? 'task' : signal?.aborted ? 'signal' : undefined;
      const cancelledResult = (
        result: CallToolResult | undefined,
        requestDispatched: boolean,
        error?: unknown,
        postActionError?: unknown,
      ): CallToolResult => {
        const reason = cancellationReason();
        if (!reason)
          throw new Error('Cancellation result requested without an aborted task or signal');
        return cancelledCallResult(result, {
          taskId,
          name,
          reason,
          requestDispatched,
          ...(error !== undefined ? { error } : {}),
          ...(postActionError !== undefined ? { postActionError } : {}),
        });
      };

      let before: BrowserInventory;
      try {
        before = await this.readInventory(sessionId, signal);
      } catch (error) {
        if (cancellationReason()) return cancelledResult(undefined, false, error);
        return blockedMutationResult(error);
      }
      if (cancellationReason()) return cancelledResult(undefined, false);
      this.requireActiveTask(task);
      const observingPendingDocument =
        name === 'chrome_read_dom' && pendingIdentityCanBeAdopted(task, target, before);
      try {
        assertTaskPageDomain(task, before, target.tabId);
        if (task.policy !== undefined && taskNavigation && callArgs.refresh !== true) {
          if (callArgs.url === 'back' || callArgs.url === 'forward' || callArgs.action) {
            throw new TaskDomainPolicyError(
              'History navigation has no verifiable destination. Use an explicit URL.',
            );
          }
          assertTaskDomainUrl(task.policy, optionalString(callArgs.url));
        }
        if (!observingPendingDocument) assertObservedPage(task, target, before);
        if (taskNavigation && !before.exactTaskNavigation) {
          throw new Error('Update and reload the BrowserPaw extension to navigate within a task');
        }
        if (name === 'chrome_handle_download' && !callArgs.directUrl)
          assertSourceDownloadRequest(callArgs, before.sourceDownloads);
        await this.refreshDownloads(taskId, before);
      } catch (error) {
        if (cancellationReason()) return cancelledResult(undefined, false, error);
        return blockedMutationResult(error);
      }
      if (!observationOnly) {
        const budget = this.budgetDiagnostic(task);
        if (budget) {
          throw new Error(
            `Task page budget exceeded (${budget.pageCount}/${budget.budget}); actual pages: ${JSON.stringify(
              budget.pages,
            )}`,
          );
        }
      }

      const controller = new AbortController();
      let activeCalls = this.activeTaskCalls.get(taskId);
      if (!activeCalls) {
        activeCalls = new Set();
        this.activeTaskCalls.set(taskId, activeCalls);
      }
      activeCalls.add(controller);
      const forwardAbort = () => controller.abort();
      signal?.addEventListener('abort', forwardAbort, { once: true });
      if (signal?.aborted) controller.abort();
      let result: CallToolResult;
      let requestDispatched = false;
      try {
        if (cancellationReason()) return cancelledResult(undefined, false);
        requestDispatched = true;
        const guardedDocumentId = observingPendingDocument
          ? before.tabs.find((tab) => tab.tabId === target.tabId)?.documentId
          : target.documentId;
        const executionGuard = guardedDocumentId
          ? {
              tabId: target.tabId,
              documentId: guardedDocumentId,
              browserInstanceId: target.browserInstanceId,
              ...(task.policy !== undefined ? { domainPolicy: task.policy } : {}),
            }
          : undefined;
        if (
          recordLocator &&
          executionGuard &&
          task.recipeRecording &&
          task.recipeRecording.steps.length < MAX_RECORDED_RECIPE_STEPS &&
          (callArgs.frameId === undefined || callArgs.frameId === 0) &&
          typeof callArgs.index === 'number' &&
          ((name === 'chrome_interact_index' &&
            callArgs.action === 'click' &&
            callArgs.coordinate === undefined) ||
            name === 'chrome_fill_index')
        ) {
          callArgs._recordLocator = true;
        }
        result = await this.call(
          name,
          callArgs,
          sessionId,
          controller.signal,
          executionGuard,
          target.ownership === 'owned',
        );
        if (name === 'chrome_handle_download' && !callArgs.directUrl)
          result = verifySourceDownloadResult(callArgs, result);
      } catch (error) {
        const attached = (error as { result?: unknown } | null)?.result;
        const attachedResult = isCallToolResult(attached) ? attached : undefined;
        const notSent = requestNotSent(error);
        if (cancellationReason()) {
          return cancelledResult(attachedResult, notSent ? false : requestDispatched, error);
        }
        return notSent
          ? blockedMutationResult(error, attachedResult)
          : unknownActionResult(error, attachedResult);
      } finally {
        signal?.removeEventListener('abort', forwardAbort);
        activeCalls.delete(controller);
        if (activeCalls.size === 0) this.activeTaskCalls.delete(taskId);
      }
      try {
        if (taskNavigation && !result.isError) {
          const navigation = tryParseCallResult(result);
          if (
            navigation?.success !== true ||
            navigation.tabId !== target.tabId ||
            navigation.created === true
          ) {
            throw new Error(`Browser did not confirm navigation in the task tab ${target.tabId}`);
          }
        }
        if (result.isError && tryParseCallResult(result)?.code === 'domain_policy_blocked')
          return result;
        await this.refreshDownloads(taskId, before, result, target.tabId);
        let after = await this.readInventory(sessionId, signal);
        if (name !== 'chrome_close_tabs') assertTaskPageDomain(task, after, target.tabId);
        if (observingPendingDocument && !pendingIdentityCanBeAdopted(task, target, after)) {
          return blockedMutationResult(
            new Error(
              `Tab ${target.tabId} changed during observation; the pending document could not be verified.`,
            ),
          );
        }
        const receiptOpeners = popupReceiptOpeners(result);
        let popupSync = await this.syncOwnedPopups(taskId, after, receiptOpeners);
        if (receiptOpeners.size > 0) {
          for (const delayMs of [100, 150, 200]) {
            if (
              !this.hasPendingOwnedPopupReceipt(taskId, after, receiptOpeners, popupSync.busyTabIds)
            ) {
              break;
            }
            if (signal?.aborted) break;
            await this.delayWithSignal(delayMs, signal);
            if (signal?.aborted) break;
            after = await this.readInventory(sessionId, signal);
            popupSync = await this.syncOwnedPopups(taskId, after, receiptOpeners);
          }
        }
        await this.refreshDownloads(taskId, after, result, target.tabId);
        if (popupSync.budgetExceeded) {
          (result as CallToolResult & { _meta?: Record<string, unknown> })._meta = {
            ...(result._meta || {}),
            budgetExceeded: popupSync.budgetExceeded,
          };
        }
        if (observationOnly && !result.isError && !observingPendingDocument) {
          if (cancellationReason()) return cancelledResult(result, true);
          try {
            const identity = await this.persistObservedIdentity(taskId, target, after);
            if (!identity.sameDocument) {
              return postActionUnknownResult(result, {
                taskId,
                name,
                tabId: target.tabId,
                reason: 'document_identity_changed',
              });
            }
          } catch (error) {
            return postActionUnknownResult(result, {
              taskId,
              name,
              tabId: target.tabId,
              reason: 'post_action_verification_failed',
              error,
            });
          }
          return result;
        }
        if (name === 'chrome_close_tabs' && !result.isError) {
          const payload = parseCallResult(result);
          const closed = Array.isArray(payload.closedTabIds)
            ? payload.closedTabIds.filter((id): id is number => typeof id === 'number')
            : [];
          if (payload.success === true && closed.includes(target.tabId)) {
            await this.ledgerStore.withLock(async () => {
              const current = this.requireTask(taskId);
              this.removePage(current, target.tabId);
              current.updatedAt = Date.now();
              try {
                await this.ledgerStore.persist();
              } catch (error) {
                throw new Error(
                  `Page ${target.tabId} was closed, but task ledger persistence failed: ${errorMessage(error)}`,
                );
              }
            });
          }
          return cancellationReason() ? cancelledResult(result, true) : result;
        }

        if (cancellationReason()) return cancelledResult(result, true);
        const evaluation = evaluating ? tryParseCallResult(result) : null;
        const source = evaluating
          ? before.tabs.find((candidate) => candidate.tabId === target.tabId)
          : undefined;
        const evalEvidence = source?.pendingUrl
          ? undefined
          : evalNavigationEvidence(evaluation, target.tabId, callArgs.frameId);
        if (result.isError && !evalEvidence) return result;
        this.requireActiveTask(task);
        const navigation =
          name === 'chrome_interact_index' ? tryParseCallResult(result)?.navigation : undefined;
        const observedNavigation = isRecord(navigation) ? navigation : undefined;
        const pendingNavigation = observedNavigation?.status === 'pending';
        const evalStillOnOldDocument =
          evalEvidence &&
          after.tabs.find((candidate) => candidate.tabId === target.tabId)?.documentId ===
            target.documentId;
        if (
          pendingNavigation ||
          evalStillOnOldDocument ||
          (!evaluating && isDelayedNavigationLoading(after, target))
        ) {
          this.activeTaskCalls.set(taskId, activeCalls);
          activeCalls.add(controller);
          signal?.addEventListener('abort', forwardAbort, { once: true });
          if (signal?.aborted) controller.abort();
          try {
            const delayed = await waitForDelayedNavigation(
              this.readInventory,
              target,
              after,
              sessionId,
              () => Boolean(cancellationReason()),
              controller.signal,
              evalEvidence,
            );
            after = delayed.inventory;
            if (cancellationReason()) return cancelledResult(result, true);
            if (delayed.stopReason) {
              return postActionUnknownResult(result, {
                taskId,
                name,
                tabId: target.tabId,
                reason:
                  delayed.stopReason === 'timeout'
                    ? 'navigation_loading_timeout'
                    : 'navigation_identity_lost',
              });
            }
          } finally {
            signal?.removeEventListener('abort', forwardAbort);
            activeCalls.delete(controller);
            if (activeCalls.size === 0) this.activeTaskCalls.delete(taskId);
          }
        }
        assertTaskPageDomain(task, after, target.tabId);
        const adoptionOrigin =
          evalEvidence?.status === 'committed' &&
          callArgs.allowNavigation === true &&
          !result.isError &&
          evaluation?.success === true &&
          source?.pendingUrl === null
            ? sameHttpOrigin(source.url, evalEvidence.url)
            : undefined;
        const identity = await this.persistObservedIdentity(
          taskId,
          target,
          after,
          observedNavigation,
          name,
          evaluating ? { evidence: evalEvidence, adoptionOrigin } : undefined,
        );

        if (cancellationReason()) return cancelledResult(result, true);
        if (identity.adoption && evaluation) {
          return {
            ...withStructuredPayload(result, {
              ...evaluation,
              navigationAdoption: identity.adoption,
            }),
            isError: false,
          };
        }
        if (taskNavigation && !result.isError && !identity.sameDocument) {
          return {
            ...withStructuredPayload(result, {
              ...(tryParseCallResult(result) || {}),
              pendingDocumentId: identity.documentId,
              nextStep: `browserpaw task resume --task ${taskId} --adopt`,
            }),
            isError: false,
          };
        }
        return result;
      } catch (error) {
        if (cancellationReason()) {
          return cancelledResult(result, true, undefined, error);
        }
        if (error instanceof TaskDomainPolicyError) {
          return withStructuredPayload(undefined, {
            success: false,
            code: error.code,
            status: observationOnly ? 'blocked' : 'unknown',
            ...(observationOnly ? {} : { outcome: 'unknown' }),
            dispatched: true,
            retry: false,
            error: error.message,
            tabId: target.tabId,
          });
        }
        return postActionUnknownResult(result, {
          taskId,
          name,
          tabId: target.tabId,
          reason: 'post_action_verification_failed',
          error,
        });
      }
    });
  }

  private async start(
    args: Record<string, unknown>,
    sessionId?: string,
  ): Promise<BrowserTaskResult> {
    return this.ledgerStore.withLock(async () => {
      await this.ledgerStore.ensureLoaded();
      const name = requiredString(args.name, 'name');
      const maxPages =
        args.maxPages === undefined ? DEFAULT_MAX_PAGES : requiredNumber(args.maxPages, 'maxPages');
      if (maxPages > MAX_TASK_PAGES) throw new Error(`maxPages must be at most ${MAX_TASK_PAGES}.`);
      const activeCount = Object.values(this.ledgerStore.current.tasks).filter(
        (candidate) => candidate.status === 'active',
      ).length;
      if (activeCount >= MAX_ACTIVE_TASKS) {
        throw new Error(
          `Too many active tasks (${activeCount}); finish or cancel tasks before starting another one (limit ${MAX_ACTIVE_TASKS}).`,
        );
      }
      const allowDomains = normalizeTaskDomains(args.allowDomains, '--allow-domain');
      const denyDomains = normalizeTaskDomains(args.denyDomains, '--deny-domain');
      const now = Date.now();
      const id = crypto.randomUUID();
      const task: BrowserTask = {
        id,
        ...(sessionId
          ? { ownerSessionId: sessionId === 'browserpaw-cli:' ? sessionId + id : sessionId }
          : {}),
        name,
        ...(optionalString(args.goal) ? { goal: optionalString(args.goal) } : {}),
        ...(optionalString(args.browser) ? { browser: optionalString(args.browser) } : {}),
        status: 'active',
        maxPages,
        ...(allowDomains.length || denyDomains.length
          ? { policy: { allowDomains, denyDomains } }
          : {}),
        createdAt: now,
        updatedAt: now,
        pages: [],
        pendingCreations: [],
      };
      this.ledgerStore.current.tasks[task.id] = task;
      await this.persistOrRollback(
        () => () => {
          delete this.ledgerStore.current.tasks[task.id];
        },
        (error) =>
          new Error(
            `Task was not started because ledger persistence failed: ${errorMessage(error)}`,
          ),
      );
      return {
        ok: true,
        action: 'start',
        message: `Started task ${task.id}`,
        task: taskInventory(task),
      };
    });
  }

  private async status(
    args: Record<string, unknown>,
    sessionId?: string,
  ): Promise<BrowserTaskResult> {
    const taskId = requiredString(args.taskId, 'taskId');
    return this.withLedgerTask(taskId, sessionId, (task) => {
      const referenceBrowserInstanceId =
        this.lastKnownBrowserInstanceId ??
        latestLedgerBrowserInstanceId(Object.values(this.ledgerStore.current.tasks));
      return {
        ok: true,
        action: 'status',
        task: taskInventory(task, referenceBrowserInstanceId),
      };
    });
  }

  private async prune(
    args: Record<string, unknown>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<BrowserTaskResult> {
    const olderThanHours =
      args.olderThanHours === undefined
        ? 24
        : requiredNumber(args.olderThanHours, 'olderThanHours');
    if (!Number.isFinite(olderThanHours) || olderThanHours <= 0 || olderThanHours > 24 * 365) {
      throw new Error('olderThanHours must be a positive number no greater than 8760.');
    }
    const includeStaleActive = args.includeStaleActive === true;
    const dryRun = args.dryRun === true;
    const olderThanMs = olderThanHours * 60 * 60 * 1000;
    return this.ledgerStore.withLock(async () => {
      await this.ledgerStore.ensureLoaded();
      const inventory = signal?.aborted
        ? undefined
        : await this.readInventory(sessionId, signal).catch(() => undefined);
      const onlineBrowserInstanceId = inventory?.browserInstanceId;
      const now = Date.now();
      const removedTasks: NonNullable<BrowserTaskResult['prune']>['removedTasks'] = [];
      const cancelledTasks: NonNullable<BrowserTaskResult['prune']>['cancelledTasks'] = [];
      const removedPendingCreations: NonNullable<
        BrowserTaskResult['prune']
      >['removedPendingCreations'] = [];
      let changed = false;

      for (const task of Object.values(this.ledgerStore.current.tasks)) {
        if (task.ownerSessionId && sessionId && task.ownerSessionId !== sessionId) continue;
        const anchor =
          task.status === 'finished'
            ? (task.finishedAt ?? task.updatedAt ?? task.createdAt)
            : task.status === 'cancelled'
              ? (task.cancelledAt ?? task.updatedAt ?? task.createdAt)
              : (task.updatedAt ?? task.createdAt);
        const ageMs = Math.max(0, now - anchor);
        const instanceInvalid = task.browserInstanceId
          ? onlineBrowserInstanceId !== undefined &&
            task.browserInstanceId !== onlineBrowserInstanceId
          : true;
        const stale = ageMs >= olderThanMs && instanceInvalid;

        const stalePending = task.pendingCreations.filter(
          (pending) =>
            now - pending.createdAt >= olderThanMs && (task.status !== 'active' || stale),
        );
        const remainingPending =
          stalePending.length > 0
            ? task.pendingCreations.filter((pending) => !stalePending.includes(pending))
            : task.pendingCreations;
        if (stalePending.length > 0) {
          removedPendingCreations.push({
            taskId: task.id,
            count: stalePending.length,
            oldestAgeMs: Math.max(...stalePending.map((pending) => now - pending.createdAt)),
          });
          if (!dryRun) {
            task.pendingCreations = remainingPending;
            changed = true;
          }
        }

        if (task.status !== 'active') {
          const canRemove =
            stale &&
            !task.pages.some((page) => page.ownership === 'owned' && page.state === 'active') &&
            !task.pages.some((page) => page.ownership === 'owned' && Boolean(page.recovery)) &&
            remainingPending.length === 0;
          if (canRemove) {
            removedTasks.push({
              id: task.id,
              name: task.name,
              status: task.status,
              ageMs,
              reason: task.browserInstanceId
                ? 'terminal_on_inactive_browser_instance'
                : 'terminal_without_browser_instance',
            });
            if (!dryRun) {
              if (hasTask(this.ledgerStore.current, task.id))
                delete this.ledgerStore.current.tasks[task.id];
              this.pendingPopupOpeners.delete(task.id);
              changed = true;
            }
          }
        } else if (includeStaleActive && stale) {
          cancelledTasks.push({
            id: task.id,
            name: task.name,
            ageMs,
            reason: task.browserInstanceId
              ? 'active_on_inactive_browser_instance'
              : 'active_without_browser_instance',
          });
          if (!dryRun) {
            task.status = 'cancelled';
            task.cancelledAt = now;
            task.updatedAt = now;
            changed = true;
          }
        }
      }

      if (changed) await this.ledgerStore.persist();
      const prune = {
        dryRun,
        olderThanHours,
        ...(onlineBrowserInstanceId ? { onlineBrowserInstanceId } : {}),
        removedTasks,
        cancelledTasks,
        removedPendingCreations,
      };
      return {
        ok: true,
        action: 'prune',
        message: dryRun
          ? `Prune dry run: would remove ${removedTasks.length} task(s), cancel ${cancelledTasks.length} task(s), and clear ${removedPendingCreations.length} pending-creation bucket(s).`
          : `Pruned ${removedTasks.length} task(s), cancelled ${cancelledTasks.length} task(s), and cleared ${removedPendingCreations.length} pending-creation bucket(s).`,
        prune,
      };
    });
  }

  private async resume(
    args: Record<string, unknown>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<BrowserTaskResult> {
    const taskId = requiredString(args.taskId, 'taskId');
    const adopt = args.adopt === true;
    const observe = args.observe === true;
    if (observe && !adopt) {
      throw new Error('Use task resume --adopt --observe to observe the verified page.');
    }
    return this.withTaskSession(taskId, sessionId, async (task) => {
      const cancelled = this.cancelledTaskResult('resume', task);
      if (cancelled) return cancelled;
      this.requireActiveTask(task);
      const busyTabIds = task.pages
        .filter((page) => page.state === 'active')
        .map((page) => page.tabId)
        .filter((tabId) => !this.reserveTab(tabId));
      if (busyTabIds.length > 0) {
        return {
          ok: false,
          action: 'resume',
          status: 'blocked',
          retry: false,
          error: `Task resume is waiting for running commands on tabs ${busyTabIds.join(', ')}.`,
          task: taskInventory(task),
        };
      }
      const inventory = await this.readInventory(sessionId, signal);
      const popupSync = await this.syncOwnedPopups(
        taskId,
        inventory,
        new Map<number, number | undefined>(),
      );
      if (task.policy !== undefined) {
        const present = new Set(inventory.tabs.map((tab) => tab.tabId));
        for (const page of task.pages) {
          if (page.state === 'active' && present.has(page.tabId)) {
            assertTaskPageDomain(task, inventory, page.tabId);
          }
        }
        if (adopt) {
          for (const pending of task.pendingCreations) {
            const tabId = knownPendingTabId(pending);
            if (tabId !== undefined && present.has(tabId))
              assertTaskPageDomain(task, inventory, tabId);
          }
        }
      }
      await this.refreshDownloads(taskId, inventory);
      const verified = new Map<number, { exists: boolean; identityVerified: boolean }>();
      const restore: Array<Pick<TaskPage, 'tabId' | 'documentId' | 'browserInstanceId'>> = [];
      let unresolvedPendingCreations = 0;
      const leaseConflicts: string[] = [];
      const pendingBusyTabIds: number[] = [];
      const ok = await this.ledgerStore.withLock(async () => {
        const task = this.requireTask(taskId);
        this.requireActiveTask(task);
        const observedById = new Map(inventory.tabs.map((tab) => [tab.tabId, tab]));
        let ok = true;
        for (const page of task.pages) {
          if (page.state !== 'active') {
            verified.set(page.tabId, { exists: false, identityVerified: false });
            continue;
          }
          const observed = observedById.get(page.tabId);
          const exists = Boolean(observed);
          const stillManaged =
            page.ownership === 'borrowed' ? Boolean(observed) : observed?.isAgentManaged === true;
          const sameStoredIdentity = Boolean(
            observed &&
            stillManaged &&
            !page.navigationPending &&
            inventory.browserInstanceId === page.browserInstanceId &&
            observed.browserInstanceId === page.browserInstanceId &&
            observed.documentId === page.documentId,
          );
          const adoptPendingIdentity =
            adopt &&
            stillManaged &&
            inventory.browserInstanceId === page.browserInstanceId &&
            pendingIdentityCanBeAdopted(task, page, inventory);
          const adoptLeaseConflict = adoptPendingIdentity
            ? findPageLeaseConflict(
                this.ledgerStore.current,
                task.id,
                page.tabId,
                inventory.browserInstanceId,
                observed!.documentId,
                { ignorePage: page },
              )
            : undefined;
          if (adoptLeaseConflict) {
            leaseConflicts.push(leaseConflictMessage(adoptLeaseConflict));
            ok = false;
          } else if (adoptPendingIdentity) {
            page.documentId = observed!.documentId!;
            page.url = observed!.url || page.url;
            delete page.pendingDocumentId;
            delete page.pendingUrl;
            delete page.navigationPending;
          }
          const identityVerified =
            sameStoredIdentity || (adoptPendingIdentity && !adoptLeaseConflict);
          if (identityVerified) {
            page.url = observed!.url || page.url;
            if (typeof observed?.incognito === 'boolean') {
              page.incognito = observed.incognito;
            }
            page.lastVerifiedAt = Date.now();
            if (page.ownership === 'owned') {
              restore.push({
                tabId: page.tabId,
                documentId: page.documentId,
                browserInstanceId: page.browserInstanceId,
              });
            }
          } else {
            ok = false;
            if (exists && !stillManaged && page.ownership === 'owned') {
              page.ownership = 'user';
              page.state = 'handedOff';
              markDownloadsHandedOff(task, page.tabId);
              if (task.currentTabId === page.tabId) task.currentTabId = lastActiveTabId(task);
            }
          }
          verified.set(page.tabId, { exists, identityVerified });
        }

        for (const pending of [...task.pendingCreations]) {
          const tabId = knownPendingTabId(pending);
          if (tabId === undefined) {
            unresolvedPendingCreations++;
            continue;
          }
          const observed = observedById.get(tabId);
          if (!observed) {
            // The browser no longer contains this tab, so there is no resource
            // left to adopt or clean up. Keep the rest of the ledger intact.
            task.pendingCreations = task.pendingCreations.filter(
              (candidate) => candidate !== pending,
            );
            continue;
          }
          const leaseConflict = findPageLeaseConflict(
            this.ledgerStore.current,
            task.id,
            tabId,
            inventory.browserInstanceId,
            observed.documentId,
          );
          if (leaseConflict?.kind === 'same_task_existing') {
            task.pendingCreations = task.pendingCreations.filter(
              (candidate) => candidate !== pending,
            );
            continue;
          }
          if (leaseConflict) {
            unresolvedPendingCreations++;
            ok = false;
            leaseConflicts.push(leaseConflictMessage(leaseConflict));
            continue;
          }
          if (!this.reserveTab(tabId)) {
            unresolvedPendingCreations++;
            ok = false;
            pendingBusyTabIds.push(tabId);
            continue;
          }
          const sameBrowser =
            (!task.browserInstanceId || task.browserInstanceId === inventory.browserInstanceId) &&
            observed.browserInstanceId === inventory.browserInstanceId;
          const canAdopt =
            adopt &&
            sameBrowser &&
            observed.isAgentManaged === true &&
            typeof observed.documentId === 'string' &&
            observed.documentId.length > 0;
          if (!canAdopt) {
            unresolvedPendingCreations++;
            ok = false;
            continue;
          }

          const page: TaskPage = {
            tabId,
            ...(typeof observed.incognito === 'boolean' ? { incognito: observed.incognito } : {}),
            ...(observed.windowId !== undefined
              ? { windowId: observed.windowId }
              : pending.windowId !== undefined
                ? { windowId: pending.windowId }
                : {}),
            ...(observed.openerTabId !== undefined ? { openerTabId: observed.openerTabId } : {}),
            url: observed.url || pending.requestedUrl,
            documentId: observed.documentId!,
            browserInstanceId: inventory.browserInstanceId,
            ownership: 'owned',
            state: 'active',
            openedAt: pending.createdAt,
            lastVerifiedAt: Date.now(),
          };
          task.pendingCreations = task.pendingCreations.filter(
            (candidate) => candidate !== pending,
          );
          task.browserInstanceId = inventory.browserInstanceId;
          task.pages.push(page);
          task.currentTabId = tabId;
          verified.set(tabId, { exists: true, identityVerified: true });
          restore.push({
            tabId,
            documentId: page.documentId,
            browserInstanceId: page.browserInstanceId,
          });
        }

        task.updatedAt = Date.now();
        await this.ledgerStore.persist();
        return ok;
      });

      const viewports = new Map<number, BrowserTaskViewport>();
      for (const page of restore) {
        viewports.set(page.tabId, await this.requestOwnedViewport(taskId, page, sessionId, signal));
      }
      if (viewports.size > 0) {
        await this.ledgerStore.withLock(async () => {
          const current = this.requireTask(taskId);
          for (const page of current.pages) {
            const viewport = viewports.get(page.tabId);
            const verifiedPage = verified.get(page.tabId);
            if (viewport && verifiedPage?.identityVerified) page.viewport = viewport;
          }
          current.updatedAt = Date.now();
          await this.ledgerStore.persist();
        });
      }

      const observation = observe
        ? await this.observeResumedPage(task, ok, verified, sessionId, signal)
        : undefined;
      return this.ledgerStore.withLock(async () => {
        const task = this.requireTask(taskId);
        return {
          ok,
          action: 'resume',
          ...(observation ? { observation } : {}),
          ...(leaseConflicts.length > 0 || pendingBusyTabIds.length > 0
            ? {
                status: 'blocked',
                retry: false,
                code: leaseConflicts.length > 0 ? 'tab_lease_conflict' : 'busy',
              }
            : {}),
          ...(ok
            ? {}
            : {
                error: [
                  ...(leaseConflicts.length > 0
                    ? [`Page lease conflict: ${leaseConflicts.join('; ')}`]
                    : []),
                  ...(pendingBusyTabIds.length > 0
                    ? [
                        `Task resume is waiting for running commands on tabs ${pendingBusyTabIds.join(', ')}.`,
                      ]
                    : []),
                  'One or more task pages no longer exist or failed identity verification; URL alone is never used to adopt a page',
                  unresolvedPendingCreations > 0
                    ? `${unresolvedPendingCreations} pending page creation(s) remain. After inspecting any recorded tabs, use browserpaw task resume --task ${taskId} --adopt to verify them if possible`
                    : '',
                ]
                  .filter(Boolean)
                  .join('; '),
              }),
          task: {
            ...taskInventory(task),
            pages: task.pages.map((page) => ({
              ...pageInventory(page),
              ...(verified.get(page.tabId) || {
                exists: false,
                identityVerified: false,
              }),
            })),
          },
          ...(popupSync.budgetExceeded ? { budgetExceeded: popupSync.budgetExceeded } : {}),
        };
      });
    });
  }

  private async observeResumedPage(
    task: BrowserTask,
    resumed: boolean,
    verified: Map<number, { identityVerified: boolean }>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<NonNullable<BrowserTaskResult['observation']>> {
    const tabId = task.currentTabId;
    if (tabId === undefined || !resumed || !verified.get(tabId)?.identityVerified) {
      return {
        status: 'unavailable',
        error: 'The task has no verified current page to observe.',
      };
    }
    try {
      this.assertRequestActive(signal);
      this.requireActiveTask(task);
      const page = this.resolvePage(task, tabId);
      const before = await this.readInventory(sessionId, signal);
      const verify = (inventory: BrowserInventory) => {
        this.requireActiveTask(task);
        this.assertRequestActive(signal);
        assertTaskPageDomain(task, inventory, tabId);
        assertObservedPage(task, page, inventory);
        if (inventory.tabs.find((tab) => tab.tabId === tabId)?.pendingUrl) {
          throw new Error(`Tab ${tabId} has another navigation pending.`);
        }
      };
      verify(before);
      const data = parseCallResult(
        await this.call(
          'chrome_read_dom',
          { tabId },
          sessionId,
          signal,
          {
            tabId,
            documentId: page.documentId,
            browserInstanceId: page.browserInstanceId,
            ...(task.policy ? { domainPolicy: task.policy } : {}),
          },
          page.ownership === 'owned',
        ),
      );
      verify(await this.readInventory(sessionId, signal));
      return { status: 'observed', tabId, documentId: page.documentId, data };
    } catch (error) {
      return { status: 'unavailable', tabId, error: errorMessage(error).slice(0, 500) };
    }
  }

  private async takeOver(
    args: Record<string, unknown>,
    sessionId?: string,
  ): Promise<BrowserTaskResult> {
    if (!sessionId) throw new Error('takeOver requires an MCP session identity');
    if (args.confirm !== true) throw new Error('takeOver requires confirm: true');
    const taskId = requiredString(args.taskId, 'taskId');
    return this.withTaskLock(taskId, () =>
      this.ledgerStore.withLock(async () => {
        const task = await this.loadTask(taskId);
        const cancelled = this.cancelledTaskResult('takeOver', task);
        if (cancelled) return cancelled;
        this.requireActiveTask(task);
        const previousOwnerSessionId = task.ownerSessionId;
        task.ownerSessionId = sessionId;
        task.updatedAt = Date.now();
        await this.persistOrRollback(() => () => {
          task.ownerSessionId = previousOwnerSessionId;
        });
        return {
          ok: true,
          action: 'takeOver',
          message: 'Task ownership transferred; call resume to verify its pages',
          task: taskInventory(task),
        };
      }),
    );
  }

  private async open(
    args: Record<string, unknown>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<BrowserTaskResult> {
    const taskId = requiredString(args.taskId, 'taskId');
    const url = requiredString(args.url, 'url');
    return this.withTaskSession(taskId, sessionId, async (task) => {
      const cancelled = this.cancelledTaskResult('open', task, signal);
      if (cancelled) return cancelled;
      this.requireActiveTask(task);
      const previousCurrentTabId = task.currentTabId;
      const previousBrowserInstanceId = task.browserInstanceId;
      const unresolvedCreations = task.pendingCreations.filter(
        (pending) => pending.retained !== true,
      );
      if (unresolvedCreations.length > 0) {
        return {
          ok: false,
          action: 'open',
          status: 'blocked',
          retry: false,
          dispatched: false,
          error: `Task ${task.id} has ${unresolvedCreations.length} unresolved page creation receipt(s); inspect status and finish after the affected tabs are resolved`,
          task: taskInventory(task),
        };
      }
      if (activeOwnedPages(task).length + task.pendingCreations.length >= task.maxPages) {
        return {
          ok: false,
          action: 'open',
          status: 'blocked',
          retry: false,
          dispatched: false,
          error: `Task page budget reached (${task.maxPages})`,
          task: taskInventory(task),
        };
      }

      if (task.policy !== undefined) {
        assertTaskDomainUrl(task.policy, url);
        if (!(await this.readInventory(sessionId, signal)).taskDomainPolicy) {
          throw new TaskDomainPolicyError(
            'Update and reload the BrowserPaw extension to use task domain policy.',
          );
        }
      }

      let result: CallToolResult;
      try {
        result = await this.call(
          'chrome_navigate',
          {
            url,
            newTab: true,
            background: true,
            ...(task.policy !== undefined ? { taskDomainPolicy: task.policy } : {}),
          },
          sessionId,
          signal,
        );
      } catch (error) {
        return this.openDeliveryFailure(task, url, undefined, error);
      }
      if (result.isError) return this.openDeliveryFailure(task, url, result);
      const payload = tryParseCallResult(result);
      const tabId = optionalPositiveInt(payload?.tabId);
      const windowId = optionalPositiveInt(payload?.windowId);
      if (
        !payload ||
        tabId === undefined ||
        (payload.windowId !== undefined && windowId === undefined)
      ) {
        return this.openDeliveryFailure(
          task,
          url,
          unknownActionResult(
            new Error('chrome_navigate returned no valid page creation identity'),
            result,
          ),
        );
      }
      const created =
        payload.created === true ||
        (payload.created === undefined &&
          payload.success === true &&
          payload.message === CREATED_TAB_MESSAGE);
      if (!created) {
        throw new Error(
          'chrome_navigate did not return native creation proof; refusing to own a reused page',
        );
      }

      const reserved = this.reserveTab(tabId);
      const pendingCreation: BrowserTaskPendingCreation = {
        tabId,
        ...(windowId !== undefined ? { windowId } : {}),
        requestedUrl: url,
        createdAt: Date.now(),
        reason: 'browser identity verification pending',
      };
      const pendingWrite = await this.recordPendingCreation(taskId, pendingCreation);
      if (!pendingWrite.persisted) {
        return {
          ok: false,
          action: 'open',
          error: `Page ${tabId} was created but its pending creation receipt could not be persisted: ${pendingWrite.error}`,
          task: pendingWrite.task,
          dispatched: true,
          pendingCreation,
          ledgerPersisted: false,
        };
      }
      if (!reserved) {
        return {
          ok: false,
          action: 'open',
          status: 'blocked',
          retry: false,
          error: `Page ${tabId} was created while another command held its tab lock. Its creation is recorded for recovery.`,
          task: pendingWrite.task,
          dispatched: true,
          pendingCreation,
          ledgerPersisted: true,
        };
      }

      let committed: {
        page: TaskPage;
        persisted: boolean;
        cancelled: boolean;
        budgetExceeded?: BrowserTaskBudgetDiagnostic;
        error?: string;
        task: BrowserTaskInventory;
      };
      try {
        let inventory = await this.readInventory(sessionId, signal);
        let observed = inventory.tabs.find((tab) => tab.tabId === tabId);
        if (isInitialOpenNavigationPending(observed)) {
          inventory = await waitForInitialOpenNavigation(
            this.readInventory,
            tabId,
            inventory,
            sessionId,
            () => this.requireTask(taskId).status === 'cancelled',
            signal,
          );
          observed = inventory.tabs.find((tab) => tab.tabId === tabId);
        }
        if (!observed) {
          throw new Error(`Created tab ${tabId} was not observed in browser inventory`);
        }
        if (!observed.documentId) {
          throw new Error(
            `Browser inventory did not provide documentId for created tab ${tabId}; cannot prove identity`,
          );
        }
        if (observed.isAgentManaged !== true) {
          throw new Error(`Created tab ${tabId} was not confirmed as agent-managed`);
        }
        const navigationPending = isInitialOpenNavigationPending(observed);

        committed = await this.ledgerStore.withLock(async () => {
          const current = this.requireTask(taskId);
          if (
            current.browserInstanceId &&
            current.browserInstanceId !== inventory.browserInstanceId
          ) {
            throw new Error(
              'Browser instance changed; refusing to attach the task to another browser',
            );
          }
          const leaseConflict = findPageLeaseConflict(
            this.ledgerStore.current,
            current.id,
            tabId,
            inventory.browserInstanceId,
            observed.documentId,
            { rejectSameTaskExisting: true },
          );
          if (leaseConflict) throw new TaskPageLeaseConflictError(leaseConflict);

          const page: TaskPage = {
            tabId,
            ...(typeof observed.incognito === 'boolean' ? { incognito: observed.incognito } : {}),
            ...(windowId !== undefined ? { windowId } : {}),
            url: observed.url || url,
            documentId: observed.documentId!,
            browserInstanceId: inventory.browserInstanceId,
            ...(navigationPending
              ? {
                  pendingDocumentId: observed.documentId!,
                  pendingUrl: observed.pendingUrl || url,
                  navigationPending: true,
                }
              : {}),
            ownership: 'owned',
            state: 'active',
            openedAt: Date.now(),
            lastVerifiedAt: Date.now(),
          };
          const pendingIndex = current.pendingCreations.indexOf(pendingCreation);
          if (pendingIndex >= 0) current.pendingCreations.splice(pendingIndex, 1);
          current.browserInstanceId = inventory.browserInstanceId;
          current.pages.push(page);
          current.currentTabId = tabId;
          current.updatedAt = Date.now();
          const cancelled = current.status === 'cancelled';
          const budgetExceeded = this.budgetDiagnostic(current);
          try {
            await this.ledgerStore.persist();
          } catch (error) {
            current.pages = current.pages.filter((candidate) => candidate !== page);
            if (pendingIndex >= 0 && !current.pendingCreations.includes(pendingCreation)) {
              current.pendingCreations.splice(
                Math.min(pendingIndex, current.pendingCreations.length),
                0,
                pendingCreation,
              );
            }
            current.currentTabId = previousCurrentTabId;
            current.browserInstanceId = previousBrowserInstanceId;
            current.updatedAt = Date.now();
            return {
              page,
              persisted: false,
              cancelled,
              budgetExceeded,
              error: `Page ${tabId} was created but task ledger persistence failed: ${errorMessage(error)}`,
              task: taskInventory(current),
            };
          }
          return {
            page,
            persisted: true,
            cancelled,
            budgetExceeded,
            task: taskInventory(current),
          };
        });
      } catch (error) {
        return this.ledgerStore.withLock(async () => {
          const conflict = error instanceof TaskPageLeaseConflictError ? error.conflict : undefined;
          return {
            ok: false,
            action: 'open',
            ...(conflict ? { status: 'blocked', retry: false } : {}),
            ...(conflict ? { code: 'tab_lease_conflict' } : {}),
            error: errorMessage(error),
            task: taskInventory(this.requireTask(taskId)),
            dispatched: true,
            pendingCreation,
            ledgerPersisted: true,
          };
        });
      }
      if (!committed.persisted) {
        const compensated = await this.compensateFailedOpenPage(taskId, committed.page, {
          sessionId,
          previousCurrentTabId,
          previousBrowserInstanceId,
          pageWasPersisted: false,
          pendingCreation,
        });
        return {
          ok: false,
          action: 'open',
          error: `${committed.error}; ${compensated.message}`,
          task: compensated.task,
          dispatched: true,
          created: pageInventory(compensated.page),
          compensation: compensated.compensation,
          ...(committed.budgetExceeded ? { budgetExceeded: committed.budgetExceeded } : {}),
        };
      }
      if (committed.cancelled) {
        return {
          ok: false,
          action: 'open',
          status: 'cancelled',
          retry: false,
          error:
            'Task was cancelled while navigation was in flight; the proven created page was recorded for explicit finish cleanup',
          task: committed.task,
          dispatched: true,
          created: pageInventory(committed.page),
          ...(committed.budgetExceeded ? { budgetExceeded: committed.budgetExceeded } : {}),
        };
      }
      if (committed.budgetExceeded) {
        return {
          ok: false,
          action: 'open',
          error: `Task page budget exceeded (${committed.budgetExceeded.pageCount}/${committed.budgetExceeded.budget})`,
          task: committed.task,
          dispatched: true,
          created: pageInventory(committed.page),
          budgetExceeded: committed.budgetExceeded,
        };
      }
      if (task.policy !== undefined) {
        try {
          if (committed.page.url !== 'about:blank' || !committed.page.navigationPending) {
            assertTaskDomainUrl(task.policy, committed.page.url);
          }
          if (committed.page.pendingUrl)
            assertTaskDomainUrl(task.policy, committed.page.pendingUrl);
        } catch (error) {
          if (!(error instanceof TaskDomainPolicyError)) throw error;
          return {
            ok: false,
            action: 'open',
            status: 'unknown',
            outcome: 'unknown',
            code: error.code,
            retry: false,
            dispatched: true,
            error: error.message,
            task: committed.task,
            created: pageInventory(committed.page),
          };
        }
      }
      if (committed.page.navigationPending) {
        return {
          ok: true,
          action: 'open',
          status: 'navigation_pending',
          navigationPending: true,
          committed: false,
          tabId,
          windowId,
          url: committed.page.url,
          message: `Created owned page ${tabId}; navigation to ${url} is still pending. Inspect the tab with observe --task and run task resume --task --adopt after the document commits.`,
          task: committed.task,
          created: pageInventory(committed.page),
        };
      }

      const beforeViewport = this.requireTask(taskId);
      if (beforeViewport.status === 'cancelled' || signal?.aborted) {
        return {
          ok: false,
          action: 'open',
          status: 'cancelled',
          retry: false,
          error:
            'Task was cancelled before viewport setup; the proven created page was recorded for explicit finish cleanup',
          task: taskInventory(beforeViewport),
          dispatched: true,
          created: pageInventory(committed.page),
        };
      }
      const viewport = await this.requestOwnedViewport(taskId, committed.page, sessionId, signal);
      const viewportCommit = await this.ledgerStore.withLock(async () => {
        const current = this.requireTask(taskId);
        const page = current.pages.find(
          (candidate) =>
            candidate.tabId === tabId &&
            candidate.documentId === committed.page.documentId &&
            candidate.browserInstanceId === committed.page.browserInstanceId,
        );
        if (page) {
          page.viewport = viewport;
          current.updatedAt = Date.now();
          try {
            await this.ledgerStore.persist();
          } catch (error) {
            return {
              persisted: false,
              cancelled: current.status === 'cancelled',
              error: `Page ${tabId} was created but viewport capability persistence failed: ${errorMessage(error)}`,
              task: taskInventory(current),
            };
          }
        }
        if (current.status === 'cancelled') {
          return {
            persisted: true,
            cancelled: true,
            task: taskInventory(current),
          };
        }
        return {
          persisted: true,
          cancelled: false,
          task: taskInventory(current),
        };
      });
      if (!viewportCommit.persisted) {
        const compensated = await this.compensateFailedOpenPage(taskId, committed.page, {
          sessionId,
          previousCurrentTabId,
          previousBrowserInstanceId,
          pageWasPersisted: true,
        });
        return {
          ok: false,
          action: 'open',
          error: `${viewportCommit.error}; ${compensated.message}`,
          task: compensated.task,
          dispatched: true,
          created: pageInventory(compensated.page),
          compensation: compensated.compensation,
        };
      }
      if (viewportCommit.cancelled) {
        return {
          ok: false,
          action: 'open',
          error:
            'Task was cancelled before viewport update completed; the created page remains recorded for explicit finish cleanup',
          task: viewportCommit.task,
          dispatched: true,
          created: pageInventory(committed.page),
        };
      }
      return {
        ok: true,
        action: 'open',
        committed: true,
        tabId,
        windowId,
        url: committed.page.url,
        message:
          viewport.status === 'native'
            ? `Opened owned page ${tabId} with native viewport ${viewport.width}x${viewport.height}${
                viewport.dpr ? ` @ ${viewport.dpr}x` : ''
              }`
            : `Opened owned page ${tabId}; viewport capability is limited`,
        task: viewportCommit.task,
      };
    });
  }

  private async openDeliveryFailure(
    task: BrowserTask,
    url: string,
    result: CallToolResult | undefined,
    error?: unknown,
  ): Promise<BrowserTaskResult> {
    const attached =
      error !== undefined && isCallToolResult((error as { result?: unknown }).result)
        ? (error as { result: CallToolResult }).result
        : undefined;
    const source = result || attached;
    const parsed = source ? tryParseCallResult(source) || {} : {};
    const payload = { ...(error === undefined ? {} : errorPayload(error)), ...parsed };
    const baseError =
      typeof payload.error === 'string'
        ? payload.error
        : source
          ? resultText(source) || 'Browser tool call failed'
          : errorMessage(error);
    const preserved = {
      ...(payload.receipt !== undefined ? { receipt: payload.receipt } : {}),
      ...(source?.content?.length ? { content: source.content } : {}),
    };
    if (error !== undefined && requestNotSent(error)) {
      return {
        ok: false,
        action: 'open',
        status: 'blocked',
        retry: false,
        dispatched: false,
        error: baseError,
        ...preserved,
        task: taskInventory(task),
      };
    }

    const tabId = optionalPositiveInt(payload.tabId);
    const created = payload.created === true;
    const explicitStatus = payload.status === 'blocked' || payload.status === 'failed';
    const status = typeof payload.status === 'string' ? payload.status : 'unknown';
    const outcome =
      typeof payload.outcome === 'string'
        ? payload.outcome
        : status === 'unknown'
          ? 'unknown'
          : undefined;
    let pendingCreation: BrowserTaskPendingCreation | undefined;
    let pendingTask = taskInventory(task);
    let ledgerPersisted: boolean | undefined;
    let persistError: string | undefined;
    if (created && tabId !== undefined) {
      const windowId = optionalPositiveInt(payload.windowId);
      pendingCreation = {
        tabId,
        ...(windowId !== undefined ? { windowId } : {}),
        requestedUrl: url,
        createdAt: Date.now(),
        reason: 'browser identity verification pending',
        ...(payload.receipt !== undefined ? { receipt: payload.receipt } : {}),
      };
    } else if (tabId === undefined && (created || (!explicitStatus && status === 'unknown'))) {
      pendingCreation = {
        unknownId: `unknown:${crypto.randomUUID()}`,
        requestedUrl: url,
        createdAt: Date.now(),
        reason: 'unknown page creation had no tabId',
        ...(payload.receipt !== undefined ? { receipt: payload.receipt } : {}),
      };
    }
    if (pendingCreation) {
      const pendingWrite = await this.recordPendingCreation(task.id, pendingCreation);
      pendingTask = pendingWrite.task;
      ledgerPersisted = pendingWrite.persisted;
      if (!pendingWrite.persisted) {
        persistError = knownPendingTabId(pendingCreation)
          ? `Page ${knownPendingTabId(pendingCreation)} was created but its pending creation receipt could not be persisted: ${pendingWrite.error}`
          : `Unknown page creation receipt ${pendingCreation.unknownId} could not be persisted: ${pendingWrite.error}`;
      }
    }
    const known = pendingCreation !== undefined && knownPendingTabId(pendingCreation) !== undefined;
    const note =
      pendingCreation && !known
        ? `Unknown page creation had no tabId; receipt ${pendingCreation.unknownId} blocks another open until finish keepUnknownPages with confirm: true`
        : undefined;
    return {
      ok: false,
      action: 'open',
      status,
      ...(typeof payload.code === 'string' ? { code: payload.code } : {}),
      ...(outcome ? { outcome } : {}),
      retry: false,
      ...(known
        ? { dispatched: true }
        : typeof payload.dispatched === 'boolean'
          ? { dispatched: payload.dispatched }
          : {}),
      error: [baseError, persistError, note]
        .filter((part): part is string => Boolean(part))
        .join('; '),
      ...preserved,
      task: pendingTask,
      ...(pendingCreation ? { pendingCreation, ledgerPersisted } : {}),
    };
  }

  private async borrow(
    args: Record<string, unknown>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<BrowserTaskResult> {
    const taskId = requiredString(args.taskId, 'taskId');
    const tabId = requiredNumber(args.tabId, 'tabId');
    return this.withTaskSession(taskId, sessionId, async (task) => {
      const cancelled = this.cancelledTaskResult('borrow', task, signal);
      if (cancelled) return cancelled;
      this.requireActiveTask(task);
      if (!this.reserveTab(tabId)) throw new Error(`Another command is running on tab ${tabId}.`);
      const inventory = await this.readInventory(sessionId, signal);
      const observed = inventory.tabs.find((tab) => tab.tabId === tabId);
      if (!observed) throw new Error(`Tab ${tabId} does not exist`);
      assertTaskPageDomain(task, inventory, tabId);
      const documentId = observed.documentId;
      if (!documentId) {
        throw new Error(`Browser inventory did not provide documentId for tab ${tabId}`);
      }

      return this.ledgerStore.withLock(async () => {
        const current = this.requireTask(taskId);
        this.requireActiveTask(current);
        if (
          observed.browserInstanceId !== inventory.browserInstanceId ||
          (current.browserInstanceId && current.browserInstanceId !== inventory.browserInstanceId)
        ) {
          throw new Error('Browser instance changed; refusing to borrow in another browser');
        }

        const existing = current.pages.find(
          (page) =>
            page.tabId === tabId &&
            page.state === 'active' &&
            page.browserInstanceId === inventory.browserInstanceId,
        );
        const leaseConflict = findPageLeaseConflict(
          this.ledgerStore.current,
          current.id,
          tabId,
          inventory.browserInstanceId,
          documentId,
          { ignorePage: existing },
        );
        if (leaseConflict) throw new TaskPageLeaseConflictError(leaseConflict);
        if (existing && existing.documentId !== documentId) {
          throw new TaskPageLeaseConflictError({
            kind: 'same_task_duplicate',
            taskId: current.id,
            tabId,
            browserInstanceId: inventory.browserInstanceId,
            documentId: existing.documentId,
          });
        }
        if (existing) {
          assertObservedPage(current, existing, inventory);
        }
        if (observed.isAgentManaged === true && existing?.ownership !== 'owned') {
          throw new Error(`Tab ${tabId} is agent-managed and cannot be borrowed as a user page`);
        }

        const page: TaskPage = existing ?? {
          tabId,
          ...(typeof observed.incognito === 'boolean' ? { incognito: observed.incognito } : {}),
          ...(observed.windowId !== undefined ? { windowId: observed.windowId } : {}),
          url: observed.url,
          documentId,
          browserInstanceId: inventory.browserInstanceId,
          ownership: 'borrowed',
          state: 'active',
          openedAt: Date.now(),
          lastVerifiedAt: Date.now(),
        };
        if (!existing || current.currentTabId !== tabId) {
          const previousCurrent = current.currentTabId;
          const previousInstance = current.browserInstanceId;
          const previousUpdatedAt = current.updatedAt;
          current.browserInstanceId = inventory.browserInstanceId;
          if (!existing) current.pages.push(page);
          current.currentTabId = tabId;
          current.updatedAt = Date.now();
          try {
            await this.ledgerStore.persist();
          } catch (error) {
            if (!existing) current.pages = current.pages.filter((candidate) => candidate !== page);
            current.currentTabId = previousCurrent;
            current.browserInstanceId = previousInstance;
            current.updatedAt = previousUpdatedAt;
            throw new Error(`Task page selection could not be saved: ${errorMessage(error)}`);
          }
        }
        return {
          ok: true,
          action: 'borrow',
          message: existing
            ? `Tab ${tabId} is already ${existing.ownership} by this task`
            : `Borrowed user page ${tabId}; it will not be deleted`,
          task: taskInventory(current),
        };
      });
    });
  }

  private async handOff(
    args: Record<string, unknown>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<BrowserTaskResult> {
    const taskId = requiredString(args.taskId, 'taskId');
    const tabId = requiredNumber(args.tabId, 'tabId');
    return this.withTaskSession(taskId, sessionId, async (task) => {
      const cancelled = this.cancelledTaskResult('handOff', task, signal);
      if (cancelled) return cancelled;
      this.requireActiveTask(task);
      const page = this.resolvePage(task, tabId);
      if (page.ownership === 'borrowed') {
        throw new Error(`Borrowed page ${tabId} is already user-owned`);
      }
      if (!this.reserveTab(tabId)) throw new Error(`Another command is running on tab ${tabId}.`);
      let inventory: BrowserInventory;
      try {
        inventory = await this.readInventory(sessionId, signal);
      } catch (error) {
        const failure = blockedMutationResult(error);
        return {
          ...tryParseCallResult(failure),
          ok: false,
          action: 'handOff',
          task: taskInventory(task),
          content: failure.content,
        };
      }
      const popupSync = await this.syncOwnedPopups(
        taskId,
        inventory,
        new Map<number, number | undefined>(),
      );
      try {
        assertObservedPage(task, page, inventory);
      } catch (error) {
        return {
          ok: false,
          action: 'handOff',
          status: 'blocked',
          retry: false,
          dispatched: false,
          error: errorMessage(error),
          task: taskInventory(this.requireTask(taskId)),
        };
      }
      await this.refreshDownloads(taskId, inventory);
      await this.releaseOwnedPage(task, page, sessionId, signal);

      return this.ledgerStore.withLock(async () => {
        const current = this.requireTask(taskId);
        const currentPage = this.resolvePage(current, tabId);
        currentPage.ownership = 'user';
        currentPage.state = 'handedOff';
        markDownloadsHandedOff(current, tabId);
        delete currentPage.recovery;
        if (current.currentTabId === tabId) {
          current.currentTabId = lastActiveTabId(current);
        }
        current.updatedAt = Date.now();
        await this.ledgerStore.persist();
        return {
          ok: true,
          action: 'handOff',
          message: `Handed page ${tabId} to the user`,
          task: taskInventory(current),
          ...(popupSync.budgetExceeded ? { budgetExceeded: popupSync.budgetExceeded } : {}),
        };
      });
    });
  }

  private async finish(
    args: Record<string, unknown>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<BrowserTaskResult> {
    const taskId = requiredString(args.taskId, 'taskId');
    const keep = this.numberArray(args.keep, 'keep');
    return this.withTaskSession(taskId, sessionId, async (task) => {
      let completedActions = 0;
      const requestCancellation = (): BrowserTaskResult | undefined =>
        signal?.aborted
          ? {
              ok: false,
              action: 'finish',
              status: 'cancelled',
              retry: false,
              dispatched: completedActions > 0,
              completedActions,
              error: 'Finish request was cancelled; completed page releases remain recorded',
              task: taskInventory(this.requireTask(taskId)),
            }
          : undefined;
      const initialCancellation = requestCancellation();
      if (initialCancellation) return initialCancellation;
      if (args.keepUnknownPages !== undefined && typeof args.keepUnknownPages !== 'boolean') {
        throw new Error('keepUnknownPages must be boolean');
      }
      const keepUnknownPages = args.keepUnknownPages === true;
      if (keepUnknownPages && args.confirm !== true) {
        throw new Error('finish keepUnknownPages requires confirm: true');
      }
      if (task.status === 'finished') {
        const handedOverUnknown = task.pendingCreations.filter(
          (pending) => pending.retained === true || isUnknownPending(pending),
        );
        return {
          ok: true,
          action: 'finish',
          message: 'Task was already finished',
          task: taskInventory(task),
          ...(handedOverUnknown.length > 0
            ? {
                warning:
                  'Unidentified page-creation receipts remain retained and were not closed or cleaned up',
                handedOverUnknown,
              }
            : {}),
        };
      }
      for (const tabId of keep) {
        const page = this.resolvePage(task, tabId);
        if (page.ownership !== 'owned' || page.state !== 'active') {
          throw new Error(`keep may contain only active owned pages; ${tabId} is not eligible`);
        }
      }

      const keepSet = new Set(keep);
      let inventory: BrowserInventory;
      try {
        inventory = await this.readInventory(sessionId, signal);
      } catch (error) {
        const failure = blockedMutationResult(error);
        return {
          ...tryParseCallResult(failure),
          ok: false,
          action: 'finish',
          task: taskInventory(task),
          content: failure.content,
        };
      }
      const inventoryTabIds = new Set(inventory.tabs.map((page) => page.tabId));
      const presentPendingCreations = task.pendingCreations.filter((pending) => {
        const tabId = knownPendingTabId(pending);
        return tabId !== undefined && inventoryTabIds.has(tabId);
      });
      if (presentPendingCreations.length > 0 && !keepUnknownPages) {
        return {
          ok: false,
          action: 'finish',
          status: 'unverified',
          retry: false,
          dispatched: false,
          error: `Task finish refused: unresolved created tab(s) ${presentPendingCreations
            .map((pending) => knownPendingTabId(pending))
            .join(
              ', ',
            )} still exist in browser inventory. No page was closed or released because document identity is unknown.`,
          task: taskInventory(task),
        };
      }
      if (task.pendingCreations.length > 0) {
        await this.ledgerStore.withLock(async () => {
          const current = this.requireTask(taskId);
          current.pendingCreations = current.pendingCreations.filter((pending) => {
            if (isUnknownPending(pending)) return true;
            const tabId = knownPendingTabId(pending);
            return tabId !== undefined && inventoryTabIds.has(tabId);
          });
          current.updatedAt = Date.now();
          try {
            await this.ledgerStore.persist();
          } catch (error) {
            throw new Error(
              `Pending creation receipts were cleared, but task ledger persistence failed: ${errorMessage(error)}`,
            );
          }
        });
      }
      const unknownUnresolved = this.requireTask(taskId).pendingCreations.filter(
        (pending) => isUnknownPending(pending) && pending.retained !== true,
      );
      if (unknownUnresolved.length > 0 && !keepUnknownPages) {
        return {
          ok: false,
          action: 'finish',
          status: 'unverified',
          retry: false,
          dispatched: false,
          error: `Task finish refused: ${unknownUnresolved.length} unidentified page-creation receipt(s) have no tabId. No page was closed. Pass keepUnknownPages: true and confirm: true to retain them without claiming cleanup.`,
          task: taskInventory(this.requireTask(taskId)),
        };
      }
      const popupSync = await this.syncOwnedPopups(
        taskId,
        inventory,
        new Map<number, number | undefined>(),
      );
      const refreshed = this.requireTask(taskId);
      const activeOwned = activeOwnedPages(refreshed);
      const inventoryById = new Map(inventory.tabs.map((tab) => [tab.tabId, tab]));
      const busyTabIds = [
        ...popupSync.busyTabIds,
        ...activeOwned
          .filter((page) => inventoryById.has(page.tabId) && !this.reserveTab(page.tabId))
          .map((page) => page.tabId),
      ];
      if (busyTabIds.length > 0) {
        return {
          ok: false,
          action: 'finish',
          status: 'blocked',
          dispatched: false,
          retry: false,
          task: taskInventory(refreshed),
          error: `Task finish is waiting for running commands on tabs ${busyTabIds.join(', ')}.`,
        };
      }
      await this.refreshDownloads(taskId, inventory);
      const closingTabIds = new Set(
        activeOwned
          .map((page) => page.tabId)
          .filter(
            (tabId) =>
              inventoryById.has(tabId) &&
              inventoryById.get(tabId)?.isAgentManaged !== false &&
              !keepSet.has(tabId),
          ),
      );
      if (
        refreshed.downloads?.some(
          (download) =>
            closingTabIds.has(download.tabId) &&
            (download.state === 'inProgress' || download.state === 'unknown'),
        )
      ) {
        return {
          ok: false,
          action: 'finish',
          status: 'downloads_pending',
          dispatched: false,
          retry: false,
          task: taskInventory(refreshed),
          error:
            'Task pages have active or unverified downloads. Recover them by GUID or explicitly keep the pages.',
        };
      }
      const verifiedOwned = activeOwned.filter((page) => {
        const observed = inventoryById.get(page.tabId);
        return Boolean(
          !page.navigationPending &&
          observed &&
          observed.isAgentManaged === true &&
          observed.browserInstanceId === refreshed.browserInstanceId &&
          observed.documentId === page.documentId,
        );
      });
      const unverified = activeOwned.filter((page) => !verifiedOwned.includes(page));
      const unreleased = unverified.filter((page) => {
        const observed = inventoryById.get(page.tabId);
        return observed !== undefined && observed.isAgentManaged !== false;
      });
      if (unreleased.length > 0) {
        const recovery =
          refreshed.status === 'cancelled'
            ? 'Task is cancelled; preserve these pages for the user and retry finish after they have been explicitly closed.'
            : unreleased.every((page) => pendingIdentityCanBeAdopted(refreshed, page, inventory))
              ? `Inspect the current pages, then run browserpaw task resume --task ${taskId} --adopt before finishing.`
              : 'Inspect task status and the current tabs. One or more pages lack a matching pending document.';
        return {
          ok: false,
          action: 'finish',
          status: 'unverified',
          retry: false,
          dispatched: false,
          error: `Task finish refused: browser/document identity is unverified for owned tabs ${unreleased.map((page) => page.tabId).join(', ')}. Pages remain owned. ${recovery}`,
          task: taskInventory(refreshed),
        };
      }
      const pagesToKeep = verifiedOwned.filter((page) => keepSet.has(page.tabId));
      for (const page of pagesToKeep) {
        const cancellation = requestCancellation();
        if (cancellation) return cancellation;
        await this.releaseOwnedPage(refreshed, page, sessionId, signal);
        completedActions++;
        await this.ledgerStore.withLock(async () => {
          const current = this.requireTask(taskId);
          const released = this.resolvePage(current, page.tabId);
          released.ownership = 'user';
          released.state = 'handedOff';
          markDownloadsHandedOff(current, released.tabId);
          delete released.recovery;
          current.currentTabId = lastActiveTabId(current);
          current.updatedAt = Date.now();
          await this.ledgerStore.persist();
        });
      }
      const cancellation = requestCancellation();
      if (cancellation) return cancellation;
      const ownedToClose = verifiedOwned.filter((page) => !keepSet.has(page.tabId));
      const ids = ownedToClose.map((page) => page.tabId);
      if (ids.length > 0) {
        const result = await this.call(
          'chrome_close_tabs',
          {
            tabIds: ids,
            expectedTabs: ownedToClose.map((page) => ({
              tabId: page.tabId,
              documentId: page.documentId,
              browserInstanceId: page.browserInstanceId,
            })),
          },
          sessionId,
          signal,
        );
        const payload = parseCallResult(result);
        const closed = Array.isArray(payload.closedTabIds)
          ? payload.closedTabIds.filter((id): id is number => typeof id === 'number')
          : [];
        const missing = ids.filter((id) => !closed.includes(id));
        if (payload.success !== true || missing.length > 0) {
          throw new Error(
            `Failed to close owned task pages: ${missing.join(', ') || 'unknown error'}`,
          );
        }
      }

      return this.ledgerStore.withLock(async () => {
        const current = this.requireTask(taskId);
        for (const page of unverified) {
          const observed = inventory.tabs.find((candidate) => candidate.tabId === page.tabId);
          if (observed) {
            page.ownership = 'user';
            page.state = 'handedOff';
            markDownloadsHandedOff(current, page.tabId);
          } else {
            page.state = 'closed';
          }
        }
        current.pages = current.pages.filter((page) => !ids.includes(page.tabId));
        current.pages = current.pages.filter((page) => page.state !== 'closed');
        current.pages = current.pages.filter((page) => page.ownership !== 'borrowed');
        current.currentTabId = lastActiveTabId(current);
        current.updatedAt = Date.now();
        const handedOverUnknown = current.pendingCreations.filter(isUnknownPending);
        if (keepUnknownPages) {
          for (const pending of current.pendingCreations) pending.retained = true;
        }
        const retainedPending = keepUnknownPages ? current.pendingCreations : handedOverUnknown;
        if (current.status === 'active') {
          current.status = 'finished';
          current.finishedAt = current.updatedAt;
          this.pendingPopupOpeners.delete(taskId);
        }
        await this.ledgerStore.persist();
        return {
          ok: true,
          action: 'finish',
          message:
            retainedPending.length > 0
              ? 'Task finished; pending page-creation receipts were retained and no pending page was closed'
              : current.status === 'cancelled'
                ? 'Cancelled task cleanup finished; cancellation state was preserved'
                : 'Task finished; borrowed pages were released without deletion',
          task: taskInventory(current),
          ...((current.downloads || []).some(
            (download) => download.state === 'inProgress' || download.state === 'unknown',
          )
            ? {
                warning:
                  'Downloads on retained or borrowed pages continue in Chrome; download completion and file cleanup are not claimed.',
              }
            : {}),
          ...(retainedPending.length > 0
            ? {
                warning:
                  'Pending page-creation receipts were retained for the user. They were not closed and cleanup was not claimed.',
                handedOverUnknown: retainedPending,
              }
            : {}),
          ...(popupSync.budgetExceeded ? { budgetExceeded: popupSync.budgetExceeded } : {}),
        };
      });
    });
  }

  private async cancel(
    args: Record<string, unknown>,
    sessionId?: string,
  ): Promise<BrowserTaskResult> {
    const taskId = requiredString(args.taskId, 'taskId');
    return this.withLedgerTask(taskId, sessionId, async (task) => {
      if (task.status === 'finished') throw new Error(`Task ${taskId} is finished`);
      if (task.status === 'cancelled') {
        return {
          ok: true,
          action: 'cancel',
          message: 'Task was already cancelled; no actions were rolled back',
          task: taskInventory(task),
        };
      }
      task.status = 'cancelled';
      task.cancelledAt = Date.now();
      task.updatedAt = task.cancelledAt;
      for (const controller of this.activeTaskCalls.get(taskId) || []) {
        controller.abort();
      }
      await this.ledgerStore.persist();
      return {
        ok: true,
        action: 'cancel',
        message: 'Task cancelled; already-issued browser actions were not rolled back',
        task: taskInventory(task),
      };
    });
  }

  private async refreshDownloads(
    taskId: string,
    inventory: BrowserInventory,
    result?: CallToolResult,
    sourceTabId?: number,
  ): Promise<void> {
    await this.ledgerStore.withLock(async () => {
      const task = this.requireTask(taskId);
      const downloads = reconcileTaskDownloads(task, inventory, result, sourceTabId);
      if (JSON.stringify(task.downloads || []) !== JSON.stringify(downloads)) {
        const previous = task.downloads;
        task.downloads = downloads;
        await this.persistOrRollback(() => () => {
          task.downloads = previous;
        });
      }
    });
  }

  private requireTask(taskId: unknown): BrowserTask {
    return this.resolveTask(requiredString(taskId, 'taskId'));
  }

  private resolveTask(taskId: string): BrowserTask {
    if (isForbiddenTaskId(taskId)) throw new Error(`Invalid task id: ${taskId}`);
    const ledger = this.ledgerStore.current;
    if (!hasTask(ledger, taskId)) throw new Error(`Unknown task: ${taskId}`);
    return ledger.tasks[taskId];
  }

  /**
   * Serializes a task operation behind both the per-task queue and the ledger
   * lock, then loads the ledger, resolves the task and enforces ownership.
   */
  private async withAuthorizedTask<T>(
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

  /**
   * Serializes a task operation behind only the per-task queue (no ledger lock),
   * for operations that acquire the ledger lock themselves in smaller windows.
   */
  private async withTaskSession<T>(
    taskId: string,
    sessionId: string | undefined,
    operation: (task: BrowserTask) => Promise<T>,
  ): Promise<T> {
    return this.withTaskLock(taskId, async () =>
      operation(await this.loadAuthorizedTask(taskId, sessionId)),
    );
  }

  /** Runs an operation while holding only the ledger lock for its whole body. */
  private async withLedgerTask<T>(
    taskId: string,
    sessionId: string | undefined,
    operation: (task: BrowserTask) => Promise<T> | T,
  ): Promise<T> {
    return this.ledgerStore.withLock(async () =>
      operation(await this.loadAuthorizedTask(taskId, sessionId)),
    );
  }

  /** Loads the ledger and resolves a task the caller's session may operate on. */
  private async loadAuthorizedTask(taskId: string, sessionId?: string): Promise<BrowserTask> {
    const task = await this.loadTask(taskId);
    this.assertTaskAccess(task, sessionId);
    return task;
  }

  /** Loads the ledger and resolves a task without enforcing ownership. */
  private async loadTask(taskId: string): Promise<BrowserTask> {
    await this.ledgerStore.ensureLoaded();
    return this.requireTask(taskId);
  }

  /** Persists the ledger, restoring the snapshot produced by `mutate` on failure. */
  private async persistOrRollback(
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

  private cancelledTaskResult(
    action: string,
    task: BrowserTask,
    signal?: AbortSignal,
  ): BrowserTaskResult | undefined {
    if (task.status !== 'cancelled' && !signal?.aborted) return undefined;
    return {
      ok: false,
      action,
      status: 'cancelled',
      retry: false,
      dispatched: false,
      error:
        task.status === 'cancelled'
          ? `Task ${task.id} is cancelled`
          : 'Browser request was cancelled',
      task: taskInventory(task),
    };
  }

  private requireActiveTask(task: BrowserTask): void {
    if (task.status === 'cancelled') throw new Error(`Task ${task.id} is cancelled`);
    if (task.status === 'finished') throw new Error(`Task ${task.id} is finished`);
  }

  private assertRequestActive(signal?: AbortSignal): void {
    if (signal?.aborted)
      throw Object.assign(new Error('Browser request was cancelled before dispatch'), {
        status: 'cancelled',
        requestDispatched: false,
      });
  }

  private assertTaskAccess(task: BrowserTask, sessionId?: string): void {
    if (task.ownerSessionId && sessionId !== task.ownerSessionId) {
      throw new Error(`Task ${task.id} is owned by another MCP session`);
    }
  }

  private resolveTargetPage(task: BrowserTask, args: Record<string, unknown>): TaskPage {
    const explicit = args.tabId;
    if (explicit !== undefined) return this.resolvePage(task, requiredNumber(explicit, 'tabId'));
    if (task.currentTabId !== undefined) return this.resolvePage(task, task.currentTabId);
    throw new Error(`Task ${task.id} has no current page; call open or borrow first`);
  }

  private resolvePage(task: BrowserTask, tabId: number): TaskPage {
    const page = task.pages.find(
      (candidate) => candidate.tabId === tabId && candidate.state === 'active',
    );
    if (!page) throw new Error(`Tab ${tabId} is not an active page of task ${task.id}`);
    if (page.ownership !== 'owned' && page.ownership !== 'borrowed') {
      throw new Error(`Tab ${tabId} is not owned or borrowed by task ${task.id}`);
    }
    return page;
  }

  private budgetDiagnostic(task: BrowserTask): BrowserTaskBudgetDiagnostic | undefined {
    const pageCount = activeOwnedPages(task).length;
    if (pageCount <= task.maxPages) return undefined;
    return {
      exceeded: true,
      budget: task.maxPages,
      pageCount,
      pages: task.pages.map(pageInventory),
    };
  }

  private async syncOwnedPopups(
    taskId: string,
    inventory: BrowserInventory,
    receiptOpeners: Map<number, number | undefined>,
  ): Promise<{
    added: number;
    busyTabIds: number[];
    budgetExceeded?: BrowserTaskBudgetDiagnostic;
  }> {
    return this.ledgerStore.withLock(async () => {
      const task = this.requireTask(taskId);
      let persistedOpeners = this.pendingPopupOpeners.get(taskId);
      if (receiptOpeners.size > 0) {
        if (!persistedOpeners) {
          persistedOpeners = new Map<number, number | undefined>();
          this.pendingPopupOpeners.set(taskId, persistedOpeners);
        }
        for (const [popupTabId, openerTabId] of receiptOpeners) {
          if (!persistedOpeners.has(popupTabId) || openerTabId !== undefined) {
            persistedOpeners.set(popupTabId, openerTabId);
          }
        }
      }
      const effectiveOpeners =
        persistedOpeners && persistedOpeners.size > 0
          ? new Map<number, number | undefined>([...persistedOpeners, ...receiptOpeners])
          : receiptOpeners;
      const { added, busyTabIds } = adoptOwnedPopups(
        this.ledgerStore.current,
        task,
        inventory,
        effectiveOpeners,
        (tabId) => this.reserveTab(tabId),
      );
      if (persistedOpeners) {
        const trackedIds = new Set(task.pages.map((page) => page.tabId));
        for (const popupTabId of [...persistedOpeners.keys()]) {
          if (trackedIds.has(popupTabId)) {
            persistedOpeners.delete(popupTabId);
          }
        }
        if (persistedOpeners.size === 0) {
          this.pendingPopupOpeners.delete(taskId);
        }
      }
      if (added > 0) await this.ledgerStore.persist();
      return { added, busyTabIds, budgetExceeded: this.budgetDiagnostic(task) };
    });
  }

  private hasPendingOwnedPopupReceipt(
    taskId: string,
    inventory: BrowserInventory,
    receiptOpeners: Map<number, number | undefined>,
    busyTabIds: number[],
  ): boolean {
    const task = this.ledgerStore.current.tasks[taskId];
    if (!task) return false;
    const ownedIds = new Set(
      task.pages
        .filter((page) => page.ownership === 'owned' && page.state === 'active')
        .map((page) => page.tabId),
    );
    const trackedIds = new Set(task.pages.map((page) => page.tabId));
    const busy = new Set(busyTabIds);
    const observedById = new Map(inventory.tabs.map((tab) => [tab.tabId, tab]));
    for (const [popupTabId, receiptOpener] of receiptOpeners) {
      if (trackedIds.has(popupTabId) || busy.has(popupTabId)) continue;
      const observed = observedById.get(popupTabId);
      const openerTabId = receiptOpener ?? observed?.openerTabId;
      if (openerTabId === undefined || !ownedIds.has(openerTabId)) continue;
      if (!observed) return true;
      if (observed.isAgentManaged === true && !observed.documentId) return true;
      if (!observed.documentId && observed.status === 'loading') return true;
    }
    return false;
  }

  private delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async persistObservedIdentity(
    taskId: string,
    target: TaskPage,
    inventory: BrowserInventory,
    observedNavigation?: Record<string, unknown>,
    actionName = 'observation',
    evaluation?: { evidence?: EvalNavigationEvidence; adoptionOrigin?: string },
  ): Promise<{ sameDocument: boolean; documentId: string; adoption?: EvalNavigationAdoption }> {
    return this.ledgerStore.withLock(async () => {
      const current = this.requireTask(taskId);
      this.requireActiveTask(current);
      const page = this.resolvePage(current, target.tabId);
      const observed = inventory.tabs.find((candidate) => candidate.tabId === page.tabId);
      if (
        !observed ||
        inventory.browserInstanceId !== current.browserInstanceId ||
        inventory.browserInstanceId !== page.browserInstanceId ||
        observed.browserInstanceId !== page.browserInstanceId ||
        !observed.documentId ||
        (page.ownership === 'owned' && observed.isAgentManaged !== true) ||
        (observedNavigation?.status === 'committed' &&
          observedNavigation.documentId !== observed.documentId)
      ) {
        throw new Error(
          `${actionName} ran, but tab ${page.tabId} identity could not be recorded; the action was not rolled back`,
        );
      }
      if (observed.documentId === page.documentId) {
        page.url = observed.url || page.url;
        page.lastVerifiedAt = Date.now();
      } else {
        if (evaluation) {
          const { evidence, adoptionOrigin } = evaluation;
          if (
            !evidence ||
            evidence.url !== observed.url ||
            observed.pendingUrl ||
            (evidence.status === 'committed' && evidence.documentId !== observed.documentId)
          ) {
            throw new Error(
              `Eval ran, but tab ${page.tabId} changed without matching navigation evidence. No document was adopted.`,
            );
          }
          if (adoptionOrigin && evidence.status === 'committed' && observed.pendingUrl === null) {
            const conflict = findPageLeaseConflict(
              this.ledgerStore.current,
              taskId,
              page.tabId,
              inventory.browserInstanceId,
              observed.documentId,
              { ignorePage: page, rejectSameTaskExisting: true },
            );
            if (conflict) throw new TaskPageLeaseConflictError(conflict);
            const adoption = {
              tabId: page.tabId,
              previousDocumentId: page.documentId,
              documentId: observed.documentId,
              origin: adoptionOrigin,
              adoptedAt: Date.now(),
            };
            const renewed = {
              ...page,
              documentId: observed.documentId,
              url: observed.url,
              lastVerifiedAt: adoption.adoptedAt,
              lastEvalNavigationAdoption: adoption,
            };
            delete renewed.pendingDocumentId;
            delete renewed.pendingUrl;
            delete renewed.navigationPending;
            const index = current.pages.indexOf(page);
            const updatedAt = current.updatedAt;
            current.pages[index] = renewed;
            current.updatedAt = adoption.adoptedAt;
            try {
              await this.ledgerStore.persist();
            } catch (error) {
              current.pages[index] = page;
              current.updatedAt = updatedAt;
              throw error;
            }
            return { sameDocument: false, documentId: observed.documentId, adoption };
          }
        }
        page.pendingDocumentId = observed.documentId;
        page.pendingUrl = observed.url || page.pendingUrl;
      }
      current.updatedAt = Date.now();
      await this.ledgerStore.persist();
      return {
        sameDocument: observed.documentId === page.documentId,
        documentId: observed.documentId,
      };
    });
  }

  private async releaseOwnedPage(
    task: BrowserTask,
    page: TaskPage,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (page.ownership !== 'owned') {
      throw new Error(`Only owned pages can be released; tab ${page.tabId} is ${page.ownership}`);
    }
    this.assertRequestActive(signal);
    const result = await this.call(
      'browserpaw_release_owned_page',
      {
        taskId: task.id,
        tabId: page.tabId,
        documentId: page.documentId,
        browserInstanceId: page.browserInstanceId,
      },
      sessionId,
      signal,
    );
    const payload = parseCallResult(result);
    if (payload.success !== true) {
      throw new Error(`Browser did not confirm release of task page ${page.tabId}`);
    }
  }

  private async compensateFailedOpenPage(
    taskId: string,
    page: TaskPage,
    options: {
      sessionId?: string;
      previousCurrentTabId?: number;
      previousBrowserInstanceId?: string;
      pageWasPersisted: boolean;
      pendingCreation?: BrowserTaskPendingCreation;
    },
  ): ReturnType<typeof compensateFailedOpenPage> {
    return compensateFailedOpenPage(
      () => this.closeCreatedPage(page, options.sessionId),
      this.ledgerStore.withLock.bind(this.ledgerStore),
      (taskIdToLoad) => this.requireTask(taskIdToLoad),
      () => this.ledgerStore.persist(),
      taskId,
      page,
      options,
    );
  }

  private async recordPendingCreation(
    taskId: string,
    pendingCreation: BrowserTaskPendingCreation,
  ): Promise<{ persisted: boolean; task: BrowserTaskInventory; error?: string }> {
    return this.ledgerStore.withLock(async () => {
      const task = this.requireTask(taskId);
      task.pendingCreations.push(pendingCreation);
      task.updatedAt = Date.now();
      try {
        await this.ledgerStore.persist();
        return { persisted: true, task: taskInventory(task) };
      } catch (error) {
        return { persisted: false, task: taskInventory(task), error: errorMessage(error) };
      }
    });
  }

  private async closeCreatedPage(page: TaskPage, sessionId?: string): Promise<void> {
    const result = await this.call(
      'chrome_close_tabs',
      {
        tabIds: [page.tabId],
        expectedTabs: [
          {
            tabId: page.tabId,
            documentId: page.documentId,
            browserInstanceId: page.browserInstanceId,
          },
        ],
      },
      sessionId,
    );
    const payload = parseCallResult(result);
    const closed = Array.isArray(payload.closedTabIds)
      ? payload.closedTabIds.filter((id): id is number => typeof id === 'number')
      : [];
    if (payload.success !== true || !closed.includes(page.tabId)) {
      const detail =
        typeof payload.error === 'string'
          ? payload.error
          : typeof payload.message === 'string'
            ? payload.message
            : 'Browser did not confirm the close';
      throw new Error(detail);
    }
  }

  private async requestOwnedViewport(
    taskId: string,
    page: Pick<TaskPage, 'tabId' | 'documentId' | 'browserInstanceId'>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<BrowserTaskViewport> {
    try {
      this.assertRequestActive(signal);
      const result = await this.call(
        'browserpaw_set_owned_viewport',
        {
          taskId,
          tabId: page.tabId,
          documentId: page.documentId,
          browserInstanceId: page.browserInstanceId,
        },
        sessionId,
        signal,
      );
      const payload = parseCallResult(result);
      const viewport = isRecord(payload.viewport) ? payload.viewport : null;
      if (
        payload.success === true &&
        viewport &&
        (viewport.status === 'native' || viewport.status === 'limited') &&
        typeof viewport.width === 'number' &&
        Number.isFinite(viewport.width) &&
        viewport.width >= 0 &&
        typeof viewport.height === 'number' &&
        Number.isFinite(viewport.height) &&
        viewport.height >= 0 &&
        (viewport.dpr === undefined ||
          (typeof viewport.dpr === 'number' && Number.isFinite(viewport.dpr) && viewport.dpr > 0))
      ) {
        return {
          status: viewport.status,
          width: viewport.width,
          height: viewport.height,
          ...(typeof viewport.dpr === 'number' ? { dpr: viewport.dpr } : {}),
          ...(optionalString(viewport.reason) ? { reason: optionalString(viewport.reason) } : {}),
        };
      }
      return {
        status: 'limited',
        width: 0,
        height: 0,
        reason: 'Viewport control returned no valid capability payload',
      };
    } catch (error) {
      return {
        status: 'limited',
        width: 0,
        height: 0,
        reason: errorMessage(error),
      };
    }
  }

  private numberArray(value: unknown, field: string): number[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new Error(`${field} must be an array of positive integers`);
    return value.map((item) => requiredNumber(item, `${field} entry`));
  }

  private removePage(task: BrowserTask, tabId: number): void {
    task.pages = task.pages.filter((page) => page.tabId !== tabId);
    if (task.currentTabId === tabId) task.currentTabId = lastActiveTabId(task);
  }

  private async withTaskLock<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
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
}
