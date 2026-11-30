import type { ToolResult } from '@/common/tool-handler';
import { sanitizeAndLimitOutput } from '@/utils/output-sanitizer';

type ExecutionEngine = 'cdp' | 'scripting';

type ErrorKind =
  | 'debugger_conflict'
  | 'timeout'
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

interface JavaScriptToolResult {
  success: boolean;
  tabId: number;
  engine: ExecutionEngine;
  status?: 'unknown';
  outcome?: 'unknown';
  retry?: false;
  result?: string;
  resultValue?: Record<string, unknown> | unknown[];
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
};

export type ExecutionResult = ExecutionSuccess | ExecutionFailure;

export function formatEvaluationResult(
  engine: ExecutionEngine,
  value: unknown,
  maxBytes: number,
): ExecutionSuccess {
  const sanitized = sanitizeAndLimitOutput(value, { maxBytes });
  const { text, truncated, redacted } = sanitized;
  // Only use the complete, sanitized JSON. A user string can itself look like JSON.
  const hasStructuredValue =
    !truncated &&
    value !== null &&
    typeof value === 'object' &&
    (text.startsWith('{') || text.startsWith('['));
  return {
    ok: true,
    engine,
    output: text,
    resultValue: hasStructuredValue ? JSON.parse(text) : undefined,
    truncated,
    redacted,
  };
}

export function markOutcomeUnknown(result: ExecutionFailure): ExecutionFailure {
  const message = result.error.message;
  return {
    ...result,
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
): ToolResult {
  const payload: JavaScriptToolResult = {
    success: true,
    tabId,
    engine: result.engine,
    result: result.output,
    resultValue: result.resultValue,
    truncated: result.truncated || undefined,
    redacted: result.redacted || undefined,
    warnings: warnings?.length ? warnings : undefined,
    metrics: { elapsedMs: Math.round(performance.now() - startTime) },
    refBridge:
      refBridge && (refBridge.candidateCount > 0 || refBridge.capped) ? refBridge : undefined,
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
): ToolResult {
  const payload: JavaScriptToolResult = {
    success: false,
    tabId,
    engine: result.engine,
    status: result.status,
    outcome: result.outcome,
    retry: result.retry,
    error: result.error,
    warnings: warnings?.length ? warnings : undefined,
    metrics: { elapsedMs: Math.round(performance.now() - startTime) },
    refBridge:
      refBridge && (refBridge.candidateCount > 0 || refBridge.capped) ? refBridge : undefined,
  };

  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError: true,
  };
}
