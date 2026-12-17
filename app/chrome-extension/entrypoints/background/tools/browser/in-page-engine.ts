import { formatErrorForAgent } from 'chrome-mcp-shared';
/**
 * Dispatcher for in-page entrypoints registered by entrypoints/inpage-engine.ts.
 *
 * chrome.scripting.executeScript({ func }) serializes only the function body,
 * so in-page entrypoints that reference module-scope helpers crash with
 * ReferenceError in the page's isolated world. Instead, we inject the bundled
 * inpage-engine script (registers every entrypoint on globalThis.__MCP_INPAGE__)
 * and invoke the requested entrypoint by name with self-contained dispatchers.
 *
 * Chrome (verified on 150) does NOT await a Promise returned by an injected
 * async func: the InjectionResult.result silently becomes undefined. So every
 * dispatcher below is synchronous, and async entrypoints run via a
 * start -> poll -> retrieve protocol backed by a per-call box on globalThis.
 *
 * If the engine file is missing, the file injection rejects loudly instead of
 * silently returning undefined inside the page.
 */

import {
  ExpectedPageRestrictionError,
  isErrorPageInjectionError,
  isChromiumErrorPageUrl,
  isRestrictedChromeUrl,
  restrictedUrlErrorMessage,
} from '../../../../utils/restricted-url';
import { cdpSessionManager } from '../../../../utils/cdp-session-manager';
import { DialogOpenedError } from '../../../../utils/race-cdp';
import { reserveIndexNamespaces } from './index-namespace';

const INPAGE_NAMESPACE = '__MCP_INPAGE__';
const EXECUTE_TIMEOUT_MS = 4_000;
let callSequence = 0;

/**
 * Cache of tabs where inpage-engine.js has already been injected.
 * In Chrome MV3, repeated file injections of the 100KB bundle on every single sub-action
 * (coordinate resolution, occlusion probe, delivery probe) add 4-6 seconds of latency.
 */
export const injectedTabs = new Set<number>();
export const tabDocumentNamespaces = new Map<number, Set<string>>();
const validatedTabState = new Map<number, { restricted: boolean; url: string }>();
const validatedDocumentIds = new Map<number, Set<string>>();
const inFlightTabLookups = new Map<number, Promise<chrome.tabs.Tab | null>>();

function lookupTabOnce(tabId: number): Promise<chrome.tabs.Tab | null> {
  const existing = inFlightTabLookups.get(tabId);
  if (existing) return existing;
  const pending = chrome.tabs
    .get(tabId)
    .catch(() => null)
    .finally(() => {
      inFlightTabLookups.delete(tabId);
    });
  inFlightTabLookups.set(tabId, pending);
  return pending;
}

if (typeof chrome !== 'undefined' && chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status === 'loading' || changeInfo.url) {
      injectedTabs.delete(tabId);
      tabDocumentNamespaces.delete(tabId);
      validatedTabState.delete(tabId);
      validatedDocumentIds.delete(tabId);
    }
  });
  chrome.tabs.onRemoved?.addListener((tabId) => {
    injectedTabs.delete(tabId);
    tabDocumentNamespaces.delete(tabId);
    validatedTabState.delete(tabId);
    validatedDocumentIds.delete(tabId);
  });
}

/**
 * Detects whether an error represents page navigation, frame removal, or execution context destruction.
 */
/**
 * Detects whether an error represents Chrome's native error page (e.g. chrome-error://chromewebdata/).
 */
export const isShowingErrorPageError = isErrorPageInjectionError;
export function isNavigationOrContextDestroyedError(error: unknown): boolean {
  if (!error) return false;
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    msg.includes('frame was removed') ||
    msg.includes('frame with id') ||
    msg.includes('no document with id') ||
    msg.includes('context was destroyed') ||
    msg.includes('execution context was destroyed') ||
    msg.includes('receiving end does not exist') ||
    msg.includes('could not establish connection') ||
    msg.includes('tab was closed') ||
    msg.includes('no tab with id') ||
    msg.includes('cannot access contents of the page')
  );
}

/**
 * chrome.scripting.executeScript itself can hang forever when the renderer is
 * blocked (e.g. a native dialog is open). Wrap every injection with a timeout
 * so the tool surfaces a structured error instead of deadlocking.
 */
async function raceInjection<T>(p: Promise<T>, what: string, ms = EXECUTE_TIMEOUT_MS): Promise<T> {
  let timer: any;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `executeScript timeout (${what}, ${ms}ms): renderer not acking — a native dialog may be open, call browserpaw dialog first`,
              ),
            ),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function executeInPage<R = any>(
  target: chrome.scripting.InjectionTarget,
  fnName: string,
  args: unknown[],
  timeoutMs = EXECUTE_TIMEOUT_MS,
): Promise<Array<chrome.scripting.InjectionResult<R> & { error?: string }>> {
  const pendingDialog = cdpSessionManager.getPendingDialog(target.tabId);
  if (pendingDialog) {
    throw new DialogOpenedError(pendingDialog, 'before');
  }
  const observing = ['inPageDOMPruner', 'inPageFastSnapshot'].includes(fnName);
  const immediate =
    observing ||
    fnName === 'inPageProbeReadiness' ||
    fnName === 'inPageWaitForMutationStability' ||
    fnName === 'inPageWaitForActionable';
  // Observe documents independently: one stalled child renderer must not discard readable frames.
  if (target.allFrames && observing) {
    let frames: chrome.webNavigation.GetAllFrameResultDetails[] | null = null;
    try {
      const allFrames = await chrome.webNavigation.getAllFrames({ tabId: target.tabId });
      frames =
        allFrames?.filter(
          (frame) => !frame.documentLifecycle || frame.documentLifecycle === 'active',
        ) ?? null;
    } catch {
      // Preserve the readable main document; coverage remains unverified without inventory.
    }
    if (!frames?.length) frames = [{ frameId: 0 } as chrome.webNavigation.GetAllFrameResultDetails];
    if (!frames.some((frame) => frame.frameId === 0)) {
      frames.unshift({ frameId: 0 } as chrome.webNavigation.GetAllFrameResultDetails);
    }
    const observed = await Promise.all(
      frames.map(async (frame) => {
        try {
          const results = await executeInPage<R>(
            frame.documentId
              ? { tabId: target.tabId, documentIds: [frame.documentId] }
              : { tabId: target.tabId, frameIds: [frame.frameId] },
            fnName,
            args,
            timeoutMs,
          );
          return results.map((result) =>
            (result.result as any)?.isErrorPage
              ? { ...result, frameId: frame.frameId, documentId: frame.documentId }
              : result,
          );
        } catch (error) {
          return [
            {
              frameId: frame.frameId,
              documentId: frame.documentId,
              error: formatErrorForAgent(error, { maxFrames: 0 }),
            },
          ];
        }
      }),
    );
    return observed.flat();
  }
  // Reject browser internal / web store pages up front so read_dom,
  // interact_index, batch_actions, etc. return a friendly error instead of the
  // raw "Cannot access a chrome:// URL" exception.
  if (typeof target.tabId === 'number') {
    const tabId = target.tabId;
    const cachedTab = validatedTabState.get(tabId);
    const cachedDocuments = validatedDocumentIds.get(tabId);
    const documentsAlreadyValidated = Boolean(
      target.documentIds?.length &&
      cachedDocuments &&
      target.documentIds.every((documentId) => cachedDocuments.has(documentId)),
    );
    if (!cachedTab && !documentsAlreadyValidated) {
      const tab = await lookupTabOnce(tabId);
      // A failed lookup means we do not actually know whether the tab is
      // restricted; do not cache a bogus "not restricted" verdict.
      if (tab) {
        const restricted = isRestrictedChromeUrl(tab.url) && !isChromiumErrorPageUrl(tab.url);
        validatedTabState.set(tabId, { restricted, url: tab.url || '' });
        if (restricted) {
          throw new ExpectedPageRestrictionError(restrictedUrlErrorMessage(tab.url));
        }
      }
    } else if (cachedTab?.restricted) {
      throw new ExpectedPageRestrictionError(restrictedUrlErrorMessage(cachedTab.url));
    }
  }

  const knownDocsForTab =
    typeof target.tabId === 'number' ? tabDocumentNamespaces.get(target.tabId) : undefined;
  const documentIdsAlreadyInjected = Boolean(
    target.documentIds?.length &&
    knownDocsForTab &&
    target.documentIds.every((documentId) => knownDocsForTab.has(documentId)),
  );
  const isAlreadyInjected =
    typeof target.tabId === 'number' &&
    !target.allFrames &&
    (documentIdsAlreadyInjected ||
      ((!target.frameIds || target.frameIds.every((id) => id === 0)) &&
        !(observing && target.frameIds) &&
        !target.documentIds &&
        injectedTabs.has(target.tabId)));

  const ensureEngineInjected = async (): Promise<Array<
    chrome.scripting.InjectionResult<R> & { error?: string }
  > | null> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const frames = await raceInjection(
          chrome.scripting.executeScript({
            target,
            files: ['inpage-engine.js'],
            injectImmediately: immediate,
          }),
          'injection',
        );
        if (!frames.length || frames.some((frame) => !frame.documentId)) {
          throw new Error('Cannot identify document for DOM index namespace');
        }
        let knownDocs = tabDocumentNamespaces.get(target.tabId);
        if (!knownDocs) {
          knownDocs = new Set<string>();
          tabDocumentNamespaces.set(target.tabId, knownDocs);
        }

        const uninitializedFrames = frames.filter((frame) => !knownDocs!.has(frame.documentId!));
        if (uninitializedFrames.length > 0) {
          const bases = await reserveIndexNamespaces(uninitializedFrames.length);
          const initialized = await Promise.all(
            uninitializedFrames.map((frame, i) =>
              raceInjection(
                chrome.scripting.executeScript({
                  target: { tabId: target.tabId, documentIds: [frame.documentId] },
                  injectImmediately: immediate,
                  func: (base: number) => {
                    const engine = (globalThis as any).__MCP_INPAGE__;
                    return engine?.inPageSetIndexNamespace(base) === true;
                  },
                  args: [bases[i]],
                }),
                'index namespace',
              ),
            ),
          );
          if (
            initialized.some((results) => !results.length || results.some((r) => r.result !== true))
          ) {
            throw new Error('Cannot initialize document DOM index namespace');
          }
          for (const frame of uninitializedFrames) {
            knownDocs.add(frame.documentId!);
          }
        }

        let validatedDocs = validatedDocumentIds.get(target.tabId);
        if (!validatedDocs) {
          validatedDocs = new Set<string>();
          validatedDocumentIds.set(target.tabId, validatedDocs);
        }
        for (const frame of frames) {
          if (frame.documentId) validatedDocs.add(frame.documentId);
        }

        if (frames.some((frame) => frame.frameId === 0)) {
          injectedTabs.add(target.tabId);
        }
        return null;
      } catch (err) {
        // Injection failed: drop any cached validation for this tab so the next
        // attempt re-validates instead of trusting stale state.
        if (typeof target.tabId === 'number') {
          validatedTabState.delete(target.tabId);
          validatedDocumentIds.delete(target.tabId);
        }
        if (typeof target.tabId === 'number' && isNavigationOrContextDestroyedError(err)) {
          injectedTabs.delete(target.tabId);
          tabDocumentNamespaces.delete(target.tabId);
          validatedTabState.delete(target.tabId);
          validatedDocumentIds.delete(target.tabId);
        }
        if (isShowingErrorPageError(err)) {
          return [
            {
              documentId: '',
              frameId: 0,
              result: {
                error: err instanceof Error ? err.message : String(err),
                isErrorPage: true,
                success: false,
              } as unknown as R,
            },
          ];
        }
        if (
          attempt === 0 &&
          typeof target.tabId === 'number' &&
          isNavigationOrContextDestroyedError(err)
        ) {
          continue;
        }
        throw err;
      }
    }
    return null;
  };

  if (!isAlreadyInjected) {
    const earlyErrorPage = await ensureEngineInjected();
    if (earlyErrorPage) return earlyErrorPage;
  }

  let effectiveTarget: chrome.scripting.InjectionTarget = target;
  let slot = `__MCP_CALL_${++callSequence}`;

  // 1) Evaluate entrypoint: Try Single-Turn Evaluation first.
  // If the entrypoint function is synchronous or settled immediately, return its result in Turn 1.
  // If it returns a Promise, stash it in globalThis[slot] for the poll/retrieve fallback.
  type StartResultPayload = {
    engineType: string;
    fnType: string;
    singleTurn?: boolean;
    status?: 'success' | 'error' | 'unavailable';
    value?: unknown;
    error?: string;
    promiseType?: string;
  };
  let startResults: chrome.scripting.InjectionResult<StartResultPayload>[] = [];

  const cleanupSlot = (slotKey: string, tgt?: chrome.scripting.InjectionTarget) => {
    if (typeof target.tabId === 'number') {
      chrome.scripting
        .executeScript({
          target: tgt || effectiveTarget,
          injectImmediately: immediate,
          func: (k: string) => {
            const g = globalThis as any;
            if (g && g[k]) {
              g[k].abandoned = true;
              const cancel = g[k].promise?.[Symbol.for('__mcp_inpage_cancel__')];
              if (typeof cancel === 'function') {
                try {
                  cancel();
                } catch {}
              }
              delete g[k];
            }
          },
          args: [slotKey],
        })
        .catch(() => {});
    }
  };

  const runStartStep = async (
    slotKey: string,
  ): Promise<
    | { ok: true; results: chrome.scripting.InjectionResult<StartResultPayload>[] }
    | { ok: false; errorPage: Array<chrome.scripting.InjectionResult<R> & { error?: string }> }
  > => {
    let abandoned = false;
    const startPromise = chrome.scripting.executeScript({
      target,
      injectImmediately: immediate,
      func: (ns: string, name: string, fnArgs: unknown[], sKey: string) => {
        const g = globalThis as any;
        const engine = g[ns];
        const fn = engine ? engine[name] : undefined;

        if (typeof engine !== 'object' || typeof fn !== 'function') {
          return {
            engineType: typeof engine,
            fnType: typeof fn,
            singleTurn: false,
            status: 'unavailable',
          };
        }

        try {
          const raw = fn.call(engine, ...fnArgs);
          const isAsync = Boolean(raw && typeof raw.then === 'function');

          // Stash box only for async promises; sync frames return inline without touching globalThis.
          if (isAsync) {
            const box: {
              promise?: unknown;
              settled: boolean;
              listening?: boolean;
              abandoned?: boolean;
              value?: unknown;
              error?: string;
            } = {
              promise: raw,
              settled: false,
              listening: true,
              value: undefined,
              error: undefined,
            };
            g[sKey] = box;
            try {
              raw.then(
                (value: unknown) => {
                  if (box.abandoned) return;
                  box.value = value;
                  box.settled = true;
                },
                (err: unknown) => {
                  if (box.abandoned) return;
                  box.error = String(
                    err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : err,
                  );
                  box.settled = true;
                },
              );
            } catch (thenErr) {
              box.error = String(
                thenErr instanceof Error ? `${thenErr.message}\n${thenErr.stack ?? ''}` : thenErr,
              );
              box.settled = true;
            }
          }

          if (!isAsync) {
            return {
              engineType: 'object',
              fnType: 'function',
              singleTurn: true,
              status: 'success',
              value: raw === undefined ? { __mcpInpageReturn: 'undefined' } : raw,
            };
          }

          return {
            engineType: 'object',
            fnType: 'function',
            singleTurn: false,
            promiseType: typeof raw,
          };
        } catch (err) {
          return {
            engineType: 'object',
            fnType: 'function',
            singleTurn: true,
            status: 'error',
            error: String(err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : err),
          };
        }
      },
      args: [INPAGE_NAMESPACE, fnName, args, slotKey],
    });

    startPromise
      .then(() => {
        if (abandoned) {
          cleanupSlot(slotKey, target);
        }
      })
      .catch(() => {});

    try {
      const results = (await raceInjection(
        startPromise,
        'eval-or-start',
      )) as unknown as chrome.scripting.InjectionResult<StartResultPayload>[];
      return { ok: true, results };
    } catch (err) {
      abandoned = true;
      cleanupSlot(slotKey, target);
      if (typeof target.tabId === 'number' && isNavigationOrContextDestroyedError(err)) {
        injectedTabs.delete(target.tabId);
        tabDocumentNamespaces.delete(target.tabId);
        validatedTabState.delete(target.tabId);
        validatedDocumentIds.delete(target.tabId);
      }
      if (isShowingErrorPageError(err)) {
        return {
          ok: false,
          errorPage: [
            {
              documentId: '',
              frameId: 0,
              result: {
                error: err instanceof Error ? err.message : String(err),
                isErrorPage: true,
                success: false,
              } as unknown as R,
            },
          ],
        };
      }
      throw err;
    }
  };

  for (let startAttempt = 0; startAttempt < 2; startAttempt++) {
    const startOutcome = await runStartStep(slot);
    if (!startOutcome.ok) return startOutcome.errorPage;
    startResults = startOutcome.results ?? [];
    if (target.documentIds?.length) {
      const reported = new Set(startResults.map((frame) => frame.documentId));
      if (
        startResults.length !== target.documentIds.length ||
        !target.documentIds.every((documentId) => reported.has(documentId))
      ) {
        if (
          startResults.some(
            (frame) => frame.result?.singleTurn === false && frame.result?.status !== 'unavailable',
          )
        ) {
          cleanupSlot(slot, target);
        }
        throw new Error(`In-page engine ${fnName} unavailable in one or more target documents`);
      }
    }

    const allUnavailable =
      startResults.length > 0 &&
      startResults.every((frame) => frame.result?.status === 'unavailable');
    if (startAttempt !== 0 || !isAlreadyInjected || !allUnavailable) break;

    // Warm cache missed (e.g. isolated world wiped): evict stale entries, inject once, retry.
    if (typeof target.tabId === 'number') {
      injectedTabs.delete(target.tabId);
      const tabDocs = tabDocumentNamespaces.get(target.tabId);
      const tabValidated = validatedDocumentIds.get(target.tabId);
      if (target.documentIds?.length) {
        for (const docId of target.documentIds) {
          tabDocs?.delete(docId);
          tabValidated?.delete(docId);
        }
      } else {
        tabDocumentNamespaces.delete(target.tabId);
        validatedDocumentIds.delete(target.tabId);
      }
    }
    const fallbackErrorPage = await ensureEngineInjected();
    if (fallbackErrorPage) return fallbackErrorPage;
    slot = `__MCP_CALL_${++callSequence}`;
  }

  const validFrames = startResults
    .filter((r) => r?.result?.engineType === 'object' && r?.result?.fnType === 'function')
    .map((r) => r.frameId);

  if (validFrames.length === 0 || validFrames.length !== startResults.length) {
    injectedTabs.delete(target.tabId);
    tabDocumentNamespaces.delete(target.tabId);
    validatedDocumentIds.delete(target.tabId);
    if (
      startResults.some(
        (frame) => frame.result?.singleTurn === false && frame.result?.status !== 'unavailable',
      )
    ) {
      cleanupSlot(slot, target);
    }
    throw new Error(`In-page engine ${fnName} unavailable in one or more frames`);
  }

  // Fast Path: Check if all valid frames resolved in Single-Turn Evaluation
  const allSingleTurn = startResults.every((frame) => frame.result?.singleTurn === true);

  if (allSingleTurn) {
    for (const r of startResults) {
      if (r?.result?.status === 'error') {
        throw new Error(`In-page engine ${fnName} failed: ${r.result.error}`);
      }
      const val = r?.result?.value as any;
      if (val && typeof val === 'object' && val.__mcpInpageReturn === 'undefined') {
        throw new Error(`In-page engine ${fnName} returned undefined`);
      }
    }

    return startResults.map((r) => ({
      documentId: r.documentId,
      frameId: r.frameId,
      result: r.result?.value as R,
    }));
  }

  effectiveTarget =
    target.allFrames && typeof target.tabId === 'number' && validFrames.length > 0
      ? { tabId: target.tabId, frameIds: validFrames }
      : target;

  let retrieved = false;
  let pollTarget: chrome.scripting.InjectionTarget = effectiveTarget;
  try {
    // 2) Poll: collect settled values inline to avoid a separate retrieve round-trip.
    type PollPayload = {
      done: boolean;
      missing?: boolean;
      hasValue?: boolean;
      value?: unknown;
    };
    const frameKey = (r: { documentId?: string; frameId: number }) =>
      r.documentId ? `doc:${r.documentId}` : `frame:${r.frameId}`;
    const collectedByKey = new Map<string, chrome.scripting.InjectionResult<R>>();
    const asyncStartFrames: chrome.scripting.InjectionResult<StartResultPayload>[] = [];
    for (const frame of startResults) {
      if (frame.result?.singleTurn === true) {
        collectedByKey.set(frameKey(frame), {
          documentId: frame.documentId,
          frameId: frame.frameId,
          result: (frame.result.status === 'error'
            ? { __mcpInpageError: frame.result.error }
            : frame.result.value) as R,
        });
      } else {
        asyncStartFrames.push(frame);
      }
    }
    if (typeof target.tabId === 'number' && asyncStartFrames.length < startResults.length) {
      if (
        asyncStartFrames.every((frame) => typeof frame.documentId === 'string' && frame.documentId)
      ) {
        pollTarget = {
          tabId: target.tabId,
          documentIds: asyncStartFrames.map((frame) => frame.documentId!),
        };
      } else {
        pollTarget = {
          tabId: target.tabId,
          frameIds: asyncStartFrames.map((frame) => frame.frameId),
        };
      }
    }
    let allDone = false;
    let allCollectedInPoll = true;
    const deadline = Date.now() + timeoutMs;
    let pollDelayMs = 2;
    while (Date.now() < deadline) {
      const pollResults = (await raceInjection(
        chrome.scripting.executeScript({
          target: pollTarget,
          injectImmediately: immediate,
          func: (slotKey: string) => {
            const g = globalThis as any;
            const box = g[slotKey];
            if (!box) return { done: true, missing: true };
            if (
              !box.settled &&
              typeof box.promise?.[Symbol.for('__mcp_inpage_poll__')] === 'function'
            ) {
              try {
                const polled = box.promise[Symbol.for('__mcp_inpage_poll__')]();
                if (polled !== undefined) {
                  box.value = polled;
                  box.settled = true;
                }
              } catch (err) {
                box.error = String(
                  err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : err,
                );
                box.settled = true;
              }
            }
            if (box.settled) {
              box.abandoned = true;
              delete g[slotKey];
              if (box.error !== undefined) {
                return { done: true, hasValue: true, value: { __mcpInpageError: box.error } };
              }
              return {
                done: true,
                hasValue: true,
                value: box.value === undefined ? { __mcpInpageReturn: 'undefined' } : box.value,
              };
            }
            const promise = box.promise;
            if (promise && typeof promise.then === 'function') {
              if (box.listening) return { done: false };
              box.listening = true;
              promise.then(
                (value: unknown) => {
                  if (box.abandoned) return;
                  box.value = value;
                  box.settled = true;
                },
                (err: unknown) => {
                  if (box.abandoned) return;
                  box.error = String(
                    err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : err,
                  );
                  box.settled = true;
                },
              );
              return { done: false };
            }
            box.abandoned = true;
            delete g[slotKey];
            return {
              done: true,
              hasValue: true,
              value: promise === undefined ? { __mcpInpageReturn: 'undefined' } : promise,
            };
          },
          args: [slot],
        }),
        'poll',
      )) as unknown as chrome.scripting.InjectionResult<PollPayload>[];

      const pendingResults: chrome.scripting.InjectionResult<PollPayload>[] = [];
      for (const r of pollResults ?? []) {
        if (r?.result?.done) {
          if (r.result.hasValue) {
            collectedByKey.set(frameKey(r), {
              documentId: r.documentId,
              frameId: r.frameId,
              result: r.result.value as R,
            });
          } else if (r.result.missing && !collectedByKey.has(frameKey(r))) {
            collectedByKey.set(frameKey(r), {
              documentId: r.documentId,
              frameId: r.frameId,
              result: undefined as R,
            });
          } else {
            allCollectedInPoll = false;
          }
        } else {
          pendingResults.push(r);
        }
      }

      if (pendingResults.length === 0) {
        allDone = true;
        break;
      }
      if (typeof target.tabId === 'number' && collectedByKey.size > 0) {
        if (pendingResults.every((r) => typeof r.documentId === 'string' && r.documentId)) {
          pollTarget = {
            tabId: target.tabId,
            documentIds: pendingResults.map((r) => r.documentId!),
          };
        } else {
          pollTarget = {
            tabId: target.tabId,
            frameIds: pendingResults.map((r) => r.frameId),
          };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
      pollDelayMs = pollDelayMs < 5 ? 5 : pollDelayMs < 10 ? 10 : 20;
    }

    let results: chrome.scripting.InjectionResult<R>[];
    if (allDone && allCollectedInPoll && collectedByKey.size > 0) {
      results = startResults
        .map((frame) => collectedByKey.get(frameKey(frame)))
        .filter((item): item is chrome.scripting.InjectionResult<R> => item !== undefined);
      if (results.length === 0) {
        results = Array.from(collectedByKey.values());
      }
    } else {
      // 3) Fallback retrieve: collect remaining or timed-out values and clean up boxes.
      const remainingResults = (await raceInjection(
        chrome.scripting.executeScript({
          target: pollTarget,
          injectImmediately: immediate,
          func: (slotKey: string, timeoutMs: number) => {
            const g = globalThis as any;
            const box = g[slotKey];
            if (box) {
              box.abandoned = true;
              delete g[slotKey];
            }
            // A frame can navigate away between start and retrieve - drop it
            // silently; real engine-missing cases already fail at the start step.
            if (!box) return undefined;
            if (!box.settled)
              return { __mcpInpageError: `timeout: entrypoint did not settle in ${timeoutMs}ms` };
            if (box.error !== undefined) return { __mcpInpageError: box.error };
            return box.value === undefined ? { __mcpInpageReturn: 'undefined' } : box.value;
          },
          args: [slot, timeoutMs],
        }),
        'retrieve',
      )) as unknown as chrome.scripting.InjectionResult<R>[];
      if (collectedByKey.size === 0) {
        results = remainingResults;
      } else {
        for (const r of remainingResults ?? []) {
          collectedByKey.set(frameKey(r), r);
        }
        results = startResults
          .map((frame) => collectedByKey.get(frameKey(frame)))
          .filter((item): item is chrome.scripting.InjectionResult<R> => item !== undefined);
      }
    }
    retrieved = true;

    for (const r of results ?? []) {
      const marker = r?.result as
        { __mcpInpageError?: string; __mcpInpageReturn?: string } | null | undefined;
      if (marker?.__mcpInpageError) {
        throw new Error(`In-page engine ${fnName} failed: ${marker.__mcpInpageError}`);
      }
      if (marker?.__mcpInpageReturn === 'undefined') {
        throw new Error(`In-page engine ${fnName} returned undefined`);
      }
    }
    return results;
  } catch (err) {
    if (typeof target.tabId === 'number' && isNavigationOrContextDestroyedError(err)) {
      injectedTabs.delete(target.tabId);
      tabDocumentNamespaces.delete(target.tabId);
      validatedTabState.delete(target.tabId);
      validatedDocumentIds.delete(target.tabId);
    }
    if (isShowingErrorPageError(err)) {
      return [
        {
          documentId: '',
          frameId: 0,
          result: {
            error: err instanceof Error ? err.message : String(err),
            isErrorPage: true,
            success: false,
          } as unknown as R,
        },
      ];
    }
    throw err;
  } finally {
    if (!retrieved) {
      cleanupSlot(slot, pollTarget);
    }
  }
}
