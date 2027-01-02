import { executeInPage } from './in-page-engine';
import type { ActionableResult, inPageFillIndex } from './dom-indexer/inpage-interactions';
import type { inPageVerifyInputCommitment } from './dom-indexer/input-commitment';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import {
  raceCdp,
  DialogOpenedError,
  StalePageError,
  isCdpOutcomeUncertainError,
} from '@/utils/race-cdp';
import {
  animateAgentCursor,
  animateAgentCursorClick,
  formatAgentCursorAction,
} from './agent-cursor';
import { projectFramePoint } from '@/utils/frame-coordinates';
import type { ActionReceipt } from '@/utils/action-receipt';
import { computeHumanizedPoints } from '@/utils/mouse-trajectory';
import { isTabActiveForMotion, recordMousePosition } from './interact-mouse';
import { resolveTargetLocation } from './unified-locator';
import { sessionTabAffinity, type TabHandoverInfo } from '@/utils/session-tab-affinity';
import { formatErrorForAgent } from 'chrome-mcp-shared';
import { dispatchNativeSelectAll } from './keyboard';
import { snapshotCacheManager } from '@/utils/snapshot-cache-manager';
import { throwIfAborted, TaskCancelledError } from '@/utils/action-abort';
import { assertObservedTarget } from '@/utils/observed-target-guard';
import { inferFillInteraction } from '@/utils/interaction-outcome';
import type { InteractionOutcome, RecordedLocator } from 'chrome-mcp-shared';
import { captureRecordedLocator, dispatchActionPress, runBrowserAction } from './action-pipeline';
export { getNativeValueSetter } from './fast-snapshot';

export class FocusVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FocusVerificationError';
  }
}

export interface PhysicalFillOptions {
  expectedGuard?: unknown[];
  tabId: number;
  /** Numeric index from read_dom, or string ref, or CSS selector */
  target: number | string;
  text: string;
  selectValues?: string[];
  selector?: string;
  ref?: string | number;
  coordinate?: { x: number; y: number };
  clear?: boolean;
  pressEnter?: boolean;
  submit?: boolean;
  submitTarget?: {
    index?: number;
    frameId?: number;
    ref?: string | number;
    selector?: string;
    text?: string;
    role?: string;
    label?: string;
    exact?: boolean;
  };
  taskId?: string;
  preferComposer?: boolean;
  sessionId?: string;
  sessionContext?: string;
  frameId?: number;
  deadlineAt?: number;
  signal?: AbortSignal;
  recordLocator?: boolean;
}

export interface PhysicalFillResult {
  interaction?: InteractionOutcome;
  recordedLocator?: RecordedLocator;
  success: boolean;
  committed: boolean;
  index?: number;
  ref?: string | number;
  selector?: string;
  filledText: string;
  isTrusted: boolean;
  method: 'cdp_native' | 'synthetic_inpage' | 'widget_native';
  tagName?: string;
  inputType?: string;
  isComposer?: boolean;
  isEditor?: boolean;
  isSearch?: boolean;
  submitButtonState?: {
    found: boolean;
    text?: string;
    index?: number;
  };
  submitted?: boolean;
  submitMethod?: 'click' | 'pressEnter';
  submittedButtonIndex?: number;
  submitResult?: any;
  pressEnterDispatched?: boolean;
  disambiguationWarning?: string;
  diagnostics?: string;
  error?: string;
  resolutionPath?: string;
  tabHandover?: TabHandoverInfo;
  autoSubmitHandled?: boolean;
  status?: 'success' | 'blocked' | 'timeout' | 'unknown';
  timedOut?: boolean;
  deadlineExceeded?: boolean;
  retry?: false;
  receipt?: ActionReceipt;
}

type DeadlineOutcome = 'not_started' | 'unknown' | 'committed';
type IndexedFillReceipt = ReturnType<typeof inPageFillIndex> & {
  status?: 'unknown';
  retry?: false;
};

class FillDeadlineExceededError extends Error {
  readonly deadlineExceeded = true;
  readonly outcome: DeadlineOutcome;

  constructor(message: string, outcome: DeadlineOutcome = 'not_started') {
    super(message);
    this.name = 'FillDeadlineExceededError';
    this.outcome = outcome;
  }
}

class PostDispatchCommitmentError extends Error {
  constructor(
    message: string,
    readonly verification?: {
      committed?: boolean;
      currentValue?: string;
    },
  ) {
    super(message);
    this.name = 'PostDispatchCommitmentError';
  }
}

function remainingBudget(deadlineAt?: number): number | undefined {
  if (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt)) return undefined;
  return deadlineAt - Date.now();
}

function nestedTimeout(deadlineAt?: number): number | undefined {
  const remaining = remainingBudget(deadlineAt);
  return remaining === undefined ? undefined : Math.max(1, remaining);
}

function assertBudget(
  deadlineAt: number | undefined,
  phase: string,
  outcome: DeadlineOutcome = 'not_started',
): void {
  const remaining = remainingBudget(deadlineAt);
  if (remaining !== undefined && remaining <= 0) {
    throw new FillDeadlineExceededError(`Fill deadline exceeded ${phase}`, outcome);
  }
}

function rethrowIfDeadlineOrUncertain(
  error: unknown,
  deadlineAt: number | undefined,
  phase: string,
): void {
  if (error instanceof FillDeadlineExceededError) throw error;
  const message = formatErrorForAgent(error, { maxFrames: 0 });
  const deadlineExpired =
    typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) && Date.now() >= deadlineAt;
  if (
    deadlineExpired ||
    isCdpOutcomeUncertainError(error) ||
    /executeScript timeout|not acking|outcome unknown|deadline exceeded/i.test(message)
  ) {
    throw new FillDeadlineExceededError(`${phase}: ${message}`, 'unknown');
  }
}

async function delayWithinBudget(ms: number, deadlineAt?: number): Promise<void> {
  const remaining = remainingBudget(deadlineAt);
  const waitMs = remaining === undefined ? ms : Math.min(ms, Math.max(0, remaining));
  if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

async function withDeadline<T>(
  promise: Promise<T>,
  deadlineAt: number | undefined,
  phase: string,
): Promise<T> {
  const remaining = remainingBudget(deadlineAt);
  if (remaining === undefined) return promise;
  if (remaining <= 0) {
    throw new FillDeadlineExceededError(`Fill deadline exceeded ${phase}`, 'not_started');
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new FillDeadlineExceededError(`Fill deadline exceeded ${phase}`, 'unknown'));
        }, remaining);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Unified Physical Typing Engine Core
 *
 * Harmonizes fill-index, fill-form, form-pipeline, and batch fill onto a single
 * industrial-grade typing primitive. Supports:
 * - Humanized micro-trajectory cursor animation
 * - Native selection and replacement, with Backspace only for clearing
 * - Multiline paragraph break preservation
 * - True Input Commitment verification with reactive debounce
 * - Post-dispatch commitment checks without replaying unconfirmed edits
 * - Special HTML5 widget native dispatch (select/date/color/checkbox/radio/file)
 * - 1-Turn auto-submit execution
 */
export async function performPhysicalFill(
  options: PhysicalFillOptions,
): Promise<PhysicalFillResult> {
  const pressEnter = options.pressEnter === true;
  const submit = options.submit === true;
  if (submit && pressEnter) {
    const message =
      'pressEnter:true and submit:true are conflicting submit actions; no field mutation was dispatched';
    return {
      success: false,
      committed: false,
      filledText: '',
      isTrusted: false,
      method: 'cdp_native',
      submitted: false,
      status: 'blocked',
      timedOut: false,
      interaction: inferFillInteraction({
        success: false,
        committed: false,
        status: 'blocked',
        error: message,
      }),
      error: message,
      diagnostics: message,
    };
  }
  if (submit && !options.submitTarget) {
    return {
      success: false,
      committed: false,
      filledText: '',
      isTrusted: false,
      method: 'cdp_native',
      submitted: false,
      status: 'blocked',
      timedOut: false,
      interaction: inferFillInteraction({
        success: false,
        committed: false,
        status: 'blocked',
        error: 'submit:true requires an explicit submitTarget; no field mutation was dispatched',
      }),
      error: 'submit:true requires an explicit submitTarget; no field mutation was dispatched',
      diagnostics:
        'submit:true requires an explicit submitTarget; no field mutation was dispatched',
    };
  }

  // Arm handover tracker at the very start of physical fill so any navigation/tab derivation
  // triggered by pressEnter, typing, or auto-submit is reliably captured without races.
  const handoverTracker =
    pressEnter || (submit && Boolean(options.submitTarget))
      ? sessionTabAffinity.startHandoverTracking(
          options.tabId,
          options.sessionId || options.sessionContext,
        )
      : null;

  try {
    const result = await runBrowserAction(
      options.tabId,
      (receipt) => runPhysicalFill(options, handoverTracker, receipt),
      true,
    );
    return { ...result, interaction: inferFillInteraction(result) };
  } catch (error) {
    if (!(error instanceof FillDeadlineExceededError)) throw error;
    const committed = error.outcome === 'committed';
    const result: PhysicalFillResult = {
      success: false,
      committed,
      filledText: committed ? String(options.text ?? '') : '',
      isTrusted: committed,
      method: 'cdp_native',
      status: error.outcome === 'unknown' ? 'unknown' : 'timeout',
      timedOut: true,
      deadlineExceeded: true,
      ...(error.outcome === 'unknown' ? { retry: false as const } : {}),
      error: error.message,
      diagnostics: error.message,
      ...((error as any).receipt ? { receipt: (error as any).receipt } : {}),
    };
    return { ...result, interaction: inferFillInteraction(result) };
  } finally {
    // Every exit path - normal return, early return, or throw - must release the
    // tracker, otherwise its listeners leak for the life of the extension.
    handoverTracker?.cancel();
  }
}

async function runPhysicalFill(
  options: PhysicalFillOptions,
  handoverTracker: ReturnType<typeof sessionTabAffinity.startHandoverTracking> | null,
  receipt?: import('@/utils/action-receipt').ActionReceiptHandle,
): Promise<PhysicalFillResult> {
  const { tabId, target, preferComposer } = options;
  const textToFill = String(options.selectValues?.[0] ?? options.text ?? '');
  const clear = options.clear;
  const pressEnter = options.pressEnter === true;
  const submit = options.submit === true;
  const sessionId = options.sessionId || options.sessionContext;
  const deadlineAt = options.deadlineAt;
  const signal = options.signal;
  const dispatchState = {
    textAttempted: false,
    textDispatched: false,
    enterDispatchAttempted: false,
  };
  throwIfAborted(signal, 'before physical fill');
  const executeWithBudget = <R = any>(
    target: chrome.scripting.InjectionTarget,
    fnName: string,
    args: unknown[],
  ) => {
    const timeout = nestedTimeout(deadlineAt);
    return timeout === undefined
      ? executeInPage<R>(target, fnName, args)
      : executeInPage<R>(target, fnName, args, timeout);
  };
  let labelIndex: number | undefined;
  const assertFillTarget = (index: number | undefined, frameId: number) =>
    assertObservedTarget(tabId, index, frameId, options.expectedGuard, undefined, labelIndex);
  const fillIndexedControl = async (
    index: number,
    frameId: number,
    enter: boolean,
    selectValues?: string[],
  ): Promise<IndexedFillReceipt> => {
    await assertFillTarget(index, frameId);
    throwIfAborted(signal, 'before indexed fill');
    assertBudget(deadlineAt, 'before indexed fill');
    const scope =
      frameId || options.frameId !== undefined ? { tabId, frameIds: [frameId] } : { tabId };
    const unknown = (error: string): IndexedFillReceipt => ({
      success: false,
      committed: false,
      status: 'unknown',
      retry: false,
      index,
      error,
    });
    try {
      const [mutation] = await executeWithBudget<IndexedFillReceipt>(scope, 'inPageFillIndex', [
        index,
        textToFill,
        clear !== false,
        ...(enter || selectValues ? [enter, ...(selectValues ? [selectValues] : [])] : []),
      ]);
      if (recordedLocator && mutation?.documentId !== recordingDocumentId) {
        recordedLocator = undefined;
      }
      const outcome = mutation?.result;
      if (typeof outcome?.success !== 'boolean') {
        return unknown('No indexed fill result was returned. Inspect the field before retrying.');
      }
      if (!outcome.success && !outcome.readback) return outcome;

      // Read from the document that received the write. A frame ID can survive navigation.
      const verificationScope = mutation.documentId
        ? { tabId, documentIds: [mutation.documentId] }
        : scope;
      const [read] = await executeWithBudget<ReturnType<typeof inPageVerifyInputCommitment>>(
        verificationScope,
        'inPageVerifyInputCommitment',
        [
          index,
          outcome.readback?.text ?? textToFill,
          ...(outcome.readback?.selectedValues ? [outcome.readback.selectedValues] : []),
        ],
      );
      if (read?.result?.committed !== true) {
        return {
          ...unknown(
            'The requested value could not be verified after fill. Inspect the field before retrying.',
          ),
          pressEnterDispatched: outcome.pressEnterDispatched,
        };
      }
      return {
        ...outcome,
        success: true,
        committed: true,
        diagnostics: undefined,
        submitButtonState: read.result.submitButtonState,
      };
    } catch (error) {
      if (error instanceof TaskCancelledError) throw error;
      rethrowIfDeadlineOrUncertain(error, deadlineAt, 'during indexed fill or verification');
      return unknown(
        `Indexed fill could not be confirmed: ${formatErrorForAgent(error, { maxFrames: 0 })}`,
      );
    }
  };
  const raceInput = <T = any>(_targetTabId: number, method: string, params: object) => {
    throwIfAborted(signal, `before ${method}`);
    assertBudget(
      deadlineAt,
      `before ${method}`,
      dispatchState.textAttempted ? 'unknown' : 'not_started',
    );
    return raceCdp<T>(tabId, method, params, nestedTimeout(deadlineAt));
  };
  throwIfAborted(signal, 'before fill resolution');
  assertBudget(deadlineAt, 'before fill resolution');

  const isNumericIndex =
    typeof target === 'number' || (typeof target === 'string' && /^\d+$/.test(target));
  let numericIndex = isNumericIndex
    ? typeof target === 'number'
      ? target
      : parseInt(target, 10)
    : undefined;
  const explicitSelector = options.selector?.trim() || undefined;
  const isExplicitRef = typeof target === 'string' && /^(?:ref_|e)\d+$/i.test(target);
  const effectiveSelector =
    explicitSelector || (!isNumericIndex && !isExplicitRef ? String(target) : undefined);
  const selectorOrRef = !isNumericIndex ? String(target) : effectiveSelector;
  const blockedFill = (message: string, path?: string): PhysicalFillResult => ({
    success: false,
    committed: false,
    index: numericIndex,
    ref: options.target,
    selector: selectorOrRef,
    filledText: '',
    isTrusted: false,
    method: 'cdp_native',
    status: 'blocked',
    retry: false,
    error: message,
    diagnostics: message,
    resolutionPath: path,
  });

  let targetX: number | undefined;
  let targetY: number | undefined;
  let targetFrameId = options.frameId ?? 0;
  let coords: any = null;
  let resolutionPath: string | undefined;
  let resolutionError: string | undefined;
  let disambiguationWarning: string | undefined;
  let recordedLocator: RecordedLocator | undefined;
  let recordingDocumentId: string | undefined;

  if (numericIndex === undefined && !selectorOrRef && !effectiveSelector && options.coordinate) {
    const hitScope =
      options.frameId !== undefined
        ? { tabId, frameIds: [options.frameId] }
        : { tabId, allFrames: true };
    const hitResults = await executeWithBudget(hitScope, 'inPageSnapCoordinate', [
      Math.round(options.coordinate.x),
      Math.round(options.coordinate.y),
      0,
      true,
      true,
    ]);
    const editableHits = (hitResults ?? []).filter(
      (entry: any) =>
        entry?.result?.targetEditable === true &&
        typeof entry.result.targetIndex === 'number' &&
        entry.result.targetIndex > 0,
    );
    if (editableHits.length === 0) {
      return {
        success: false,
        committed: false,
        filledText: '',
        isTrusted: false,
        method: 'cdp_native',
        error: 'No editable element found at the supplied coordinate',
        resolutionPath: 'coordinate_hit_test',
      };
    }
    if (options.frameId === undefined && editableHits.length > 1) {
      return {
        success: false,
        committed: false,
        filledText: '',
        isTrusted: false,
        method: 'cdp_native',
        error: 'Coordinate hit multiple editable elements across frames; rescan and pass frameId',
        resolutionPath: 'coordinate_hit_test',
      };
    }
    const hit = editableHits[0];
    if (options.frameId !== undefined && (hit.frameId ?? 0) !== options.frameId) {
      return {
        success: false,
        committed: false,
        filledText: '',
        isTrusted: false,
        method: 'cdp_native',
        error: `Coordinate hit-test returned frameId ${hit.frameId ?? 0}, expected ${options.frameId}`,
        resolutionPath: 'coordinate_hit_test',
      };
    }
    numericIndex = hit.result.targetIndex;
    targetFrameId = hit.frameId ?? options.frameId ?? 0;
    resolutionPath = 'coordinate_hit_test';
  }

  // 1. Resolve target coordinates and metadata
  if (numericIndex !== undefined && numericIndex > 0) {
    const scopedTarget =
      options.frameId !== undefined
        ? { tabId, frameIds: [options.frameId] }
        : targetFrameId
          ? { tabId, frameIds: [targetFrameId] }
          : { tabId };
    const coordRes = await executeWithBudget(scopedTarget, 'inPageGetElementCoordinates', [
      numericIndex,
    ]);
    coords = coordRes?.[0]?.result;
    if (!coords?.success && options.frameId === undefined && targetFrameId === 0) {
      const frameResults = await executeWithBudget(
        { tabId, allFrames: true },
        'inPageGetElementCoordinates',
        [numericIndex],
      );
      const match = frameResults.find((r) => r.result?.success);
      if (match?.result) {
        coords = match.result;
        targetFrameId = match.frameId ?? 0;
        if (coords.warning) {
          disambiguationWarning = disambiguationWarning
            ? `${disambiguationWarning}; ${coords.warning}`
            : coords.warning;
        }
        if (coords.scopeHash && typeof numericIndex === 'number') {
          snapshotCacheManager.isScopeValid(tabId, numericIndex, coords.scopeHash);
        }
      }
    }
    // If numeric index lookup failed on dynamic page, fallback to selector resolution
    if (!coords?.success && effectiveSelector) {
      const loc = await resolveTargetLocation(tabId, {
        ref: isExplicitRef ? selectorOrRef : undefined,
        selector: effectiveSelector,
        preferComposer,
        frameId: options.frameId,
      });
      resolutionError = loc.error;
      if (loc.success) {
        if (typeof loc.index === 'number' && loc.index > 0) {
          numericIndex = loc.index;
        }
        coords = {
          success: true,
          x: loc.x,
          y: loc.y,
          value: loc.value,
          tagName: loc.tagName,
          inputType: loc.inputType,
          role: loc.role,
          isComposer: loc.isComposer,
          isEditor: loc.isEditor,
          isSearch: loc.isSearch,
          attributes: loc.attributes,
          frameId: loc.frameId,
        };
        targetFrameId = loc.frameId ?? 0;
        resolutionPath = 'selector_drift_recovery';
      }
    }

    if (coords?.success && typeof coords.x === 'number' && typeof coords.y === 'number') {
      targetX = coords.x;
      targetY = coords.y;
    }
    resolutionPath = resolutionPath || 'numeric_index';
  } else if (selectorOrRef || effectiveSelector) {
    const loc = await resolveTargetLocation(tabId, {
      ref: isExplicitRef ? selectorOrRef : undefined,
      selector: effectiveSelector,
      preferComposer,
      frameId: options.frameId,
    });
    resolutionError = loc.error;
    if (loc.success) {
      if (typeof loc.index === 'number' && loc.index > 0) {
        numericIndex = loc.index;
      }
      coords = {
        success: true,
        x: loc.x,
        y: loc.y,
        value: loc.value,
        tagName: loc.tagName,
        inputType: loc.inputType,
        role: loc.role,
        isComposer: loc.isComposer,
        isEditor: loc.isEditor,
        isSearch: loc.isSearch,
        attributes: loc.attributes,
        frameId: loc.frameId,
      };
      targetFrameId = loc.frameId ?? 0;
      targetX = loc.x;
      targetY = loc.y;
      resolutionPath = loc.resolutionPath || 'unified_locator';
    }
  }

  if (
    numericIndex !== undefined &&
    numericIndex > 0 &&
    explicitSelector &&
    coords?.success &&
    resolutionPath !== 'selector_drift_recovery'
  ) {
    let selectorLoc: Awaited<ReturnType<typeof resolveTargetLocation>>;
    try {
      selectorLoc = await resolveTargetLocation(tabId, {
        selector: explicitSelector,
        preferComposer,
        frameId: options.frameId,
      });
    } catch (error) {
      rethrowIfDeadlineOrUncertain(error, deadlineAt, 'during index/selector agreement check');
      return blockedFill(
        `Index [${numericIndex}] and selector "${explicitSelector}" could not be reconciled: ${formatErrorForAgent(error, { maxFrames: 0 })}`,
        'index_selector_mismatch',
      );
    }
    if (!selectorLoc.success) {
      return blockedFill(
        `Index [${numericIndex}] and selector "${explicitSelector}" could not be reconciled: ${selectorLoc.error || 'selector did not resolve'}; no text was dispatched`,
        'index_selector_mismatch',
      );
    }
    const sameFrame =
      selectorLoc.frameId === undefined ||
      targetFrameId === undefined ||
      selectorLoc.frameId === targetFrameId;
    const selectorHasIndex = typeof selectorLoc.index === 'number' && selectorLoc.index > 0;
    const sameIndex = selectorHasIndex && selectorLoc.index === numericIndex;
    const samePoint =
      typeof targetX === 'number' &&
      typeof targetY === 'number' &&
      Number.isFinite(selectorLoc.x) &&
      Number.isFinite(selectorLoc.y) &&
      Math.abs(selectorLoc.x - targetX) <= 2 &&
      Math.abs(selectorLoc.y - targetY) <= 2;
    // When the selector resolves to an index it must match the requested index
    // exactly; matching only coordinates can sneak an overlay / label mismatch
    // through. Coordinate agreement is the fallback only when no index exists.
    if (!sameFrame || (selectorHasIndex ? !sameIndex : !samePoint)) {
      return blockedFill(
        `Index [${numericIndex}] and selector "${explicitSelector}" resolve to different elements${selectorLoc.index !== undefined ? ` (selector index [${selectorLoc.index}])` : ''}; no text was dispatched`,
        'index_selector_mismatch',
      );
    }
  }

  if (!coords?.success) {
    return {
      success: false,
      committed: false,
      filledText: '',
      isTrusted: false,
      method: 'cdp_native',
      error: resolutionError || coords?.error || 'Cannot resolve fill target',
    };
  }
  if (numericIndex === undefined || numericIndex <= 0) {
    return {
      success: false,
      committed: false,
      filledText: '',
      isTrusted: false,
      method: 'cdp_native',
      status: 'blocked',
      error: 'No live index for the form control. Observe the page again to identify it.',
    };
  }

  if (coords?.success && typeof numericIndex === 'number') {
    const readiness = (
      await executeWithBudget<ActionableResult>(
        targetFrameId ? { tabId, frameIds: [targetFrameId] } : { tabId },
        'inPageWaitForActionable',
        [numericIndex, 'fill'],
      )
    )?.[0];
    const ready = readiness?.result;
    if (!ready?.success) {
      return {
        success: false,
        committed: false,
        filledText: '',
        isTrusted: false,
        method: 'cdp_native',
        error: ready?.error || 'Target is not actionable',
      };
    }
    if (typeof ready.controlIndex === 'number') {
      labelIndex = numericIndex;
      numericIndex = ready.controlIndex;
      coords = ready;
    } else {
      coords = { ...coords, ...ready };
    }
    if (options.recordLocator && !options.coordinate && targetFrameId === 0) {
      recordingDocumentId = readiness?.documentId;
      recordedLocator = await captureRecordedLocator(
        tabId,
        numericIndex,
        readiness?.frameId,
        recordingDocumentId,
        nestedTimeout(deadlineAt),
      );
    }
    targetX = coords.x;
    targetY = coords.y;
    if (targetFrameId !== 0) {
      ({ x: targetX, y: targetY } = await projectFramePoint(tabId, targetFrameId, {
        x: coords.x - (coords.frameOffsetX || 0),
        y: coords.y - (coords.frameOffsetY || 0),
      }));
    }
  }

  // 2. Special widget handling (select, custom combobox/listbox, color, date, range, time, checkbox, radio, file)
  await assertFillTarget(numericIndex, targetFrameId);
  const tagName = coords?.tagName?.toLowerCase();
  const isNativeSelect = tagName === 'select';
  const inputType = coords?.inputType || coords?.attributes?.type;
  const isEditable =
    (tagName === 'input' &&
      /^(text|search|email|url|tel|number|password)$/.test(inputType || 'text')) ||
    tagName === 'textarea' ||
    coords?.attributes?.contenteditable === 'true' ||
    coords?.attributes?.contenteditable === '';
  const selectValues = options.selectValues;

  const isCustomCombobox =
    !isNativeSelect &&
    (selectValues !== undefined ||
      (!isEditable &&
        (coords?.role === 'combobox' ||
          coords?.role === 'listbox' ||
          coords?.attributes?.role === 'combobox' ||
          coords?.attributes?.role === 'listbox' ||
          coords?.attributes?.['aria-haspopup'] === 'listbox')));

  const isSpecialWidget =
    isNativeSelect ||
    isCustomCombobox ||
    [
      'color',
      'date',
      'range',
      'time',
      'datetime-local',
      'month',
      'week',
      'checkbox',
      'radio',
      'file',
    ].includes(inputType);

  if (selectValues && (!selectValues.length || (selectValues.length > 1 && !isNativeSelect))) {
    return {
      success: false,
      committed: false,
      error: selectValues.length
        ? 'Multiple values require an observed native select.'
        : 'Select requires at least one option value.',
      filledText: '',
      isTrusted: false,
      method: 'widget_native',
    };
  }
  if (isSpecialWidget) {
    if (isCustomCombobox) {
      throwIfAborted(signal, 'before custom combobox mutation');
      assertBudget(deadlineAt, 'before custom combobox mutation');
      let comboRes: any;
      try {
        const res = await executeWithBudget(
          targetFrameId !== 0 ? { tabId, frameIds: [targetFrameId] } : { tabId },
          'inPageSelectCustomCombobox',
          [numericIndex, undefined, textToFill, selectValues !== undefined],
        );
        if (recordedLocator && res?.[0]?.documentId !== recordingDocumentId) {
          recordedLocator = undefined;
        }
        comboRes = res?.[0]?.result;
      } catch (error) {
        rethrowIfDeadlineOrUncertain(error, deadlineAt, 'during combobox selection');
        comboRes = { status: 'unknown', error: formatErrorForAgent(error, { maxFrames: 0 }) };
      }

      const comboCommitted = comboRes?.success === true && comboRes?.committed === true;
      const comboError =
        comboRes?.error ||
        comboRes?.diagnostics ||
        (comboRes
          ? 'Custom combobox option was clicked, but the selection was not verified'
          : 'Custom combobox selection produced no in-page result');
      const resObj: PhysicalFillResult = {
        success: comboCommitted,
        committed: comboCommitted,
        index: numericIndex,
        ref: options.target,
        selector: selectorOrRef,
        filledText: comboRes?.selectedText || textToFill,
        isTrusted: false,
        method: 'widget_native',
        tagName: coords?.tagName || 'div',
        inputType: 'combobox',
        resolutionPath,
        diagnostics: comboRes?.diagnostics,
        error: comboCommitted ? undefined : comboError,
        status: comboCommitted ? 'success' : comboRes && !comboRes.status ? 'blocked' : 'unknown',
        ...(comboCommitted ? {} : { retry: false as const }),
      };

      if (submit && resObj.success) {
        await handleAutoSubmit(
          tabId,
          resObj,
          options.submitTarget!,
          sessionId,
          deadlineAt,
          signal,
          options.taskId,
        );
      }
      receipt?.markDispatched();
      if (handoverTracker) {
        const handoverWindowMs = resObj.autoSubmitHandled
          ? 0
          : Math.min(800, Math.max(0, remainingBudget(deadlineAt) ?? 800));
        const handover =
          (await handoverTracker.waitForHandover(handoverWindowMs)) ??
          resObj.submitResult?.tabHandover;
        if (handover) {
          resObj.tabHandover = handover;
        }
      }
      if (recordedLocator && resObj.success && resObj.committed) {
        resObj.recordedLocator = recordedLocator;
      }
      return resObj;
    }

    const outcome = await fillIndexedControl(
      numericIndex,
      targetFrameId,
      false,
      selectValues && selectValues.length > 1 ? selectValues : undefined,
    );
    const resObj: PhysicalFillResult = {
      success: outcome.success && outcome.committed === true,
      committed: outcome.committed === true,
      index: numericIndex,
      ref: options.target,
      selector: selectorOrRef,
      filledText: textToFill,
      isTrusted: false,
      method: 'widget_native',
      tagName: coords?.tagName,
      inputType: coords?.inputType,
      submitButtonState: outcome.submitButtonState,
      resolutionPath,
      diagnostics: outcome.diagnostics || outcome.error,
      error: outcome.error,
      ...(outcome.status === 'unknown' ? { status: 'unknown', retry: false } : {}),
    };

    if (submit && resObj.success) {
      await handleAutoSubmit(
        tabId,
        resObj,
        options.submitTarget!,
        sessionId,
        deadlineAt,
        signal,
        options.taskId,
      );
    }
    receipt?.markDispatched();
    if (handoverTracker) {
      const handoverWindowMs = resObj.autoSubmitHandled
        ? 0
        : Math.min(800, Math.max(0, remainingBudget(deadlineAt) ?? 800));
      const handover =
        (await handoverTracker.waitForHandover(handoverWindowMs)) ??
        resObj.submitResult?.tabHandover;
      if (handover) {
        resObj.tabHandover = handover;
      }
    }
    if (recordedLocator && resObj.success && resObj.committed) {
      resObj.recordedLocator = recordedLocator;
    }
    return resObj;
  }

  // 3. Disambiguation check (Search input vs multi-line post text)
  const isSearchTarget = Boolean(
    coords?.isSearch ||
    coords?.inputType === 'search' ||
    /(search|query|find|sousuo|搜索|查找)/i.test(
      `${coords?.attributes?.name || ''} ${coords?.attributes?.id || ''} ${coords?.attributes?.['aria-label'] || ''} ${coords?.attributes?.placeholder || ''}`,
    ),
  );
  const isMultiLineOrPostText =
    textToFill.includes('\n') ||
    textToFill.length > 60 ||
    /(http|#|@|tweet|post|reply|thread)/i.test(textToFill);

  if (isSearchTarget && isMultiLineOrPostText) {
    const searchNotice = `[Input Disambiguation Notice] Targeted element [${target}] appears to be a search input (searchbox), but the filled text looks like a multi-line post or comment. If you intended to post or reply, verify with browserpaw observe to target the [composer] element instead.`;
    disambiguationWarning = disambiguationWarning
      ? `${disambiguationWarning}; ${searchNotice}`
      : searchNotice;
    console.warn(`[performPhysicalFill] ${disambiguationWarning}`);
  }

  // 4. Try CDP native mouse click + Input.insertText (isTrusted: true)
  let outcome: any = null;
  let filledViaCdp = false;
  let appendBaseValue: string | undefined =
    clear === false
      ? typeof coords?.value === 'string'
        ? coords.value
        : typeof coords?.text === 'string'
          ? coords.text
          : ''
      : undefined;
  let expectedCommitment = clear === false ? `${appendBaseValue ?? ''}${textToFill}` : textToFill;

  if (coords?.success && typeof targetX === 'number' && typeof targetY === 'number') {
    throwIfAborted(signal, 'before CDP focus click');
    assertBudget(deadlineAt, 'before CDP focus click');
    const fillNote = formatAgentCursorAction('fill', coords);
    let cursorArrival: Promise<void> | null = animateAgentCursor(tabId, targetX, targetY, {
      waitForArrival: false,
      actionNote: fillNote,
    });

    const isKnownEmpty =
      (typeof coords.value === 'string' && coords.value === '') ||
      (coords.value === undefined && (!coords.text || coords.text.trim() === ''));

    let verification: any = null;

    // Phase M1 Instantaneous Occlusion Circuit Breaker & Live Target Re-resolution
    if (numericIndex !== undefined && numericIndex > 0) {
      const occResult = (
        await executeWithBudget(
          targetFrameId !== 0 ? { tabId, frameIds: [targetFrameId] } : { tabId },
          'inPageCheckOcclusion',
          [{ node: numericIndex, kind: 'fill' }],
        )
      )?.[0];
      if (occResult && !occResult.result) {
        // If occlusion check failed on index, attempt selector re-resolution if available
        if (effectiveSelector) {
          try {
            const freshLoc = await resolveTargetLocation(tabId, {
              ref: isExplicitRef ? selectorOrRef : undefined,
              selector: effectiveSelector,
              preferComposer,
              frameId: options.frameId,
            });
            if (
              freshLoc.success &&
              typeof freshLoc.x === 'number' &&
              typeof freshLoc.y === 'number'
            ) {
              recordedLocator = undefined;
              targetX = freshLoc.x;
              targetY = freshLoc.y;
              if (typeof freshLoc.index === 'number') numericIndex = freshLoc.index;
            } else {
              throw new StalePageError(
                `Element target [${numericIndex}] is occluded by an overlay, out of viewport, or detached from DOM.`,
              );
            }
          } catch (e) {
            if (e instanceof StalePageError) throw e;
            throw new StalePageError(
              `Element target [${numericIndex}] is occluded by an overlay, out of viewport, or detached from DOM.`,
            );
          }
        } else {
          throw new StalePageError(
            `Element target [${numericIndex}] is occluded by an overlay, out of viewport, or detached from DOM.`,
          );
        }
      }
      const occRes = occResult?.result;
      if (occRes && typeof occRes.x === 'number' && typeof occRes.y === 'number') {
        let occX: number = occRes.x;
        let occY: number = occRes.y;
        if (targetFrameId !== 0) {
          ({ x: occX, y: occY } = await projectFramePoint(tabId, targetFrameId, {
            x: occX,
            y: occY,
          }));
        }
        if (targetX !== occX || targetY !== occY) {
          targetX = occX;
          targetY = occY;
          cursorArrival = animateAgentCursor(tabId, occX, occY, {
            waitForArrival: false,
            immediate: false,
          });
        }
      }
    } else if (effectiveSelector || selectorOrRef) {
      try {
        const freshLoc = await resolveTargetLocation(tabId, {
          ref: isExplicitRef ? selectorOrRef : undefined,
          selector: effectiveSelector,
          preferComposer,
          frameId: options.frameId,
        });
        if (freshLoc.success && typeof freshLoc.x === 'number' && typeof freshLoc.y === 'number') {
          if (targetX !== freshLoc.x || targetY !== freshLoc.y) {
            targetX = freshLoc.x;
            targetY = freshLoc.y;
            cursorArrival = animateAgentCursor(tabId, targetX, targetY, {
              waitForArrival: false,
              immediate: false,
            });
          }
          if (typeof freshLoc.index === 'number') numericIndex = freshLoc.index;
        }
      } catch {}
    }

    if (cursorArrival) {
      await cursorArrival;
      cursorArrival = null;
    }
    try {
      throwIfAborted(signal, 'before CDP fill mutation');
      assertBudget(deadlineAt, 'before CDP fill mutation');
      await cdpSessionManager.withSession(tabId, 'fill-core', async () => {
        // Humanized micro-trajectory (bounded tightly within proximity window).
        // Background tabs throttle mouseMoved to ~1Hz, so collapse to a single
        // direct point to avoid multi-second latency.
        const tabActive = await isTabActiveForMotion(tabId);
        if (!tabActive) {
          recordMousePosition(tabId, { x: targetX!, y: targetY! });
        } else {
          const startX = Math.max(0, targetX! - (15 + Math.floor(Math.random() * 15)));
          const startY = Math.max(0, targetY! - (10 + Math.floor(Math.random() * 12)));
          const points = computeHumanizedPoints(startX, startY, targetX!, targetY!, 3);
          for (const pt of points) {
            await raceInput(tabId, 'Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x: pt.x,
              y: pt.y,
            });
            await delayWithinBudget(10, deadlineAt);
          }
        }

        // Mouse click to focus
        await animateAgentCursorClick(tabId, targetX, targetY, fillNote);
        let focusPressDispatched = false;
        await dispatchActionPress(
          async (eventParams) => {
            if (eventParams.type === 'mousePressed') {
              await assertFillTarget(numericIndex, targetFrameId);
              throwIfAborted(signal, 'after observed fill target validation');
              focusPressDispatched = true;
            }
            if (options.expectedGuard !== undefined && !focusPressDispatched) return;
            return raceInput(tabId, 'Input.dispatchMouseEvent', eventParams);
          },
          {
            type: 'mousePressed',
            x: targetX,
            y: targetY,
            button: 'left',
            buttons: 1,
            clickCount: 1,
          },
          () => delayWithinBudget(35, deadlineAt),
        );

        // Click settling pause for composers
        await delayWithinBudget(50, deadlineAt);

        // Active Element Focus Guard: strictly verify via in-page check that document.activeElement is target
        const focusEvidence = (
          await executeWithBudget(
            targetFrameId !== 0 ? { tabId, frameIds: [targetFrameId] } : { tabId },
            'inPageVerifyActiveElement',
            [numericIndex, effectiveSelector || selectorOrRef],
          )
        )?.[0];
        const focusCheck = focusEvidence?.result;
        if (recordedLocator && focusEvidence?.documentId !== recordingDocumentId) {
          recordedLocator = undefined;
        }

        if (focusCheck && focusCheck.isFocused === false) {
          throw new FocusVerificationError(
            focusCheck.error ||
              `Focus verification failed: target element [${target}] could not be focused (activeElement is <${focusCheck.activeTag || 'unknown'}>). Aborting typing to prevent misdirected input.`,
          );
        }

        if (clear === false && numericIndex !== undefined) {
          if (coords?.inputType === 'number') {
            throw new Error('Number inputs require the synthetic append path');
          }
          const prepared = (
            await executeWithBudget(
              targetFrameId !== 0 ? { tabId, frameIds: [targetFrameId] } : { tabId },
              'inPagePrepareAppend',
              [numericIndex],
            )
          )?.[0]?.result;
          if (!prepared?.success) {
            throw new Error(
              prepared?.error || `Cannot prepare element [${numericIndex}] for append`,
            );
          }
          appendBaseValue = String(prepared.currentValue ?? '');
          expectedCommitment = `${appendBaseValue}${textToFill}`;
        }

        if (clear === true || (clear !== false && !isKnownEmpty)) {
          await dispatchNativeSelectAll(tabId, nestedTimeout(deadlineAt));
          if (!textToFill) {
            dispatchState.textAttempted = true;
            await raceInput(tabId, 'Input.dispatchKeyEvent', {
              type: 'rawKeyDown',
              windowsVirtualKeyCode: 8,
              key: 'Backspace',
              code: 'Backspace',
            });
            dispatchState.textDispatched = true;
            await raceInput(tabId, 'Input.dispatchKeyEvent', {
              type: 'keyUp',
              windowsVirtualKeyCode: 8,
              key: 'Backspace',
              code: 'Backspace',
            });
          }
        }

        // Whole-text insertion preserves linebreaks without triggering Enter handlers.
        if (textToFill) {
          dispatchState.textAttempted = true;
          await raceInput(tabId, 'Input.insertText', { text: String(textToFill) });
          dispatchState.textDispatched = true;
        }

        // Settle React/Vue microtasks
        await delayWithinBudget(40, deadlineAt);

        // True Input Commitment verification
        if (numericIndex !== undefined) {
          try {
            const vRes = await executeWithBudget(
              targetFrameId !== 0 ? { tabId, frameIds: [targetFrameId] } : { tabId },
              'inPageVerifyInputCommitment',
              [numericIndex, expectedCommitment],
            );
            verification = vRes?.[0]?.result;
            if (recordedLocator && vRes?.[0]?.documentId !== recordingDocumentId) {
              recordedLocator = undefined;
            }
          } catch (verifyErr) {
            rethrowIfDeadlineOrUncertain(
              verifyErr,
              deadlineAt,
              'during initial commitment verification',
            );
          }

          if (!verification || typeof verification.committed !== 'boolean') {
            throw new PostDispatchCommitmentError(
              'Input verification returned no committed state after native editing; not retrying',
              verification,
            );
          }

          if (verification && verification.committed === false) {
            await new Promise((r) => setTimeout(r, 60));
            try {
              const retryRes = await executeWithBudget(
                targetFrameId !== 0 ? { tabId, frameIds: [targetFrameId] } : { tabId },
                'inPageVerifyInputCommitment',
                [numericIndex, expectedCommitment],
              );
              if (retryRes?.[0]?.result) {
                verification = retryRes[0].result;
                if (recordedLocator && retryRes[0].documentId !== recordingDocumentId) {
                  recordedLocator = undefined;
                }
              }
            } catch (retryErr) {
              rethrowIfDeadlineOrUncertain(
                retryErr,
                deadlineAt,
                'during commitment verification retry',
              );
            }
          }

          if (verification && verification.committed === false) {
            throw new PostDispatchCommitmentError(
              `Input commitment failed after native editing (observed length ${verification.currentValue?.length ?? 0}, expected length ${expectedCommitment.length}, committed=false); not retrying`,
              verification,
            );
          }
        }

        // pressEnter if requested
        if (pressEnter) {
          assertBudget(
            deadlineAt,
            'before pressEnter mutation',
            dispatchState.textAttempted ? 'unknown' : 'not_started',
          );
          dispatchState.enterDispatchAttempted = true;
          let keyDownError: unknown;
          let keyUpError: unknown;
          try {
            await raceInput(tabId, 'Input.dispatchKeyEvent', {
              type: 'keyDown',
              key: 'Enter',
              code: 'Enter',
              text: '\r',
              unmodifiedText: '\r',
              windowsVirtualKeyCode: 13,
              nativeVirtualKeyCode: 13,
            });
          } catch (error) {
            keyDownError = error;
          } finally {
            try {
              // Cleanup must run even after an abort/deadline. Use a direct CDP
              // race rather than raceInput so budget checks cannot skip keyUp.
              await raceCdp(
                tabId,
                'Input.dispatchKeyEvent',
                {
                  type: 'keyUp',
                  key: 'Enter',
                  code: 'Enter',
                  windowsVirtualKeyCode: 13,
                  nativeVirtualKeyCode: 13,
                },
                1000,
              );
            } catch (error) {
              keyUpError = error;
            }
          }
          if (keyDownError) {
            if (keyUpError) {
              console.warn('Enter keyUp cleanup failed after keyDown error:', keyUpError);
            }
            throw keyDownError;
          }
          if (keyUpError) throw keyUpError;
        }
      });

      outcome = {
        success: true,
        committed: true,
        index: numericIndex,
        ref: options.target,
        selector: selectorOrRef,
        filledText: textToFill,
        isTrusted: true,
        method: 'cdp_native',
        tagName: coords?.tagName,
        inputType: coords?.inputType,
        isComposer: coords?.isComposer,
        isEditor: coords?.isEditor,
        isSearch: coords?.isSearch,
        submitButtonState: verification?.submitButtonState,
        disambiguationWarning,
        resolutionPath,
        ...(pressEnter ? { pressEnterDispatched: true } : {}),
      };
      filledViaCdp = true;
    } catch (cdpErr) {
      if (cdpErr instanceof TaskCancelledError) {
        throw cdpErr;
      }
      if (cdpErr instanceof FillDeadlineExceededError) {
        throw cdpErr;
      }
      if (cdpErr instanceof FocusVerificationError) {
        return {
          success: false,
          committed: false,
          index: numericIndex,
          ref: options.target,
          selector: selectorOrRef,
          filledText: textToFill,
          isTrusted: false,
          method: 'cdp_native',
          error: cdpErr.message,
          diagnostics: cdpErr.message,
          resolutionPath,
        };
      }
      if (cdpErr instanceof PostDispatchCommitmentError) {
        const diagnostics = cdpErr.message;
        return {
          success: false,
          committed: false,
          index: numericIndex,
          ref: options.target,
          selector: selectorOrRef,
          filledText: textToFill,
          isTrusted: false,
          method: 'cdp_native',
          status: 'unknown',
          retry: false,
          error: cdpErr.message,
          diagnostics,
          resolutionPath,
        };
      }
      if (cdpErr instanceof DialogOpenedError) {
        throw cdpErr;
      }
      if (cdpErr instanceof StalePageError) {
        throw cdpErr;
      }
      if (isCdpOutcomeUncertainError(cdpErr)) {
        // The native fill may already have committed; a synthetic retry could
        // concatenate the same text, so fail closed instead.
        if (clear === false) {
          const message =
            'Append input outcome is unknown after dispatch; inspect the field and do not retry';
          return {
            success: false,
            committed: false,
            index: numericIndex,
            ref: options.target,
            selector: selectorOrRef,
            filledText: textToFill,
            isTrusted: false,
            method: 'cdp_native',
            status: 'unknown',
            retry: false,
            error: message,
            diagnostics: message,
            resolutionPath,
          };
        }
        throw cdpErr;
      }
      if (dispatchState.textAttempted && !dispatchState.textDispatched) {
        const diagnostics = formatErrorForAgent(cdpErr, { maxFrames: 0 });
        return {
          success: false,
          committed: false,
          index: numericIndex,
          ref: options.target,
          selector: selectorOrRef,
          filledText: textToFill,
          isTrusted: false,
          method: 'cdp_native',
          status: 'unknown',
          retry: false,
          error: `Input dispatch outcome is unknown: ${diagnostics}; inspect the field before retrying`,
          diagnostics,
          resolutionPath,
        };
      }
      if (dispatchState.textDispatched) {
        const observedLength =
          typeof verification?.currentValue === 'string'
            ? verification.currentValue.length
            : 'unknown';
        return {
          success: false,
          committed: false,
          index: numericIndex,
          ref: options.target,
          selector: selectorOrRef,
          filledText: textToFill,
          isTrusted: false,
          method: 'cdp_native',
          status: 'unknown',
          retry: false,
          error: `Text was dispatched, but post-dispatch validation failed (observed length ${observedLength}, expected length ${expectedCommitment.length}); not retrying`,
          diagnostics: `Text was dispatched, but post-dispatch validation failed (observed length ${observedLength}, expected length ${expectedCommitment.length}); not retrying`,
          resolutionPath,
        };
      }
      if (dispatchState.enterDispatchAttempted) {
        // Enter was already dispatched (or its keyUp failed); a synthetic
        // inPageFillIndex(..., pressEnter) retry would press Enter a second
        // time. Fail closed instead of double-submitting.
        const diagnostics = formatErrorForAgent(cdpErr, { maxFrames: 0 });
        return {
          success: false,
          committed: false,
          index: numericIndex,
          ref: options.target,
          selector: selectorOrRef,
          filledText: textToFill,
          isTrusted: false,
          method: 'cdp_native',
          status: 'unknown',
          retry: false,
          error: `Enter was dispatched but its outcome is unknown: ${diagnostics}; inspect the page before retrying`,
          diagnostics,
          resolutionPath,
        };
      }
      console.warn(
        `[performPhysicalFill] CDP native fill failed on target [${target}], falling back to inPageFillIndex:`,
        cdpErr,
      );
    }
  }

  // Acknowledged and uncertain edits are both terminal. Only native preparation can fall back.
  if (!filledViaCdp && numericIndex !== undefined && !dispatchState.enterDispatchAttempted) {
    outcome = {
      ...(await fillIndexedControl(numericIndex, targetFrameId, pressEnter)),
      method: 'synthetic_inpage',
    };
  }

  if (!outcome || !outcome.success || outcome.committed === false) {
    return {
      success: false,
      committed: false,
      index: numericIndex,
      ref: options.target,
      selector: selectorOrRef,
      filledText: textToFill,
      isTrusted: false,
      method: 'synthetic_inpage',
      error:
        outcome?.error ||
        outcome?.diagnostics ||
        `Failed to commit text into element target [${target}]`,
      diagnostics: outcome?.diagnostics,
      resolutionPath,
      ...(outcome?.status === 'unknown' ? { status: 'unknown', retry: false } : {}),
      ...(outcome?.pressEnterDispatched ? { pressEnterDispatched: true } : {}),
    };
  }

  const resObj: PhysicalFillResult = {
    success: true,
    committed: true,
    index: numericIndex,
    ref: options.target,
    selector: selectorOrRef,
    filledText: textToFill,
    isTrusted: Boolean(outcome.isTrusted),
    method: outcome.method || 'cdp_native',
    tagName: coords?.tagName || outcome.tagName,
    inputType: coords?.inputType || outcome.inputType,
    isComposer: coords?.isComposer || outcome.isComposer,
    isEditor: coords?.isEditor || outcome.isEditor,
    isSearch: coords?.isSearch || outcome.isSearch,
    submitButtonState: outcome.submitButtonState,
    submitted: outcome.submitted,
    submitMethod: outcome.submitMethod,
    submitResult: outcome.submitResult,
    pressEnterDispatched: outcome.pressEnterDispatched,
    disambiguationWarning,
    resolutionPath,
  };

  // 6. Handle auto-submit if requested (and not already submitted via pressEnter)
  if (submit && resObj.success && !resObj.submitted) {
    await handleAutoSubmit(
      tabId,
      resObj,
      options.submitTarget!,
      sessionId,
      deadlineAt,
      signal,
      options.taskId,
    );
  }

  receipt?.markDispatched();
  if (handoverTracker) {
    const handoverWindowMs = resObj.autoSubmitHandled
      ? 0
      : Math.min(800, Math.max(0, remainingBudget(deadlineAt) ?? 800));
    const handover =
      (await handoverTracker.waitForHandover(handoverWindowMs)) ?? resObj.submitResult?.tabHandover;
    if (handover) {
      resObj.tabHandover = handover;
    }
  }

  if (recordedLocator && resObj.success && resObj.committed) {
    resObj.recordedLocator = recordedLocator;
  }
  return resObj;
}

/**
 * Dispatches the caller-specified submit target through the normal trusted
 * click path. A failed or unknown click is never converted into Enter.
 */
async function handleAutoSubmit(
  tabId: number,
  result: PhysicalFillResult,
  submitTarget: NonNullable<PhysicalFillOptions['submitTarget']>,
  sessionId?: string,
  deadlineAt?: number,
  signal?: AbortSignal,
  taskId?: string,
): Promise<void> {
  result.autoSubmitHandled = true;
  if (result.submitted) return;

  try {
    throwIfAborted(signal, 'before explicit submit');
    assertBudget(deadlineAt, 'before explicit submit');
    const { clickTool } = await import('./interaction');
    const { ref, ...submitArgs } = submitTarget;
    const explicitTarget: Record<string, unknown> =
      typeof ref === 'number' && submitArgs.index === undefined
        ? { ...submitArgs, index: ref }
        : { ...submitTarget };
    const clickResult = await withDeadline(
      clickTool.execute(
        {
          ...explicitTarget,
          tabId,
          sessionId,
          ...(typeof deadlineAt === 'number' ? { expectedDeadlineAt: deadlineAt } : {}),
        },
        { signal, taskId },
      ),
      deadlineAt,
      'during explicit submit click',
    );

    const rawText = clickResult.content[0]?.type === 'text' ? clickResult.content[0].text : '';
    let submitSummary: any = rawText;
    try {
      submitSummary = JSON.parse(rawText);
    } catch {}
    const outcomeUnknown =
      submitSummary &&
      typeof submitSummary === 'object' &&
      (submitSummary.status === 'unknown' ||
        (submitSummary.requestDispatched === true &&
          submitSummary.success === false &&
          submitSummary.status !== 'blocked' &&
          submitSummary.status !== 'cancelled'));
    const outcomeFailed =
      clickResult.isError ||
      (submitSummary &&
        typeof submitSummary === 'object' &&
        (submitSummary.success === false || submitSummary.status === 'blocked'));

    result.submitMethod = 'click';
    result.submittedButtonIndex = submitTarget.index;
    result.submitResult = submitSummary || clickResult;
    if (typeof (clickResult as any).receipt !== 'undefined') {
      (result as any).submitReceipt = (clickResult as any).receipt;
    }

    if (outcomeUnknown) {
      result.success = false;
      result.status = 'unknown';
      result.retry = false;
      result.submitted = false;
      result.submitResult = {
        ...(submitSummary && typeof submitSummary === 'object' ? submitSummary : {}),
        success: false,
        status: 'unknown',
        retry: false,
      };
      return;
    }

    if (outcomeFailed) {
      result.success = false;
      result.status = 'blocked';
      result.submitted = false;
      result.submitResult = {
        ...(submitSummary && typeof submitSummary === 'object'
          ? submitSummary
          : { message: rawText }),
        success: false,
        status: 'blocked',
      };
      return;
    }

    // Click dispatch is known. This still does not claim server-side or
    // business acceptance; callers must verify the resulting page state.
    result.submitted = true;
  } catch (error) {
    if (error instanceof FillDeadlineExceededError) {
      result.success = false;
      result.status = error.outcome === 'not_started' ? 'timeout' : 'unknown';
      result.timedOut = true;
      result.deadlineExceeded = true;
      result.submitted = false;
      result.retry = false;
      result.submitMethod = 'click';
      result.submitResult = {
        success: false,
        status: result.status,
        retry: false,
        timedOut: true,
        message: error.message,
      };
      return;
    }
    throw error;
  }
}
