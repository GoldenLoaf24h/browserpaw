import { TaskDomainPolicyError, type CallToolResult } from 'chrome-mcp-shared';
import { withCommandTabReservation } from './command-tab-reservation';
import {
  blockedMutationResult,
  errorMessage,
  isCallToolResult,
  isRecord,
  requestNotSent,
  tryParseCallResult,
  unknownActionResult,
} from './browser-task-results';
import type {
  BrowserTask,
  BrowserTaskManagerOptions,
  BrowserTaskResult,
  RecipeRecordingStep,
  RecipeRecordingWarning,
} from './browser-task-types';
import { BrowserTaskRecovery } from './browser-task-recovery';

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

/**
 * Coordinator facade. All public task behavior is preserved here while policy,
 * lease, and recovery mechanics live in the acyclic browser-task-* layers.
 */
export class BrowserTaskManager extends BrowserTaskRecovery {
  constructor(options: BrowserTaskManagerOptions) {
    super(options);
  }

  getLearningTaskPage(taskId: string, owner: string) {
    return super.getLearningTaskPage(taskId, owner);
  }

  async updateRecipeRecording(
    taskId: string,
    sessionId: string,
    action: 'start' | 'read' | 'clear' | RecipeRecordingStep | RecipeRecordingWarning,
  ): Promise<(NonNullable<BrowserTask['recipeRecording']> & { limitExceeded?: true }) | undefined> {
    return super.updateRecipeRecording(taskId, sessionId, action);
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
    const action = optionalAction(args.action);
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
          return await this.list(sessionId);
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
}

function optionalAction(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}
