/**
 * Unified post-action wait budget.
 *
 * `performActionAndWait` runs an action, then spends ONE bounded budget across
 * a short hook window, an optional network-idle wait, and either a navigation
 * readiness sequence (interactive -> stable) or a routine in-page settle. Every
 * step is bounded by a single total budget and dialogs short-circuit instantly.
 *
 * Listeners (CDP observer + `chrome.tabs.onUpdated`) are ALWAYS torn down in a
 * `finally`, on success and error alike.
 */
import type { PageSettleResult } from 'chrome-mcp-shared';
import { cdpSessionManager } from './cdp-session-manager';
import { DialogOpenedError } from './race-cdp';
import {
  waitForNetworkQuiescence,
  waitForPageSettle,
  type WaitForPageSettleOptions,
} from './action-watchdog';
import {
  BACKGROUND_STABLE_MAX_MS,
  isTabBackground,
  waitForReadiness,
  type ReadinessOutcome,
} from './action-readiness';

/** Upper bound on the "did something happen?" window right after the action. */
export const ACTION_HOOK_WINDOW_MS = 150;
/** Default cap for the network-idle phase. */
export const ACTION_NETWORK_MAX_MS = 1200;
/** Navigation interactive phase cap. */
export const ACTION_NAV_INTERACTIVE_MS = 500;
/** Navigation stable phase cap. */
export const ACTION_NAV_STABLE_MS = 750;
/** Routine in-page DOM settle cap. */
export const ACTION_ROUTINE_SETTLE_MS = 300;
/** Absolute ceiling for the whole action+wait budget (unless network bypass). */
export const ACTION_TOTAL_BUDGET_MAX_MS = 8000;

export interface ActionWaitBudgetOptions {
  waitForNetwork?: boolean;
  networkTimeoutMs?: number;
  maxWaitMs?: number;
  isBackground?: boolean;
  skipSettle?: boolean;
  preActionUrl?: string;
  preActionDocumentId?: string;
  settleOptions?: WaitForPageSettleOptions;
  /** Throw `DialogOpenedError('before')` if a dialog is already pending pre-action. */
  checkDialogBefore?: boolean;
}

export interface ActionWaitBudgetResult<T> {
  result: T;
  settled: boolean;
  navigated: boolean;
  networkObserved: boolean;
  durationMs: number;
  settle?: PageSettleResult;
  readiness?: ReadinessOutcome;
}

type CdpObserver = (
  tabId: number,
  method: string,
  params: any,
  source?: chrome.debugger.Debuggee & { sessionId?: string },
) => void;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

async function readTabUrl(tabId: number): Promise<string | undefined> {
  try {
    if (typeof chrome?.tabs?.get !== 'function') return undefined;
    const tab = await chrome.tabs.get(tabId);
    return tab?.url;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the effective total budget. Hard-capped at ACTION_TOTAL_BUDGET_MAX_MS
 * unless the caller both waits for network AND supplies a larger explicit
 * network timeout (the only sanctioned bypass).
 */
export function resolveActionWaitTotalBudget(options?: ActionWaitBudgetOptions): number {
  const base = ACTION_TOTAL_BUDGET_MAX_MS;
  // A higher explicit network timeout is allowed to raise the ceiling ONLY when
  // the caller actually waits for network; otherwise the hard cap stays <= 8000.
  const ceiling =
    options?.waitForNetwork &&
    typeof options.networkTimeoutMs === 'number' &&
    options.networkTimeoutMs > base
      ? options.networkTimeoutMs
      : base;
  const requested = typeof options?.maxWaitMs === 'number' ? options.maxWaitMs : ceiling;
  return Math.max(0, Math.min(requested, ceiling));
}

function throwIfDialogPending(tabId: number): void {
  const dialog = cdpSessionManager.getPendingDialog(tabId);
  if (dialog) {
    throw new DialogOpenedError(dialog, 'after');
  }
}

/**
 * Run `actionFn` and wait a bounded amount for resulting navigation/network/DOM
 * changes to settle. Never throws for a slow page: the budget always bounds it.
 * Does throw `DialogOpenedError` if a native dialog appears (before, during or
 * after the action) or is thrown by `actionFn`.
 */
export async function performActionAndWait<T>(
  tabId: number,
  actionFn: () => Promise<T>,
  options?: ActionWaitBudgetOptions,
): Promise<ActionWaitBudgetResult<T>> {
  const startedAt = Date.now();
  const totalBudget = resolveActionWaitTotalBudget(options);
  const deadline = startedAt + totalBudget;

  if (options?.checkDialogBefore) {
    const pending = cdpSessionManager.getPendingDialog(tabId);
    if (pending) throw new DialogOpenedError(pending, 'before');
  }

  const isBackground = options?.isBackground ?? (await isTabBackground(tabId));

  // Capture the pre-action URL without failing if the tab is unavailable.
  let initialUrl = options?.preActionUrl;
  if (initialUrl === undefined) {
    initialUrl = await readTabUrl(tabId);
  }

  let navigated = false;
  let networkObserved = false;
  let sawLoadingOrUrlChange = false;
  let observedUrl: string | undefined;

  let cdpObserver: CdpObserver | undefined;
  let tabsUpdatedListener:
    | ((tabId: number, changeInfo: chrome.tabs.TabChangeInfo, tab?: chrome.tabs.Tab) => void)
    | undefined;

  const canObserveCdp = typeof cdpSessionManager.addCdpEventObserver === 'function';
  if (canObserveCdp) {
    cdpObserver = (observedTabId, method, params) => {
      if (observedTabId !== tabId) return;
      if (method === 'Network.requestWillBeSent') {
        networkObserved = true;
      } else if (method === 'Page.frameNavigated') {
        const frame = (params as any)?.frame;
        // Only top-level frame navigations count as a real navigation.
        if (!frame || frame.parentId === undefined) {
          navigated = true;
          if (typeof frame?.url === 'string') observedUrl = frame.url;
        }
      }
    };
    try {
      cdpSessionManager.addCdpEventObserver(cdpObserver);
    } catch {
      cdpObserver = undefined;
    }
  }

  const canObserveTabs =
    typeof chrome !== 'undefined' && typeof chrome?.tabs?.onUpdated?.addListener === 'function';
  if (canObserveTabs) {
    tabsUpdatedListener = (updatedTabId, changeInfo) => {
      if (updatedTabId !== tabId) return;
      if (changeInfo.status === 'loading' || Boolean(changeInfo.url)) {
        sawLoadingOrUrlChange = true;
        if (changeInfo.url) observedUrl = changeInfo.url;
        if (changeInfo.status === 'loading') navigated = true;
      }
    };
    try {
      chrome.tabs.onUpdated.addListener(tabsUpdatedListener);
    } catch {
      tabsUpdatedListener = undefined;
    }
  }

  try {
    // ---- Run the action ----------------------------------------------------
    let result: T;
    try {
      result = await actionFn();
    } catch (err) {
      if (err instanceof DialogOpenedError) throw err;
      throwIfDialogPending(tabId);
      throw err;
    }
    throwIfDialogPending(tabId);

    if (options?.skipSettle) {
      return {
        result,
        settled: true,
        navigated: false,
        networkObserved: false,
        durationMs: Date.now() - startedAt,
      };
    }

    const anythingHappened = () => navigated || networkObserved || sawLoadingOrUrlChange;

    // ---- Hook window -------------------------------------------------------
    const hookWindow = isBackground ? 80 : ACTION_HOOK_WINDOW_MS;
    const hookDeadline = Date.now() + Math.min(hookWindow, Math.max(0, deadline - Date.now()));
    const isFill = options?.settleOptions?.action?.kind === 'fill';
    while (Date.now() < hookDeadline) {
      if (anythingHappened()) break;
      throwIfDialogPending(tabId);
      if (isFill) {
        // Typing stays snappy: take one short slice, then bail if nothing fired.
        await sleep(Math.min(25, Math.max(0, hookDeadline - Date.now())));
        if (!anythingHappened()) break;
      } else {
        await sleep(Math.min(15, Math.max(0, hookDeadline - Date.now())));
      }
    }

    // ---- Network phase -----------------------------------------------------
    const wantsNetwork =
      Boolean(options?.waitForNetwork) ||
      networkObserved ||
      cdpSessionManager.hasInFlightRequests(tabId);
    if (wantsNetwork) {
      const remainingNet = Math.max(0, deadline - Date.now());
      if (remainingNet > 0) {
        const netTimeout = options?.waitForNetwork
          ? Math.min(remainingNet, options?.networkTimeoutMs ?? ACTION_NETWORK_MAX_MS)
          : Math.min(remainingNet, ACTION_NETWORK_MAX_MS);
        await waitForNetworkQuiescence(tabId, netTimeout, 25, isBackground ? 150 : 250, 0).catch(
          () => false,
        );
      }
      throwIfDialogPending(tabId);
    }

    // ---- Navigation / settle phase ----------------------------------------
    const currentUrl = observedUrl ?? (await readTabUrl(tabId));
    const urlChanged = Boolean(initialUrl && currentUrl && initialUrl !== currentUrl);
    const didNavigate = navigated || sawLoadingOrUrlChange || urlChanged;

    let readiness: ReadinessOutcome | undefined;
    let settle: PageSettleResult | undefined;
    let settled = false;

    if (didNavigate) {
      const remainingNav = Math.max(0, deadline - Date.now());
      if (remainingNav > 20) {
        const interactive = await waitForReadiness(tabId, {
          tier: 'interactive',
          timeoutMs: Math.min(remainingNav, ACTION_NAV_INTERACTIVE_MS),
          isBackground,
          skipNetworkCheck: true,
        });
        const remainingStable = Math.max(0, deadline - Date.now());
        if (remainingStable > 20) {
          const stableTimeout = isBackground
            ? Math.min(remainingStable, Math.min(ACTION_NAV_STABLE_MS, BACKGROUND_STABLE_MAX_MS))
            : Math.min(remainingStable, ACTION_NAV_STABLE_MS);
          readiness = await waitForReadiness(tabId, {
            tier: 'stable',
            timeoutMs: stableTimeout,
            isBackground,
            skipNetworkCheck: true,
          });
        } else {
          readiness = interactive;
        }
        settled = Boolean(readiness?.ready);
      } else {
        settled = true;
      }
    } else {
      const remainingRoutine = Math.max(0, deadline - Date.now());
      if (remainingRoutine > 20) {
        const settleAction = options?.settleOptions?.action;
        if (options?.settleOptions && settleAction) {
          // Combobox / confirmation-trap aware settle (may use rAF, so it is
          // only used when explicitly requested with an action descriptor).
          settle = await waitForPageSettle(tabId, {
            ...options.settleOptions,
            timeoutMs: Math.min(
              remainingRoutine,
              options.settleOptions.timeoutMs ?? ACTION_ROUTINE_SETTLE_MS,
            ),
          }).catch(() => undefined);
          settled = Boolean(settle?.settled);
        } else {
          readiness = await waitForReadiness(tabId, {
            tier: 'stable',
            timeoutMs: Math.min(remainingRoutine, ACTION_ROUTINE_SETTLE_MS),
            isBackground,
            skipNetworkCheck: true,
          });
          settled = Boolean(readiness?.ready);
        }
      } else {
        settled = true;
      }
    }

    return {
      result,
      settled,
      navigated: didNavigate,
      networkObserved,
      durationMs: Date.now() - startedAt,
      ...(settle ? { settle } : {}),
      ...(readiness ? { readiness } : {}),
    };
  } finally {
    if (cdpObserver) {
      try {
        cdpSessionManager.removeCdpEventObserver(cdpObserver);
      } catch {}
    }
    if (tabsUpdatedListener) {
      try {
        chrome.tabs.onUpdated.removeListener(tabsUpdatedListener);
      } catch {}
    }
  }
}
