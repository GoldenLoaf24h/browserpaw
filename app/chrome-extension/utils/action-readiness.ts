/**
 * Dual-tier page readiness state machine.
 *
 * Tier `interactive` only needs the document to be parseable/interactive with
 * meaningful content, so clicks and fills return as soon as the page is usable.
 * Tier `stable` additionally waits for DOM mutations to go quiet. Both tiers use
 * `Date.now()` + `setTimeout` (never rAF) so Chrome background tabs never block.
 *
 * Dialogs always short-circuit with a `DialogOpenedError`; restricted pages and
 * non-fatal injection failures fail open so a tool call never hangs.
 */
import { cdpSessionManager } from './cdp-session-manager';
import { DialogOpenedError } from './race-cdp';
import { isExpectedPageRestrictionError } from './restricted-url';

export type ReadinessTier = 'interactive' | 'stable';

export interface ReadinessProbeResult {
  readyState: string;
  url?: string;
  visibilityState?: string;
  hasBody?: boolean;
  bodyChildCount?: number;
  bodyTextLength?: number;
  interactiveCount?: number;
  hasMeaningfulContent?: boolean;
}

export interface WaitForReadinessOptions {
  tier?: ReadinessTier;
  timeoutMs?: number;
  quietMs?: number;
  isBackground?: boolean;
  pollIntervalMs?: number;
  skipNetworkCheck?: boolean;
}

export interface ReadinessOutcome {
  ready: boolean;
  tier: ReadinessTier;
  durationMs: number;
  readyState?: string;
  mutations?: number;
  timedOut: boolean;
  skipped?: boolean;
  reason?: string;
}

/** Background tabs cap the stable phase so they never wait on a throttled tab. */
export const BACKGROUND_STABLE_MAX_MS = 600;
/** Hard ceiling for any single readiness wait, regardless of caller input. */
export const READINESS_ABSOLUTE_MAX_MS = 3000;

interface InPageEngineModule {
  executeInPage: <R = any>(
    target: chrome.scripting.InjectionTarget,
    fnName: string,
    args: unknown[],
    timeoutMs?: number,
  ) => Promise<Array<chrome.scripting.InjectionResult<R> & { error?: string }>>;
  isNavigationOrContextDestroyedError: (error: unknown) => boolean;
}

let engineCache: InPageEngineModule | null = null;
async function getEngine(): Promise<InPageEngineModule> {
  if (!engineCache) {
    engineCache =
      (await import('@/entrypoints/background/tools/browser/in-page-engine')) as unknown as InPageEngineModule;
  }
  return engineCache;
}

let networkQuiescenceCache:
  | ((
      tabId: number,
      maxWaitMs?: number,
      pollIntervalMs?: number,
      quietSlidingWindowMs?: number,
      initialGraceMs?: number,
    ) => Promise<boolean>)
  | null = null;
async function waitForNetworkQuiescence(
  tabId: number,
  maxWaitMs: number,
  quietSlidingWindowMs: number,
): Promise<boolean> {
  if (!networkQuiescenceCache) {
    const mod = await import('./action-watchdog');
    networkQuiescenceCache = mod.waitForNetworkQuiescence;
  }
  return networkQuiescenceCache(tabId, maxWaitMs, 25, quietSlidingWindowMs, 0);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/**
 * Determine whether a tab is backgrounded. A tab is considered background when
 * it is inactive or its window is not focused. Mirrors `interact-mouse.ts`
 * (`tab.active` + window focus) and defaults to `false` when state is unknown.
 */
export async function isTabBackground(tabId: number): Promise<boolean> {
  try {
    const tab = await chrome.tabs?.get?.(tabId);
    if (!tab) return false;
    if (typeof tab.active === 'boolean' && !tab.active) return true;
    const windowId = tab.windowId;
    if (typeof windowId === 'number' && typeof chrome.windows?.get === 'function') {
      try {
        const win = await chrome.windows.get(windowId);
        if (win && typeof win.focused === 'boolean') return !win.focused;
      } catch {
        // Window lookup unavailable: fall back to the tab-active verdict.
      }
    }
    return false;
  } catch {
    return false;
  }
}

function throwIfDialogPending(tabId: number): void {
  const dialog = cdpSessionManager.getPendingDialog(tabId);
  if (dialog) {
    throw new DialogOpenedError(dialog, 'after');
  }
}

/**
 * Wait for a tab to reach the requested readiness tier, bounded by
 * `READINESS_ABSOLUTE_MAX_MS`. Throws `DialogOpenedError` the moment a native
 * dialog is pending (immediately and on every poll step).
 */
export async function waitForReadiness(
  tabId: number,
  options?: WaitForReadinessOptions,
): Promise<ReadinessOutcome> {
  const startedAt = Date.now();
  const tier: ReadinessTier = options?.tier ?? 'interactive';
  const requestedTimeout = Math.max(0, options?.timeoutMs ?? READINESS_ABSOLUTE_MAX_MS);
  const timeoutMs = Math.min(requestedTimeout, READINESS_ABSOLUTE_MAX_MS);
  const deadline = startedAt + timeoutMs;
  const pollIntervalMs = Math.max(10, options?.pollIntervalMs ?? 50);

  // Immediate dialog gate before any work.
  throwIfDialogPending(tabId);

  const isBackground = options?.isBackground ?? (await isTabBackground(tabId));
  const engine = await getEngine();

  // ---- Phase 1: interactive -------------------------------------------------
  let readyState: string | undefined;
  let phase1TimedOut = false;

  while (true) {
    throwIfDialogPending(tabId);

    let probe: ReadinessProbeResult | undefined;
    try {
      const results = await engine.executeInPage<ReadinessProbeResult>(
        { tabId, frameIds: [0] },
        'inPageProbeReadiness',
        [],
      );
      probe = results?.[0]?.result ?? undefined;
    } catch (err) {
      if (err instanceof DialogOpenedError) throw err;
      if (isExpectedPageRestrictionError(err)) {
        return {
          ready: true,
          tier,
          durationMs: Date.now() - startedAt,
          skipped: true,
          timedOut: false,
          reason: 'restricted-page',
        };
      }
      if (engine.isNavigationOrContextDestroyedError(err)) {
        if (Date.now() >= deadline) {
          phase1TimedOut = true;
          break;
        }
        await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
        continue;
      }
      // Non-fatal injection error: fail open instead of blocking the caller.
      return {
        ready: true,
        tier,
        durationMs: Date.now() - startedAt,
        skipped: true,
        timedOut: false,
        reason: 'probe-unavailable',
      };
    }

    if (!probe || typeof probe.readyState !== 'string') {
      // The probe did not report a document shape; fail open rather than spin.
      return {
        ready: true,
        tier,
        durationMs: Date.now() - startedAt,
        skipped: true,
        timedOut: false,
        reason: 'probe-unavailable',
      };
    }

    readyState = probe.readyState;
    const satisfied =
      (probe.readyState === 'interactive' || probe.readyState === 'complete') &&
      (Boolean(probe.hasMeaningfulContent) || probe.readyState === 'complete');
    if (satisfied) break;

    if (Date.now() >= deadline) {
      phase1TimedOut = true;
      break;
    }
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
  }

  if (tier === 'interactive') {
    return {
      ready: !phase1TimedOut,
      tier,
      durationMs: Date.now() - startedAt,
      readyState,
      timedOut: phase1TimedOut,
      ...(phase1TimedOut ? { reason: 'interactive-timeout' } : {}),
    };
  }

  // ---- Phase 2: stable ------------------------------------------------------
  const remaining = Math.max(0, deadline - Date.now());
  const stableBudget = isBackground ? Math.min(remaining, BACKGROUND_STABLE_MAX_MS) : remaining;
  if (stableBudget <= 20) {
    return {
      ready: !phase1TimedOut,
      tier,
      durationMs: Date.now() - startedAt,
      readyState,
      timedOut: phase1TimedOut,
      ...(phase1TimedOut ? { reason: 'stable-budget-exhausted' } : {}),
    };
  }
  const stableDeadline = Date.now() + stableBudget;

  // Optional bounded network wait, only when CDP is already attached. Never
  // force-attach here: a passive readiness check must not own a CDP session.
  if (!options?.skipNetworkCheck) {
    try {
      if (cdpSessionManager.isAttached(tabId) && cdpSessionManager.hasInFlightRequests(tabId)) {
        const netBudget = Math.min(stableBudget, isBackground ? 300 : 1000);
        await waitForNetworkQuiescence(tabId, netBudget, isBackground ? 150 : 250).catch(
          () => false,
        );
      }
    } catch {
      // Non-fatal: proceed to mutation stability.
    }
  }

  throwIfDialogPending(tabId);

  const remainingStableBudget = Math.max(0, Math.min(stableBudget, stableDeadline - Date.now()));
  if (remainingStableBudget <= 20) {
    return {
      ready: !phase1TimedOut,
      tier,
      durationMs: Date.now() - startedAt,
      readyState,
      timedOut: phase1TimedOut,
      ...(phase1TimedOut ? { reason: 'stable-budget-exhausted' } : {}),
    };
  }

  const quietMs = isBackground ? Math.min(options?.quietMs ?? 100, 100) : (options?.quietMs ?? 150);

  try {
    const results = await engine.executeInPage<{
      settled: boolean;
      mutations: number;
      durationMs: number;
      timedOut: boolean;
    }>(
      { tabId, frameIds: [0] },
      'inPageWaitForMutationStability',
      [{ quietMs, maxWaitMs: remainingStableBudget }],
      remainingStableBudget + 300,
    );
    throwIfDialogPending(tabId);
    const res = results?.[0]?.result;
    if (!res || typeof res.settled !== 'boolean') {
      return {
        ready: true,
        tier,
        durationMs: Date.now() - startedAt,
        readyState,
        skipped: true,
        timedOut: false,
        reason: 'mutation-probe-unavailable',
      };
    }
    return {
      ready: res.settled,
      tier,
      durationMs: Date.now() - startedAt,
      readyState,
      mutations: res.mutations,
      timedOut: Boolean(res.timedOut),
    };
  } catch (err) {
    if (err instanceof DialogOpenedError) throw err;
    if (isExpectedPageRestrictionError(err)) {
      return {
        ready: true,
        tier,
        durationMs: Date.now() - startedAt,
        readyState,
        skipped: true,
        timedOut: false,
        reason: 'restricted-page',
      };
    }
    // Fail open on non-fatal injection errors (navigation, detach, etc.).
    return {
      ready: true,
      tier,
      durationMs: Date.now() - startedAt,
      readyState,
      skipped: true,
      timedOut: false,
      reason: 'mutation-probe-failed',
    };
  }
}
