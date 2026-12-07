import type { ToolResult } from '@/common/tool-handler';
import type { NavigationState } from '@/utils/action-navigation';
import type { ChainedSnapshotSummary } from '@/utils/delta-helper';
import { sanitizeAndLimitOutput } from '@/utils/output-sanitizer';
import {
  decodeEvaluationValue,
  encodeEvaluationValue,
  type EvaluationResultMeta,
} from './javascript-value';

type ExecutionEngine = 'cdp' | 'scripting';

type ErrorKind =
  | 'debugger_conflict'
  | 'timeout'
  | 'cancelled'
  | 'syntax_error'
  | 'runtime_error'
  | 'cdp_error'
  | 'scripting_error';

export interface ExecutionError {
  kind: ErrorKind;
  message: string;
  details?: {
    url?: string;
    lineNumber?: number;
    columnNumber?: number;
  };
}

export interface RefBridgeDiagnostic {
  explicitRefCount: number;
  numericRefCount: number;
  candidateCount: number;
  capped: boolean;
  droppedCount: number;
}

interface ExecutionMetrics {
  elapsedMs: number;
}

export interface EvaluationEffects {
  previousUrl?: string;
  currentUrl?: string;
  urlChanged?: boolean;
  navigation?: NavigationState;
  chainedSnapshot?: ChainedSnapshotSummary;
  observationWarning?: string;
}

interface JavaScriptToolResult extends Omit<EvaluationEffects, 'observationWarning'> {
  success: boolean;
  tabId: number;
  engine: ExecutionEngine;
  status?: 'unknown';
  outcome?: 'unknown';
  retry?: false;
  result?: string;
  resultValue?: Record<string, unknown> | unknown[] | string | number | boolean | null;
  resultMeta?: EvaluationResultMeta;
  truncated?: boolean;
  redacted?: boolean;
  warnings?: string[];
  error?: ExecutionError;
  metrics?: ExecutionMetrics;
  refBridge?: RefBridgeDiagnostic;
}

// Discriminated union for execution results
export type ExecutionSuccess = {
  ok: true;
  engine: ExecutionEngine;
  output: string;
  resultValue?: JavaScriptToolResult['resultValue'];
  resultMeta: EvaluationResultMeta;
  truncated: boolean;
  redacted: boolean;
};

export type ExecutionFailure = {
  ok: false;
  engine: ExecutionEngine;
  error: ExecutionError;
  status?: 'unknown';
  outcome?: 'unknown';
  retry?: false;
  dispatched?: true;
};

export type ExecutionResult = ExecutionSuccess | ExecutionFailure;

export function formatEvaluationResult(
  engine: ExecutionEngine,
  value: unknown,
  maxBytes: number,
  remoteMeta?: EvaluationResultMeta,
): ExecutionSuccess {
  const decoded = decodeEvaluationValue(value);
  const encoded = decoded.meta || remoteMeta ? undefined : encodeEvaluationValue(decoded.value);
  const meta = decoded.meta ?? remoteMeta ?? encoded!.resultMeta;
  const sanitized = sanitizeAndLimitOutput(encoded ? encoded.value : decoded.value, { maxBytes });
  const { text, truncated, redacted } = sanitized;
  const caps = [...new Set([...(meta.capsHit ?? []), ...(sanitized.capsHit ?? [])])];
  // Only use the complete, sanitized JSON. A user string can itself look like JSON.
  const hasStructuredValue =
    !truncated &&
    (meta.valueType === 'object' || meta.valueType === 'array') &&
    (text.startsWith('{') || text.startsWith('['));
  const resultValue = hasStructuredValue
    ? JSON.parse(text)
    : !truncated &&
        meta.valueType === 'number' &&
        typeof decoded.value === 'number' &&
        Number.isFinite(decoded.value)
      ? decoded.value
      : !truncated &&
          (meta.valueType === 'boolean' || meta.valueType === 'null') &&
          (typeof decoded.value === 'boolean' || decoded.value === null)
        ? decoded.value
        : undefined;
  return {
    ok: true,
    engine,
    output: text,
    resultValue,
    resultMeta: {
      ...meta,
      structuralTruncated: meta.structuralTruncated || caps.length > 0,
      ...(caps.length ? { capsHit: caps } : {}),
    },
    truncated,
    redacted,
  };
}

export function markOutcomeUnknown(result: ExecutionFailure): ExecutionFailure {
  const message = result.error.message;
  return {
    ...result,
    dispatched: true,
    status: 'unknown',
    outcome: 'unknown',
    retry: false,
    error: {
      ...result.error,
      message: /outcome unknown/i.test(message)
        ? message
        : `JavaScript outcome unknown; do not replay: ${message}`,
    },
  };
}

export function buildJavaScriptSuccessResponse(
  tabId: number,
  result: ExecutionSuccess,
  startTime: number,
  warnings?: string[],
  refBridge?: RefBridgeDiagnostic,
  effects?: EvaluationEffects,
): ToolResult {
  const { observationWarning, ...observed } = effects ?? {};
  const receiptWarnings = observationWarning ? [...(warnings ?? []), observationWarning] : warnings;
  const payload: JavaScriptToolResult = {
    success: true,
    tabId,
    engine: result.engine,
    result: result.output,
    resultValue: result.resultValue,
    resultMeta: result.resultMeta,
    truncated: result.truncated || undefined,
    redacted: result.redacted || undefined,
    warnings: receiptWarnings?.length ? receiptWarnings : undefined,
    metrics: { elapsedMs: Math.round(performance.now() - startTime) },
    refBridge:
      refBridge && (refBridge.candidateCount > 0 || refBridge.capped) ? refBridge : undefined,
    ...observed,
  };

  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError: false,
  };
}

export function buildJavaScriptErrorResponse(
  tabId: number,
  result: ExecutionFailure,
  startTime: number,
  warnings?: string[],
  refBridge?: RefBridgeDiagnostic,
  effects?: EvaluationEffects,
): ToolResult {
  const { observationWarning, ...observed } = effects ?? {};
  const receiptWarnings = observationWarning ? [...(warnings ?? []), observationWarning] : warnings;
  const payload: JavaScriptToolResult = {
    success: false,
    tabId,
    engine: result.engine,
    status: result.status,
    outcome: result.outcome,
    retry: result.retry,
    error: result.error,
    warnings: receiptWarnings?.length ? receiptWarnings : undefined,
    metrics: { elapsedMs: Math.round(performance.now() - startTime) },
    refBridge:
      refBridge && (refBridge.candidateCount > 0 || refBridge.capped) ? refBridge : undefined,
    ...observed,
  };

  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError: true,
  };
}
