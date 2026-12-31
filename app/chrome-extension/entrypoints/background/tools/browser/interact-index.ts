import {
  createErrorResponse,
  type ToolCallContext,
  ToolResult,
} from '../../../../common/tool-handler';
import { throwIfAborted, waitWithAbort, TaskCancelledError } from '../../../../utils/action-abort';
import { watchActionNavigation } from '../../../../utils/action-navigation';
import { BaseBrowserToolExecutor } from '../base-browser';
import {
  TOOL_NAMES,
  type CaptureNetworkOptions,
  type PageSettleResult,
  type RecordedLocator,
} from 'chrome-mcp-shared';
import { cdpSessionManager } from '../../../../utils/cdp-session-manager';
import {
  COMPENSATING_RELEASE_TIMEOUT_MS,
  raceCdp,
  DialogOpenedError,
  createDialogInterruptResponse,
  isCdpOutcomeUncertainError,
} from '../../../../utils/race-cdp';
import { executeInPage } from './in-page-engine';
import { computePerceptiveDelta } from './dom-indexer/perceptive-signature';
import { screenshotContextManager, scaleCoordinates } from '../../../../utils/screenshot-context';
import { screenshotOriginViolation } from '../../../../utils/screenshot-guard';
import {
  SCREENSHOT_CAPTURE_VALIDATION_BOUNDARY,
  validateScreenshotCoordinateBinding,
} from '../../../../utils/screenshot-validity';
import {
  parseUnifiedCoordinate,
  type PolymorphicCoordinate,
} from '../../../../utils/coordinate-parser';
import { sessionTabAffinity } from '../../../../utils/session-tab-affinity';
import {
  animateAgentCursor,
  animateAgentCursorClick,
  formatAgentCursorAction,
} from './agent-cursor';
import {
  captureChainedSnapshot,
  captureGoalObservation,
  ensureSnapshotBaseline,
} from '../../../../utils/delta-helper';
import { tabFaviconManager } from './tab-favicon';
import { startActionNetworkObservation } from '../../../../utils/passive-network-observation';
import { projectFramePoint } from '../../../../utils/frame-coordinates';
import { attachActionReceipt } from '../../../../utils/action-receipt';
import { assertObservedTarget } from '../../../../utils/observed-target-guard';
import {
  createInteractionErrorResponse,
  makeInteractionOutcome,
} from '../../../../utils/interaction-outcome';
import { scrubUrl } from '@/utils/url-sanitizer';
import {
  READINESS_ABSOLUTE_MAX_MS,
  isTabBackground,
  waitForReadiness,
} from '@/utils/action-readiness';

import { dispatchIndexedDrag, type IndexedDragOutcome } from './interact-drag';
import { computeModifierMask, dispatchMouseMovement, recordMousePosition } from './interact-mouse';
import {
  createPointerTargetVerifier,
  type NativeChoiceExpectation,
  PointerTargetError,
  resolveDragEndPoint,
  unverifiedNativeChoice,
  verifyNativeChoiceCommitment,
} from './interact-pointer';
import { blockedError, normalizeInteractionFailure, pointerFailure } from './interact-result';
import {
  captureRecordedLocator,
  dispatchActionPress,
  hasTrustedActionClick,
  runBrowserAction,
  sampleActionSignature,
  settleBrowserAction,
} from './action-pipeline';

const SHORT_HANDOVER_WINDOW_MS = 120;
const FULL_HANDOVER_WINDOW_MS = 800;

/**
 * Background-safe DOM settle for a completed interaction. Replaces the
 * rAF-dependent `waitForPageSettle` for the post-click settle path so a
 * backgrounded tab never freezes. Returns a `PageSettleResult`-shaped object so
 * the response JSON (`settle`) stays byte-compatible with existing callers.
 */
export async function computeReadinessSettle(
  tabId: number,
  options: { timeoutMs?: number; isBackground: boolean },
): Promise<PageSettleResult> {
  try {
    const outcome = await waitForReadiness(tabId, {
      tier: 'stable',
      timeoutMs: Math.min(options.timeoutMs ?? 1500, READINESS_ABSOLUTE_MAX_MS),
      isBackground: options.isBackground,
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
    return {
      settled: false,
      durationMs: 0,
      mutationsObserved: 0,
      networkCheckSkipped: true,
      unknown: true,
    } as PageSettleResult;
  }
}

/**
 * Links, explicit new-window targets, submit controls and inline navigation
 * handlers can open a child tab after the click. Everything else only needs a
 * short confirmation window; navigationWatch extends it if navigation starts.
 */
function isNavigationProneTarget(coord: any): boolean {
  if (!coord || coord.success === false) return true;
  const tag = String(coord.tagName || '').toLowerCase();
  const role = String(coord.role || '').toLowerCase();
  const attrs = coord.attributes || {};
  if (attrs.target === '_blank' || attrs.formtarget === '_blank') return true;
  if (role === 'link') return true;
  if ((tag === 'a' || tag === 'area') && attrs.href !== undefined) return true;
  if (tag === 'input' && (coord.inputType === 'submit' || coord.inputType === 'image')) {
    return true;
  }
  if (tag === 'button' && String(attrs.type || '').toLowerCase() === 'submit') return true;
  if (attrs.formaction !== undefined) return true;
  const inlineHandler = `${attrs.onclick || ''} ${attrs.onmousedown || ''} ${attrs.onmouseup || ''}`;
  return /window\.open|location\.(?:href|assign|replace)|\.submit\s*\(/i.test(inlineHandler);
}

export interface InteractIndexParams {
  expectedGuard?: unknown[];
  index?: number;
  frameId?: number;
  coordinate?: { x: number; y: number } | PolymorphicCoordinate;
  coordinateSpace?: 'viewport' | 'screenshot';
  /** Ordinary screenshot identity from chrome_screenshot. Screenshot-space coordinates must name it. */
  captureId?: string;
  /** Internal: Epoch ms deadline before which the physical click press must be dispatched.
   * If Date.now() >= expectedDeadlineAt at entry or right before mousePressed, execution fails closed. */
  expectedDeadlineAt?: number;
  points?: Array<{ x: number; y: number } | PolymorphicCoordinate>;
  intervalMs?: number;
  action?: 'click' | 'hover' | 'double_click' | 'right_click' | 'drag';
  path?: Array<{ x: number; y: number }>;
  end?: { index?: number; coordinate?: { x: number; y: number } | PolymorphicCoordinate };
  steps?: number;
  holdMs?: number;
  dnd?: boolean;
  modifiers?: string[];
  /** Internal compatibility target for legacy click callers. */
  button?: 'left' | 'right' | 'middle';
  tabId?: number;
  windowId?: number;
  waitForSettle?: boolean;
  settleTimeoutMs?: number;
  /** Wait for in-flight network requests to settle after interaction before returning (default: false) */
  waitForNetworkQuiescence?: boolean;
  /** Quiescence timeout in ms (default 2000) */
  quiescenceTimeoutMs?: number;
  humanize?: boolean;
  includeDelta?: boolean;
  sessionId?: string;
  sessionContext?: string;
  /** Internal: skip acquiring the per-tab mutex. Only pass true when the caller
   *  already holds sessionTabAffinity.runSerialized for this tabId (prevents
   *  non-reentrant re-entrant deadlock). Not exposed in the MCP schema. */
  skipLock?: boolean;
  autoSnap?: boolean;
  /** Automatically pierce non-opaque, transient, or presentation backdrop masks */
  pierceOverlay?: boolean;
  /** Inline capture of network response triggered by this interaction in a single RTT */
  captureNetwork?: CaptureNetworkOptions;
}

export { computeHumanizedPoints } from '../../../../utils/mouse-trajectory';

export class InteractIndexTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.INTERACT_INDEX;

  async execute(args: InteractIndexParams, context?: ToolCallContext): Promise<ToolResult> {
    const signal = context?.signal;
    let actionDispatched = false;
    const action = args.action ?? 'click';
    const hasPath = action === 'drag' && Array.isArray(args.path) && args.path.length >= 2;
    const hasIndex = typeof args?.index === 'number' && args.index > 0;
    const hasPoints = Array.isArray(args?.points) && args.points.length > 0;
    const hasCoord = Boolean(
      (args?.coordinate &&
        typeof (args.coordinate as any).x === 'number' &&
        typeof (args.coordinate as any).y === 'number' &&
        !isNaN((args.coordinate as any).x) &&
        !isNaN((args.coordinate as any).y)) ||
      (args?.coordinate && parseUnifiedCoordinate(args.coordinate)),
    );
    const hasDragDestination = action === 'drag' && hasIndex && Boolean(args.end?.coordinate);
    if (args.captureId && !hasCoord && !hasPoints && !hasPath && !hasDragDestination) {
      return blockedError(
        'captureId only supports screenshot coordinate actions (coordinate, points, or drag path); index/selector-only actions do not use screenshot coordinates.',
        'invalid_capture_target',
      );
    }

    if (hasPoints && action !== 'click') {
      return blockedError(
        'points is only supported for click sequences; use path or end for drag',
        'invalid_points_action',
      );
    }
    if (!hasIndex && !hasCoord && !hasPoints && !hasPath) {
      return blockedError(
        `Either index (positive 1-based integer) or coordinate ({ x: number, y: number }) must be provided for browserpaw click`,
        'missing_target',
      );
    }

    const validActions = ['click', 'hover', 'double_click', 'right_click', 'drag'];
    if (!validActions.includes(action)) {
      return blockedError(
        `Unsupported action "${action}". Allowed actions: ${validActions.join(', ')}`,
        'unsupported_action',
      );
    }

    try {
      throwIfAborted(signal, 'before interact_index');
      // D3: snapshot BEFORE resolveAffinityTab — its active-tab fallback binds
      // the fallback tab, so post-resolution checks always pass (live-tested).
      const interactHadPreexistingBinding = sessionTabAffinity.hasBinding(
        args.sessionId || args.sessionContext,
      );
      const tab = await this.resolveAffinityTab({
        tabId: args.tabId,
        windowId: args.windowId,
        sessionId: args.sessionId || args.sessionContext,
      });
      const tabId = tab.id;
      if (!tabId) {
        return blockedError(`No active tab found for browserpaw click`, 'no_active_tab');
      }
      if (args.frameId !== undefined && (!Number.isSafeInteger(args.frameId) || args.frameId < 0)) {
        return blockedError('frameId must be a non-negative safe integer', 'invalid_frame_id');
      }

      // Declared outside runAction so the surrounding finally can cancel it on every
      // exit path: rejected visual clicks return before waitForHandover() runs.
      let handoverTracker: ReturnType<typeof sessionTabAffinity.startHandoverTracking> | null =
        null;
      let navigationWatch: ReturnType<typeof watchActionNavigation> | undefined;
      let netCapture: ReturnType<typeof startActionNetworkObservation> | undefined;
      const cancelHandoverTracker = () => {
        handoverTracker?.cancel();
        handoverTracker = null;
      };

      const runAction = async (
        receipt: import('@/utils/action-receipt').ActionReceiptHandle,
      ): Promise<ToolResult> => {
        let dispatchedAt: number | null = null;
        const markDispatched = () => {
          actionDispatched = true;
          if (dispatchedAt === null) dispatchedAt = Date.now();
          receipt.markDispatched(dispatchedAt);
        };
        throwIfAborted(signal, 'before interact_index action');
        const existingDialog = cdpSessionManager.getPendingDialog(tabId);
        if (existingDialog) {
          return createDialogInterruptResponse(new DialogOpenedError(existingDialog, 'before'));
        }
        const previousUrl = tab.url || '';
        tabFaviconManager.markTabActive(tabId);

        const isScreenshotSpace = args.coordinateSpace === 'screenshot' || Boolean(args.captureId);
        let captureBindingValidated = false;
        const validateCaptureBinding = async (): Promise<string | undefined> => {
          const binding = await validateScreenshotCoordinateBinding({
            tabId,
            captureId: args.captureId,
            coordinateSpace: args.coordinateSpace,
          });
          if (binding.error) return binding.error;
          captureBindingValidated = Boolean(binding.captureId);
          return undefined;
        };
        const assertCaptureBinding = async () => {
          const error = await validateCaptureBinding();
          if (error) throw new Error(error);
        };

        const initialBindingError = await validateCaptureBinding();
        if (initialBindingError) return createErrorResponse(initialBindingError);

        const [preSignature] = await Promise.all([
          sampleActionSignature(tabId, { readOnly: true }),
          ensureSnapshotBaseline(tabId, !args.expectedGuard && args.includeDelta !== false),
        ]);

        // D3 (TESTING-NOTES #19): when no explicit tabId/session bound the
        // target, resolveAffinityTab fell through to the user's ACTIVE tab -
        // input silently landed on whatever page the user was viewing. Surface
        // that fallback in the response so the agent can correct with an
        // explicit tabId. Non-blocking for backward compatibility.
        const explicitOrBound = typeof args.tabId === 'number' || interactHadPreexistingBinding;
        const affinityWarning = explicitOrBound
          ? undefined
          : `input routed to active tab (tabId=${tabId}); pass explicit tabId to target another tab`;

        let screenshotCtx: any;
        if (isScreenshotSpace) {
          await screenshotContextManager.ensureHydrated();
          screenshotCtx = screenshotContextManager.getContext(tabId);
          if (!screenshotCtx) {
            return createErrorResponse(
              'Screenshot context expired or not found. Capture a screenshot before using coordinateSpace: "screenshot".',
            );
          }
          if (tab.url) {
            const originErr = screenshotOriginViolation(tabId, tab.url, action);
            if (originErr) return createErrorResponse(originErr);
          }
        }

        let lastCoordinateError: string | undefined;

        // Helper to project screenshot-space or polymorphic coordinates to viewport space
        const projectCoord = (
          c: any,
        ): { x: number; y: number; isDocumentSpace?: boolean } | null => {
          lastCoordinateError = undefined;
          if (!c) return null;
          if (isScreenshotSpace && screenshotCtx) {
            const pixelPair = Array.isArray(c)
              ? c.length === 2 && c.every(Number.isInteger)
              : Number.isInteger(c.x) && Number.isInteger(c.y);
            const rawParsed = parseUnifiedCoordinate(c, {
              ...(pixelPair ? { scale: 'pixel' as const, pointFormat: 'xy' as const } : {}),
              viewportWidth: screenshotCtx.screenshotWidth,
              viewportHeight: screenshotCtx.screenshotHeight,
              originX: 0,
              originY: 0,
            });
            if (!rawParsed) return null;
            if (
              rawParsed.x < 0 ||
              rawParsed.y < 0 ||
              rawParsed.x >= screenshotCtx.screenshotWidth ||
              rawParsed.y >= screenshotCtx.screenshotHeight
            ) {
              lastCoordinateError = `Screenshot coordinate (${rawParsed.x}, ${rawParsed.y}) is outside screenshot bounds (${screenshotCtx.screenshotWidth}x${screenshotCtx.screenshotHeight}). Capture a fresh screenshot or pass coordinates within the image.`;
              return null;
            }
            const scaled = scaleCoordinates(rawParsed.x, rawParsed.y, screenshotCtx);
            return { x: scaled.x, y: scaled.y, isDocumentSpace: scaled.isDocumentSpace };
          }
          // Viewport coordinates use CSS dimensions without screenshot scaling or crop offsets.
          const ctx = screenshotContextManager.getContext(tabId);
          const parsed = parseUnifiedCoordinate(c, {
            viewportWidth: ctx?.viewportWidth,
            viewportHeight: ctx?.viewportHeight,
          });
          if (parsed && typeof parsed.x === 'number' && typeof parsed.y === 'number') {
            return parsed;
          }
          return { x: Math.round(c?.x ?? 0), y: Math.round(c?.y ?? 0) };
        };

        const alignVisualCoordinate = async (
          coord: {
            x: number;
            y: number;
            isDocumentSpace?: boolean;
          },
          frameId?: number,
        ): Promise<{ x: number; y: number }> => {
          let cx = coord.x;
          let cy = coord.y;
          const scrollTarget =
            frameId && frameId > 0 && !isScreenshotSpace
              ? { tabId, frameIds: [frameId] }
              : { tabId };

          const scrollState = (
            await executeInPage(scrollTarget, 'inPageGetScrollState', []).catch(() => null)
          )?.[0]?.result ?? {
            scrollX: 0,
            scrollY: 0,
            viewportWidth: 1280,
            viewportHeight: 800,
          };

          const ctx = isScreenshotSpace ? screenshotContextManager.getContext(tabId) : undefined;
          const isDoc = Boolean(coord.isDocumentSpace || ctx?.captureMode === 'fullpage');

          const baseScrollX = ctx?.scrollX ?? scrollState.scrollX;
          const baseScrollY = ctx?.scrollY ?? scrollState.scrollY;

          // Convert target to document-space coordinates
          const docX = isDoc ? cx : baseScrollX + cx;
          const docY = isDoc ? cy : baseScrollY + cy;

          const vh = scrollState.viewportHeight;
          const vw = scrollState.viewportWidth;

          // If target document point has scrolled out of view or is outside the current viewport,
          // instantly scroll to center it in the viewport rather than clamping to viewport edge (0,0)
          const isOutsideVp =
            docY < scrollState.scrollY ||
            docY > scrollState.scrollY + vh ||
            docX < scrollState.scrollX ||
            docX > scrollState.scrollX + vw;

          if (isOutsideVp) {
            const targetY = Math.max(0, Math.round(docY - vh / 2));
            const targetX = Math.max(0, Math.round(docX - vw / 2));
            const outcome = (
              await executeInPage(scrollTarget, 'inPageInstantScrollTo', [targetX, targetY]).catch(
                () => null,
              )
            )?.[0]?.result;
            if (
              outcome &&
              typeof outcome === 'object' &&
              outcome.success &&
              Number.isFinite(outcome.scrollX) &&
              Number.isFinite(outcome.scrollY)
            ) {
              scrollState.scrollX = outcome.scrollX;
              scrollState.scrollY = outcome.scrollY;
            } else {
              throw new Error('Failed to verify page scroll for visual targeting');
            }
          }

          cx = docX - scrollState.scrollX;
          cy = docY - scrollState.scrollY;

          if (
            cx < 0 ||
            cy < 0 ||
            cx >= scrollState.viewportWidth ||
            cy >= scrollState.viewportHeight
          ) {
            throw new Error('Visual target is outside the viewport after alignment');
          }
          return { x: cx, y: cy };
        };

        // D1: arm one-shot delivery probe BEFORE dispatch (TESTING-NOTES #27).
        // Hidden-tab throttling acks CDP commands but drops the events; the
        // probe records whether any trusted event actually reached the page.
        let probeArmed = false;
        const armProbe = async (scope?: any) => {
          try {
            await executeInPage(scope ?? { tabId }, 'inPageArmDeliveryProbe', [
              action === 'click' || action === 'double_click' || action === 'right_click'
                ? ['mousedown', 'mouseup', 'click']
                : action === 'drag'
                  ? ['mousedown', 'mousemove', 'mouseup']
                  : ['mousemove', 'mouseover'],
            ]);
            probeArmed = true;
          } catch {
            // Restricted page / renderer gone: dispatch below will error anyway.
          }
        };

        // Start Child Tab Affinity Handover tracking for click actions
        const isClickAction = action === 'click' || action === 'double_click';
        handoverTracker =
          isClickAction || hasPoints
            ? sessionTabAffinity.startHandoverTracking(
                tabId,
                args.sessionId || args.sessionContext,
                { windowId: args.windowId },
              )
            : null;

        // Click sequence: CDP-dispatch a rapid burst of full clicks at the given
        // viewport points. One MCP round-trip, page-side interval down to ~35ms —
        // the only way to hit fast-moving canvas targets (rAF-animated hitboxes).
        if (hasPoints) {
          await armProbe();
          const interval = Math.min(500, Math.max(5, args.intervalMs ?? 35));
          const scaledPoints: Array<{ x: number; y: number }> = [];
          for (const rawPt of args.points || []) {
            const proj = projectCoord(rawPt);
            if (!proj) {
              if (lastCoordinateError) return createErrorResponse(lastCoordinateError);
              return createErrorResponse('Failed to parse point coordinates in points array');
            }
            const aligned = await alignVisualCoordinate(proj);
            scaledPoints.push(aligned);
          }
          let dispatched = 0;
          const shouldLockScroll = !args.captureId;
          if (shouldLockScroll) {
            await executeInPage({ tabId }, 'inPageLockScroll', [true]).catch(() => {});
          }
          try {
            await cdpSessionManager.withSession(tabId, 'interact-index', async () => {
              await assertCaptureBinding();
              for (const pt of scaledPoints) {
                throwIfAborted(signal, 'before sequence click press');
                await assertCaptureBinding();
                await dispatchActionPress(
                  (params) => {
                    actionDispatched = true;
                    return raceCdp(tabId, 'Input.dispatchMouseEvent', params);
                  },
                  {
                    type: 'mousePressed',
                    x: pt.x,
                    y: pt.y,
                    button: 'left',
                    buttons: 1,
                    clickCount: 1,
                  },
                  async () => {
                    dispatched++;
                  },
                  (params) =>
                    raceCdp(
                      tabId,
                      'Input.dispatchMouseEvent',
                      params,
                      COMPENSATING_RELEASE_TIMEOUT_MS,
                    ),
                );
                if (dispatched < scaledPoints.length) {
                  await new Promise((r) => setTimeout(r, interval));
                }
              }
            });
            recordMousePosition(tabId, { x: scaledPoints.at(-1)!.x, y: scaledPoints.at(-1)!.y });
          } catch (burstErr) {
            const failureMessage = `click_sequence failed after ${dispatched} points: ${
              burstErr instanceof Error ? burstErr.message : String(burstErr)
            }`;
            if (burstErr instanceof DialogOpenedError && !actionDispatched) {
              return createDialogInterruptResponse(burstErr);
            }
            return createInteractionErrorResponse(
              failureMessage,
              makeInteractionOutcome(
                actionDispatched ? 'unknown' : 'not_dispatched',
                'not_requested',
                failureMessage,
                dispatched,
              ),
              {
                status: actionDispatched ? 'unknown' : 'blocked',
                requestDispatched: actionDispatched,
                retry: !actionDispatched,
                action: 'click_sequence',
                pointsDispatched: dispatched,
                ...(burstErr instanceof DialogOpenedError
                  ? {
                      requiresDialogAction: true,
                      dialog: burstErr.dialog,
                    }
                  : {}),
              },
            );
          } finally {
            if (shouldLockScroll) {
              await executeInPage({ tabId }, 'inPageLockScroll', [false]).catch(() => {});
            }
          }
          // D1: read back the delivery probe before returning. click_sequence is
          // a native-CDP path, so delivered=false here means throttling ate the
          // burst (TESTING-NOTES #27).
          let burstDelivery: Record<string, unknown> = {};
          if (probeArmed) {
            try {
              const probe = (await executeInPage({ tabId }, 'inPageReadDeliveryProbe', [true]))?.[0]
                ?.result;
              burstDelivery = probe?.delivered
                ? { deliveryVerified: true }
                : { deliveryVerified: false, deliveryHits: probe?.hits ?? [] };
            } catch {
              burstDelivery = { deliveryVerified: false };
            }
          }
          const tabHandover = handoverTracker ? await handoverTracker.waitForHandover(800) : null;
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  {
                    success: true,
                    interaction: makeInteractionOutcome(
                      'dispatched',
                      'not_requested',
                      undefined,
                      dispatched,
                    ),
                    action: 'click_sequence',
                    pointsDispatched: dispatched,
                    coordinates: scaledPoints,
                    ...(tabHandover ? { tabHandover } : {}),
                    ...(affinityWarning ? { affinityWarning } : {}),
                    ...burstDelivery,
                    ...(burstDelivery.deliveryVerified === false
                      ? {
                          status: 'unknown',
                          retry: false,
                          requestDispatched: true,
                          deliveryWarning:
                            'Dispatch acknowledged. Verify the page before any further action.',
                        }
                      : {}),
                  },
                  null,
                  2,
                ),
              },
            ],
            isError: false,
          };
        }

        // 1. Locate element coordinates inside the tab (DOM index vs pure visual coordinate)
        let x: number;
        let y: number;
        let tagName: string | undefined;
        let text: string | undefined;
        let targetFrameId: number | undefined;
        let recordedLocator: RecordedLocator | undefined;
        let coordResult: any = undefined;
        let isFallback = false;
        let isSelectOptionInteracted = false;
        let usedNativeCDP = false;
        let coordWarning: string | undefined = undefined;
        let dragStartProjection: { x: number; y: number; isDocumentSpace?: boolean } | undefined;
        let dragPoints: Array<{ x: number; y: number }> | undefined;
        const choiceVerification: {
          target?: { expected: NativeChoiceExpectation; documentId?: string };
        } = {};

        if (hasPath || (hasCoord && !hasIndex)) {
          const visualFrameId =
            !isScreenshotSpace && typeof args.frameId === 'number' && args.frameId > 0
              ? args.frameId
              : 0;
          const projected = projectCoord(hasPath ? args.path![0] : args.coordinate!);
          if (!projected) {
            return createErrorResponse(lastCoordinateError || 'Failed to parse coordinate');
          }
          if (action === 'drag') dragStartProjection = projected;
          const aligned =
            action === 'drag' ? projected : await alignVisualCoordinate(projected, visualFrameId);
          x = aligned.x;
          y = aligned.y;
          tagName = 'visual_target';
          text = undefined;
          targetFrameId = visualFrameId;
          if (args.autoSnap !== false && action !== 'drag') {
            try {
              const snapScope =
                visualFrameId > 0 ? { tabId, frameIds: [visualFrameId] } : { tabId };
              const snap = (await executeInPage(snapScope, 'inPageSnapCoordinate', [x, y, 24]))?.[0]
                ?.result;
              if (snap?.snapped) {
                x = snap.x;
                y = snap.y;
                if (snap.targetTag) tagName = `visual_target_snapped_${snap.targetTag}`;
              }
            } catch {}
          }
        } else {
          const frameScopedTarget =
            args.frameId === undefined ? { tabId } : { tabId, frameIds: [args.frameId] };
          coordResult = (
            await executeInPage(frameScopedTarget, 'inPageWaitForActionable', [args.index!, action])
          )?.[0]?.result;

          // Check subframes if not in main frame
          if (coordResult?.notFound === false && !coordResult.success) {
            return createErrorResponse(coordResult.error || 'Target is not actionable');
          }
          if ((!coordResult || !coordResult.success) && args.frameId === undefined) {
            const frameResults = await executeInPage(
              { tabId, allFrames: true },
              'inPageWaitForActionable',
              [args.index!, action],
            );
            const match = frameResults.find(
              (r) => r.result?.success || r.result?.notFound === false,
            );
            if (match?.result) {
              coordResult = match.result;
              targetFrameId = match.frameId;
            }
          }

          // [ACT-01] Stagehand-inspired Self-Healing Retry:
          // If the element index was momentarily detached due to dynamic framework rerendering,
          // perform a micro quiet-wait and retry coordinate resolution once before giving up.
          if (coordResult?.notFound === false && !coordResult.success) {
            return createErrorResponse(coordResult.error || 'Target is not actionable');
          }
          if (!coordResult || !coordResult.success) {
            await new Promise((r) => setTimeout(r, 120));
            coordResult = (
              await executeInPage(frameScopedTarget, 'inPageWaitForActionable', [
                args.index!,
                action,
              ])
            )?.[0]?.result;
            if (
              (!coordResult || !coordResult.success) &&
              coordResult?.notFound !== false &&
              args.frameId === undefined
            ) {
              const frameResults = await executeInPage(
                { tabId, allFrames: true },
                'inPageWaitForActionable',
                [args.index!, action],
              );
              const match = frameResults.find(
                (r) => r.result?.success || r.result?.notFound === false,
              );
              if (match?.result) {
                coordResult = match.result;
                targetFrameId = match.frameId;
              }
            }
          }

          if (coordResult?.notFound === false && !coordResult.success) {
            return createErrorResponse(coordResult.error || 'Target is not actionable');
          }
          if (!coordResult || !coordResult.success) {
            if (hasCoord) {
              // Hybrid Visual Fallback: DOM extraction failed, fallback to coordinate
              const projected = projectCoord(args.coordinate!);
              if (!projected) {
                return createErrorResponse(
                  lastCoordinateError || 'Failed to parse visual fallback coordinate',
                );
              }
              if (action === 'drag') dragStartProjection = projected;
              const aligned =
                action === 'drag' ? projected : await alignVisualCoordinate(projected);
              x = aligned.x;
              y = aligned.y;
              tagName = 'visual_fallback';
              targetFrameId = 0;
              isFallback = true;
              if (args.autoSnap !== false && action !== 'drag') {
                try {
                  const snap = (
                    await executeInPage({ tabId }, 'inPageSnapCoordinate', [x, y, 24])
                  )?.[0]?.result;
                  if (snap?.snapped) {
                    x = snap.x;
                    y = snap.y;
                    if (snap.targetTag) tagName = `visual_fallback_snapped_${snap.targetTag}`;
                  }
                } catch {}
              }
            } else {
              return createErrorResponse(
                (coordResult?.error ||
                  `Element with index [${args.index}] not found in active DOM index map`) +
                  `. Hint: Element may reside inside a dynamic or closed ShadowRoot. Try calling browserpaw eval to inspect or dispatch, or re-scan with browserpaw observe.`,
              );
            }
          } else {
            x = coordResult.x!;
            y = coordResult.y!;
            if (args.frameId !== undefined) {
              targetFrameId = args.frameId;
            }
            tagName = coordResult.tagName;
            text = coordResult.text;
            if (coordResult.warning) {
              coordWarning = coordResult.warning;
            }
            if (coordResult.isSelectOption && (action === 'click' || !action)) {
              await assertObservedTarget(tabId, args.index, targetFrameId, args.expectedGuard);
              throwIfAborted(signal, 'before observed option selection');
              navigationWatch ??= watchActionNavigation(tabId);
              netCapture ??= startActionNetworkObservation(tabId, args, signal);
              const selectRes = (
                await executeInPage(
                  targetFrameId ? { tabId, frameIds: [targetFrameId] } : { tabId },
                  'inPageInteractIndex',
                  [args.index!, 'click'],
                )
              )?.[0]?.result;
              if (selectRes?.success) {
                isSelectOptionInteracted = true;
                usedNativeCDP = false;
              }
            }
          }
        }

        if (typeof x !== 'number' || typeof y !== 'number') {
          return createErrorResponse(`Failed to resolve valid pixel coordinates for interaction`);
        }

        let localPoint = {
          x: x - (coordResult?.frameOffsetX || 0),
          y: y - (coordResult?.frameOffsetY || 0),
        };
        const indexedPress =
          hasIndex &&
          !isFallback &&
          !isSelectOptionInteracted &&
          action !== 'hover' &&
          action !== 'drag';
        const targetScope =
          targetFrameId !== undefined && targetFrameId !== 0 && !isFallback
            ? { tabId, frameIds: [targetFrameId] }
            : { tabId };

        const readVerifiedPoint = createPointerTargetVerifier(targetScope, action, args.index);

        const coordinatePress =
          hasCoord &&
          !indexedPress &&
          !isSelectOptionInteracted &&
          action !== 'hover' &&
          action !== 'drag' &&
          (!hasIndex || isFallback);
        let coordinatePointToken: string | undefined;
        if (indexedPress) {
          try {
            const verified = await readVerifiedPoint();
            if (
              context?.recordLocator &&
              action === 'click' &&
              (args.button === undefined || args.button === 'left') &&
              !hasCoord &&
              !isScreenshotSpace &&
              args.index !== undefined
            ) {
              recordedLocator = await captureRecordedLocator(
                tabId,
                args.index,
                verified.frameId,
                verified.documentId,
              );
            }
            localPoint = { x: verified.x, y: verified.y };
            ({ x, y } = targetFrameId
              ? await projectFramePoint(tabId, targetFrameId, localPoint)
              : localPoint);
          } catch (error) {
            if (error instanceof PointerTargetError) return pointerFailure(error, actionDispatched);
            throw error;
          }
        } else {
          if (coordinatePress) {
            try {
              const verified = await readVerifiedPoint(localPoint);
              localPoint = { x: verified.x, y: verified.y };
              coordinatePointToken = verified.pointToken;
              x = localPoint.x;
              y = localPoint.y;
            } catch (error) {
              if (error instanceof PointerTargetError)
                return pointerFailure(error, actionDispatched);
              throw error;
            }
          }
          if (targetFrameId && !isFallback && !coordResult?.isFrameCompensated) {
            ({ x, y } = await projectFramePoint(tabId, targetFrameId, localPoint));
          }
        }

        if (action === 'drag') {
          const readScrollState = async () => {
            const state = (await executeInPage({ tabId }, 'inPageGetScrollState', []))?.[0]?.result;
            if (
              !state ||
              ![state.scrollX, state.scrollY, state.viewportWidth, state.viewportHeight].every(
                Number.isFinite,
              ) ||
              state.viewportWidth <= 0 ||
              state.viewportHeight <= 0
            ) {
              throw new Error('Failed to read viewport geometry for drag');
            }
            return state;
          };
          let state = await readScrollState();
          const visualDragFrameId =
            !isScreenshotSpace && typeof args.frameId === 'number' && args.frameId > 0
              ? args.frameId
              : 0;
          const toDocument = (
            point: { x: number; y: number; isDocumentSpace?: boolean },
            fromScreenshot: boolean,
          ) => ({
            x: point.isDocumentSpace
              ? point.x
              : point.x +
                (fromScreenshot ? (screenshotCtx?.scrollX ?? state.scrollX) : state.scrollX),
            y: point.isDocumentSpace
              ? point.y
              : point.y +
                (fromScreenshot ? (screenshotCtx?.scrollY ?? state.scrollY) : state.scrollY),
          });
          const projectDragVisualPoint = async (point: {
            x: number;
            y: number;
            isDocumentSpace?: boolean;
          }) => {
            if (visualDragFrameId > 0 && !point.isDocumentSpace) {
              const frameProjected = await projectFramePoint(tabId, visualDragFrameId, point);
              state = await readScrollState();
              return frameProjected;
            }
            return point;
          };
          const documentPoints: Array<{ x: number; y: number }> = [];
          if (hasPath) {
            for (const point of args.path!) {
              const projected = projectCoord(point);
              if (!projected && lastCoordinateError) throw new Error(lastCoordinateError);
              if (!projected) throw new Error('Failed to parse drag path coordinate');
              const topLevelPoint = await projectDragVisualPoint(projected);
              documentPoints.push(toDocument(topLevelPoint, isScreenshotSpace));
            }
          } else {
            const startTopLevel =
              dragStartProjection && visualDragFrameId > 0
                ? await projectDragVisualPoint(dragStartProjection)
                : (dragStartProjection ?? { x, y });
            documentPoints.push(
              toDocument(startTopLevel, Boolean(dragStartProjection) && isScreenshotSpace),
            );
          }
          if (!hasPath) {
            const indexedEnd = typeof args.end?.index === 'number' && args.end.index > 0;
            const end = indexedEnd
              ? await resolveDragEndPoint(tabId, args.end, args.frameId)
              : projectCoord(args.end?.coordinate);
            if (args.end?.coordinate && !end && lastCoordinateError) {
              return createErrorResponse(lastCoordinateError);
            }
            if (!end)
              return createErrorResponse(
                'drag requires end.index, end.coordinate, or a path with at least two points',
              );
            // Resolving a live DOM index can scroll the page; its viewport origin is current.
            if (indexedEnd) state = await readScrollState();
            const topLevelEnd =
              !indexedEnd && visualDragFrameId > 0 ? await projectDragVisualPoint(end) : end;
            documentPoints.push(toDocument(topLevelEnd, !indexedEnd && isScreenshotSpace));
          }
          if (
            documentPoints.some((point) => !Number.isFinite(point.x) || !Number.isFinite(point.y))
          ) {
            return createErrorResponse('Drag coordinates must be finite');
          }
          const vw = state.viewportWidth;
          const vh = state.viewportHeight;
          const minX = Math.min(...documentPoints.map((point) => point.x));
          const maxX = Math.max(...documentPoints.map((point) => point.x));
          const minY = Math.min(...documentPoints.map((point) => point.y));
          const maxY = Math.max(...documentPoints.map((point) => point.y));
          const lowerX = Math.max(0, maxX - vw + 1);
          const lowerY = Math.max(0, maxY - vh + 1);
          if (lowerX > minX || lowerY > minY) {
            return createErrorResponse(
              `Drag coordinates cannot fit simultaneously within viewport (${vw}x${vh})`,
            );
          }
          const targetX =
            state.scrollX < lowerX || state.scrollX > minX
              ? Math.round(Math.max(lowerX, Math.min(minX, (minX + maxX - vw) / 2)))
              : state.scrollX;
          const targetY =
            state.scrollY < lowerY || state.scrollY > minY
              ? Math.round(Math.max(lowerY, Math.min(minY, (minY + maxY - vh) / 2)))
              : state.scrollY;
          if (targetX !== state.scrollX || targetY !== state.scrollY) {
            const outcome = (
              await executeInPage({ tabId }, 'inPageInstantScrollTo', [targetX, targetY]).catch(
                () => null,
              )
            )?.[0]?.result;
            if (
              !outcome?.success ||
              !Number.isFinite(outcome.scrollX) ||
              !Number.isFinite(outcome.scrollY)
            ) {
              return createErrorResponse('Failed to scroll page to align drag coordinates');
            }
            state.scrollX = outcome.scrollX;
            state.scrollY = outcome.scrollY;
          }
          const inViewport = (point: { x: number; y: number }) =>
            point.x >= 0 && point.x < vw && point.y >= 0 && point.y < vh;
          dragPoints = documentPoints.map((point) => ({
            x: Math.round(point.x - state.scrollX),
            y: Math.round(point.y - state.scrollY),
          }));
          if (!dragPoints.every(inViewport)) {
            return createErrorResponse(
              'Drag coordinates are outside viewport boundaries after scrolling',
            );
          }
          [x, y] = [dragPoints[0].x, dragPoints[0].y];
          // An explicit path owns its geometry; magnetic snapping must not distort it.
          if (!hasPath && dragStartProjection && args.autoSnap !== false) {
            const snap = (
              await executeInPage({ tabId }, 'inPageSnapCoordinate', [x, y, 24]).catch(() => null)
            )?.[0]?.result;
            if (snap?.snapped) {
              const afterSnap = await readScrollState();
              dragPoints = documentPoints.map((point) => ({
                x: Math.round(point.x - afterSnap.scrollX),
                y: Math.round(point.y - afterSnap.scrollY),
              }));
              dragPoints[0] = { x: snap.x, y: snap.y };
              if (
                !dragPoints.every(
                  (point) =>
                    Number.isFinite(point.x) && Number.isFinite(point.y) && inViewport(point),
                )
              ) {
                return createErrorResponse(
                  'Drag coordinates are outside viewport boundaries after snapping',
                );
              }
              [x, y] = [snap.x, snap.y];
            }
          }
        }

        // Animate virtual agent cursor to target position before physical interaction
        const actName = String(action);
        const actNote =
          (args as any).note ||
          (args as any).actionNote ||
          formatAgentCursorAction(actName, {
            text,
            tagName,
            role: coordResult?.role,
            inputType: coordResult?.inputType,
            attributes: coordResult?.attributes,
          });
        const cursorArrival = animateAgentCursor(tabId, x, y, {
          waitForArrival: false,
          actionNote: actNote,
        });

        // Start inline network capture if requested
        netCapture ??= startActionNetworkObservation(tabId, args, signal);

        const modifierMask = computeModifierMask(args.modifiers);
        const clickButton = args.button ?? 'left';
        const clickButtons = clickButton === 'right' ? 2 : clickButton === 'middle' ? 4 : 1;
        usedNativeCDP = false;
        let dragOutcome: IndexedDragOutcome | undefined;
        if (action === 'drag') {
          await cursorArrival;
          dragOutcome = await dispatchIndexedDrag({
            tabId,
            start: { x, y },
            dragPoints: dragPoints!,
            hasPath,
            options: args,
            assertCaptureBinding,
            modifierMask,
            actNote,
            signal,
          });
          usedNativeCDP = true;
          markDispatched();
        } else if (isSelectOptionInteracted) {
          await cursorArrival;
          // Task B4: Direct in-page select option interaction complete, skip CDP mouse dispatch
          markDispatched();
        } else {
          // Primary path: Native CDP Mouse Event Dispatch (isTrusted=true)
          try {
            const shouldLockScroll = !args.captureId && action !== 'hover';
            await Promise.all([
              cursorArrival,
              armProbe(targetScope),
              shouldLockScroll
                ? executeInPage({ tabId }, 'inPageLockScroll', [true]).catch(() => {})
                : Promise.resolve(),
            ]);
            let rendererBlocked = false;
            try {
              await cdpSessionManager.withSession(tabId, 'interact-index', async () => {
                await assertCaptureBinding();
                // Always dispatch mouse movement to target coordinates before pressing (ensures authentic pointer path)
                try {
                  await dispatchMouseMovement(
                    tabId,
                    x,
                    y,
                    modifierMask,
                    args.humanize === true,
                    () => {
                      // Hover's only dispatch is native mouse movement. Mark
                      // each acked step so partial delivery is never reported
                      // as not_dispatched.
                      if (action === 'hover') actionDispatched = true;
                    },
                    { skipWhenBackground: action !== 'hover' },
                  );
                } catch (movementErr) {
                  // An unacknowledged movement may still land. Treat it as
                  // dispatched so callers never blind-retry it.
                  if (action === 'hover' && isCdpOutcomeUncertainError(movementErr)) {
                    actionDispatched = true;
                  }
                  throw movementErr;
                }

                const beforePress = async () => {
                  throwIfAborted(signal, 'before mousePressed');
                  if (navigationWatch?.state) {
                    throw new PointerTargetError(
                      'target_detached',
                      'The page navigated after the first press. Observe the page again.',
                    );
                  }
                  await assertObservedTarget(tabId, args.index, targetFrameId, args.expectedGuard);
                  if (args.captureId) await assertCaptureBinding();
                  if (indexedPress || coordinatePress) {
                    const verified = await readVerifiedPoint(localPoint, coordinatePointToken);
                    if (action === 'click' && clickButton === 'left' && verified.nativeChoice) {
                      choiceVerification.target = {
                        expected: verified.nativeChoice,
                        documentId: verified.documentId,
                      };
                    }
                  }
                  throwIfAborted(signal, 'after verifying mouse press target');
                  if (
                    args.expectedDeadlineAt !== undefined &&
                    Date.now() >= args.expectedDeadlineAt
                  ) {
                    throw new PointerTargetError(
                      'action_deadline_expired',
                      'The press deadline expired.',
                    );
                  }
                  if (isClickAction) navigationWatch ??= watchActionNavigation(tabId);
                };

                const dispatchPointerEvent = (params: Record<string, unknown>) => {
                  if (params.type === 'mousePressed') markDispatched();
                  return raceCdp(tabId, 'Input.dispatchMouseEvent', params);
                };
                const compensatePointerEvent = (params: Record<string, unknown>) =>
                  raceCdp(
                    tabId,
                    'Input.dispatchMouseEvent',
                    params,
                    COMPENSATING_RELEASE_TIMEOUT_MS,
                  );

                if (action === 'click') {
                  const clickPrePress = Math.max(
                    0,
                    Math.min(
                      300,
                      (args as any).prePressDelayMs ?? (args.humanize === true ? 80 : 0),
                    ),
                  );
                  if (clickPrePress > 0) {
                    await new Promise((r) => setTimeout(r, clickPrePress));
                  }

                  await beforePress();
                  await dispatchActionPress(
                    dispatchPointerEvent,
                    {
                      type: 'mousePressed',
                      x,
                      y,
                      button: clickButton,
                      buttons: clickButtons,
                      clickCount: 1,
                      modifiers: modifierMask,
                    },
                    async () => {
                      await animateAgentCursorClick(tabId, x, y, actNote);
                      const clickHoldMs = Math.max(35, Math.min(3000, args.holdMs ?? 45));
                      await waitWithAbort(clickHoldMs, signal, 'during click hold');
                    },
                    compensatePointerEvent,
                  );
                } else if (action === 'double_click') {
                  await animateAgentCursorClick(tabId, x, y, actNote);
                  // First click
                  await beforePress();
                  await dispatchActionPress(
                    dispatchPointerEvent,
                    {
                      type: 'mousePressed',
                      x,
                      y,
                      button: clickButton,
                      buttons: clickButtons,
                      clickCount: 1,
                      modifiers: modifierMask,
                    },
                    () => waitWithAbort(45, signal, 'during double_click first hold'),
                    compensatePointerEvent,
                  );
                  // Inter-click pause for OS double-click recognition
                  await waitWithAbort(60, signal, 'between double_click presses');
                  // Second click with clickCount: 2
                  await animateAgentCursorClick(tabId, x, y, actNote);
                  await beforePress();
                  await dispatchActionPress(
                    dispatchPointerEvent,
                    {
                      type: 'mousePressed',
                      x,
                      y,
                      button: clickButton,
                      buttons: clickButtons,
                      clickCount: 2,
                      modifiers: modifierMask,
                    },
                    undefined,
                    compensatePointerEvent,
                  );
                } else if (action === 'right_click') {
                  await animateAgentCursorClick(tabId, x, y, actNote);
                  const rightPrePress = Math.max(
                    0,
                    Math.min(
                      300,
                      (args as any).prePressDelayMs ?? (args.humanize === true ? 80 : 0),
                    ),
                  );
                  if (rightPrePress > 0) {
                    await new Promise((r) => setTimeout(r, rightPrePress));
                  }
                  throwIfAborted(signal, 'before right_click press');
                  let contextMenuProbeArmed = false;
                  let trustedContextMenu: boolean | undefined;
                  try {
                    await executeInPage(targetScope, 'inPageArmDeliveryProbe', [['contextmenu']]);
                    contextMenuProbeArmed = true;
                  } catch {}

                  await beforePress();
                  try {
                    await dispatchActionPress(
                      dispatchPointerEvent,
                      {
                        type: 'mousePressed',
                        x,
                        y,
                        button: 'right',
                        buttons: 2,
                        clickCount: 1,
                        modifiers: modifierMask,
                      },
                      undefined,
                      compensatePointerEvent,
                    );
                  } finally {
                    if (contextMenuProbeArmed) {
                      try {
                        const probe = (
                          await executeInPage(targetScope, 'inPageReadDeliveryProbe', [true])
                        )?.[0]?.result;
                        if (probe?.missing !== true) {
                          trustedContextMenu = Boolean(probe?.delivered);
                        }
                      } catch {}
                    }
                  }

                  // Only synthesize contextmenu when the trusted CDP click's
                  // capture-phase probe confirmed that no event was delivered.
                  if (
                    !hasIndex &&
                    !args.captureId &&
                    contextMenuProbeArmed &&
                    trustedContextMenu === false
                  ) {
                    try {
                      await executeInPage({ tabId }, 'inPageDispatchSyntheticClick', [
                        x,
                        y,
                        'right_click',
                      ]);
                    } catch {}
                  }
                } else if (action === 'hover') {
                  // Mouse movement already dispatched above
                  markDispatched();
                }
              });
              usedNativeCDP = true;
            } catch (sessionErr) {
              if (
                sessionErr instanceof DialogOpenedError ||
                isCdpOutcomeUncertainError(sessionErr)
              ) {
                rendererBlocked = true;
              }
              throw sessionErr;
            } finally {
              if (
                shouldLockScroll &&
                !rendererBlocked &&
                !cdpSessionManager.getPendingDialog(tabId)
              ) {
                await executeInPage({ tabId }, 'inPageLockScroll', [false], 500).catch(() => {});
              }
            }
          } catch (cdpErr) {
            const skipProbeCleanup =
              cdpErr instanceof DialogOpenedError ||
              isCdpOutcomeUncertainError(cdpErr) ||
              Boolean(cdpSessionManager.getPendingDialog(tabId));
            if (probeArmed && !skipProbeCleanup) {
              await executeInPage(targetScope, 'inPageReadDeliveryProbe', [true], 500).catch(
                () => {},
              );
            }
            if (cdpErr instanceof PointerTargetError)
              return pointerFailure(cdpErr, actionDispatched);
            if (args.expectedGuard !== undefined) {
              throw cdpErr;
            }
            if (cdpErr instanceof DialogOpenedError) {
              throw cdpErr;
            }
            if (isCdpOutcomeUncertainError(cdpErr)) {
              const lateDialog = cdpSessionManager.getPendingDialog(tabId);
              if (lateDialog) {
                throw new DialogOpenedError(lateDialog, 'after');
              }
              let isCaptcha = false;
              try {
                const checkRes = (
                  await executeInPage({ tabId }, 'inPageCheckCaptcha', [], 500)
                )?.[0]?.result;
                isCaptcha = Boolean(checkRes?.detected);
              } catch {}
              if (isCaptcha) {
                return createErrorResponse(
                  `[CAPTCHA_BLOCKED: Slider / human verification detected] The page is blocked by anti-bot verification. Call browserpaw ask-human to let the user solve it.`,
                );
              }
              return createErrorResponse(
                `${cdpErr instanceof Error ? cdpErr.message : String(cdpErr)}. Hint: If a native dialog is open, call browserpaw dialog. If this is a slider or captcha verification, call browserpaw ask-human.`,
              );
            }
            if (cdpErr instanceof TaskCancelledError) {
              throw cdpErr;
            }
            if (args.captureId) {
              return createErrorResponse(
                `${cdpErr instanceof Error ? cdpErr.message : String(cdpErr)}. The capture-bound action was not replayed through the synthetic fallback; inspect page state before retrying.`,
              );
            }
            return createErrorResponse(
              `CDP mouse event dispatch failed at (${x}, ${y}): ${cdpErr instanceof Error ? cdpErr.message : String(cdpErr)}`,
            );
          }
        }

        // 3. Action Settle & Auto-Wait Watchdog
        // Keep the network-idle wait from the shared pipeline, but compute the
        // DOM settle through the dual-tier readiness machine so background
        // tabs never block on a throttled requestAnimationFrame loop.
        const { networkSettled } = await settleBrowserAction(tabId, netCapture, undefined);
        let settleResult: PageSettleResult | undefined;
        if (args.waitForSettle) {
          const actionTabIsBackground = await isTabBackground(tabId);
          settleResult = await computeReadinessSettle(tabId, {
            timeoutMs: args.settleTimeoutMs,
            isBackground: actionTabIsBackground,
          });
        }

        // D1: read back the delivery probe. Only meaningful when armed and the
        // action used native CDP (synthetic fallback fires the same listeners
        // synchronously, so a false there would be a probe artifact).
        // If native CDP click delivery is uncertain, return verifiable diagnostic
        // hints without blind synthetic re-dispatch (avoids double submission / toggle bounce).
        let deliveryVerified: boolean | undefined;
        let recordedClickDelivered = false;
        let deliveryHits: any[] | undefined;
        let deliveryWarning: string | undefined;
        const deliveryProbeTask = (async () => {
          if (!probeArmed || !usedNativeCDP) return;
          try {
            const probe = (await executeInPage(targetScope, 'inPageReadDeliveryProbe', [true]))?.[0]
              ?.result;
            deliveryVerified = Boolean(probe?.delivered);
            recordedClickDelivered = hasTrustedActionClick(probe?.hits);
            if (!deliveryVerified) {
              deliveryHits = probe?.hits ?? [];
              deliveryWarning =
                'Native click was dispatched via CDP, but delivery probe was unconfirmed (possible background throttling, custom pointer handler, or late event). Inspect page state before retrying.';
            }
          } catch {
            deliveryVerified = undefined;
            deliveryWarning = 'Delivery probe unavailable. Check page state before retrying.';
          }
        })();

        // Visibility: screenshot-context TTL silently expires after 5 minutes;
        // surface the remaining budget so stale coordinate projection is detected
        const ctxTtlMs = screenshotContextManager.getTtlRemaining(tabId);
        const screenshotCtxWarning =
          ctxTtlMs >= 0 && ctxTtlMs < 30_000
            ? `screenshot coordinate context expires in ${Math.round(ctxTtlMs / 1000)}s; re-capture to refresh`
            : undefined;

        // Spend the existing popup detection window before sampling the current document.
        const handoverWait = (async () => {
          if (!handoverTracker) return null;
          const fullWindow =
            isNavigationProneTarget(coordResult) || Boolean(navigationWatch?.state);
          const firstWindow = fullWindow ? FULL_HANDOVER_WINDOW_MS : SHORT_HANDOVER_WINDOW_MS;
          const elapsedSinceDispatch =
            dispatchedAt === null ? 0 : Math.max(0, Date.now() - dispatchedAt);
          const remainingFirstWindow = Math.max(0, firstWindow - elapsedSinceDispatch);
          const first = await handoverTracker.waitForHandover(remainingFirstWindow);
          if (first || fullWindow || !navigationWatch?.state) return first;
          const remainingFullWindow =
            dispatchedAt === null
              ? FULL_HANDOVER_WINDOW_MS - firstWindow
              : Math.max(0, FULL_HANDOVER_WINDOW_MS - (Date.now() - dispatchedAt));
          return handoverTracker.waitForHandover(remainingFullWindow);
        })();
        const [networkResult, initialHandover] = await Promise.all([
          netCapture.waitForResult(),
          handoverWait,
          deliveryProbeTask,
        ]);
        // The handover promise races the network/settle window. If a child tab
        // appeared just after that race settled, probe once more without waiting.
        const tabHandover =
          initialHandover ?? (handoverTracker ? await handoverTracker.waitForHandover(0) : null);
        let pendingTabState: chrome.tabs.Tab | null = null;
        if (navigationWatch) {
          pendingTabState = await chrome.tabs.get(tabId).catch(() => null);
          await navigationWatch.waitForCommit(signal, pendingTabState?.pendingUrl);
        }
        const observedNavigation = navigationWatch?.state;
        const canObserve = observedNavigation?.status !== 'pending';
        const snapshotDelayMs =
          dispatchedAt === null ? 80 : Math.max(0, 80 - (Date.now() - dispatchedAt));
        const snapshotFrameId = observedNavigation?.status === 'committed' ? 0 : targetFrameId;
        const [observation, postSignature, goalObservation] = await Promise.all([
          canObserve && !args.expectedGuard && args.includeDelta !== false
            ? captureChainedSnapshot(tabId, previousUrl, {
                maxItems: 10,
                delayMs: snapshotDelayMs,
                ...(snapshotFrameId !== undefined ? { frameId: snapshotFrameId } : {}),
              })
            : Promise.resolve(undefined),
          canObserve ? sampleActionSignature(tabId) : Promise.resolve(null),
          canObserve && args.expectedGuard
            ? captureGoalObservation(tabId, args.sessionId || args.sessionContext)
            : Promise.resolve(undefined),
        ]);

        const updatedTab =
          observation !== undefined || navigationWatch?.state?.status === 'committed'
            ? await chrome.tabs.get(tabId).catch(() => null)
            : (pendingTabState ?? (await chrome.tabs.get(tabId).catch(() => null)));
        const currentUrl = updatedTab?.url || previousUrl;
        const navigation = navigationWatch?.state;
        const navigationPending =
          Boolean(updatedTab?.pendingUrl) || navigation?.status === 'pending';
        const observationIsCurrent =
          canObserve && !navigationPending && observedNavigation === navigation;
        const chainedSnapshot =
          observationIsCurrent && observation?.summary.currentUrl === currentUrl
            ? observation.summary
            : undefined;
        const delta =
          chainedSnapshot && args.includeDelta === true ? observation?.delta : undefined;
        const perceptiveDelta = observationIsCurrent
          ? computePerceptiveDelta(preSignature, postSignature)
          : undefined;
        const urlChanged = Boolean(previousUrl && currentUrl && previousUrl !== currentUrl);
        const nativeChoice = choiceVerification.target;
        const choiceCommitted =
          nativeChoice && args.index !== undefined
            ? await verifyNativeChoiceCommitment(
                tabId,
                args.index,
                nativeChoice.documentId,
                nativeChoice.expected,
              )
            : undefined;

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  success: choiceCommitted !== false,
                  interaction: makeInteractionOutcome(
                    'dispatched',
                    choiceCommitted === undefined
                      ? 'not_requested'
                      : choiceCommitted
                        ? 'verified'
                        : 'failed',
                    choiceCommitted === false ? 'checked_state_unverified' : undefined,
                  ),
                  ...(choiceCommitted === undefined ? {} : { committed: choiceCommitted }),
                  ...(recordedLocator &&
                  !navigationPending &&
                  choiceCommitted !== false &&
                  (recordedClickDelivered ||
                    choiceCommitted === true ||
                    navigation?.status === 'committed')
                    ? { recordedLocator }
                    : {}),
                  ...(choiceCommitted === false
                    ? {
                        status: 'unknown',
                        requestDispatched: true,
                        retry: false,
                        error: unverifiedNativeChoice,
                      }
                    : {}),
                  urlChanged,
                  previousUrl: scrubUrl(previousUrl),
                  currentUrl: scrubUrl(currentUrl),
                  ...(navigationPending
                    ? { navigation: { status: 'pending' } }
                    : navigation?.status === 'committed'
                      ? {
                          navigation: navigation.url
                            ? { ...navigation, url: scrubUrl(navigation.url) }
                            : navigation,
                        }
                      : {}),
                  index: args.index ?? null,
                  action,
                  tagName,
                  text,
                  ...(deliveryWarning &&
                  ['click', 'double_click', 'right_click'].includes(action) &&
                  choiceCommitted === undefined &&
                  !tabHandover &&
                  navigation?.status !== 'committed'
                    ? { status: 'unknown', retry: false, requestDispatched: true }
                    : {}),
                  ...(coordWarning || deliveryWarning
                    ? { warning: [coordWarning, deliveryWarning].filter(Boolean).join('; ') }
                    : {}),
                  ...(deliveryWarning ? { deliveryWarning } : {}),
                  ...(networkResult ? { networkResult } : {}),
                  isTrusted: usedNativeCDP,
                  ...(action === 'hover' ? { requestDispatched: usedNativeCDP } : {}),
                  ...(coordResult?.method
                    ? {
                        actionability: {
                          method: coordResult.method,
                          stableFrames: coordResult.stableFrames,
                        },
                      }
                    : {}),
                  coordinates: { x, y },
                  ...(args.captureId && captureBindingValidated
                    ? {
                        captureId: args.captureId,
                        captureValidated: true,
                        captureValidationBoundary: SCREENSHOT_CAPTURE_VALIDATION_BOUNDARY,
                      }
                    : {}),
                  ...(tabHandover ? { tabHandover } : {}),
                  mode: isFallback
                    ? 'hybrid_visual_fallback'
                    : hasCoord && !hasIndex
                      ? 'visual_coordinate'
                      : 'dom_index',
                  modifiers: args.modifiers || [],
                  humanized: Boolean(args.humanize),
                  drag: action === 'drag' ? dragOutcome : undefined,
                  settle: settleResult,
                  ...(typeof networkSettled === 'boolean' ? { networkSettled } : {}),
                  screenshotCtxWarning,
                  ...(affinityWarning ? { affinityWarning } : {}),
                  ...(delta ? { delta } : {}),
                  ...(chainedSnapshot ? { chainedSnapshot } : {}),
                  ...(perceptiveDelta ? { perceptiveDelta } : {}),
                  ...(observationIsCurrent && goalObservation ? { goalObservation } : {}),
                  ...(deliveryVerified === undefined
                    ? {}
                    : deliveryVerified
                      ? { deliveryVerified: true }
                      : { deliveryVerified: false, deliveryHits: deliveryHits ?? [] }),
                },
                null,
                2,
              ),
            },
          ],
          isError: choiceCommitted === false,
        };
      };

      try {
        const result = await runBrowserAction(tabId, runAction, args.skipLock);
        return normalizeInteractionFailure(result, actionDispatched);
      } finally {
        // Every exit path must release the tracker, otherwise its navigation and tab
        // listeners leak for the life of the extension.
        cancelHandoverTracker();
        navigationWatch?.stop();
        netCapture?.dispose();
      }
    } catch (error) {
      if ((error as any)?.status === 'blocked' && (error as any)?.requestDispatched === false) {
        return attachActionReceipt(
          {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: false,
                  status: 'blocked',
                  requestDispatched: false,
                  interaction: makeInteractionOutcome('not_dispatched', 'not_requested'),
                  error: error instanceof Error ? error.message : String(error),
                }),
              },
            ],
            isError: true,
          },
          (error as any)?.receipt,
        );
      }
      if (error instanceof DialogOpenedError) {
        return createDialogInterruptResponse(error);
      }
      if (error instanceof TaskCancelledError && actionDispatched) {
        return attachActionReceipt(
          {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: false,
                  status: 'unknown',
                  retry: false,
                  dispatched: true,
                  interaction: makeInteractionOutcome('unknown', 'not_requested', error.message, 1),
                  error: error.message,
                }),
              },
            ],
            isError: true,
          },
          (error as any)?.receipt,
        );
      }
      return attachActionReceipt(
        createInteractionErrorResponse(
          `Error executing browserpaw click: ${error instanceof Error ? error.message : String(error)}`,
          makeInteractionOutcome(
            actionDispatched ? 'unknown' : 'not_dispatched',
            'not_requested',
            actionDispatched ? 'dispatch_unknown' : 'interaction_preparation_failed',
            actionDispatched ? 1 : 0,
          ),
          {
            status: actionDispatched ? 'unknown' : 'blocked',
            requestDispatched: actionDispatched,
            retry: actionDispatched ? false : true,
          },
        ),
        (error as any)?.receipt,
      );
    }
  }
}

export const interactIndexTool = new InteractIndexTool();
