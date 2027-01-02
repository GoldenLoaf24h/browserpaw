/**
 * JavaScript Tool - CDP Runtime.evaluate with fallback
 *
 * Execute JavaScript in the browser tab and return the result.
 * - Primary: CDP Runtime.evaluate (supports awaitPromise + returnByValue)
 * - Fallback: chrome.scripting.executeScript (when debugger is busy)
 *
 * Features:
 * - Async code support (top-level await via async wrapper)
 * - Output sanitization (sensitive data redaction)
 * - Output truncation (configurable max bytes)
 * - Timeout handling
 * - Detailed error classification
 */

import { createErrorResponse, type ToolCallContext, type ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { assertTaskDomainUrl, TOOL_NAMES } from 'chrome-mcp-shared';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { TaskCancelledError, throwIfAborted } from '@/utils/action-abort';
import { watchActionNavigation } from '@/utils/action-navigation';
import {
  assertTabInjectable,
  ExpectedPageRestrictionError,
  isRestrictedChromeUrl,
  restrictedUrlErrorMessage,
  logUnexpectedToolError,
} from '@/utils/restricted-url';
import { DEFAULT_MAX_OUTPUT_BYTES, sanitizeText } from '@/utils/output-sanitizer';
import {
  DialogOpenedError,
  createDialogInterruptResponse,
  isCdpDispatchTimeoutError,
  raceCdp,
} from '@/utils/race-cdp';
import { detectSingleExpression, prepareUserCodeBody } from './js-code-analyzer';
import {
  captureEvaluationBaseline,
  evaluationNavigation,
  observeEvaluationEffects,
  readEvaluationFrame,
} from './javascript-effects';

import { MCP_INPAGE_HELPERS } from './javascript-page-helpers';
import { encodeEvaluationValue, type EvaluationResultMeta } from './javascript-value';
import {
  buildJavaScriptErrorResponse,
  buildJavaScriptSuccessResponse,
  formatEvaluationResult,
  markOutcomeUnknown,
  type EvaluationEffects,
  type ExecutionError,
  type ExecutionFailure,
  type ExecutionResult,
  type RefBridgeDiagnostic,
} from './javascript-result';

export { detectSingleExpression, MCP_INPAGE_HELPERS };

// ============================================================================
// Constants
// ============================================================================

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 512 * 1024;
const CDP_SESSION_KEY = 'javascript';
// Upper bound on the elements one evaluation may stamp; fast snapshots cap at 250
// actions and a standard index tree beyond a few hundred is not a ref target.
const REF_BRIDGE_MAX = 500;
// Best-effort removal must not extend a call whose evaluation already finished.
const CLEANUP_TIMEOUT_MS = 1_000;

// ============================================================================
// Types
// ============================================================================

interface JavaScriptToolParams {
  code?: string;
  script?: string;
  tabId?: number;
  frameId?: number;
  contextId?: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
  observeEffects?: 'navigation' | 'snapshot';
  allowNavigation?: boolean;
}

interface ExecutionOptions {
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
  beforeDispatch?: () => Promise<void>;
}

// ============================================================================
// Timeout Error
// ============================================================================

class TimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Execution timed out after ${timeoutMs}ms`);
    this.name = 'TimeoutError';
  }
}

// ============================================================================
// Utility Functions
// ============================================================================

function normalizePositiveInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(1, Math.floor(value));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      cleanup();
      reject(new TaskCancelledError('while evaluating JavaScript'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new TimeoutError(timeoutMs));
    }, timeoutMs);

    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

function timeRemaining(deadline: number): number {
  return Math.max(0, Math.ceil(deadline - performance.now()));
}

function assertEvaluationReady(deadline: number, signal?: AbortSignal): void {
  throwIfAborted(signal, 'before evaluating JavaScript');
  if (timeRemaining(deadline) === 0) throw new TimeoutError(0);
}

function isTimeoutError(error: unknown): error is Error {
  return (
    (error instanceof Error && error.name === 'TimeoutError') || isCdpDispatchTimeoutError(error)
  );
}

function isDebuggerConflictError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Debugger is already attached|Another debugger is already attached|Cannot attach to this target/i.test(
    message,
  );
}

/**
 * Wrap user code in an async IIFE to support top-level await and return statements.
 * Automatically adds a return statement if user code is a single expression.
 */
export function wrapUserCode(code: string, refAttr = ''): string {
  if (!code.trim()) {
    // No helpers are injected for empty code, so there is nothing to scope.
    return `(async () => {\n${code}\n})()`;
  }
  const { body } = prepareUserCodeBody(code);
  return wrapInScopedEvaluation(body, refAttr);
}

/**
 * Wrap the injected helpers + user code in try/finally so the MAIN-world
 * prototype patches installed by the helpers are always removed again when
 * the evaluation ends, including when user code throws. The helpers run in
 * the same function scope as the user code, so `mcp` stays a local binding:
 * page-owned globals such as `__mcp` are neither read nor written.
 *
 * `refAttr` is this evaluation's snapshot stamp; the helper resolves numeric
 * refs only through it, so overlapping evaluations cannot cross-resolve.
 */
function wrapInScopedEvaluation(body: string, refAttr = ''): string {
  return `(async () => {\n${MCP_INPAGE_HELPERS}__browserpawRefAttr = ${JSON.stringify(refAttr)};\ntry {\n${body}\n} finally {\ntry {\nmcp.restoreHasTextPolyfill();\n} catch {}\n}\n})()`;
}

// ============================================================================
// CDP Execution
// ============================================================================

interface CDPRemoteObject {
  type?: string;
  subtype?: string;
  className?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
}

interface CDPExceptionDetails {
  text?: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  exception?: {
    className?: string;
    description?: string;
    value?: string;
  };
}

interface CDPEvaluateResult {
  result?: CDPRemoteObject;
  exceptionDetails?: CDPExceptionDetails;
}

function extractReturnValue(remoteObject?: CDPRemoteObject): unknown {
  if (!remoteObject) return undefined;

  if ('value' in remoteObject) return remoteObject.value;
  if ('unserializableValue' in remoteObject) return remoteObject.unserializableValue;
  if (typeof remoteObject.description === 'string') return remoteObject.description;

  return undefined;
}

function remoteEvaluationMeta(remoteObject?: CDPRemoteObject): EvaluationResultMeta | undefined {
  if (remoteObject?.type === 'bigint') return { valueType: 'bigint', structuralTruncated: false };
  const type =
    remoteObject?.subtype === 'node'
      ? 'DOM node'
      : (remoteObject?.className ?? remoteObject?.subtype);
  if (!type || ['Object', 'Array', 'array', 'null'].includes(type)) return undefined;
  const known = ['Map', 'Set', 'Date', 'RegExp', 'Error', 'DOM node'].includes(type)
    ? type
    : 'non-plain object';
  return { valueType: known, structuralTruncated: false, unsupportedType: known };
}

function parseExceptionDetails(details: CDPExceptionDetails): ExecutionError {
  const exceptionClassName = details.exception?.className ?? '';
  const exceptionDescription = details.exception?.description ?? '';
  const exceptionValue = details.exception?.value ?? '';
  const text = details.text ?? '';

  // Determine the raw error message
  const rawMessage =
    exceptionDescription || exceptionValue || text || 'JavaScript execution failed';

  // Sanitize the message
  const message = sanitizeText(rawMessage).text;

  // Classify the error kind
  const isSyntaxError = exceptionClassName === 'SyntaxError' || /SyntaxError/i.test(rawMessage);

  return {
    kind: isSyntaxError ? 'syntax_error' : 'runtime_error',
    message,
    details: {
      url: details.url,
      lineNumber: details.lineNumber,
      columnNumber: details.columnNumber,
    },
  };
}

async function executeInFrameMainWorld(
  tabId: number,
  frameId: number,
  expression: string,
  deadline: number,
  execution: { dispatched: boolean },
  options: ExecutionOptions,
): Promise<CDPEvaluateResult> {
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId });
  if (!frame?.documentId) throw new Error(`Frame ${frameId} has no active document`);
  if (isRestrictedChromeUrl(frame.url)) {
    throw new ExpectedPageRestrictionError(restrictedUrlErrorMessage(frame.url));
  }
  const target = { tabId, documentIds: [frame.documentId] };
  const marker = 'data-bp-evaluate-' + crypto.randomUUID();
  const cleanup = () =>
    withTimeout(
      chrome.scripting.executeScript({
        target,
        func: (attr: string) => document.documentElement.removeAttribute(attr),
        args: [marker],
      }),
      CLEANUP_TIMEOUT_MS,
    ).catch(() => {});
  let finished = false;
  let remote: { sessionId?: string; objectId: string } | undefined;
  try {
    const stamp = chrome.scripting.executeScript({
      target,
      func: (attr: string) => document.documentElement.setAttribute(attr, '1'),
      args: [marker],
    });
    void stamp
      .then(() => {
        if (finished) void cleanup();
      })
      .catch(() => {});
    await withTimeout(stamp, Math.max(1, deadline - performance.now()));
    const children = await cdpSessionManager.ensureFrameSessions(tabId);
    for (const sid of [undefined, ...children.map((child) => child.sessionId)]) {
      assertEvaluationReady(deadline, options.signal);
      await cdpSessionManager.sendFrameCommand(
        tabId,
        sid,
        'DOM.getDocument',
        {
          depth: 0,
          pierce: true,
        },
        Math.max(1, deadline - performance.now()),
      );
      assertEvaluationReady(deadline, options.signal);
      const search = await cdpSessionManager.sendFrameCommand(
        tabId,
        sid,
        'DOM.performSearch',
        {
          query: `[${marker}="1"]`,
        },
        Math.max(1, deadline - performance.now()),
      );
      try {
        if (!search.resultCount) continue;
        if (search.resultCount !== 1 || remote)
          throw new Error('Ambiguous frame document identity');
        assertEvaluationReady(deadline, options.signal);
        const found = await cdpSessionManager.sendFrameCommand(
          tabId,
          sid,
          'DOM.getSearchResults',
          {
            searchId: search.searchId,
            fromIndex: 0,
            toIndex: 1,
          },
          Math.max(1, deadline - performance.now()),
        );
        assertEvaluationReady(deadline, options.signal);
        const resolved = await cdpSessionManager.sendFrameCommand(
          tabId,
          sid,
          'DOM.resolveNode',
          {
            nodeId: found.nodeIds?.[0],
          },
          Math.max(1, deadline - performance.now()),
        );
        if (!resolved.object?.objectId) throw new Error('Frame document is no longer attached');
        remote = { sessionId: sid, objectId: resolved.object.objectId };
      } finally {
        await cdpSessionManager
          .sendFrameCommand(
            tabId,
            sid,
            'DOM.discardSearchResults',
            {
              searchId: search.searchId,
            },
            CLEANUP_TIMEOUT_MS,
          )
          .catch(() => {});
      }
    }
    if (!remote) throw new Error(`Frame ${frameId} is not in this tab's confirmed sessions`);
    await options.beforeDispatch?.();
    const active = await chrome.webNavigation.getFrame({ tabId, frameId });
    if (active?.documentId !== frame.documentId)
      throw new Error('Frame navigated before JavaScript execution');
    assertEvaluationReady(deadline, options.signal);
    // ResolveNode's default realm belongs to this document, preserving page globals in MAIN.
    const existingFrameDialog = cdpSessionManager.getPendingDialog(tabId);
    if (existingFrameDialog) {
      throw new DialogOpenedError(existingFrameDialog, 'before');
    }
    execution.dispatched = true;
    const response = await cdpSessionManager.sendFrameCommand<CDPEvaluateResult>(
      tabId,
      remote.sessionId,
      'Runtime.callFunctionOn',
      {
        objectId: remote.objectId,
        functionDeclaration: `function(){ return ${expression}; }`,
        returnByValue: true,
        awaitPromise: true,
      },
      Math.max(1, deadline - performance.now()),
    );
    if (!response?.result && !response?.exceptionDetails)
      throw new Error('Frame JavaScript outcome unknown: missing result; do not replay code');
    return response;
  } finally {
    finished = true;
    if (remote)
      await cdpSessionManager
        .sendFrameCommand(
          tabId,
          remote.sessionId,
          'Runtime.releaseObject',
          { objectId: remote.objectId },
          CLEANUP_TIMEOUT_MS,
        )
        .catch(() => {});
    await cleanup();
  }
}

async function executeViaCdp(
  tabId: number,
  code: string,
  options: ExecutionOptions,
  contextId?: number,
  refAttr = '',
  frameId?: number,
): Promise<ExecutionResult> {
  const execution = { dispatched: false };
  const deadline = performance.now() + options.timeoutMs;
  try {
    // Restricted pages (chrome://, web store, cloud metadata) are just as
    // reachable through Runtime.evaluate as through the scripting fallback,
    // so the guard has to run on the primary path too.
    await withTimeout(assertTabInjectable(tabId), options.timeoutMs, options.signal);
    assertEvaluationReady(deadline, options.signal);

    const expression = `(async () => (${encodeEvaluationValue.toString()})(await (${wrapUserCode(code, refAttr)})))()`;

    const response = await withTimeout(
      cdpSessionManager.withSession(tabId, CDP_SESSION_KEY, async () => {
        if (frameId !== undefined)
          return executeInFrameMainWorld(tabId, frameId, expression, deadline, execution, options);
        await options.beforeDispatch?.();
        assertEvaluationReady(deadline, options.signal);
        const evalParams: Record<string, any> = {
          expression,
          returnByValue: true,
          awaitPromise: true,
          includeCommandLineAPI: true,
          // CDP internal timeout (ms), dual protection with outer withTimeout
          timeout: timeRemaining(deadline),
        };
        if (typeof contextId === 'number') {
          evalParams.contextId = contextId;
        }
        execution.dispatched = true;
        return (await raceCdp(
          tabId,
          'Runtime.evaluate',
          evalParams,
          timeRemaining(deadline) + 500,
        )) as CDPEvaluateResult;
      }),
      timeRemaining(deadline),
      options.signal,
    );

    if (!response?.result && !response?.exceptionDetails) {
      throw new Error('JavaScript outcome unknown: missing result; do not replay code');
    }

    // Check for exception
    if (response?.exceptionDetails) {
      return {
        ok: false,
        engine: 'cdp',
        error: parseExceptionDetails(response.exceptionDetails),
        dispatched: true,
      };
    }

    const remoteMeta = remoteEvaluationMeta(response?.result);
    return formatEvaluationResult(
      'cdp',
      remoteMeta?.unsupportedType
        ? (response?.result?.description ?? `[${remoteMeta.unsupportedType}]`)
        : extractReturnValue(response?.result),
      options.maxOutputBytes,
      remoteMeta,
    );
  } catch (error) {
    if (error instanceof DialogOpenedError) {
      throw error;
    }
    if (isTimeoutError(error) || error instanceof TaskCancelledError) {
      const failure: ExecutionFailure = {
        ok: false,
        engine: 'cdp',
        error: {
          kind: error instanceof TaskCancelledError ? 'cancelled' : 'timeout',
          message: error.message,
        },
      };
      return execution.dispatched ? markOutcomeUnknown(failure) : failure;
    }

    if (!execution.dispatched && isDebuggerConflictError(error)) {
      const message = sanitizeText(error instanceof Error ? error.message : String(error)).text;
      return {
        ok: false,
        engine: 'cdp',
        error: { kind: 'debugger_conflict', message },
      };
    }

    const message = sanitizeText(error instanceof Error ? error.message : String(error)).text;
    const failure: ExecutionFailure = {
      ok: false,
      engine: 'cdp',
      error: { kind: 'cdp_error', message },
    };
    return execution.dispatched ? markOutcomeUnknown(failure) : failure;
  }
}

// ============================================================================
// chrome.scripting.executeScript Fallback
// ============================================================================

interface ScriptingExecutionResult {
  ok: boolean;
  pending?: boolean;
  missing?: boolean;
  slotKey?: string;
  value?: unknown;
  error?: {
    name?: string;
    message?: string;
    stack?: string;
  };
}

const SCRIPTING_ASYNC_MARKER = '/*__PAW_ASYNC__*/\n';

function isStrictCspEvalError(errorName: string | undefined, rawMessage: string): boolean {
  return (
    errorName === 'EvalError' ||
    /unsafe-eval|Content Security Policy|\bCSP\b|call to Function/i.test(rawMessage)
  );
}

async function executeViaScripting(
  tabId: number,
  code: string,
  options: ExecutionOptions,
  refAttr = '',
  frameId?: number,
): Promise<ExecutionResult> {
  const execution = { dispatched: false };
  const deadline = performance.now() + options.timeoutMs;
  const target: chrome.scripting.InjectionTarget =
    typeof frameId === 'number' && frameId > 0 ? { tabId, frameIds: [frameId] } : { tabId };
  let activeSlotKey: string | null = null;
  let cancelled = false;

  const cleanupSlot = async (slotKey: string): Promise<void> => {
    try {
      await withTimeout(
        chrome.scripting.executeScript({
          target,
          world: 'MAIN',
          func: (key: string) => {
            const g = globalThis as Record<string, unknown>;
            if (g && Object.prototype.hasOwnProperty.call(g, key)) {
              delete g[key];
            }
          },
          args: [slotKey],
        }),
        CLEANUP_TIMEOUT_MS,
      );
    } catch {}
  };

  const innerExecute = async (): Promise<ExecutionResult> => {
    await assertTabInjectable(tabId);
    const { body: preparedBody, needsAsync } = prepareUserCodeBody(code);
    const taggedBody = needsAsync ? `${SCRIPTING_ASYNC_MARKER}${preparedBody}` : preparedBody;
    await options.beforeDispatch?.();
    assertEvaluationReady(deadline, options.signal);
    execution.dispatched = true;

    // Chrome (verified on 150) does NOT await a Promise returned by an injected
    // async func: InjectionResult.result silently becomes undefined. Keep the
    // injected start func strictly synchronous, returning immediately for sync
    // results and stashing async promises on globalThis for background polling.
    const results = await chrome.scripting.executeScript({
      target,
      world: 'MAIN',
      func: (
        codeBody: string,
        inpageHelpers?: string,
        refAttrName?: string,
        resultEncoder?: string,
      ): ScriptingExecutionResult => {
        try {
          const asyncMarker = '/*__PAW_ASYNC__*/\n';
          const isAsync = codeBody.startsWith(asyncMarker);
          const bodyToRun = isAsync ? codeBody.slice(asyncMarker.length) : codeBody;
          const fullBody = `${inpageHelpers || ''}\n__browserpawRefAttr = ${JSON.stringify(refAttrName || '')};\ntry {\n${bodyToRun}\n} finally {\ntry {\nmcp.restoreHasTextPolyfill();\n} catch {}\n}`;
          const FnCtor = isAsync
            ? Object.getPrototypeOf(async function () {}).constructor
            : Function;
          const fn = new FnCtor(fullBody);
          const encode = resultEncoder
            ? new Function(`return (${resultEncoder})`)()
            : (value: unknown) => value;
          const raw = fn();
          const isThenable =
            raw !== null &&
            (typeof raw === 'object' || typeof raw === 'function') &&
            typeof raw.then === 'function';
          if (!isThenable) {
            return { ok: true, value: encode(raw) };
          }
          const slotKey = `__pawEval_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
          const box: {
            settled: boolean;
            ok: boolean;
            value?: unknown;
            error?: { name?: string; message?: string; stack?: string };
          } = { settled: false, ok: false };
          (globalThis as Record<string, unknown>)[slotKey] = box;
          Promise.resolve(raw).then(
            (resolvedValue) => {
              box.ok = true;
              box.value = encode(resolvedValue);
              box.settled = true;
            },
            (rejectedErr: unknown) => {
              const errObj = rejectedErr as Error;
              box.ok = false;
              box.error = {
                name: errObj?.name ?? undefined,
                message: errObj?.message ?? String(rejectedErr),
                stack: errObj?.stack ?? undefined,
              };
              box.settled = true;
            },
          );
          return { ok: false, pending: true, slotKey };
        } catch (err: unknown) {
          const error = err as Error;
          return {
            ok: false,
            error: {
              name: error?.name ?? undefined,
              message: error?.message ?? String(err),
              stack: error?.stack ?? undefined,
            },
          };
        }
      },
      args: [taggedBody, MCP_INPAGE_HELPERS, refAttr, encodeEvaluationValue.toString()],
    });

    // Extract the first result
    const firstFrame = results?.[0];
    let result = (firstFrame as { result?: ScriptingExecutionResult })?.result;

    if (result?.pending && typeof result.slotKey === 'string') {
      const slotKey = result.slotKey;
      activeSlotKey = slotKey;
      let delayMs = 10;
      while (!cancelled) {
        const pollResults = await chrome.scripting.executeScript({
          target,
          world: 'MAIN',
          func: (key: string): ScriptingExecutionResult => {
            const g = globalThis as Record<string, any>;
            const box = g?.[key];
            if (!box) {
              return { ok: false, missing: true };
            }
            if (!box.settled) {
              return { ok: false, pending: true, slotKey: key };
            }
            delete g[key];
            return box.ok ? { ok: true, value: box.value } : { ok: false, error: box.error };
          },
          args: [slotKey],
        });
        const pollResult = (pollResults?.[0] as { result?: ScriptingExecutionResult })?.result;
        if (!pollResult || typeof pollResult !== 'object') {
          activeSlotKey = null;
          return markOutcomeUnknown({
            ok: false,
            engine: 'scripting',
            error: {
              kind: 'scripting_error',
              message: 'No result returned while polling async executeScript',
            },
          });
        }
        if (pollResult.missing) {
          activeSlotKey = null;
          return markOutcomeUnknown({
            ok: false,
            engine: 'scripting',
            error: {
              kind: 'scripting_error',
              message: 'Async script state lost before completion (page may have navigated)',
            },
          });
        }
        if (!pollResult.pending) {
          activeSlotKey = null;
          result = pollResult;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        delayMs = Math.min(50, delayMs * 2);
      }
    }

    if (!result || typeof result !== 'object') {
      return markOutcomeUnknown({
        ok: false,
        engine: 'scripting',
        error: { kind: 'scripting_error', message: 'No result returned from executeScript' },
      });
    }

    if (!result.ok) {
      const rawMessage = result.error?.message ?? 'JavaScript execution failed';
      const rawStack = result.error?.stack;

      let message = sanitizeText(rawMessage).text;
      const sanitizedStack = rawStack ? sanitizeText(rawStack).text : undefined;

      const isSyntaxError = result.error?.name === 'SyntaxError' || /SyntaxError/i.test(rawMessage);
      if (isStrictCspEvalError(result.error?.name, rawMessage)) {
        message +=
          " (Blocked by the page's strict Content Security Policy in the scripting fallback. Close DevTools or detach any other debugger on this tab so BrowserPaw can run via CDP Runtime.evaluate, which bypasses page CSP.)";
      }

      return {
        ok: false,
        engine: 'scripting',
        dispatched: true,
        error: {
          kind: isSyntaxError ? 'syntax_error' : 'runtime_error',
          message: sanitizedStack ? `${message}\n${sanitizedStack}` : message,
        },
      };
    }

    return formatEvaluationResult('scripting', result.value, options.maxOutputBytes);
  };

  try {
    return await withTimeout(innerExecute(), options.timeoutMs, options.signal);
  } catch (error) {
    cancelled = true;
    if (isTimeoutError(error) || error instanceof TaskCancelledError) {
      const failure: ExecutionFailure = {
        ok: false,
        engine: 'scripting',
        error: {
          kind: error instanceof TaskCancelledError ? 'cancelled' : 'timeout',
          message: error.message,
        },
      };
      return execution.dispatched ? markOutcomeUnknown(failure) : failure;
    }

    const message = sanitizeText(error instanceof Error ? error.message : String(error)).text;
    const failure: ExecutionFailure = {
      ok: false,
      engine: 'scripting',
      error: { kind: 'scripting_error', message },
    };
    return execution.dispatched ? markOutcomeUnknown(failure) : failure;
  } finally {
    cancelled = true;
    if (activeSlotKey) {
      const slotToClean = activeSlotKey;
      activeSlotKey = null;
      await cleanupSlot(slotToClean);
    }
  }
}

// ============================================================================
// Snapshot Index Bridge
// ============================================================================

const JS_NUMBER_LITERAL_PATTERN =
  /\b(?:0[xX][0-9a-fA-F][0-9a-fA-F_]*|0[bB][01][01_]*|0[oO][0-7][0-7_]*|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?n?)\b/g;

function parseJsRefNumber(raw: string): number | null {
  const normalized = raw.replace(/_/g, '').replace(/n$/i, '');
  const value = Number(normalized);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Remove JS comments (and, when requested, string/template literals) so numeric
 * data in prose or payload strings is not mistaken for a snapshot ref. String
 * contents are kept when `stripStrings` is false so explicit `mcp.get("ref_123")`
 * arguments can still be read.
 */
function stripJsCommentsAndStrings(code: string, stripStrings: boolean): string {
  let output = '';
  let index = 0;
  while (index < code.length) {
    const char = code[index];
    const next = code[index + 1];
    if (char === '/' && next === '/') {
      index += 2;
      while (index < code.length && code[index] !== '\n' && code[index] !== '\r') index++;
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < code.length && !(code[index] === '*' && code[index + 1] === '/')) index++;
      index = Math.min(code.length, index + 2);
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      const quote = char;
      const start = index;
      index++;
      while (index < code.length) {
        if (code[index] === '\\') {
          index += 2;
          continue;
        }
        if (code[index] === quote) {
          index++;
          break;
        }
        index++;
      }
      output += stripStrings ? ' ' : code.slice(start, index);
      continue;
    }
    output += char;
    index++;
  }
  return output;
}

function extractExplicitRefArguments(code: string): number[] {
  const refs: number[] = [];
  const explicitRefPattern =
    /\b(?:mcp\s*\.\s*(?:get|query|queryAll|isVisible|isConnected|isEnabled|click|type|scrollIntoView)\s*|getElement\s*)\(\s*(?:(["'`])(?:ref_|e)?(\d[\d_]*)\1|(\d[\d_]*))\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = explicitRefPattern.exec(code))) {
    const raw = match[2] ?? match[3];
    if (!raw) continue;
    const parsed = parseJsRefNumber(raw);
    if (parsed !== null) refs.push(parsed);
  }
  return refs;
}

/**
 * Snapshot indexes live only in the extension's isolated world, but the helper
 * runs in the page's MAIN world (CDP Runtime.evaluate and the scripting fallback
 * both target it), which cannot read them. Before evaluating, stamp the elements
 * behind the numeric literals in the code with a per-evaluation random attribute;
 * the evaluation is bound to that attribute, so the helper resolves refs only
 * through its own stamps.
 *
 * `deadline` is the absolute end of the whole call: the stamping pass may only
 * consume what is left of it, so bridge setup and evaluation share one budget.
 * Returns the attribute the evaluation should bind to (empty when no element was
 * stamped) and the cleanup that removes the stamps, or a no-op.
 *
 * Only literals are bridged: a ref computed at runtime from a prior tool result
 * never appears in the code, and no DOM bridge can predict it.
 *
 * Both injections are bounded: a renderer blocked by a native dialog never acks,
 * and an unbounded await would hang the call before its own timeout applies.
 */
async function bridgeSnapshotIndexes(
  tabId: number,
  code: string,
  deadline: number,
  frameId?: number,
): Promise<{
  refAttr: string;
  cleanup: () => Promise<void>;
  diagnostic: RefBridgeDiagnostic;
}> {
  const noBridge = async () => {};
  const emptyDiagnostic: RefBridgeDiagnostic = {
    explicitRefCount: 0,
    numericRefCount: 0,
    candidateCount: 0,
    capped: false,
    droppedCount: 0,
  };
  const codeWithoutComments = stripJsCommentsAndStrings(code, false);
  const codeWithoutStrings = stripJsCommentsAndStrings(code, true);
  if (!/\bmcp\b/.test(codeWithoutStrings) && !/\bgetElement\s*\(/.test(codeWithoutStrings)) {
    return { refAttr: '', cleanup: noBridge, diagnostic: emptyDiagnostic };
  }

  // Explicit call arguments win over loose numeric literals: they express the
  // intent to resolve a snapshot ref even when the value is formatted as a
  // string such as "ref_123" or "e123".
  const explicit = extractExplicitRefArguments(codeWithoutComments);
  const numeric: number[] = [];
  let numberMatch: RegExpExecArray | null;
  JS_NUMBER_LITERAL_PATTERN.lastIndex = 0;
  while ((numberMatch = JS_NUMBER_LITERAL_PATTERN.exec(codeWithoutStrings))) {
    const parsed = parseJsRefNumber(numberMatch[0]);
    if (parsed !== null) numeric.push(parsed);
  }

  const seen = new Set<number>();
  const ordered: number[] = [];
  for (const value of [...explicit, ...numeric]) {
    if (seen.has(value)) continue;
    seen.add(value);
    ordered.push(value);
  }
  const diagnostic: RefBridgeDiagnostic = {
    explicitRefCount: new Set(explicit).size,
    numericRefCount: new Set(numeric).size,
    candidateCount: ordered.length,
    capped: ordered.length > REF_BRIDGE_MAX,
    droppedCount: Math.max(0, ordered.length - REF_BRIDGE_MAX),
  };
  const indexes = ordered.slice(0, REF_BRIDGE_MAX);
  if (indexes.length === 0) return { refAttr: '', cleanup: noBridge, diagnostic };

  const target: chrome.scripting.InjectionTarget =
    typeof frameId === 'number' && frameId > 0 ? { tabId, frameIds: [frameId] } : { tabId };

  const attr = 'data-browserpaw-ref-' + Math.random().toString(36).slice(2, 10);
  const cleanup = async () => {
    // Cleanup runs in a finally path: a closed or restricted tab must not turn the
    // tool's real result into a cleanup error.
    try {
      await withTimeout(
        chrome.scripting.executeScript({
          target,
          func: (a: string) => {
            // The stamping pass keeps the exact elements it marked (some may sit in
            // closed shadow roots a query could never reach); remove those. A page
            // reload or extension reload between the passes loses that list, so fall
            // back to the light DOM.
            const g = globalThis as any;
            const stamps: Map<string, Element[]> | undefined = g.__browserpawRefStamps;
            const marked = stamps?.get(a);
            if (marked && stamps) {
              for (const el of marked) el.removeAttribute(a);
              stamps.delete(a);
            } else {
              for (const el of document.querySelectorAll('[' + a + ']')) el.removeAttribute(a);
              try {
                const walker = document.createTreeWalker(document, 1 /* NodeFilter.SHOW_ELEMENT */);
                let curr = walker.nextNode();
                while (curr) {
                  const shadowRoot = (curr as Element).shadowRoot;
                  if (shadowRoot) {
                    for (const el of shadowRoot.querySelectorAll('[' + a + ']')) {
                      el.removeAttribute(a);
                    }
                  }
                  curr = walker.nextNode();
                }
              } catch {}
            }
          },
          args: [attr],
        }),
        CLEANUP_TIMEOUT_MS,
      );
    } catch {}
  };

  try {
    await withTimeout(
      chrome.scripting.executeScript({
        target,
        func: (a: string, ids: number[]) => {
          // Isolated world: the snapshot maps are reachable here, not from the page.
          const g = globalThis as any;
          const isoMap = g[Symbol.for('__browser_use_isolated_index_map__')];
          const deref = (e: any) => (e && typeof e.deref === 'function' ? e.deref() : e);
          const marked: Element[] = [];
          for (const id of ids) {
            const raw = isoMap?.get(id);
            const el = deref(raw);
            if (el instanceof Element && el.isConnected && el.ownerDocument === document) {
              el.setAttribute(a, String(id));
              marked.push(el);
            }
          }
          if (marked.length > 0) {
            // Keep the exact elements for cleanup: shadow roots (closed ones
            // especially) are not reachable from the page-level query.
            g.__browserpawRefStamps = g.__browserpawRefStamps || new Map();
            g.__browserpawRefStamps.set(a, marked);
          }
          return marked.length;
        },
        args: [attr, indexes],
      }),
      Math.max(1, deadline - performance.now()),
    );
  } catch {
    // Blocked renderer, restricted or closing tab: no bridge, and the evaluation
    // path reports its own timeout or error.
    await cleanup();
    return { refAttr: '', cleanup: noBridge, diagnostic };
  }
  return { refAttr: attr, cleanup, diagnostic };
}

// ============================================================================
// Tool Implementation
// ============================================================================

class JavaScriptTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.JAVASCRIPT;

  async execute(args: JavaScriptToolParams, context?: ToolCallContext): Promise<ToolResult> {
    const startTime = performance.now();

    try {
      // Validate required parameter (supports code or script alias)
      const rawCode = args?.code ?? args?.script;
      const code = typeof rawCode === 'string' ? rawCode.trim() : '';
      if (!code) {
        return createErrorResponse('Parameter [code] is required');
      }

      if (args.frameId !== undefined && (!Number.isSafeInteger(args.frameId) || args.frameId < 0)) {
        return createErrorResponse('frameId must be a non-negative safe integer');
      }
      if (args.frameId !== undefined && args.contextId !== undefined) {
        return createErrorResponse('Specify frameId or contextId, not both');
      }
      if (args.allowNavigation && (args.frameId || args.contextId !== undefined)) {
        return createErrorResponse('allowNavigation requires a main-frame evaluation');
      }
      if (
        args.observeEffects !== undefined &&
        args.observeEffects !== 'navigation' &&
        args.observeEffects !== 'snapshot'
      ) {
        return createErrorResponse('observeEffects must be navigation or snapshot');
      }

      // A raw CDP execution context is not tied to a verifiable frame. When a
      // domain policy is active, allowing contextId would bypass the URL checks
      // performed for the main frame and frameId targets.
      if (args.contextId !== undefined) {
        if (context?.taskExecutionGuard?.domainPolicy !== undefined) {
          return createErrorResponse(
            'The selected execution context cannot be verified against the task domain policy.',
          );
        }
        if (context?.agentSitePolicy !== undefined) {
          return createErrorResponse(
            'The selected execution context cannot be verified against the BrowserPaw site policy.',
          );
        }
      }

      const timeoutMs = normalizePositiveInt(args.timeoutMs, DEFAULT_TIMEOUT_MS);
      const deadline = startTime + timeoutMs;
      const remainingMs = () => timeRemaining(deadline);
      const signal = context?.signal;
      assertEvaluationReady(deadline, signal);

      // Resolve target tab
      const tab = await withTimeout(this.resolveTargetTab(args.tabId), remainingMs(), signal);
      if (!tab) {
        return createErrorResponse(
          typeof args.tabId === 'number' ? `Tab not found: ${args.tabId}` : 'No active tab found',
        );
      }

      if (!tab.id) {
        return createErrorResponse('Tab has no ID');
      }
      const tabId = tab.id;
      const existingDialog = cdpSessionManager.getPendingDialog(tabId);
      if (existingDialog) {
        return createDialogInterruptResponse(new DialogOpenedError(existingDialog, 'before'));
      }
      const targetFrameId =
        typeof args.frameId === 'number' && args.frameId > 0 ? args.frameId : undefined;
      const frameId = targetFrameId ?? 0;
      const warnings: string[] = [];
      let previousUrl = frameId === 0 ? tab.url : undefined;
      if (targetFrameId !== undefined) {
        const frame = await withTimeout(
          readEvaluationFrame(tabId, frameId),
          remainingMs(),
          signal,
        ).catch(() => undefined);
        previousUrl = frame?.url;
      }
      const snapshot =
        args.observeEffects === 'snapshot' && args.contextId === undefined
          ? await withTimeout(
              captureEvaluationBaseline(tabId, frameId, remainingMs(), context),
              remainingMs(),
              signal,
            ).catch(() => undefined)
          : undefined;
      if (args.observeEffects === 'snapshot' && !snapshot) {
        warnings.push('JavaScript effects snapshot could not establish a baseline.');
      }
      assertEvaluationReady(deadline, signal);

      // The helper runs in the page world, so snapshot refs need a DOM bridge for
      // the duration of the evaluation; it is removed on every exit path.
      const {
        refAttr,
        cleanup: clearRefBridge,
        diagnostic: refBridgeDiagnostic,
      } = await bridgeSnapshotIndexes(tabId, code, deadline, targetFrameId);
      if (refBridgeDiagnostic.capped) {
        warnings.push(
          `Snapshot ref bridge found ${refBridgeDiagnostic.candidateCount} candidate indexes and kept ${REF_BRIDGE_MAX}; ${refBridgeDiagnostic.droppedCount} were not stamped. Use explicit mcp.get(...) refs to stay within the cap.`,
        );
      }
      let watcher: ReturnType<typeof watchActionNavigation> | undefined;
      const remainingOptions = (): ExecutionOptions => ({
        timeoutMs: remainingMs(),
        maxOutputBytes: Math.min(
          MAX_OUTPUT_BYTES,
          normalizePositiveInt(args.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES),
        ),
        signal,
        beforeDispatch: async () => {
          if (
            args.contextId !== undefined &&
            (context?.taskExecutionGuard?.domainPolicy !== undefined ||
              context?.agentSitePolicy !== undefined)
          ) {
            throw new Error(
              'The selected execution context cannot be verified against the active site policy.',
            );
          }
          const guard = context?.taskExecutionGuard;
          if (guard) {
            const main = await readEvaluationFrame(tabId, 0);
            if (guard.tabId !== tabId || main?.documentId !== guard.documentId) {
              throw new Error('Main frame document changed before JavaScript execution');
            }
            if (guard.domainPolicy) {
              assertTaskDomainUrl(guard.domainPolicy, main.url);
              const current = await chrome.tabs.get(tabId);
              assertTaskDomainUrl(guard.domainPolicy, current.url);
              if (current.pendingUrl) assertTaskDomainUrl(guard.domainPolicy, current.pendingUrl);
              if (targetFrameId !== undefined) {
                const frame = await readEvaluationFrame(tabId, targetFrameId);
                assertTaskDomainUrl(guard.domainPolicy, frame?.url);
              }
            }
          }
          assertEvaluationReady(deadline, signal);
          if (args.contextId === undefined) watcher ??= watchActionNavigation(tabId, frameId);
        },
      });
      try {
        let result = await executeViaCdp(
          tabId,
          code,
          remainingOptions(),
          args.contextId,
          refAttr,
          targetFrameId,
        );

        if (
          !__BROWSERPAW_CWS_BUILD__ &&
          !result.ok &&
          result.error.kind === 'debugger_conflict' &&
          !signal?.aborted &&
          remainingMs()
        ) {
          warnings.push(
            'Debugger is busy (DevTools or another extension attached). Falling back to chrome.scripting.executeScript (runs in MAIN world).',
          );
          result = await executeViaScripting(
            tabId,
            code,
            remainingOptions(),
            refAttr,
            targetFrameId,
          );
        }
        let effects: EvaluationEffects | undefined;
        if (watcher && (result.ok || result.dispatched)) {
          const activeWatcher: ReturnType<typeof watchActionNavigation> = watcher;
          const canWaitForStart =
            args.allowNavigation === true ||
            (!result.ok &&
              result.status === 'unknown' &&
              /context|navigat/i.test(result.error.message));
          try {
            assertEvaluationReady(deadline, signal);
            effects = await withTimeout(
              observeEvaluationEffects(
                tabId,
                frameId,
                previousUrl,
                activeWatcher,
                remainingMs,
                canWaitForStart,
                signal,
                snapshot,
              ),
              remainingMs(),
              signal,
            );
          } catch {
            effects = {
              navigation: frameId === 0 ? evaluationNavigation(activeWatcher.state) : undefined,
              observationWarning: 'JavaScript effects observation did not finish.',
            };
          }
        }
        return result.ok
          ? buildJavaScriptSuccessResponse(
              tabId,
              result,
              startTime,
              warnings,
              refBridgeDiagnostic,
              effects,
            )
          : buildJavaScriptErrorResponse(
              tabId,
              result,
              startTime,
              warnings,
              refBridgeDiagnostic,
              effects,
            );
      } finally {
        watcher?.stop();
        await clearRefBridge();
      }
    } catch (error) {
      if (error instanceof DialogOpenedError) {
        return createDialogInterruptResponse(error);
      }
      logUnexpectedToolError('JavaScriptTool.execute error:', error);
      return createErrorResponse(
        `JavaScript tool error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async resolveTargetTab(tabId?: number): Promise<chrome.tabs.Tab | null> {
    if (typeof tabId === 'number') {
      return this.tryGetTab(tabId);
    }
    try {
      return await this.getActiveTabOrThrow();
    } catch {
      return null;
    }
  }
}

export const javascriptTool = new JavaScriptTool();
