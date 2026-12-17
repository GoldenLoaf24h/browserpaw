import type { RecordedLocator } from 'chrome-mcp-shared';
import { withActionReceipt, type ActionReceiptHandle } from '@/utils/action-receipt';
import { waitForPageSettle, type WaitForPageSettleOptions } from '@/utils/action-watchdog';
import {
  createMousePressGuard,
  dispatchMousePressRelease,
  type CdpMouseDispatch,
} from '@/utils/race-cdp';
import { sessionTabAffinity } from '@/utils/session-tab-affinity';
import { executeInPage } from './in-page-engine';
import type { PerceptiveSignature } from './dom-indexer/perceptive-signature';

export function runBrowserAction<Result extends object>(
  tabId: number,
  run: (receipt: ActionReceiptHandle) => Promise<Result>,
  alreadySerialized = false,
): Promise<Result> {
  const withReceipt = () => withActionReceipt(tabId, run);
  return alreadySerialized ? withReceipt() : sessionTabAffinity.runSerialized(tabId, withReceipt);
}

export function sampleActionSignature(
  tabId: number,
  options?: { readOnly?: boolean },
): Promise<PerceptiveSignature | null> {
  return executeInPage<PerceptiveSignature>(
    { tabId },
    'inPageDetectPerceptiveSignature',
    options?.readOnly ? [{ readOnly: true }] : [],
  )
    .then((results) => results?.[0]?.result ?? null)
    .catch(() => null);
}

export async function settleBrowserAction(
  tabId: number,
  network: { waitForQuiet: () => Promise<boolean | undefined> | undefined },
  settle?: WaitForPageSettleOptions,
  afterQuiet?: () => Promise<void>,
) {
  const networkSettled = await network.waitForQuiet();
  if (afterQuiet) await afterQuiet();
  return {
    networkSettled,
    settleResult: settle === undefined ? undefined : await waitForPageSettle(tabId, settle),
  };
}

export async function dispatchActionPress(
  dispatch: CdpMouseDispatch,
  press: Record<string, unknown>,
  afterPress?: () => Promise<void>,
  compensateDispatch: CdpMouseDispatch = dispatch,
) {
  if (!afterPress) return dispatchMousePressRelease(dispatch, press, undefined, compensateDispatch);
  const guard = createMousePressGuard(
    dispatch,
    { ...press, type: 'mouseReleased', buttons: 0 },
    compensateDispatch,
  );
  try {
    await guard.press(press);
    await afterPress();
    await guard.release();
  } finally {
    await guard.compensate();
  }
}

export async function readPointerEvidence(
  target: chrome.scripting.InjectionTarget,
  kind: string,
  ref?: string | number,
  point?: { x: number; y: number },
  pointToken?: string,
) {
  const results = await executeInPage(target, 'inPageCheckOcclusion', [
    {
      kind,
      detailed: true,
      ...(ref === undefined ? {} : { node: ref }),
      ...(pointToken ? { pointToken } : {}),
      ...(point ? { point } : {}),
    },
  ]);
  return results.length === 1 && !results[0].error ? results[0] : undefined;
}

export async function captureRecordedLocator(
  tabId: number,
  ref: string | number,
  frameId?: number,
  documentId?: string,
  timeoutMs?: number,
): Promise<RecordedLocator | undefined> {
  if (frameId !== 0 || !documentId) return;
  const results = await executeInPage<RecordedLocator | null>(
    { tabId, documentIds: [documentId] },
    'inPageRecordLocator',
    [ref],
    timeoutMs === undefined ? 400 : Math.min(400, timeoutMs),
  ).catch(() => undefined);
  const result = results?.length === 1 ? results[0] : undefined;
  if (result?.documentId === documentId && result.frameId === 0 && !result.error) {
    return result.result ?? undefined;
  }
}

export function hasTrustedActionClick(hits: unknown): boolean {
  return Array.isArray(hits) && hits.some((hit) => hit?.type === 'click' && hit.isTrusted === true);
}
