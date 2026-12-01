import type { ToolCallContext } from '@/common/tool-handler';
import { waitWithAbort } from '@/utils/action-abort';
import { type NavigationState, type watchActionNavigation } from '@/utils/action-navigation';
import { summarizeChainedSnapshot } from '@/utils/delta-helper';
import { isRestrictedChromeUrl } from '@/utils/restricted-url';
import { SnapshotCacheManager } from '@/utils/snapshot-cache-manager';
import { assertTaskDomainUrl, type PrunedDOMTreeResult } from 'chrome-mcp-shared';
import { executeInPage } from './in-page-engine';
import { sanitizeValue } from '@/utils/output-sanitizer';
import { scrubUrl } from '@/utils/url-sanitizer';
import type { EvaluationEffects } from './javascript-result';

export const EVAL_NAVIGATION_START_GRACE_MS = 150;

export function evaluationNavigation(state?: NavigationState): NavigationState | undefined {
  return state && { ...state, ...(state.url === undefined ? {} : { url: scrubUrl(state.url) }) };
}

export async function readEvaluationFrame(tabId: number, frameId: number) {
  return (await chrome.webNavigation?.getFrame?.({ tabId, frameId }).catch(() => undefined)) ?? undefined;
}

export async function captureEvaluationBaseline(
  tabId: number,
  frameId: number,
  timeoutMs: number,
  context?: ToolCallContext,
) {
  const frame = await readEvaluationFrame(tabId, frameId);
  if (!frame?.documentId || isRestrictedChromeUrl(frame.url)) return undefined;
  const guard = context?.taskExecutionGuard;
  if (guard) {
    const main = frameId === 0 ? frame : await readEvaluationFrame(tabId, 0);
    if (guard.tabId !== tabId || main?.documentId !== guard.documentId) return undefined;
    if (guard.domainPolicy) {
      assertTaskDomainUrl(guard.domainPolicy, main.url);
      assertTaskDomainUrl(guard.domainPolicy, frame.url);
    }
  }
  const read = async (remainingMs: number) => {
    const [captured] = await executeInPage<PrunedDOMTreeResult & { isErrorPage?: boolean }>(
      { tabId, documentIds: [frame.documentId] },
      'inPageDOMPruner',
      [{ highlight: false, maxElements: 100, maxTextLength: 80 }],
      remainingMs,
    );
    if (!captured?.result?.indexedElements || captured.result.isErrorPage) return undefined;
    return {
      elements: captured.result.indexedElements,
      incomplete: Boolean(captured.result.omittedCandidates || captured.result.occlusionBudgetExhausted),
      activeModal: captured.result.activeModal,
    };
  };
  const before = await read(timeoutMs);
  if (!before) return undefined;
  return async (currentUrl: string, remainingMs: number) => {
    if (guard?.domainPolicy) assertTaskDomainUrl(guard.domainPolicy, currentUrl);
    const current = await readEvaluationFrame(tabId, frameId);
    if (current?.documentId !== frame.documentId) return undefined;
    if (frameId !== 0 && guard) {
      const main = await readEvaluationFrame(tabId, 0);
      if (main?.documentId !== guard.documentId) return undefined;
    }
    const after = await read(remainingMs);
    if (!after) return undefined;
    const cache = new SnapshotCacheManager(false);
    cache.setSnapshot(tabId, {
      url: frame.url,
      elementCount: before.elements.length,
      elements: before.elements,
    });
    const delta = cache.diffWithPrevious(tabId, after.elements);
    const summary = summarizeChainedSnapshot(scrubUrl(frame.url), scrubUrl(currentUrl), delta, {
      activeModal: after.activeModal,
      hasActiveModal: Boolean(after.activeModal),
    });
    if (before.incomplete || after.incomplete) {
      summary.truncated = true;
      summary.deltaError = 'Comparison covers the bounded sample of this document only.';
    }
    return sanitizeValue(summary).value as typeof summary;
  };
}

export async function observeEvaluationEffects(
  tabId: number,
  frameId: number,
  previousUrl: string | undefined,
  watcher: ReturnType<typeof watchActionNavigation>,
  remainingMs: () => number,
  waitForStart: boolean,
  signal?: AbortSignal,
  snapshot?: NonNullable<Awaited<ReturnType<typeof captureEvaluationBaseline>>>,
): Promise<EvaluationEffects> {
  let tab: chrome.tabs.Tab | undefined;
  let currentUrl: string | undefined;
  if (frameId === 0) {
    tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (waitForStart && !tab?.pendingUrl && !watcher.state) {
      await watcher.waitForCommit(signal, undefined, Math.min(EVAL_NAVIGATION_START_GRACE_MS, remainingMs()), true);
    }
    if (tab?.pendingUrl || watcher.state?.status === 'pending') {
      await watcher.waitForCommit(signal, tab?.pendingUrl, Math.min(1500, remainingMs()));
    }
    if (watcher.state?.status === 'committed') {
      tab = await chrome.tabs.get(tabId).catch(() => undefined);
    }
    currentUrl = tab?.url;
  } else {
    currentUrl = (await readEvaluationFrame(tabId, frameId))?.url;
  }
  const observed = watcher.state;
  const pendingUrl = tab?.pendingUrl;
  const uncommittedPending = pendingUrl &&
    (observed?.status !== 'committed' || pendingUrl !== observed.url || tab?.url !== observed.url);
  const navigation = frameId === 0
    ? evaluationNavigation(uncommittedPending ? { status: 'pending', url: pendingUrl } : observed)
    : undefined;
  const navigationUnchanged = !navigation && !watcher.state;
  let chainedSnapshot: EvaluationEffects['chainedSnapshot'];
  let observationWarning: string | undefined;
  if (snapshot && currentUrl && navigationUnchanged && remainingMs() > 0) {
    try {
      await waitWithAbort(Math.min(80, remainingMs()), signal, 'while observing JavaScript effects');
      if (!watcher.state && remainingMs() > 0) {
        const sampled = await snapshot(currentUrl, remainingMs());
        const latestUrl = frameId === 0
          ? (await chrome.tabs.get(tabId).catch(() => undefined))?.url
          : (await readEvaluationFrame(tabId, frameId))?.url;
        if (latestUrl === currentUrl && !watcher.state) chainedSnapshot = sampled;
      }
    } catch {}
  }
  if (snapshot && !chainedSnapshot) {
    observationWarning = 'JavaScript effects snapshot unavailable for the original document.';
  }
  return {
    previousUrl: previousUrl === undefined ? undefined : scrubUrl(previousUrl),
    currentUrl: currentUrl === undefined ? undefined : scrubUrl(currentUrl),
    urlChanged: previousUrl !== undefined && currentUrl !== undefined
      ? previousUrl !== currentUrl
      : undefined,
    navigation,
    chainedSnapshot,
    observationWarning,
  };
}
