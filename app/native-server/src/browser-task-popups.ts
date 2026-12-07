import type { CallToolResult } from 'chrome-mcp-shared';
import type { BrowserInventory, BrowserTask, TaskLedger } from './browser-task-types';
import type { CommandTabReserver } from './command-tab-reservation';
import { findPageLeaseConflict } from './browser-task-ownership';
import { isRecord, tryParseCallResult } from './browser-task-results';

export function popupReceiptOpeners(result: CallToolResult): Map<number, number | undefined> {
  const payload = tryParseCallResult(result);
  const receipt = payload && isRecord(payload.receipt) ? payload.receipt : null;
  const popups = receipt && Array.isArray(receipt.popups) ? receipt.popups : [];
  const openers = new Map<number, number | undefined>();
  for (const popup of popups) {
    if (!isRecord(popup) || typeof popup.tabId !== 'number') continue;
    openers.set(popup.tabId, typeof popup.openerTabId === 'number' ? popup.openerTabId : undefined);
  }
  const handover = payload && isRecord(payload.tabHandover) ? payload.tabHandover : null;
  if (
    handover &&
    handover.handover === true &&
    typeof handover.newTabId === 'number' &&
    !openers.has(handover.newTabId)
  ) {
    openers.set(
      handover.newTabId,
      typeof handover.previousTabId === 'number' ? handover.previousTabId : undefined,
    );
  }
  return openers;
}

export function adoptOwnedPopups(
  ledger: TaskLedger,
  task: BrowserTask,
  inventory: BrowserInventory,
  receiptOpeners: Map<number, number | undefined>,
  reserveTab: CommandTabReserver,
): { added: number; busyTabIds: number[] } {
  if (task.browserInstanceId && task.browserInstanceId !== inventory.browserInstanceId) {
    return { added: 0, busyTabIds: [] };
  }

  const busyTabIds = new Set<number>();
  let added = 0;
  let changed = true;
  while (changed) {
    changed = false;
    const ownedIds = new Set(
      task.pages
        .filter((page) => page.ownership === 'owned' && page.state === 'active')
        .map((page) => page.tabId),
    );
    const borrowedIds = new Set(
      task.pages
        .filter((page) => page.ownership === 'borrowed' && page.state === 'active')
        .map((page) => page.tabId),
    );
    for (const observed of inventory.tabs) {
      if (task.pages.some((page) => page.tabId === observed.tabId)) continue;
      if (
        observed.isAgentManaged !== true ||
        !observed.documentId ||
        observed.browserInstanceId !== inventory.browserInstanceId
      ) {
        continue;
      }
      const receiptOpener = receiptOpeners.get(observed.tabId);
      if (
        receiptOpener !== undefined &&
        observed.openerTabId !== undefined &&
        receiptOpener !== observed.openerTabId &&
        (!ownedIds.has(receiptOpener) || borrowedIds.has(observed.openerTabId))
      ) {
        continue;
      }
      const openerTabId = receiptOpener ?? observed.openerTabId;
      if (openerTabId === undefined || !ownedIds.has(openerTabId)) continue;
      const leaseConflict = findPageLeaseConflict(
        ledger,
        task.id,
        observed.tabId,
        inventory.browserInstanceId,
        observed.documentId,
      );
      if (leaseConflict) continue;
      if (!reserveTab(observed.tabId)) {
        busyTabIds.add(observed.tabId);
        continue;
      }

      task.pages.push({
        tabId: observed.tabId,
        ...(typeof observed.incognito === 'boolean' ? { incognito: observed.incognito } : {}),
        ...(observed.windowId !== undefined ? { windowId: observed.windowId } : {}),
        openerTabId,
        url: observed.url,
        documentId: observed.documentId,
        browserInstanceId: inventory.browserInstanceId,
        ownership: 'owned',
        state: 'active',
        openedAt: Date.now(),
        lastVerifiedAt: Date.now(),
      });
      task.browserInstanceId = inventory.browserInstanceId;
      task.updatedAt = Date.now();
      added++;
      changed = true;
    }
  }
  return { added, busyTabIds: [...busyTabIds] };
}
