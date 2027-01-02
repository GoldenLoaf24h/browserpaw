import { assertTaskDomainUrl, TaskDomainPolicyError, type CallToolResult } from 'chrome-mcp-shared';
import * as crypto from 'node:crypto';
import { compensateFailedOpenPage as compensateFailedOpenPageOperation } from './browser-task-compensation';
import {
  assertSourceDownloadRequest,
  markDownloadsHandedOff,
  reconcileTaskDownloads,
  verifySourceDownloadResult,
} from './browser-task-downloads';
import {
  assertObservedPage,
  pageInventory,
  pendingIdentityCanBeAdopted,
  taskInventory,
} from './browser-task-inventory';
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
  knownPendingTabId,
  lastActiveTabId,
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
import { MAX_RECORDED_RECIPE_STEPS } from './browser-task-types';
import type {
  BrowserInventory,
  BrowserTask,
  BrowserTaskBudgetDiagnostic,
  BrowserTaskInventory,
  BrowserTaskPendingCreation,
  BrowserTaskResult,
  BrowserTaskViewport,
  EvalNavigationAdoption,
  TaskPage,
} from './browser-task-types';
import {
  assertTaskPageDomain,
  BrowserTaskDomain,
  optionalPositiveInt,
  optionalString,
  requiredNumber,
} from './browser-task-domain';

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

export function leaseConflictMessage(conflict: PageLeaseConflict): string {
  if (conflict.kind === 'other_task')
    return `Tab ${conflict.tabId} is already leased by active task ${conflict.taskId}`;
  const document = conflict.documentId ? ` (document ${conflict.documentId})` : '';
  return conflict.kind === 'same_task_duplicate'
    ? `Tab ${conflict.tabId} is already recorded for task ${conflict.taskId}${document} with a different document identity; refusing to create a duplicate page lease`
    : `Tab ${conflict.tabId} is already recorded for task ${conflict.taskId}${document}; refusing to create a duplicate page lease`;
}

/**
 * Page lease lifecycle and task-scoped browser action execution.
 */
export class BrowserTaskLease extends BrowserTaskDomain {
  protected async callToolLocked(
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
        before = await this.readInventory(
          sessionId,
          signal,
          this.taskInventoryScope(task, { extraTabIds: [target.tabId], includeRelated: false }),
        );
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
        const receiptOpeners = popupReceiptOpeners(result);
        const includeRelated = !observationOnly || receiptOpeners.size > 0;
        const afterScope = this.taskInventoryScope(task, {
          extraTabIds: [target.tabId, ...receiptOpeners.keys()],
          includeRelated,
        });
        let after = await this.readInventory(sessionId, signal, afterScope);
        if (name !== 'chrome_close_tabs') assertTaskPageDomain(task, after, target.tabId);
        if (observingPendingDocument && !pendingIdentityCanBeAdopted(task, target, after)) {
          return blockedMutationResult(
            new Error(
              `Tab ${target.tabId} changed during observation; the pending document could not be verified.`,
            ),
          );
        }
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
            after = await this.readInventory(
              sessionId,
              signal,
              this.taskInventoryScope(task, {
                extraTabIds: [target.tabId, ...receiptOpeners.keys()],
                includeRelated: true,
              }),
            );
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
            const delayedScope = this.taskInventoryScope(task, {
              extraTabIds: [target.tabId, ...receiptOpeners.keys()],
              includeRelated,
            });
            const delayed = await waitForDelayedNavigation(
              (sid, sig) => this.readInventory(sid, sig, delayedScope),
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

  protected async open(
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
        navigationError?: boolean;
        error?: string;
        task: BrowserTaskInventory;
      };
      try {
        const openScope = this.taskInventoryScope(task, {
          extraTabIds: [tabId],
          includeRelated: false,
        });
        const readOpenInventory = (sid?: string, sig?: AbortSignal) =>
          this.readInventory(sid, sig, openScope);
        let inventory = await readOpenInventory(sessionId, signal);
        let observed = inventory.tabs.find((tab) => tab.tabId === tabId);
        if (isInitialOpenNavigationPending(observed) || observed?.navigationError) {
          inventory = await waitForInitialOpenNavigation(
            readOpenInventory,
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
          const pending = isInitialOpenNavigationPending(observed);
          return this.ledgerStore.withLock(async () => {
            const current = this.requireTask(taskId);
            const cancelled = signal?.aborted || current.status === 'cancelled';
            const code = cancelled
              ? 'cancelled'
              : pending
                ? 'navigation_timeout'
                : 'navigation_unverified';
            return {
              ok: false,
              action: 'open',
              status: code,
              code,
              retry: false,
              committed: false,
              dispatched: true,
              pendingCreation,
              ledgerPersisted: true,
              task: taskInventory(current),
              error:
                'Chrome created the tab but did not confirm the document. Inspect task status before opening another page.',
            };
          });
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
            navigationError: observed.navigationError,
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

      if (committed.navigationError) {
        return {
          ok: false,
          action: 'open',
          status: 'navigation_error',
          code: 'navigation_error',
          retry: false,
          dispatched: true,
          error:
            'Chrome reported a failed main-frame navigation. Check connectivity before reopening the page.',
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

  protected async borrow(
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

  protected async handOff(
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
        inventory = await this.readInventory(
          sessionId,
          signal,
          this.taskInventoryScope(task, { extraTabIds: [tabId], includeRelated: true }),
        );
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

  protected async syncOwnedPopups(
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

  protected async releaseOwnedPage(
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
  ): ReturnType<typeof compensateFailedOpenPageOperation> {
    return compensateFailedOpenPageOperation(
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

  protected async requestOwnedViewport(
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

  protected async refreshDownloads(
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
}
