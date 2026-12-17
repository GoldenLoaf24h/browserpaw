import { type ToolCallContext, type ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import {
  assertTaskDomainUrl,
  TaskDomainPolicyError,
  TOOL_NAMES,
  type BatchActionItem,
  type BatchActionResult,
  type CapturedNetworkResult,
  type CaptureNetworkOptions,
  type FillFormField,
  type InteractionOutcome,
  type RecordedLocator,
} from 'chrome-mcp-shared';
import { parseElementIndex } from './dom-indexer/index-state';
import { DIAGNOSTIC_REFRESH_GUIDANCE } from './dom-indexer/inpage-diagnostics';
import { computePerceptiveDelta } from './dom-indexer/perceptive-signature';
import { executeInPage } from './in-page-engine';
import { waitForPageSettle, waitForNetworkQuiescence } from '@/utils/action-watchdog';
import {
  READINESS_ABSOLUTE_MAX_MS,
  isTabBackground,
  waitForReadiness,
} from '@/utils/action-readiness';
import type { PageSettleResult } from 'chrome-mcp-shared';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { computeHumanizedPoints } from '@/utils/mouse-trajectory';
import {
  COMPENSATING_RELEASE_TIMEOUT_MS,
  raceCdp as raceCdpBatch,
  DialogOpenedError,
  createDialogInterruptResponse,
  isCdpOutcomeUncertainError,
} from '@/utils/race-cdp';
import {
  resolveTargetLocation,
  formatLocatorDiagnostics,
  type BrowserLocatorResult,
} from './unified-locator';
import { captureDeltaIfRequested, ensureSnapshotBaseline } from '@/utils/delta-helper';
import { projectFramePoint } from '../../../../utils/frame-coordinates';
import { tabFaviconManager } from './tab-favicon';
import {
  animateAgentCursor,
  animateAgentCursorClick,
  formatAgentCursorAction,
} from './agent-cursor';
import { parseUnifiedCoordinate } from '@/utils/coordinate-parser';
import { screenshotContextManager } from '@/utils/screenshot-context';
import { screenshotOriginViolation } from '@/utils/screenshot-guard';
import {
  ensureScreenshotValidityHydrated,
  validateScreenshotCoordinateBinding,
} from '@/utils/screenshot-validity';
import { startActionNetworkCapture } from '@/utils/action-network-capture';
import { startActionNetworkObservation } from '@/utils/passive-network-observation';
import { sessionTabAffinity, type TabHandoverInfo } from '@/utils/session-tab-affinity';
import { performPhysicalFill } from './fill-core';
import {
  type NativeChoiceExpectation,
  unverifiedNativeChoice,
  verifyNativeChoiceCommitment,
} from './interact-pointer';
import { throwIfAborted, waitWithAbort } from '@/utils/action-abort';
import { watchActionNavigation } from '@/utils/action-navigation';
import { snapshotCacheManager } from '@/utils/snapshot-cache-manager';
import {
  createInteractionErrorResponse,
  makeInteractionOutcome,
} from '@/utils/interaction-outcome';
import { pressBatchKey } from './batch-key-actions';
import { isTabActiveForMotion, recordMousePosition } from './interact-mouse';
import { scrubUrl } from '@/utils/url-sanitizer';
import {
  captureRecordedLocator,
  dispatchActionPress,
  hasTrustedActionClick,
  readPointerEvidence,
  runBrowserAction,
  sampleActionSignature,
  settleBrowserAction,
} from './action-pipeline';
import {
  evaluateBatchAssertion,
  extractBatchValue,
  type LocatorBatchActionItem,
} from './batch-read-actions';

const MUTATING_BATCH_ACTION_TYPES = new Set([
  'click',
  'double_click',
  'right_click',
  'fill',
  'fill_form',
  'press_key',
  'key',
  'scroll',
]);

// Hover is not state-mutating, so it must not participate in replay guards.
// It still dispatches native mouse movement, which requestDispatched must
// account for separately.
const POINTER_MOVE_BATCH_ACTION_TYPES = new Set(['hover']);

interface BatchFillFormField extends FillFormField {
  frameId?: number;
  deadlineAt?: number;
  deadline?: number;
}

interface BatchSubmitResultSummary {
  status?: string;
  message?: string;
}

interface BatchFillFormResult {
  fieldIndex: number;
  success: boolean;
  status?: string;
  committed?: boolean;
  ref?: string | number;
  selector?: string;
  resolutionPath?: string;
  submitResult?: BatchSubmitResultSummary;
  interaction?: InteractionOutcome;
  error?: string;
}

interface BatchStepOutput {
  success?: boolean;
  passed?: boolean;
  status?: string;
  message?: string;
  committed?: boolean;
  requestDispatched?: boolean;
  isTrusted?: boolean;
  x?: number;
  y?: number;
  action?: string;
  tagName?: string;
  text?: string;
  submitResult?: BatchSubmitResultSummary;
  interaction?: InteractionOutcome;
  fields?: BatchFillFormResult[];
  networkSettled?: boolean;
  settle?: PageSettleResult;
  networkResult?: CapturedNetworkResult;
  [key: string]: unknown;
}

interface BatchRuntimeErrorDetails {
  status?: string;
  code?: string;
  committed?: boolean;
  output?: BatchStepOutput;
  locator?: BrowserLocatorResult;
  occludedBy?: string;
  requestDispatched?: boolean;
  scrollGuardViolation?: boolean;
}

interface MutableBatchActionItem {
  index?: number | string;
  pressEnter?: boolean | string;
  submit?: boolean | string;
  clear?: boolean | string;
  coordinates?: { x: number; y: number };
  note?: string;
  actionNote?: string;
  type?: string;
  fields?: BatchFillFormField[];
}

function asBatchRuntimeErrorDetails(err: unknown): BatchRuntimeErrorDetails {
  return err && typeof err === 'object' ? (err as BatchRuntimeErrorDetails) : {};
}

function readBatchDeadline(source: unknown): number | undefined {
  if (!source || typeof source !== 'object') return undefined;
  const deadlineSource = source as { deadlineAt?: unknown; deadline?: unknown };
  const value = deadlineSource.deadlineAt ?? deadlineSource.deadline;
  // Preserve the original pass-through behaviour for malformed (non-numeric)
  // deadline values; callers treat the value exactly as the former `any` path.
  return value as number | undefined;
}

/**
 * Background-only readiness settle for a batch step. Foreground steps keep the
 * existing `waitForPageSettle`; background tabs settle via the rAF-free
 * readiness tier so a throttled tab cannot stall the whole batch.
 */
export async function computeBackgroundStepSettle(
  tabId: number,
  timeoutMs?: number,
): Promise<PageSettleResult | undefined> {
  try {
    const outcome = await waitForReadiness(tabId, {
      tier: 'stable',
      timeoutMs: Math.min(timeoutMs ?? 1500, READINESS_ABSOLUTE_MAX_MS),
      isBackground: true,
      skipNetworkCheck: true,
    });
    return {
      settled: outcome.ready,
      durationMs: outcome.durationMs,
      mutationsObserved: outcome.mutations ?? 0,
      networkCheckSkipped: true,
      ...(outcome.skipped ? { unknown: true } : {}),
    } as PageSettleResult;
  } catch (err) {
    if (err instanceof DialogOpenedError) throw err;
    return undefined;
  }
}

class BatchDocumentChangedError extends Error {}

class BatchPointerTargetError extends Error {
  readonly requestDispatched = false;

  constructor(
    readonly reason: string,
    message: string,
    readonly occludedBy?: string,
  ) {
    super(message);
    this.name = 'BatchPointerTargetError';
  }
}

function assertBatchRefScope(
  tabId: number,
  ref: number | string | undefined,
  location: { resolutionPath: string; scopeHash?: string },
): void {
  if (ref === undefined) return;
  const index = parseElementIndex(ref)?.numericIndex;
  const expected = index
    ? snapshotCacheManager.getSnapshot(tabId)?.fingerprints?.get(index)?.scopeHash
    : undefined;
  if (location.resolutionPath !== 'ref' || (expected && expected !== location.scopeHash)) {
    throw Object.assign(
      new Error(`Observed target [${ref}] changed. ${DIAGNOSTIC_REFRESH_GUIDANCE}`),
      {
        code: 'stale_ref',
        requestDispatched: false,
      },
    );
  }
}

function isMutatingBatchAction(type: unknown): boolean {
  return typeof type === 'string' && MUTATING_BATCH_ACTION_TYPES.has(type);
}

function isPointerMoveBatchAction(type: unknown): boolean {
  return typeof type === 'string' && POINTER_MOVE_BATCH_ACTION_TYPES.has(type);
}

function dispatchedCountForOutput(type: unknown, output: unknown): number {
  const mutating = isMutatingBatchAction(type);
  const pointerMove = isPointerMoveBatchAction(type);
  if (!mutating && !pointerMove) return 0;
  if (!output || typeof output !== 'object') return 0;
  const stepOutput = output as BatchStepOutput;
  const interaction = stepOutput.interaction?.execution;
  if (interaction?.status === 'unknown' || interaction?.status === 'dispatched') {
    return Math.max(1, Number(interaction.dispatchedCount) || 1);
  }
  if (interaction?.status === 'not_dispatched') return 0;
  if (pointerMove) {
    // A completed hover step is not proof of dispatch by itself. Require
    // positive pointer evidence: an explicit dispatch flag or trusted movement.
    if (stepOutput.requestDispatched === true || stepOutput.committed === true) return 1;
    return stepOutput.isTrusted === true ? 1 : 0;
  }
  if (type === 'fill_form' && Array.isArray(stepOutput.fields)) {
    const count = stepOutput.fields.filter(
      (field: BatchFillFormResult) =>
        field?.committed === true ||
        field?.status === 'unknown' ||
        field?.interaction?.execution?.status === 'dispatched' ||
        field?.interaction?.execution?.status === 'unknown',
    ).length;
    if (count > 0) return count;
  }
  if (stepOutput.requestDispatched === true || stepOutput.committed === true) return 1;
  // Successful batch step outputs are often factual objects without a
  // `success` field; a completed mutating step in that shape was dispatched.
  if (stepOutput.success !== false) return 1;
  return 0;
}

declare module 'chrome-mcp-shared' {
  interface BatchActionItem {
    frameId?: number;
    coordinateSpace?: 'viewport' | 'screenshot';
    captureId?: string;
  }
}

export interface BatchActionsParams {
  actions: BatchActionItem[];
  tabId?: number;
  windowId?: number;
  waitForSettle?: boolean;
  settleTimeoutMs?: number;
  /** Wait for network requests to settle after actions or batch */
  waitForNetworkQuiescence?: boolean;
  quiescenceTimeoutMs?: number;
  includeDelta?: boolean;
  sessionId?: string;
  sessionContext?: string;
  coordinateSpace?: 'viewport' | 'screenshot';
  captureId?: string;
  /** Inline capture of network response triggered during batch execution */
  captureNetwork?: CaptureNetworkOptions;
}

export class BatchActionsTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.BATCH_ACTIONS;

  async execute(args: BatchActionsParams, context?: ToolCallContext): Promise<ToolResult> {
    const actions = args?.actions;
    if (!Array.isArray(actions) || actions.length === 0) {
      return createInteractionErrorResponse(
        'actions parameter must be a non-empty array of actions',
        makeInteractionOutcome('not_dispatched', 'not_requested', 'invalid_actions', 0),
        { status: 'blocked', requestDispatched: false },
      );
    }
    const invalidSubmitAction = actions.findIndex(
      (action) => action?.type === 'fill' && action.submit === true && !action.submitTarget,
    );
    if (invalidSubmitAction !== -1) {
      return createInteractionErrorResponse(
        `Action ${invalidSubmitAction} of type 'fill' has submit:true without submitTarget; the entire batch was rejected before dispatch`,
        makeInteractionOutcome('not_dispatched', 'not_requested', 'missing_submit_target', 0),
        {
          status: 'blocked',
          requestDispatched: false,
          failedActionIndex: invalidSubmitAction,
        },
      );
    }
    const conflictingSubmitAction = actions.findIndex(
      (action) => action?.type === 'fill' && action.submit === true && action.pressEnter === true,
    );
    if (conflictingSubmitAction !== -1) {
      return createInteractionErrorResponse(
        `Action ${conflictingSubmitAction} of type 'fill' requests both Enter and an explicit submitTarget; the entire batch was rejected before dispatch`,
        makeInteractionOutcome('not_dispatched', 'not_requested', 'conflicting_submit_actions', 0),
        {
          status: 'blocked',
          requestDispatched: false,
          failedActionIndex: conflictingSubmitAction,
        },
      );
    }

    const signal = context?.signal;
    let mutationAttempted = false;
    let unclassifiedUnknownOutcome = false;
    let completedSteps = 0;
    let stopDocumentWatch: (() => void) | undefined;
    let disposeBatchCapture: (() => void) | undefined;
    let handoverTracker: ReturnType<typeof sessionTabAffinity.startHandoverTracking> | null = null;
    const cancelHandoverTracker = () => {
      handoverTracker?.cancel();
      handoverTracker = null;
    };
    try {
      const tab = await this.resolveAffinityTab({
        tabId: args.tabId,
        windowId: args.windowId,
        sessionId: args.sessionId || args.sessionContext,
      });
      if (!tab.id) {
        return createInteractionErrorResponse(
          `No active tab found for browserpaw batch`,
          makeInteractionOutcome('not_dispatched', 'not_requested', 'no_active_tab', 0),
          { status: 'blocked', requestDispatched: false },
        );
      }
      const tabId = tab.id;
      tabFaviconManager.markTabActive(tabId);

      return await runBrowserAction(tabId, async (receipt) => {
        const executionGuard = context?.taskExecutionGuard;
        const trackDocument =
          executionGuard !== undefined ||
          (actions.length > 1 && typeof chrome.webNavigation?.getFrame === 'function');
        const navigationWatch = trackDocument ? watchActionNavigation(tabId) : undefined;
        stopDocumentWatch = navigationWatch?.stop;
        let expectedDocumentId = executionGuard?.documentId;
        let observedNavigation: ReturnType<typeof watchActionNavigation>['state'];
        const assertBatchDocument = async () => {
          throwIfAborted(signal, 'before a batch action');
          if (!trackDocument) return;
          if (executionGuard && executionGuard.tabId !== tabId) {
            throw new BatchDocumentChangedError('Resolved batch tab differs from the guarded tab');
          }
          const frame = await chrome.webNavigation
            ?.getFrame?.({ tabId, frameId: 0 })
            .catch(() => undefined);
          if (executionGuard?.domainPolicy !== undefined) {
            const current = await chrome.tabs.get(tabId);
            assertTaskDomainUrl(executionGuard.domainPolicy, frame?.url);
            assertTaskDomainUrl(executionGuard.domainPolicy, current?.url);
            if (current?.pendingUrl)
              assertTaskDomainUrl(executionGuard.domainPolicy, current.pendingUrl);
          }
          const observed = navigationWatch?.state;
          if (
            observed?.status === 'pending' ||
            (expectedDocumentId && frame?.documentId && frame.documentId !== expectedDocumentId)
          ) {
            observedNavigation =
              observed?.status === 'pending'
                ? observed
                : { status: 'committed', documentId: frame!.documentId! };
            throw new BatchDocumentChangedError('The main document changed during the batch');
          }
          if (
            !frame?.documentId ||
            (frame.documentLifecycle && frame.documentLifecycle !== 'active')
          ) {
            throw new BatchDocumentChangedError('The current main document could not be verified');
          }
          expectedDocumentId ??= frame.documentId;
        };
        const initialUrl = tab.url || '';
        const actionResults: Array<{
          actionIndex: number;
          success: boolean;
          status?: 'success' | 'failed' | 'unknown';
          retry?: boolean;
          requestDispatched?: boolean;
          error?: string;
          occludedBy?: string;
          output?: BatchStepOutput;
        }> = [];
        const extractedData: Record<string, string> = {};
        const assertions: Array<{
          actionIndex: number;
          passed: boolean;
          condition?: string;
          error?: string;
        }> = [];
        let interruptedReason: string | undefined;
        let unknownOutcome = false;
        let dialogInterrupt: DialogOpenedError | undefined;
        let dispatchedActions = 0;
        let interruptionCode: string | undefined;
        let spaDriftNotice: string | undefined;
        let recordedLocator: RecordedLocator | undefined;
        let recordedClickDelivered = false;

        const [preSignature] = await Promise.all([
          sampleActionSignature(tabId, { readOnly: true }),
          ensureSnapshotBaseline(tabId, args.includeDelta),
        ]);

        const batchNetCapture = startActionNetworkObservation(tabId, args, signal);
        disposeBatchCapture = batchNetCapture.dispose;
        const hasClickAction = actions.some(
          (actionItem) =>
            actionItem && (actionItem.type === 'click' || actionItem.type === 'double_click'),
        );
        handoverTracker = hasClickAction
          ? sessionTabAffinity.startHandoverTracking(tabId, args.sessionId || args.sessionContext, {
              windowId: args.windowId,
            })
          : null;

        actionsLoop: for (let i = 0; i < actions.length; i++) {
          if (signal?.aborted) {
            interruptedReason = 'Batch cancelled before the next step';
            interruptionCode = 'cancelled';
            break;
          }
          const item = actions[i];
          let stepDispatchedCount = 0;
          const mutableItem = item as unknown as MutableBatchActionItem;
          if (item && typeof item === 'object') {
            if (typeof mutableItem.index === 'string' && /^-?\d+$/.test(mutableItem.index.trim())) {
              item.index = parseInt(mutableItem.index.trim(), 10);
            }
            if (typeof mutableItem.pressEnter === 'string') {
              item.pressEnter = mutableItem.pressEnter.trim() === 'true';
            }
            if (typeof mutableItem.submit === 'string') {
              item.submit = mutableItem.submit.trim() === 'true';
            }
            if (typeof mutableItem.clear === 'string') {
              item.clear = mutableItem.clear.trim() === 'true';
            }
          }
          // Runtime URL drift guard: verify URL has not navigated to a different origin
          const currentTab = await chrome.tabs.get(tabId).catch(() => null);
          if (!currentTab) {
            interruptedReason = `Tab was closed during batch execution`;
            batchNetCapture.dispose();
            break;
          }
          if (currentTab.url !== initialUrl) {
            let sameOrigin = false;
            try {
              const initOrigin = new URL(initialUrl).origin;
              const curOrigin = currentTab.url ? new URL(currentTab.url).origin : '';
              if (initOrigin === curOrigin && curOrigin !== '') {
                sameOrigin = true;
              }
            } catch {}

            if (!sameOrigin) {
              interruptedReason = `Page URL changed or tab navigated to different origin during batch execution (from "${scrubUrl(initialUrl)}" to "${scrubUrl(currentTab.url)}")`;
              batchNetCapture.dispose();
              break;
            } else {
              // SPA path/hash navigation within the same origin: do not abort
              spaDriftNotice = `SPA navigation detected within origin (from "${scrubUrl(initialUrl)}" to "${scrubUrl(currentTab.url)}")`;
            }
          }

          const itemNetCapture = startActionNetworkCapture(tabId, item.captureNetwork);
          try {
            // Precise scheduling: optional absolute epoch-ms deadline per action
            if (typeof item.at === 'number' && item.at > Date.now()) {
              await waitWithAbort(
                item.at! - Date.now(),
                signal,
                'while waiting for a batch action',
              );
            }

            await assertBatchDocument();
            if (isMutatingBatchAction(item.type)) mutationAttempted = true;
            let stepOutput: BatchStepOutput | undefined;

            switch (item.type) {
              case 'click':
              case 'double_click':
              case 'right_click':
              case 'hover': {
                const rawCoord =
                  item.coordinate ??
                  mutableItem.coordinates ??
                  (typeof item.x === 'number' && typeof item.y === 'number'
                    ? { x: item.x, y: item.y }
                    : undefined);
                const locatorItem = item as LocatorBatchActionItem;
                const hasNonCoordLocator = Boolean(
                  item.ref !== undefined ||
                  item.index !== undefined ||
                  item.selector ||
                  locatorItem.targetText ||
                  item.text ||
                  locatorItem.role ||
                  locatorItem.label,
                );
                const coordinateOnlyAction = Boolean(rawCoord) && !hasNonCoordLocator;
                const actionCoordinateSpace = item.coordinateSpace ?? args.coordinateSpace;
                const actionCaptureId = item.captureId ?? args.captureId;
                const wantsScreenshotCoord =
                  actionCoordinateSpace === 'screenshot' || Boolean(actionCaptureId);
                if (rawCoord || wantsScreenshotCoord) {
                  await Promise.all([
                    screenshotContextManager.ensureHydrated(),
                    ensureScreenshotValidityHydrated(),
                  ]);
                }
                if ((wantsScreenshotCoord || coordinateOnlyAction) && currentTab.url) {
                  const originErr = screenshotOriginViolation(tabId, currentTab.url, item.type);
                  if (originErr) {
                    throw Object.assign(new Error(originErr), { requestDispatched: false });
                  }
                }

                let loc = await resolveTargetLocation(tabId, {
                  ref: item.ref ?? item.index,
                  selector: item.selector,
                  text: locatorItem.targetText ?? item.text,
                  targetText: locatorItem.targetText,
                  role: locatorItem.role,
                  label: locatorItem.label,
                  exact: locatorItem.exact,
                  frameId: item.frameId,
                  coordinate: rawCoord,
                  coordinateSpace: actionCoordinateSpace,
                  captureId: actionCaptureId,
                  operation: 'click',
                  taskId: context?.taskId,
                  signal,
                  deadlineAt: readBatchDeadline(item) ?? readBatchDeadline(args),
                });

                if (!loc.success) {
                  throw Object.assign(
                    new Error(
                      loc.error ||
                        `Action ${i} of type '${item.type}' target not found. ${DIAGNOSTIC_REFRESH_GUIDANCE}`,
                    ),
                    { locator: loc, requestDispatched: false },
                  );
                }
                assertBatchRefScope(tabId, item.ref ?? item.index, loc);

                if (loc.resolutionPath === 'coordinate' && currentTab.url) {
                  const originErr = screenshotOriginViolation(tabId, currentTab.url, item.type);
                  if (originErr) {
                    throw Object.assign(new Error(originErr), { requestDispatched: false });
                  }
                }

                const targetIndex = loc.resolutionPath === 'coordinate' ? undefined : loc.index;
                if (typeof targetIndex === 'number') {
                  const ready = (
                    await executeInPage(
                      loc.frameId ? { tabId, frameIds: [loc.frameId] } : { tabId },
                      'inPageWaitForActionable',
                      [targetIndex, item.type],
                    )
                  )?.[0]?.result;
                  if (!ready?.success) {
                    throw Object.assign(new Error(ready?.error || 'Target is not actionable'), {
                      requestDispatched: false,
                    });
                  }
                  loc = { ...loc, ...ready };
                }

                let targetX = loc.x;
                let targetY = loc.y;
                const targetFrameId = loc.frameId ?? 0;
                const pointerScope = targetFrameId
                  ? { tabId, frameIds: [targetFrameId] }
                  : { tabId };
                const pointerRef = item.ref ?? targetIndex;
                let pointerDocumentId: string | undefined;
                let pointerFrameId: number | undefined;
                let pointerPointToken: string | undefined;
                let nativeChoice: NativeChoiceExpectation | undefined;
                const coordinatePressAction =
                  coordinateOnlyAction &&
                  (item.type === 'click' ||
                    item.type === 'double_click' ||
                    item.type === 'right_click');
                const verifyPointer = async (point?: { x: number; y: number }) => {
                  const targetLabel =
                    pointerRef !== undefined
                      ? `Target [${pointerRef}]`
                      : `Coordinate (${point?.x ?? '?'}, ${point?.y ?? '?'})`;
                  let match;
                  try {
                    match = await readPointerEvidence(
                      pointerScope,
                      item.type,
                      pointerRef,
                      point,
                      pointerPointToken,
                    );
                  } catch {
                    throw new BatchPointerTargetError(
                      'unverified',
                      `${targetLabel} reachability check failed. ${DIAGNOSTIC_REFRESH_GUIDANCE}`,
                    );
                  }
                  if (pointerDocumentId && match?.documentId !== pointerDocumentId) {
                    throw new BatchDocumentChangedError('The target frame document changed');
                  }
                  const hit = match?.result;
                  if (hit === true && point) {
                    pointerDocumentId ??= match?.documentId;
                    nativeChoice = undefined;
                    return { ...point };
                  }
                  if (
                    !hit ||
                    !Number.isFinite(hit.x) ||
                    !Number.isFinite(hit.y) ||
                    (point && (point.x !== hit.x || point.y !== hit.y))
                  ) {
                    const reason = hit?.reason ?? 'unverified';
                    const occludedBy =
                      typeof hit?.occludedBy === 'string' ? hit.occludedBy : undefined;
                    const detail = occludedBy ? ` by ${occludedBy}` : '';
                    const explanation =
                      typeof hit?.detail === 'string' && hit.detail ? ` (${hit.detail})` : '';
                    throw new BatchPointerTargetError(
                      reason,
                      `${targetLabel} could not be reached (${reason}${detail}${explanation}). ${DIAGNOSTIC_REFRESH_GUIDANCE}`,
                      occludedBy,
                    );
                  }
                  pointerDocumentId ??= match?.documentId;
                  pointerFrameId ??= match?.frameId;
                  nativeChoice = hit.nativeChoice;
                  if (typeof hit.pointToken === 'string') pointerPointToken = hit.pointToken;
                  return { x: hit.x as number, y: hit.y as number };
                };
                let localPoint =
                  pointerRef === undefined
                    ? {
                        x: targetX - (loc.frameOffsetX || 0),
                        y: targetY - (loc.frameOffsetY || 0),
                      }
                    : await verifyPointer();
                if (coordinatePressAction) {
                  localPoint = await verifyPointer(localPoint);
                }
                if (!coordinateOnlyAction && pointerRef === undefined) {
                  throw new Error('Resolved pointer target has no live element reference');
                }
                if (
                  context?.recordLocator &&
                  actions.length === 1 &&
                  item.type === 'click' &&
                  targetFrameId === 0 &&
                  !coordinateOnlyAction &&
                  pointerRef !== undefined
                ) {
                  recordedLocator = await captureRecordedLocator(
                    tabId,
                    pointerRef,
                    pointerFrameId,
                    pointerDocumentId,
                  );
                }
                const recordingTarget =
                  recordedLocator && pointerDocumentId
                    ? { tabId, documentIds: [pointerDocumentId] }
                    : undefined;

                ({ x: targetX, y: targetY } = await projectFramePoint(
                  tabId,
                  targetFrameId,
                  localPoint,
                ));
                const finalizePointer = async () => {
                  await assertBatchDocument();
                  if (pointerRef !== undefined || coordinatePressAction) {
                    localPoint = await verifyPointer(localPoint);
                    if (targetFrameId !== 0) {
                      ({ x: targetX, y: targetY } = await projectFramePoint(
                        tabId,
                        targetFrameId,
                        localPoint,
                      ));
                    } else {
                      targetX = localPoint.x;
                      targetY = localPoint.y;
                    }
                  }
                  throwIfAborted(signal, 'before a batch pointer action');
                };

                const batchActNote = formatAgentCursorAction(item.type, loc);
                await animateAgentCursor(tabId, targetX, targetY, {
                  waitForArrival: true,
                  timeoutMs: 350,
                  actionNote: batchActNote,
                });
                let usedNativeCDP = false;
                let pointerRendererBlocked = false;
                const compensateBatchPointer = (eventParams: Record<string, unknown>) =>
                  raceCdpBatch(
                    tabId,
                    'Input.dispatchMouseEvent',
                    eventParams,
                    COMPENSATING_RELEASE_TIMEOUT_MS,
                  );
                await cdpSessionManager
                  .withSession(tabId, 'batch-actions-mouse', async () => {
                    await assertBatchDocument();
                    // Humanized micro-trajectory (bounded tightly within proximity window).
                    // Background tabs throttle mouseMoved to ~1Hz, so collapse to a
                    // single direct point to avoid multi-second latency.
                    const noteHoverMovement = () => {
                      if (item.type === 'hover') {
                        stepDispatchedCount = Math.max(stepDispatchedCount, 1);
                      }
                    };
                    const tabActive = await isTabActiveForMotion(tabId);
                    if (!tabActive) {
                      if (item.type === 'hover') {
                        await raceCdpBatch(tabId, 'Input.dispatchMouseEvent', {
                          type: 'mouseMoved',
                          x: Math.round(targetX),
                          y: Math.round(targetY),
                        });
                        noteHoverMovement();
                      } else {
                        recordMousePosition(tabId, { x: targetX, y: targetY });
                      }
                    } else {
                      const startX = Math.max(0, targetX - (15 + Math.floor(Math.random() * 15)));
                      const startY = Math.max(0, targetY - (10 + Math.floor(Math.random() * 12)));
                      const points = computeHumanizedPoints(startX, startY, targetX, targetY, 3);
                      for (const pt of points) {
                        await raceCdpBatch(tabId, 'Input.dispatchMouseEvent', {
                          type: 'mouseMoved',
                          x: pt.x,
                          y: pt.y,
                        });
                        noteHoverMovement();
                        await new Promise((r) => setTimeout(r, 10));
                      }
                    }

                    if (item.type === 'click') {
                      await animateAgentCursorClick(tabId, targetX, targetY, batchActNote);
                      if (recordingTarget) {
                        const [probe] =
                          (await executeInPage(recordingTarget, 'inPageArmDeliveryProbe', [
                            ['click'],
                          ]).catch(() => [])) ?? [];
                        if (probe?.result?.armed !== true) recordedLocator = undefined;
                      }
                      await finalizePointer();
                      await dispatchActionPress(
                        (eventParams) =>
                          raceCdpBatch(tabId, 'Input.dispatchMouseEvent', eventParams),
                        {
                          type: 'mousePressed',
                          x: targetX,
                          y: targetY,
                          button: 'left',
                          buttons: 1,
                          clickCount: 1,
                        },
                        async () => {
                          stepDispatchedCount++;
                          await new Promise((resolve) => setTimeout(resolve, 35));
                        },
                        compensateBatchPointer,
                      );
                      usedNativeCDP = true;
                    } else if (item.type === 'double_click') {
                      await animateAgentCursorClick(tabId, targetX, targetY, batchActNote);
                      await finalizePointer();
                      await dispatchActionPress(
                        (eventParams) =>
                          raceCdpBatch(tabId, 'Input.dispatchMouseEvent', eventParams),
                        {
                          type: 'mousePressed',
                          x: targetX,
                          y: targetY,
                          button: 'left',
                          buttons: 1,
                          clickCount: 1,
                        },
                        async () => {
                          stepDispatchedCount++;
                          await new Promise((resolve) => setTimeout(resolve, 35));
                        },
                        compensateBatchPointer,
                      );
                      await new Promise((r) => setTimeout(r, 40));
                      await animateAgentCursorClick(tabId, targetX, targetY, batchActNote);
                      await finalizePointer();
                      await dispatchActionPress(
                        (eventParams) =>
                          raceCdpBatch(tabId, 'Input.dispatchMouseEvent', eventParams),
                        {
                          type: 'mousePressed',
                          x: targetX,
                          y: targetY,
                          button: 'left',
                          buttons: 1,
                          clickCount: 2,
                        },
                        async () => {
                          stepDispatchedCount++;
                          await new Promise((resolve) => setTimeout(resolve, 35));
                        },
                        compensateBatchPointer,
                      );
                      usedNativeCDP = true;
                    } else if (item.type === 'hover') {
                      usedNativeCDP = true;
                      // The hover action's dispatch is the native mouse movement
                      // above. Record it here so success and later failures both
                      // retain the dispatched/unknown distinction.
                      stepDispatchedCount = Math.max(stepDispatchedCount, 1);
                    } else if (item.type === 'right_click') {
                      await animateAgentCursorClick(tabId, targetX, targetY, batchActNote);
                      await finalizePointer();
                      if (typeof item.index === 'number' && item.index > 0) {
                        await executeInPage(pointerScope, 'inPageInteractIndex', [
                          item.index,
                          'right_click',
                        ]);
                      } else {
                        await executeInPage(pointerScope, 'inPageDispatchSyntheticClick', [
                          null,
                          localPoint.x,
                          localPoint.y,
                          'right_click',
                        ]);
                      }
                    }
                  })
                  .catch((err) => {
                    if (err instanceof DialogOpenedError || isCdpOutcomeUncertainError(err)) {
                      pointerRendererBlocked = true;
                    }
                    throw err;
                  })
                  .finally(async () => {
                    if (
                      !recordingTarget ||
                      pointerRendererBlocked ||
                      cdpSessionManager.getPendingDialog(tabId)
                    )
                      return;
                    const [probe] =
                      (await executeInPage(
                        recordingTarget,
                        'inPageReadDeliveryProbe',
                        [true],
                        500,
                      ).catch(() => [])) ?? [];
                    recordedClickDelivered = hasTrustedActionClick(probe?.result?.hits);
                  });

                const choiceCommitted =
                  item.type === 'click' && nativeChoice && pointerRef !== undefined
                    ? await verifyNativeChoiceCommitment(
                        tabId,
                        pointerRef,
                        pointerDocumentId,
                        nativeChoice,
                      )
                    : undefined;
                if (choiceCommitted === false) {
                  throw Object.assign(new Error(unverifiedNativeChoice), {
                    status: 'unknown',
                  });
                }
                recordedClickDelivered ||= choiceCommitted === true;
                stepOutput = {
                  x: targetX,
                  y: targetY,
                  action: item.type,
                  [item.type]: true,
                  ...(choiceCommitted === true ? { committed: true } : {}),
                  tagName: loc.tagName,
                  text: loc.text,
                  isTrusted: usedNativeCDP,
                  ...formatLocatorDiagnostics(loc),
                };
                break;
              }

              case 'fill': {
                const locatorItem = item as LocatorBatchActionItem;
                const hasSemanticTarget = Boolean(
                  locatorItem.targetText || locatorItem.role || locatorItem.label,
                );
                if (
                  typeof item.index !== 'number' &&
                  typeof item.ref === 'undefined' &&
                  !item.selector &&
                  !hasSemanticTarget
                ) {
                  throw new Error(
                    `Action ${i} of type 'fill' requires ref/index, selector, targetText, role, or label`,
                  );
                }
                let targetRef = item.ref ?? item.index ?? item.selector;
                let targetFrameId = item.frameId;
                let fillLoc: BrowserLocatorResult | undefined;
                if (hasSemanticTarget) {
                  fillLoc = await resolveTargetLocation(tabId, {
                    ref: item.ref ?? item.index,
                    selector: item.selector,
                    targetText: locatorItem.targetText,
                    role: locatorItem.role,
                    label: locatorItem.label,
                    exact: locatorItem.exact,
                    frameId: item.frameId,
                    operation: 'fill',
                    taskId: context?.taskId,
                    signal,
                    deadlineAt: readBatchDeadline(item) ?? readBatchDeadline(args),
                  });
                  if (!fillLoc.success) {
                    throw Object.assign(
                      new Error(
                        fillLoc.error ||
                          `Action ${i} of type 'fill' target not found. ${DIAGNOSTIC_REFRESH_GUIDANCE}`,
                      ),
                      { locator: fillLoc, requestDispatched: false },
                    );
                  }
                  assertBatchRefScope(tabId, item.ref ?? item.index, fillLoc);
                  targetRef = fillLoc.index ?? targetRef;
                  targetFrameId = fillLoc.frameId ?? targetFrameId;
                }
                if (targetRef === undefined || targetRef === null) {
                  throw new Error(`Action ${i} of type 'fill' resolved no durable target index`);
                }
                const text = String(
                  item.value ?? (locatorItem.targetText !== undefined ? '' : (item.text ?? '')),
                );

                if (i > 0) {
                  // Dynamic settling: allow framework DOM mutations / re-render from preceding action to settle
                  await waitWithAbort(60, signal, 'before a fill action');
                }

                await assertBatchDocument();
                const fillRes = await performPhysicalFill({
                  tabId,
                  target: targetRef!,
                  text,
                  selectValues: item.selectValues,
                  clear: item.clear,
                  pressEnter: item.pressEnter,
                  submit: item.submit,
                  submitTarget: item.submitTarget,
                  taskId: context?.taskId,
                  preferComposer: item.preferComposer,
                  sessionId: args.sessionId,
                  sessionContext: args.sessionContext,
                  frameId: targetFrameId,
                  signal,
                  recordLocator: context?.recordLocator && actions.length === 1,
                  deadlineAt: readBatchDeadline(item) ?? readBatchDeadline(args),
                });

                if (!fillRes.success || fillRes.committed === false) {
                  const status =
                    fillRes.status === 'unknown' || fillRes.submitResult?.status === 'unknown'
                      ? 'unknown'
                      : fillRes.status === 'timeout'
                        ? 'timeout'
                        : 'failed';
                  throw Object.assign(
                    new Error(
                      fillRes.error ||
                        fillRes.diagnostics ||
                        `Fill failed on [${targetRef}]. ${DIAGNOSTIC_REFRESH_GUIDANCE}`,
                    ),
                    {
                      status,
                      retry: status === 'unknown' ? false : undefined,
                      committed: fillRes.committed,
                      receipt: fillRes.receipt,
                      output: fillRes,
                      ...(fillLoc ? { locator: fillLoc } : {}),
                    },
                  );
                }
                recordedLocator = fillRes.recordedLocator;

                stepOutput = {
                  success: fillRes.submitResult?.status !== 'unknown',
                  committed: true,
                  status: fillRes.submitResult?.status,
                  ...(fillRes.submitResult ? { submitResult: fillRes.submitResult } : {}),
                  index: fillRes.index,
                  ref: fillRes.ref,
                  selector: fillRes.selector,
                  filledText: text,
                  isTrusted: fillRes.isTrusted,
                  method: fillRes.method,
                  tagName: fillRes.tagName,
                  isComposer: fillRes.isComposer,
                  isEditor: fillRes.isEditor,
                  isSearch: fillRes.isSearch,
                  ...(fillRes.interaction ? { interaction: fillRes.interaction } : {}),
                  submitButtonState: fillRes.submitButtonState,
                  ...(fillRes.submitted
                    ? {
                        submitted: true,
                        submitMethod: fillRes.submitMethod,
                      }
                    : {}),
                  ...(fillRes.disambiguationWarning
                    ? { disambiguationWarning: fillRes.disambiguationWarning }
                    : {}),
                  ...(fillLoc ? formatLocatorDiagnostics(fillLoc) : {}),
                };
                break;
              }

              case 'fill_form': {
                const fields = item.fields as BatchFillFormField[] | undefined;
                if (!Array.isArray(fields) || fields.length === 0) {
                  throw new Error(
                    `Action ${i} of type 'fill_form' requires non-empty 'fields' array`,
                  );
                }
                const fillFormResults: BatchFillFormResult[] = [];
                for (let f = 0; f < fields.length; f++) {
                  const field = fields[f];
                  const target = field.ref ?? field.index ?? field.selector;
                  const textVal = String(field.value ?? field.text ?? '');
                  if (!target) {
                    fillFormResults.push({
                      fieldIndex: f,
                      success: false,
                      error: 'Field locator failed: missing ref, index, or selector',
                    });
                    break;
                  }
                  if (f > 0) {
                    // Dynamic settling: allow framework DOM mutations / re-render from previous field to settle
                    await new Promise((r) => setTimeout(r, 60));
                  }
                  try {
                    await assertBatchDocument();
                    const fillRes = await performPhysicalFill({
                      tabId,
                      target,
                      text: textVal,
                      clear: field.clear,
                      selector: field.selector,
                      ref: field.ref ?? field.index,
                      sessionId: args.sessionId,
                      sessionContext: args.sessionContext,
                      frameId: field.frameId,
                      signal,
                      deadlineAt: readBatchDeadline(field) ?? readBatchDeadline(args),
                    });
                    const fieldStatus =
                      fillRes.status === 'unknown' ||
                      fillRes.interaction?.execution?.status === 'unknown' ||
                      fillRes.submitResult?.status === 'unknown'
                        ? 'unknown'
                        : undefined;
                    const fieldSuccess =
                      fillRes.success && fillRes.committed !== false && fieldStatus !== 'unknown';
                    fillFormResults.push({
                      fieldIndex: f,
                      success: fieldSuccess,
                      status: fieldStatus,
                      committed: fillRes.committed,
                      ref: field.ref ?? field.index,
                      selector: field.selector,
                      resolutionPath: fillRes.resolutionPath,
                      submitResult: fillRes.submitResult,
                      ...(fillRes.interaction ? { interaction: fillRes.interaction } : {}),
                      error: fillRes.error || fillRes.diagnostics,
                    });
                    if (!fieldSuccess || fieldStatus === 'unknown') {
                      break;
                    }
                  } catch (fillErr) {
                    if (fillErr instanceof BatchDocumentChangedError) {
                      throw Object.assign(fillErr, { output: { fields: fillFormResults } });
                    }
                    if (fillErr instanceof DialogOpenedError) {
                      Object.assign(fillErr, { output: { fields: fillFormResults } });
                      throw fillErr;
                    }
                    if (isCdpOutcomeUncertainError(fillErr)) {
                      throw fillErr;
                    }
                    const fillErrUnknown =
                      Boolean(fillErr) &&
                      typeof fillErr === 'object' &&
                      (fillErr as { status?: unknown }).status === 'unknown';
                    fillFormResults.push({
                      fieldIndex: f,
                      success: false,
                      status: fillErrUnknown ? 'unknown' : undefined,
                      ref: field.ref ?? field.index,
                      selector: field.selector,
                      error: String(fillErr instanceof Error ? fillErr.message : fillErr),
                    });
                    break;
                  }
                }
                const allFieldsPassed = fillFormResults.every((r) => r.success);
                stepOutput = {
                  success: allFieldsPassed,
                  fields: fillFormResults,
                };
                if (
                  fillFormResults.some(
                    (r) => r.status === 'unknown' || r.submitResult?.status === 'unknown',
                  )
                ) {
                  throw Object.assign(
                    new Error(
                      `Batch fill_form outcome unknown on at least one field; stopping to avoid replay`,
                    ),
                    { status: 'unknown', retry: false, output: stepOutput },
                  );
                }
                if (!allFieldsPassed && item.abortOnFailure !== false) {
                  const failedDesc = fillFormResults
                    .filter((r) => !r.success)
                    .map((r) => `field ${r.fieldIndex} [${r.ref ?? r.selector}]: ${r.error}`)
                    .join('; ');
                  throw Object.assign(
                    new Error(
                      `Batch fill_form failed on ${failedDesc}. ${DIAGNOSTIC_REFRESH_GUIDANCE}`,
                    ),
                    { output: stepOutput },
                  );
                }
                break;
              }

              case 'scroll': {
                const targetRef = item.ref ?? item.index;
                let targetIndex: number | undefined;
                if (targetRef !== undefined && targetRef !== null) {
                  const parsed = parseElementIndex(targetRef);
                  if (!parsed) {
                    throw new Error(`Invalid index or ref format: ${targetRef}`);
                  }
                  targetIndex = parsed.numericIndex;
                }

                if (typeof targetIndex === 'number' && targetIndex > 0) {
                  const initialScrollTarget =
                    item.frameId !== undefined ? { tabId, frameIds: [item.frameId] } : { tabId };
                  const scrollRes = await executeInPage(
                    initialScrollTarget,
                    'inPageScrollToIndex',
                    [targetIndex],
                  );
                  let scrolled = Boolean(scrollRes?.[0]?.result);
                  if (!scrolled) {
                    const frameTarget =
                      item.frameId !== undefined
                        ? { tabId, frameIds: [item.frameId] }
                        : { tabId, allFrames: true };
                    const frameResults = await executeInPage(frameTarget, 'inPageScrollToIndex', [
                      targetIndex,
                    ]);
                    scrolled = Boolean(frameResults.some((r) => r.result));
                  }
                  if (!scrolled) {
                    throw new Error(
                      `Element with index [${targetIndex}] not found for scroll. ${DIAGNOSTIC_REFRESH_GUIDANCE}`,
                    );
                  }
                  stepOutput = { scrolledIndex: targetIndex };
                  break;
                }

                const rawAmount = Math.abs(item.amount ?? 500);
                // Honour all four directions. Previously deltaX was hard-coded to 0
                // and only up/down were mapped, so horizontal scrolls silently
                // turned into vertical ones.
                const isHorizontal = item.direction === 'left' || item.direction === 'right';
                const amount =
                  item.direction === 'up' || item.direction === 'left' ? -rawAmount : rawAmount;
                const deltaX = isHorizontal ? amount : 0;
                const deltaY = isHorizontal ? 0 : amount;
                let cdpScrolled = false;
                try {
                  const rawCoord =
                    item.coordinate ??
                    mutableItem.coordinates ??
                    (typeof item.x === 'number' && typeof item.y === 'number'
                      ? { x: item.x, y: item.y }
                      : undefined);
                  const scrollCoordinateSpace = item.coordinateSpace ?? args.coordinateSpace;
                  const scrollCaptureId = item.captureId ?? args.captureId;
                  const scrollUsesScreenshotSpace =
                    scrollCoordinateSpace === 'screenshot' || Boolean(scrollCaptureId);
                  if (rawCoord || scrollUsesScreenshotSpace) {
                    await Promise.all([
                      screenshotContextManager.ensureHydrated(),
                      ensureScreenshotValidityHydrated(),
                    ]);
                  }
                  if (scrollUsesScreenshotSpace) {
                    const binding = await validateScreenshotCoordinateBinding({
                      tabId,
                      captureId: scrollCaptureId,
                      coordinateSpace: scrollCoordinateSpace,
                    });
                    if (binding.error) {
                      throw Object.assign(new Error(binding.error), {
                        requestDispatched: false,
                        scrollGuardViolation: true,
                      });
                    }
                  }
                  if ((rawCoord || scrollUsesScreenshotSpace) && currentTab.url) {
                    const originErr = screenshotOriginViolation(tabId, currentTab.url, 'scroll');
                    if (originErr) {
                      throw Object.assign(new Error(originErr), {
                        requestDispatched: false,
                        scrollGuardViolation: true,
                      });
                    }
                  }
                  const parsedCoord = rawCoord ? parseUnifiedCoordinate(rawCoord, { tabId }) : null;
                  const scrollX = parsedCoord?.x ?? 500;
                  const scrollY = parsedCoord?.y ?? 400;
                  const scrollDir = item.direction || 'down';
                  const scrollNote =
                    mutableItem.note ||
                    mutableItem.actionNote ||
                    (scrollDir === 'up' ? 'Scrolling back up' : 'Scrolling down timeline');
                  await animateAgentCursor(tabId, scrollX, scrollY, {
                    waitForArrival: true,
                    timeoutMs: 350,
                    actionNote: scrollNote,
                  });
                  await cdpSessionManager.withSession(tabId, 'batch-actions-scroll', async () => {
                    const STEPS = Math.abs(deltaY || deltaX) > 400 ? 6 : 4;
                    const stepDelayMs = 8;
                    let accumulatedX = 0;
                    let accumulatedY = 0;
                    for (let s = 1; s <= STEPS; s++) {
                      const progress = 0.5 * (1 - Math.cos((Math.PI * s) / STEPS));
                      const targetX = Math.round(deltaX * progress);
                      const targetY = Math.round(deltaY * progress);
                      const stepX = targetX - accumulatedX;
                      const stepY = targetY - accumulatedY;
                      accumulatedX += stepX;
                      accumulatedY += stepY;
                      if (stepX !== 0 || stepY !== 0) {
                        await raceCdpBatch(tabId, 'Input.dispatchMouseEvent', {
                          type: 'mouseWheel',
                          x: scrollX,
                          y: scrollY,
                          deltaX: stepX,
                          deltaY: stepY,
                        });
                      }
                      if (s < STEPS) await new Promise((r) => setTimeout(r, stepDelayMs));
                    }
                    cdpScrolled = true;
                  });
                } catch (scrollErr) {
                  if (scrollErr instanceof DialogOpenedError) {
                    throw scrollErr;
                  }
                  if (asBatchRuntimeErrorDetails(scrollErr).scrollGuardViolation) {
                    throw scrollErr;
                  }
                  // An unacknowledged wheel may already have scrolled; fail the
                  // step instead of issuing a second, cumulative scroll.
                  if (isCdpOutcomeUncertainError(scrollErr)) {
                    throw scrollErr;
                  }
                }

                if (!cdpScrolled) {
                  await this.safeExecuteScript(tabId, {
                    target: { tabId },
                    func: (dx, dy) => {
                      window.scrollBy({ left: dx, top: dy, behavior: 'smooth' });
                    },
                    args: [deltaX, deltaY],
                  });
                  await new Promise((r) => setTimeout(r, 120));
                } else {
                  await new Promise((r) => setTimeout(r, 40));
                }
                stepOutput = {
                  scrolled: amount,
                  direction: item.direction ?? 'down',
                  deltaX,
                  deltaY,
                  method: cdpScrolled ? 'cdp_wheel' : 'window_scroll_by',
                };
                break;
              }

              case 'wait': {
                const waitMs = Math.min(item.durationMs ?? 500, 10000);
                await waitWithAbort(waitMs, signal, 'during a batch wait');
                stepOutput = { waitedMs: waitMs };
                break;
              }

              case 'key':
              case 'press_key': {
                stepOutput = await pressBatchKey(tabId, item, signal);
                break;
              }

              case 'assert': {
                const { assertion, output, abortError } = await evaluateBatchAssertion(
                  this.safeExecuteScript.bind(this),
                  tabId,
                  item,
                  i,
                  signal,
                  readBatchDeadline(item) ?? readBatchDeadline(args),
                );
                assertions.push(assertion);
                if (abortError !== undefined) throw new Error(abortError);
                stepOutput = output;
                break;
              }

              case 'extract': {
                const output = await extractBatchValue(
                  this.safeExecuteScript.bind(this),
                  tabId,
                  item,
                  i,
                );
                extractedData[output.variableName] = output.value;
                stepOutput = output;
                break;
              }

              default:
                throw new Error(
                  `Unsupported batch action type: ${mutableItem.type ?? String(item.type)}`,
                );
            }

            const stepStatus = stepOutput?.status ?? stepOutput?.submitResult?.status;
            stepDispatchedCount = Math.max(
              stepDispatchedCount,
              dispatchedCountForOutput(item.type, stepOutput),
            );
            if (stepStatus === 'unknown') {
              itemNetCapture.dispose();
              batchNetCapture.dispose();
              unknownOutcome = true;
              unclassifiedUnknownOutcome = true;
              dispatchedActions += Math.max(1, stepDispatchedCount);
              actionResults.push({
                actionIndex: i,
                success: false,
                status: 'unknown',
                retry: false,
                requestDispatched: stepDispatchedCount > 0,
                error:
                  stepOutput?.message ||
                  stepOutput?.submitResult?.message ||
                  `Action ${i} (${item.type}) outcome unknown`,
                output: stepOutput,
              });
              interruptedReason = `Action ${i} (${item.type}) outcome unknown; batch stopped to avoid replay`;
              break actionsLoop;
            }

            if (item.waitForNetworkQuiescence) {
              const qTimeout = item.quiescenceTimeoutMs || args.quiescenceTimeoutMs || 2000;
              const netSettled = await waitForNetworkQuiescence(tabId, qTimeout);
              if (typeof stepOutput === 'object' && stepOutput !== null) {
                stepOutput.networkSettled = netSettled;
              }
            }

            if (item.waitForSettle) {
              const itemSettle = (await isTabBackground(tabId))
                ? ((await computeBackgroundStepSettle(tabId, item.settleTimeoutMs)) ?? {
                    settled: false,
                    durationMs: 0,
                    mutationsObserved: 0,
                    unknown: true,
                  })
                : await waitForPageSettle(tabId, {
                    timeoutMs: item.settleTimeoutMs,
                  });
              if (typeof stepOutput === 'object' && stepOutput !== null) {
                stepOutput.settle = itemSettle;
              }
            }

            const itemNetResult = await itemNetCapture.waitForResult();
            if (itemNetResult) {
              stepOutput = {
                ...(typeof stepOutput === 'object' && stepOutput !== null ? stepOutput : {}),
                networkResult: itemNetResult,
              };
            }

            actionResults.push({
              actionIndex: i,
              success: stepOutput?.success !== false && stepOutput?.passed !== false,
              status:
                stepOutput?.success === false || stepOutput?.passed === false
                  ? 'failed'
                  : 'success',
              requestDispatched: stepDispatchedCount > 0,
              output: stepOutput,
            });
            dispatchedActions += stepDispatchedCount;
            if (actionResults.at(-1)?.success) completedSteps++;
          } catch (stepErr) {
            itemNetCapture.dispose();
            batchNetCapture.dispose();
            const stepErrDetails = asBatchRuntimeErrorDetails(stepErr);
            const latePendingDialog = !(stepErr instanceof DialogOpenedError)
              ? cdpSessionManager.getPendingDialog(tabId)
              : undefined;
            const effectiveStepErr = latePendingDialog
              ? new DialogOpenedError(
                  latePendingDialog,
                  stepDispatchedCount > 0 || isCdpOutcomeUncertainError(stepErr)
                    ? 'after'
                    : 'before',
                )
              : stepErr;
            if (effectiveStepErr instanceof DialogOpenedError) {
              const stepDialogErr =
                stepDispatchedCount > 0 && effectiveStepErr.dispatchStage === 'before'
                  ? new DialogOpenedError(effectiveStepErr.dialog, 'after')
                  : effectiveStepErr;
              dialogInterrupt = stepDialogErr;
              const dialogDispatchUnknown = stepDialogErr.dispatchStage !== 'before';
              stepDispatchedCount = Math.max(
                stepDispatchedCount,
                (isMutatingBatchAction(item.type) || isPointerMoveBatchAction(item.type)) &&
                  stepDialogErr.dispatchStage !== 'before'
                  ? 1
                  : 0,
              );
              dispatchedActions += stepDispatchedCount;
              if (dialogDispatchUnknown) unknownOutcome = true;
              actionResults.push({
                actionIndex: i,
                success: false,
                status: dialogDispatchUnknown ? 'unknown' : 'failed',
                retry: dialogDispatchUnknown ? false : undefined,
                requestDispatched: stepDispatchedCount > 0,
                error: `Dialog opened: ${effectiveStepErr.dialog.message}`,
                ...(asBatchRuntimeErrorDetails(effectiveStepErr).output
                  ? { output: asBatchRuntimeErrorDetails(effectiveStepErr).output }
                  : {}),
              });
              interruptedReason = `Dialog opened during action ${i} (${item.type}); batch stopped for handoff`;
              break;
            }
            const uncertain =
              isCdpOutcomeUncertainError(stepErr) ||
              stepErrDetails.status === 'unknown' ||
              stepErrDetails.status === 'timeout';
            if (stepErr instanceof BatchDocumentChangedError) interruptionCode = 'document_changed';
            else if (stepErr instanceof TaskDomainPolicyError) interruptionCode = stepErr.code;
            else if (stepErr instanceof BatchPointerTargetError)
              interruptionCode = 'pointer_target';
            else if (signal?.aborted) interruptionCode = 'cancelled';
            else if (stepErrDetails.code === 'stale_ref') interruptionCode = 'stale_ref';
            if (uncertain) unknownOutcome = true;
            if (uncertain) unclassifiedUnknownOutcome = true;
            stepDispatchedCount = Math.max(
              stepDispatchedCount,
              dispatchedCountForOutput(item.type, stepErrDetails.output),
              uncertain && (isMutatingBatchAction(item.type) || isPointerMoveBatchAction(item.type))
                ? 1
                : 0,
              stepErrDetails.committed === true ? 1 : 0,
            );
            dispatchedActions += stepDispatchedCount;
            const locatorDiag = formatLocatorDiagnostics(stepErrDetails.locator);
            actionResults.push({
              actionIndex: i,
              success: false,
              status: uncertain ? 'unknown' : 'failed',
              retry: uncertain ? false : undefined,
              requestDispatched: stepDispatchedCount > 0,
              error: stepErr instanceof Error ? stepErr.message : String(stepErr),
              ...(typeof stepErrDetails.occludedBy === 'string'
                ? { occludedBy: stepErrDetails.occludedBy }
                : {}),
              ...(stepErrDetails.output ? { output: stepErrDetails.output } : {}),
              ...locatorDiag,
            });
            interruptedReason = interruptionCode
              ? stepErr instanceof Error
                ? stepErr.message
                : String(stepErr)
              : uncertain
                ? `Action ${i} (${item.type}) outcome unknown; batch stopped to avoid replay`
                : `Action ${i} (${item.type}) failed`;
            break;
          }
          try {
            await assertBatchDocument();
          } catch (error) {
            if (
              error instanceof BatchDocumentChangedError &&
              observedNavigation &&
              stepDispatchedCount > 0 &&
              i === actions.length - 1 &&
              completedSteps === actions.length
            )
              break;
            interruptedReason = error instanceof Error ? error.message : String(error);
            interruptionCode =
              error instanceof TaskDomainPolicyError
                ? error.code
                : signal?.aborted
                  ? 'cancelled'
                  : 'document_changed';
            break;
          }
        }

        const lastStepDispatchedAt = completedSteps > 0 ? Date.now() : null;
        if (lastStepDispatchedAt !== null) {
          receipt.markDispatched(lastStepDispatchedAt);
        }

        const { networkSettled, settleResult: batchSettle } = await settleBrowserAction(
          tabId,
          interruptedReason ? { waitForQuiet: () => undefined } : batchNetCapture,
          !interruptionCode && !dialogInterrupt && args.waitForSettle
            ? { timeoutMs: args.settleTimeoutMs }
            : undefined,
        );

        if (interruptedReason) {
          batchNetCapture.dispose();
        }
        const handoverWaitMs =
          lastStepDispatchedAt === null
            ? 150
            : Math.max(0, 150 - (Date.now() - lastStepDispatchedAt));
        const [delta, batchNetResult, initialHandover, postSignature] = await Promise.all([
          interruptionCode || dialogInterrupt
            ? Promise.resolve(undefined)
            : captureDeltaIfRequested(tabId, args.includeDelta, batchSettle ? 0 : 150),
          batchNetCapture.waitForResult(),
          handoverTracker && !interruptedReason && !dialogInterrupt
            ? handoverTracker.waitForHandover(handoverWaitMs)
            : Promise.resolve(null),
          interruptionCode || dialogInterrupt || cdpSessionManager.getPendingDialog(tabId)
            ? Promise.resolve(null)
            : sampleActionSignature(tabId),
        ]);

        const updatedTab = await chrome.tabs.get(tabId).catch(() => null);
        const currentUrl = updatedTab?.url || initialUrl;
        const urlChanged = Boolean(initialUrl && currentUrl && initialUrl !== currentUrl);
        const perceptiveDelta = computePerceptiveDelta(preSignature, postSignature);
        const tabHandover: TabHandoverInfo | null =
          initialHandover ??
          (handoverTracker && !interruptedReason && !dialogInterrupt
            ? await handoverTracker.waitForHandover(0)
            : null);

        const totalCompleted = completedSteps;
        const executedActions = actionResults.length;
        const requestedAssertions = actions.filter((action) => action.type === 'assert').length;
        const occludedBy = actionResults.find((result) => result.occludedBy)?.occludedBy;
        const batchResult: BatchActionResult & {
          spaDriftNotice?: string;
          networkSettled?: boolean;
          perceptiveDelta?: ReturnType<typeof computePerceptiveDelta>;
          status?: 'success' | 'partial' | 'unknown' | 'blocked' | 'cancelled';
          partial?: boolean;
          retry?: boolean;
          requestDispatched?: boolean;
          executedActions?: number;
          occludedBy?: string;
          recordedLocator?: RecordedLocator;
          tabHandover?: TabHandoverInfo;
        } = {
          success: !interruptionCode && totalCompleted === actions.length,
          status: unknownOutcome
            ? 'unknown'
            : interruptionCode === 'cancelled'
              ? 'cancelled'
              : interruptionCode && totalCompleted === 0 && dispatchedActions === 0
                ? 'blocked'
                : !interruptionCode && totalCompleted === actions.length
                  ? 'success'
                  : 'partial',
          partial: totalCompleted < actions.length,
          ...(unknownOutcome ? { retry: false } : {}),
          executedActions,
          completedActions: totalCompleted,
          totalActions: actions.length,
          urlChanged,
          previousUrl: scrubUrl(initialUrl),
          currentUrl: scrubUrl(currentUrl),
          completedSteps,
          totalSteps: actions.length,
          ...(interruptionCode ? { code: interruptionCode, error: interruptedReason } : {}),
          ...(recordedLocator &&
          !interruptionCode &&
          !unknownOutcome &&
          !dialogInterrupt &&
          totalCompleted === actions.length &&
          observedNavigation?.status !== 'pending' &&
          (actions[0]?.type !== 'click' ||
            recordedClickDelivered ||
            observedNavigation?.status === 'committed')
            ? { recordedLocator }
            : {}),
          ...(occludedBy ? { occludedBy } : {}),
          ...(observedNavigation
            ? {
                navigation: observedNavigation.url
                  ? { ...observedNavigation, url: scrubUrl(observedNavigation.url) }
                  : observedNavigation,
              }
            : {}),
          results: actionResults,
          interruptedReason,
          settle: batchSettle,
          spaDriftNotice,
          ...(batchNetResult ? { networkResult: batchNetResult } : {}),
          ...(tabHandover ? { tabHandover } : {}),
          ...(typeof networkSettled === 'boolean' ? { networkSettled } : {}),
          ...(Object.keys(extractedData).length > 0 ? { extractedData } : {}),
          ...(assertions.length > 0 ? { assertions } : {}),
          ...(delta ? { delta } : {}),
          ...(perceptiveDelta ? { perceptiveDelta } : {}),
          interaction: makeInteractionOutcome(
            unknownOutcome ? 'unknown' : dispatchedActions > 0 ? 'dispatched' : 'not_dispatched',
            requestedAssertions === 0
              ? 'not_requested'
              : assertions.length === requestedAssertions &&
                  assertions.every((assertion) => assertion.passed)
                ? 'verified'
                : 'failed',
            interruptedReason,
            dispatchedActions,
          ),
          requestDispatched: dispatchedActions > 0,
          ...(!(totalCompleted === actions.length && !unknownOutcome) ? { retry: false } : {}),
        };

        if (dialogInterrupt) {
          const interruptResult = createDialogInterruptResponse(dialogInterrupt);
          const firstContent = interruptResult.content[0];
          const dialogPayload = JSON.parse(
            firstContent && firstContent.type === 'text' ? firstContent.text : '{}',
          ) as {
            error?: string;
            interaction?: InteractionOutcome;
            [key: string]: unknown;
          };
          const dialogInteraction = dialogPayload.interaction;
          const assertionsIncomplete =
            requestedAssertions > 0 && assertions.length < requestedAssertions;
          const interactionStatus = unknownOutcome
            ? ('unknown' as const)
            : dispatchedActions > 0
              ? ('dispatched' as const)
              : ('not_dispatched' as const);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ...batchResult,
                  ...dialogPayload,
                  status: unknownOutcome ? 'unknown' : completedSteps > 0 ? 'partial' : 'blocked',
                  error: dialogPayload.error || interruptedReason,
                  retry: false,
                  requestDispatched:
                    dispatchedActions > 0 || dialogInterrupt.dispatchStage !== 'before',
                  interruptedReason,
                  interaction: {
                    execution: {
                      status: interactionStatus,
                      reason: dialogInteraction?.execution?.reason ?? 'dialog_opened',
                      dispatchedCount: dispatchedActions,
                    },
                    verification: assertionsIncomplete
                      ? {
                          status: 'failed' as const,
                          reason: 'assertions_not_completed',
                        }
                      : (dialogInteraction?.verification ?? {
                          status: 'not_requested' as const,
                        }),
                  },
                }),
              },
            ],
            isError: false,
          };
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(batchResult),
            },
          ],
          isError: !batchResult.success,
        };
      });
    } catch (error) {
      if (error instanceof DialogOpenedError) {
        return createDialogInterruptResponse(error);
      }
      const unknown = mutationAttempted || unclassifiedUnknownOutcome;
      return createInteractionErrorResponse(
        `Error executing chrome_batch_actions: ${error instanceof Error ? error.message : String(error)}`,
        makeInteractionOutcome(
          unknown ? 'unknown' : 'not_dispatched',
          'not_requested',
          unknown ? 'unclassified_batch_error' : 'batch_preparation_failed',
          unknown ? undefined : 0,
        ),
        {
          status: unknown ? 'unknown' : 'blocked',
          requestDispatched: unknown,
          retry: unknown ? false : undefined,
          completedSteps,
          totalSteps: actions.length,
        },
      );
    } finally {
      cancelHandoverTracker();
      stopDocumentWatch?.();
      disposeBatchCapture?.();
    }
  }
}

export const batchActionsTool = new BatchActionsTool();
