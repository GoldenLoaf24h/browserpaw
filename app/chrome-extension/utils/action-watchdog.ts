import type { PageSettleResult } from 'chrome-mcp-shared';

export interface ConfirmationTrapInfo {
  detected: boolean;
  title?: string;
  buttons?: string[];
}

declare module 'chrome-mcp-shared' {
  interface PageSettleResult {
    trapCheckedInPage?: boolean;
    unknown?: boolean;
    error?: string;
  }
}
import type { executeInPage as ExecuteInPageFn } from '@/entrypoints/background/tools/browser/in-page-engine';
import type { cdpSessionManager as CDPSessionManagerInstance } from '@/utils/cdp-session-manager';

export interface WaitForPageSettleOptions {
  timeoutMs?: number;
  quietPeriodMs?: number;
  adaptiveMs?: number;
  hasActiveRequests?: boolean;
  action?: {
    kind?: string;
    node?: number | string;
    role?: string;
  };
}

/**
 * In-page MutationObserver watchdog that waits for DOM mutations to settle.
 * Features 2-rAF micro-wait + ARIA combobox candidate option listener + MutationObserver.
 * - Standard click/mutation settles in <=50ms (2 rAF frames + debounce).
 * - Combobox autocomplete options settle in <=200ms as soon as options appear.
 */
export function inPageWaitForDOMSettle(
  timeoutMsOrOptions: number | WaitForPageSettleOptions = 1500,
  quietPeriodMs = 150,
  adaptiveMs?: number,
  hasActiveRequests = false,
  action?: { kind?: string; node?: number | string; role?: string },
): Promise<{
  settled: boolean;
  durationMs: number;
  mutationsObserved: number;
  autocompleteSettled?: boolean;
  confirmationTrap?: ConfirmationTrapInfo;
  trapCheckedInPage?: boolean;
  unknown?: boolean;
  error?: string;
}> {
  let timeoutMs = 1500;
  if (typeof timeoutMsOrOptions === 'object' && timeoutMsOrOptions !== null) {
    timeoutMs = timeoutMsOrOptions.timeoutMs ?? 1500;
    quietPeriodMs = timeoutMsOrOptions.quietPeriodMs ?? 150;
    adaptiveMs = timeoutMsOrOptions.adaptiveMs ?? adaptiveMs;
    hasActiveRequests = timeoutMsOrOptions.hasActiveRequests ?? false;
    action = timeoutMsOrOptions.action ?? action;
  } else if (typeof timeoutMsOrOptions === 'number') {
    timeoutMs = timeoutMsOrOptions;
  }

  return new Promise((resolve) => {
    const startTime = performance.now();
    let mutationCount = 0;
    let quietTimer: any = null;
    let timeoutTimer: any = null;
    let observer: MutationObserver | null = null;
    let isDone = false;
    let rAFId: number | null = null;

    const cleanup = () => {
      if (quietTimer) clearTimeout(quietTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (rAFId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rAFId);
      }
      if (observer) {
        try {
          observer.disconnect();
        } catch {}
        observer = null;
      }
    };

    const done = (
      settled: boolean,
      autocompleteSettled = false,
      unknown = false,
      error?: string,
    ) => {
      if (isDone) return;
      isDone = true;
      cleanup();
      const durationMs = Math.round(performance.now() - startTime);

      let confirmationTrap: ConfirmationTrapInfo | undefined;
      let trapCheckedInPage = false;
      try {
        const detectFn = (globalThis as any).__MCP_INPAGE__?.inPageDetectConfirmationTrap;
        if (typeof detectFn === 'function') {
          const trapRes = detectFn();
          trapCheckedInPage = typeof trapRes?.detected === 'boolean';
          if (trapRes?.detected) {
            confirmationTrap = trapRes;
          }
        }
      } catch {
        // Non-fatal
      }

      resolve({
        settled,
        durationMs,
        mutationsObserved: mutationCount,
        autocompleteSettled,
        confirmationTrap,
        trapCheckedInPage,
        ...(unknown ? { unknown: true } : {}),
        ...(error ? { error } : {}),
      });
    };

    // 1. Check for Combobox autocomplete candidate options (browser.py:46-65 pattern)
    let field: Element | null = null;
    if (action?.node !== undefined && action?.node !== null) {
      let numericIndex: number | null = null;
      if (typeof action.node === 'number') {
        if (Number.isSafeInteger(action.node) && action.node > 0) {
          numericIndex = action.node;
        }
      } else if (typeof action.node === 'string') {
        const trimmed = action.node.trim();
        const match = trimmed.match(/^(?:e|ref_)?(\d+)$/i);
        if (match) {
          const num = parseInt(match[1], 10);
          if (Number.isSafeInteger(num) && num > 0) {
            numericIndex = num;
          }
        }
      }

      if (numericIndex !== null) {
        const g = globalThis as any;
        const isolatedMap = g[Symbol.for('__browser_use_isolated_index_map__')];
        const entry = isolatedMap?.get(numericIndex);
        const el = entry && typeof entry.deref === 'function' ? entry.deref() : entry;
        if (el && el instanceof Element && el.isConnected && el.ownerDocument === document) {
          field = el;
        }
      }
    }

    const isCombobox =
      action?.role === 'combobox' ||
      field?.getAttribute('role') === 'combobox' ||
      (field?.tagName?.toUpperCase() === 'INPUT' &&
        field?.getAttribute('aria-autocomplete') !== null) ||
      (field?.tagName?.toUpperCase() === 'INPUT' &&
        (field?.getAttribute('aria-controls') !== null ||
          field?.getAttribute('aria-owns') !== null));

    const isAutocomplete = action?.kind === 'fill' && isCombobox;

    // 2. Hybrid rAF + MutationObserver Micro-Wait
    let frames = 0;
    let quietWindowElapsed = false;
    const maxTimeout = isAutocomplete ? Math.min(timeoutMs, 200) : timeoutMs;
    const initialQuietMs =
      !hasActiveRequests && typeof adaptiveMs === 'number' && adaptiveMs > 0
        ? adaptiveMs
        : quietPeriodMs;

    timeoutTimer = setTimeout(() => {
      done(
        false,
        false,
        true,
        isAutocomplete
          ? 'No option owned by or newly mounted for the active input appeared before the observation window expired'
          : 'Observation window expired before the DOM settled',
      );
    }, maxTimeout);

    // Combobox option discovery loop
    if (isAutocomplete && typeof requestAnimationFrame === 'function') {
      const ownedIds = (
        field?.getAttribute('aria-controls') ||
        field?.getAttribute('aria-owns') ||
        ''
      )
        .split(/\s+/)
        .filter(Boolean);
      const optionIsVisible = (element: Element): boolean => {
        const rect = element.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom > 0 &&
          rect.top < window.innerHeight &&
          (typeof (element as any).checkVisibility !== 'function' ||
            (element as any).checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
        );
      };
      const initialOptions = new Set(
        Array.from(document.querySelectorAll('[role="option"], [role="listbox"] > *')).filter(
          optionIsVisible,
        ),
      );

      const checkCandidateOptions = () => {
        if (isDone) return;
        const roots = ownedIds
          .map((id) => document.getElementById(id))
          .filter(Boolean) as Element[];
        const options = roots.length
          ? roots.flatMap((root) => [
              ...root.querySelectorAll('[role="option"], [role="listbox"] > *'),
            ])
          : Array.from(document.querySelectorAll('[role="option"], [role="listbox"] > *')).filter(
              (option) => !initialOptions.has(option),
            );

        frames++;
        const hasVisibleOption = options.some(optionIsVisible);

        if (frames >= 2 && hasVisibleOption) {
          done(true, true);
        } else {
          rAFId = requestAnimationFrame(checkCandidateOptions);
        }
      };
      rAFId = requestAnimationFrame(checkCandidateOptions);
    } else if (typeof requestAnimationFrame === 'function') {
      // Regular action: wait for 2 rAF frames (≈32ms) to allow layout/render cycle
      const rafLoop = () => {
        if (isDone) return;
        frames++;
        if (frames >= 2) {
          if (mutationCount === 0 || quietWindowElapsed || !observer) {
            done(true);
            return;
          }
        }
        rAFId = requestAnimationFrame(rafLoop);
      };
      rAFId = requestAnimationFrame(rafLoop);
    }

    const settleFromQuietWindow = () => {
      if (isAutocomplete) return;
      quietWindowElapsed = true;
      const hiddenTab = typeof document !== 'undefined' && (document as Document).hidden === true;
      const rafUnavailable = typeof requestAnimationFrame !== 'function';
      const rafStalled = frames === 0 && mutationCount === 0;
      if (frames >= 2 || rafUnavailable || hiddenTab || rafStalled) {
        done(true);
      }
    };

    quietTimer = setTimeout(settleFromQuietWindow, initialQuietMs);

    try {
      observer = new MutationObserver((mutations) => {
        if (isDone) return;
        mutationCount += mutations.length;
        quietWindowElapsed = false;
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(settleFromQuietWindow, quietPeriodMs);
      });

      const root = document.documentElement || document.body;
      if (root) {
        observer.observe(root, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
      } else {
        done(false, false, true, 'No document root was available to observe');
      }
    } catch (observerError) {
      done(
        false,
        false,
        true,
        `MutationObserver could not be installed: ${
          observerError instanceof Error ? observerError.message : String(observerError)
        }`,
      );
    }
  });
}

let cdpSessionManagerCache: typeof CDPSessionManagerInstance | null = null;
async function getCdpSessionManager(): Promise<typeof CDPSessionManagerInstance> {
  if (cdpSessionManagerCache) return cdpSessionManagerCache;
  const mod = await import('@/utils/cdp-session-manager');
  cdpSessionManagerCache = mod.cdpSessionManager;
  return cdpSessionManagerCache;
}

async function getExecuteInPage(): Promise<typeof ExecuteInPageFn> {
  const mod = await import('@/entrypoints/background/tools/browser/in-page-engine');
  return mod.executeInPage;
}

/**
 * Execute DOM settle watchdog in target tab.
 * Monitors DOM mutations and returns once mutations pause for quietPeriodMs or timeout occurs.
 */
export async function waitForPageSettle(
  tabId: number,
  options?: WaitForPageSettleOptions,
): Promise<PageSettleResult> {
  const timeoutMs = Math.max(200, Math.min(options?.timeoutMs ?? 1500, 10000));
  const quietPeriodMs = Math.max(35, Math.min(options?.quietPeriodMs ?? 100, 2000));
  const adaptiveMs = options?.adaptiveMs !== undefined ? options.adaptiveMs : 30;

  // Retrieve in-flight request status via CDP session manager Network tracking.
  // Query immediately: the action has already been dispatched, so an artificial
  // 40ms sleep only delays every settled action.
  let hasActiveNet = options?.hasActiveRequests;
  let cdpSessionManager: typeof CDPSessionManagerInstance | null = null;
  const readInFlight = (): boolean => {
    try {
      return cdpSessionManager?.hasInFlightRequests(tabId) ?? false;
    } catch {
      return false;
    }
  };
  if (hasActiveNet === undefined) {
    try {
      cdpSessionManager = await getCdpSessionManager();
      hasActiveNet = cdpSessionManager.hasInFlightRequests(tabId);
    } catch {
      hasActiveNet = false;
    }
  }

  // If there are active in-flight requests, wait for them to reach quiescence before DOM settle
  if (hasActiveNet) {
    // The request is already in flight, so the initial grace period is redundant.
    await waitForNetworkQuiescence(tabId, Math.min(timeoutMs, 1000), 25, 120, 0);
    hasActiveNet = readInFlight();
  }

  try {
    const executeInPage = await getExecuteInPage();
    const results = await executeInPage<PageSettleResult>({ tabId }, 'inPageWaitForDOMSettle', [
      timeoutMs,
      quietPeriodMs,
      adaptiveMs,
      hasActiveNet,
      options?.action,
    ]);
    const inPageResult = results?.[0]?.result;
    if (!inPageResult) {
      return {
        settled: false,
        unknown: true,
        durationMs: 0,
        mutationsObserved: 0,
        networkSettled: !hasActiveNet,
        error: 'DOM settle observation returned no result',
      };
    }
    const settleRes = inPageResult;
    if (typeof settleRes.settled !== 'boolean') {
      return {
        settled: false,
        unknown: true,
        durationMs: settleRes.durationMs ?? 0,
        mutationsObserved: settleRes.mutationsObserved ?? 0,
        networkSettled: !hasActiveNet,
        error: 'DOM settle observation returned an invalid settled state',
      };
    }
    // A fetch/XHR can start while the in-page DOM observer is running. Re-check
    // once after settling instead of paying a fixed pre-settle sleep.
    if (options?.hasActiveRequests === undefined && !hasActiveNet) {
      try {
        cdpSessionManager ??= await getCdpSessionManager();
        if (cdpSessionManager.hasInFlightRequests(tabId)) {
          await waitForNetworkQuiescence(tabId, Math.min(timeoutMs, 1000), 25, 120, 0);
          hasActiveNet = cdpSessionManager.hasInFlightRequests(tabId);
        }
      } catch {}
    }
    settleRes.networkSettled = !hasActiveNet;

    // Check for secondary confirmation traps (e.g. "Discard draft?", "Discard post?")
    if (!settleRes.trapCheckedInPage) {
      try {
        const trapRes = (
          await executeInPage<ConfirmationTrapInfo>({ tabId }, 'inPageDetectConfirmationTrap', [])
        )?.[0]?.result;
        if (trapRes?.detected) {
          settleRes.confirmationTrap = trapRes;
        }
      } catch {}
    }

    return settleRes;
  } catch (settleError) {
    // A navigation, blocked scripting, or missing frame means stability was
    // never observed. Report that uncertainty instead of claiming success.
    return {
      settled: false,
      unknown: true,
      durationMs: 0,
      mutationsObserved: 0,
      networkSettled: !hasActiveNet,
      error:
        settleError instanceof Error
          ? settleError.message
          : `DOM settle observation failed: ${String(settleError)}`,
    };
  }
}

/**
 * Wait for in-flight network requests to reach quiescence (zero active requests).
 * Incorporates an initial grace delay (allowing async event handlers to dispatch requests)
 * and a sliding quiet window. Bounded by maxWaitMs to prevent indefinite hangs.
 */
export async function waitForNetworkQuiescence(
  tabId: number,
  maxWaitMs = 2000,
  pollIntervalMs = 25,
  quietSlidingWindowMs = 120,
  initialGraceMs = 60,
): Promise<boolean> {
  try {
    const cdpSessionManager = await getCdpSessionManager();
    if (!cdpSessionManager.isAttached(tabId)) {
      return true;
    }
    await cdpSessionManager.enableNetworkDomain(tabId).catch(() => {});

    const graceMs = Math.max(0, Math.min(initialGraceMs, maxWaitMs));
    if (graceMs > 0) {
      await new Promise((r) => setTimeout(r, graceMs));
    }

    // Fast path: if zero in-flight requests exist after initial grace, return immediately
    if (!cdpSessionManager.hasInFlightRequests(tabId)) {
      return true;
    }

    const deadline = Date.now() + Math.max(0, maxWaitMs - graceMs);
    return await new Promise<boolean>((resolve) => {
      let done = false;
      let quietStartedAt = 0;
      let quietTimer: any = null;
      let deadlineTimer: any = null;
      let fallbackTimer: any = null;

      const cleanup = () => {
        if (quietTimer) clearTimeout(quietTimer);
        if (deadlineTimer) clearTimeout(deadlineTimer);
        if (fallbackTimer) clearInterval(fallbackTimer);
        try {
          cdpSessionManager.removeCdpEventObserver?.(observer);
        } catch {}
      };

      const finish = (value: boolean) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(value);
      };

      const evaluate = () => {
        if (done) return;
        const now = Date.now();
        if (now >= deadline) {
          finish(!cdpSessionManager.hasInFlightRequests(tabId));
          return;
        }
        if (cdpSessionManager.hasInFlightRequests(tabId)) {
          quietStartedAt = 0;
          if (quietTimer) {
            clearTimeout(quietTimer);
            quietTimer = null;
          }
          return;
        }
        if (quietStartedAt === 0) quietStartedAt = now;
        const remaining = quietSlidingWindowMs - (now - quietStartedAt);
        if (remaining <= 0) {
          finish(true);
          return;
        }
        if (!quietTimer) {
          quietTimer = setTimeout(() => {
            quietTimer = null;
            evaluate();
          }, remaining);
        }
      };

      // CDP loadingFinished/loadingFailed events wake the waiter immediately.
      // The interval is only a safety net for missed/unsupported events.
      const observer = (observedTabId: number, method: string) => {
        if (observedTabId !== tabId) return;
        if (
          method === 'Network.requestWillBeSent' ||
          method === 'Network.loadingFinished' ||
          method === 'Network.loadingFailed'
        ) {
          evaluate();
        }
      };

      try {
        cdpSessionManager.addCdpEventObserver?.(observer);
      } catch {}
      deadlineTimer = setTimeout(() => evaluate(), Math.max(0, deadline - Date.now()));
      fallbackTimer = setInterval(evaluate, Math.max(100, pollIntervalMs));
      evaluate();
    });
  } catch {
    return true;
  }
}
