import {
  assertTaskDomainUrl,
  MAX_TASK_PAGES,
  normalizeTaskDomains,
  TaskDomainPolicyError,
  type CallToolResult,
} from 'chrome-mcp-shared';
import * as crypto from 'node:crypto';
import { hasTask, isForbiddenTaskId, MAX_ACTIVE_TASKS } from './browser-task-ledger';
import {
  activeOwnedPages,
  lastActiveTabId,
  latestLedgerBrowserInstanceId,
  taskSummary,
} from './browser-task-ownership';
import { pageInventory, taskInventory } from './browser-task-inventory';
import { errorMessage, isRecord, requiredString, tryParseCallResult } from './browser-task-results';
import { MAX_RECORDED_RECIPE_STEPS, MAX_TASK_TIMELINE_EVENTS } from './browser-task-types';
import type {
  BrowserInventory,
  BrowserTask,
  BrowserTaskBudgetDiagnostic,
  BrowserTaskResult,
  RecipeRecordingStep,
  RecipeRecordingWarning,
  TaskActionEvent,
  TaskActionOutcome,
  TaskPage,
} from './browser-task-types';
import { appendEventLog } from './event-log';
import { BrowserTaskRuntime } from './browser-task-helpers';
import { workflowExecutionContext } from './workflow-store';

const DEFAULT_MAX_PAGES = 8;

/**
 * Task-domain policy, lifecycle, budget, and timeline rules.
 */
export class BrowserTaskDomain extends BrowserTaskRuntime {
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
    return {
      tabId: page.tabId,
      documentId: page.documentId,
      url: page.url,
      ...(page.pendingDocumentId
        ? { pendingDocumentId: page.pendingDocumentId, pendingUrl: page.pendingUrl }
        : {}),
    };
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

  protected async start(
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
      const profileScope = this.getProfileScope?.();
      const workflowLink = workflowExecutionContext.getStore();
      const task: BrowserTask = {
        id,
        ...(profileScope ? { profileScope } : {}),
        ...(sessionId
          ? { ownerSessionId: sessionId === 'browserpaw-cli:' ? sessionId + id : sessionId }
          : {}),
        ...(workflowLink
          ? {
              workflowId: workflowLink.workflowId,
              ...(workflowLink.workflowRunId ? { workflowRunId: workflowLink.workflowRunId } : {}),
              ...(workflowLink.workflowStepId
                ? { workflowStepId: workflowLink.workflowStepId }
                : {}),
            }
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

  protected async status(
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

  protected async list(sessionId?: string): Promise<BrowserTaskResult> {
    return this.ledgerStore.withLock(async () => {
      await this.ledgerStore.ensureLoaded();
      const allTasks = Object.values(this.ledgerStore.current.tasks);
      const referenceBrowserInstanceId =
        this.lastKnownBrowserInstanceId ?? latestLedgerBrowserInstanceId(allTasks);
      const tasks = allTasks
        .filter((task) => !task.ownerSessionId || !sessionId || task.ownerSessionId === sessionId)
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
        action: 'list',
        tasks,
        ...(staleTasks.length > 0 ? { staleCount: staleTasks.length } : {}),
        ...(staleActiveTasks.length > 0 ? { staleActiveCount: staleActiveTasks.length } : {}),
        ...(pruneHint ? { pruneHint } : {}),
      };
    });
  }

  protected async takeOver(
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

  protected async cancel(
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

  protected recordTaskAction(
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

  protected budgetDiagnostic(task: BrowserTask): BrowserTaskBudgetDiagnostic | undefined {
    const pageCount = activeOwnedPages(task).length;
    if (pageCount <= task.maxPages) return undefined;
    return {
      exceeded: true,
      budget: task.maxPages,
      pageCount,
      pages: task.pages.map(pageInventory),
    };
  }

  protected resolveTargetPage(task: BrowserTask, args: Record<string, unknown>): TaskPage {
    const explicit = args.tabId;
    if (explicit !== undefined) return this.resolvePage(task, requiredNumber(explicit, 'tabId'));
    if (task.currentTabId !== undefined) return this.resolvePage(task, task.currentTabId);
    throw new Error(`Task ${task.id} has no current page; call open or borrow first`);
  }

  protected resolvePage(task: BrowserTask, tabId: number): TaskPage {
    const page = task.pages.find(
      (candidate) => candidate.tabId === tabId && candidate.state === 'active',
    );
    if (!page) throw new Error(`Tab ${tabId} is not an active page of task ${task.id}`);
    if (page.ownership !== 'owned' && page.ownership !== 'borrowed') {
      throw new Error(`Tab ${tabId} is not owned or borrowed by task ${task.id}`);
    }
    return page;
  }

  protected numberArray(value: unknown, field: string): number[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new Error(`${field} must be an array of positive integers`);
    return value.map((item) => requiredNumber(item, `${field} entry`));
  }

  protected removePage(task: BrowserTask, tabId: number): void {
    task.pages = task.pages.filter((page) => page.tabId !== tabId);
    if (task.currentTabId === tabId) task.currentTabId = lastActiveTabId(task);
  }

  protected cancelledTaskResult(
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

  protected requireActiveTask(task: BrowserTask): void {
    if (task.status === 'cancelled') throw new Error(`Task ${task.id} is cancelled`);
    if (task.status === 'finished') throw new Error(`Task ${task.id} is finished`);
  }

  protected assertRequestActive(signal?: AbortSignal): void {
    if (signal?.aborted)
      throw Object.assign(new Error('Browser request was cancelled before dispatch'), {
        status: 'cancelled',
        requestDispatched: false,
      });
  }
}

export function assertTaskPageDomain(
  task: BrowserTask,
  inventory: BrowserInventory,
  tabId: number,
): void {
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

export function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function requiredNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${field} must be a positive integer`);
  }
  return value;
}

export function optionalPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}
