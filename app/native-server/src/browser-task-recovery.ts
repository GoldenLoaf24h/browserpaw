import {
  assertObservedPage,
  pageInventory,
  pendingIdentityCanBeAdopted,
  taskInventory,
} from './browser-task-inventory';
import {
  activeOwnedPages,
  findPageLeaseConflict,
  isUnknownPending,
  knownPendingTabId,
  lastActiveTabId,
} from './browser-task-ownership';
import { hasTask } from './browser-task-ledger';
import {
  blockedMutationResult,
  errorMessage,
  parseCallResult,
  requiredString,
  tryParseCallResult,
} from './browser-task-results';
import type {
  BrowserInventory,
  BrowserTask,
  BrowserTaskResult,
  BrowserTaskViewport,
  TaskPage,
} from './browser-task-types';
import { assertTaskPageDomain, requiredNumber } from './browser-task-domain';
import { BrowserTaskLease, leaseConflictMessage } from './browser-task-lease';
import { markDownloadsHandedOff } from './browser-task-downloads';
import { recordClosedSite } from './canvas-state';

function rememberFinishedPage(
  storageDir: string,
  task: BrowserTask,
  inventory: BrowserInventory,
  page?: TaskPage,
) {
  if (
    !task.profileScope ||
    !task.finishedAt ||
    task.pages.length ||
    !page ||
    page.incognito ||
    page.pendingUrl ||
    page.pendingDocumentId ||
    page.navigationPending
  )
    return;
  const observed = inventory.tabs.find((tab) => tab.tabId === page.tabId);
  if (
    !observed ||
    observed.incognito ||
    observed.pendingUrl ||
    observed.url !== page.url ||
    !page.documentId ||
    observed.documentId !== page.documentId
  )
    return;
  try {
    assertTaskPageDomain(task, inventory, page.tabId);
    recordClosedSite(storageDir, task.profileScope, task.id, task.finishedAt, page.url);
  } catch {
    return;
  }
}

/**
 * Disconnect/crash recovery, orphan cleanup, stale pruning, and ledger
 * reconciliation.
 */
export class BrowserTaskRecovery extends BrowserTaskLease {
  protected async prune(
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

  protected async resume(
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
      const observeScope = this.taskInventoryScope(task, {
        extraTabIds: [tabId],
        includeRelated: false,
      });
      const before = await this.readInventory(sessionId, signal, observeScope);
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
      verify(await this.readInventory(sessionId, signal, observeScope));
      return { status: 'observed', tabId, documentId: page.documentId, data };
    } catch (error) {
      return { status: 'unavailable', tabId, error: errorMessage(error).slice(0, 500) };
    }
  }

  protected async finish(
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
        const terminalPage =
          ownedToClose.find((page) => page.tabId === current.currentTabId) ?? ownedToClose.at(-1);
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
        rememberFinishedPage(this.ledgerStore.storageDir, current, inventory, terminalPage);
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
}
