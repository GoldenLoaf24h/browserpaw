import type { CallToolResult } from 'chrome-mcp-shared';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseCallResult(result: CallToolResult): Record<string, unknown> {
  if (result.isError) {
    throw Object.assign(new Error(resultText(result) || 'Browser tool call failed'), { result });
  }
  if (isRecord(result.structuredContent)) return result.structuredContent;
  const text = resultText(result);
  if (!text) throw new Error('Browser tool returned no JSON payload');
  try {
    const parsed = JSON.parse(text);
    if (!isRecord(parsed)) throw new Error('Browser tool payload is not an object');
    return parsed;
  } catch (error) {
    throw new Error(
      `Browser tool returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function tryParseCallResult(result: CallToolResult): Record<string, unknown> | null {
  if (isRecord(result.structuredContent)) return result.structuredContent;
  const blocks = result.content || [];
  const joined = blocks
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('\n');
  if (joined) {
    try {
      const parsed = JSON.parse(joined);
      if (isRecord(parsed)) return parsed;
    } catch {
      // Diagnostic text around a JSON block is not one JSON document.
    }
  }
  for (let index = blocks.length - 1; index >= 0; index--) {
    const item = blocks[index];
    if (item.type !== 'text' || !item.text) continue;
    try {
      const parsed = JSON.parse(item.text);
      if (isRecord(parsed)) return parsed;
    } catch {
      // Keep scanning earlier text blocks.
    }
  }
  return null;
}

export function isCallToolResult(value: unknown): value is CallToolResult {
  return isRecord(value) && Array.isArray(value.content);
}

export function errorPayload(error: unknown): Record<string, unknown> {
  const source = isRecord(error) ? error : {};
  return {
    success: false,
    ...(typeof source.code === 'string' ? { code: source.code } : {}),
    ...(typeof source.status === 'string' ? { status: source.status } : {}),
    ...(typeof source.outcome === 'string' ? { outcome: source.outcome } : {}),
    ...(typeof source.retry === 'boolean' ? { retry: source.retry } : {}),
    ...(typeof source.dispatched === 'boolean' ? { dispatched: source.dispatched } : {}),
    ...(source.receipt !== undefined ? { receipt: source.receipt } : {}),
    error: typeof source.error === 'string' ? source.error : errorMessage(error),
  };
}

export function requestNotSent(error: unknown): boolean {
  return isRecord(error) && error.requestDispatched === false;
}

export function withStructuredPayload(
  attached: CallToolResult | undefined,
  payload: Record<string, unknown>,
): CallToolResult {
  const content = [...(attached?.content || [])];
  let replaced = false;
  for (let index = content.length - 1; index >= 0; index--) {
    const item = content[index];
    if (item.type !== 'text') continue;
    try {
      if (isRecord(JSON.parse(item.text))) {
        content[index] = { ...item, text: JSON.stringify(payload) };
        replaced = true;
        break;
      }
    } catch {
      // Keep non-JSON diagnostics intact.
    }
  }
  if (!replaced) content.push({ type: 'text', text: JSON.stringify(payload) });
  return {
    ...(attached || {}),
    content,
    structuredContent: payload,
    isError: true,
  };
}

export function blockedMutationResult(error: unknown, attached?: CallToolResult): CallToolResult {
  const parsed = attached ? tryParseCallResult(attached) || {} : {};
  return withStructuredPayload(attached, {
    ...errorPayload(error),
    ...parsed,
    success: false,
    status: 'blocked',
    retry: false,
    dispatched: false,
  });
}

export function unknownActionResult(error: unknown, attached?: CallToolResult): CallToolResult {
  const parsed = attached ? tryParseCallResult(attached) || {} : {};
  const explicitStatus =
    parsed.status === 'blocked' || parsed.status === 'failed' || parsed.status === 'cancelled';
  return withStructuredPayload(attached, {
    ...errorPayload(error),
    ...parsed,
    success: false,
    ...(explicitStatus ? {} : { status: 'unknown', outcome: 'unknown' }),
    retry: false,
  });
}

export function cancelledCallResult(
  result: CallToolResult | undefined,
  options: {
    taskId: string;
    name: string;
    reason: 'task' | 'signal';
    requestDispatched: boolean;
    error?: unknown;
    postActionError?: unknown;
  },
): CallToolResult {
  const failure = options.error === undefined ? {} : errorPayload(options.error);
  const original = result ? tryParseCallResult(result) || {} : {};
  const source = { ...failure, ...original };
  const hasOutcome = typeof source.status === 'string' || typeof source.outcome === 'string';
  const outcomeUnknown =
    options.requestDispatched &&
    !hasOutcome &&
    (options.error !== undefined || result?.isError === true);
  // Native can prove the request started, not that the browser dispatched the action.
  // Keep any tool-reported dispatched value authoritative and expose the transport fact separately.
  const cancellation = {
    status: 'cancelled',
    retry: false,
    requestDispatched: options.requestDispatched,
    reason: options.reason,
    taskId: options.taskId,
    tool: options.name,
    message:
      options.reason === 'task'
        ? `Task ${options.taskId} was cancelled while ${options.name} was running; the recorded outcome is preserved and must not be replayed`
        : `The external request signal was aborted while ${options.name} was running; the recorded outcome is preserved and must not be replayed`,
    ...(options.postActionError !== undefined
      ? { postActionError: errorMessage(options.postActionError) }
      : {}),
  };
  const payload = {
    ...source,
    status:
      typeof source.status === 'string' ? source.status : outcomeUnknown ? 'unknown' : 'cancelled',
    ...(typeof source.outcome === 'string'
      ? { outcome: source.outcome }
      : outcomeUnknown
        ? { outcome: 'unknown' }
        : {}),
    retry: false,
    cancelled: true,
    ...(options.reason === 'task' ? { taskStatus: 'cancelled' } : {}),
    cancellation,
  };
  const content = [...(result?.content || [])];
  let replaced = false;
  for (let index = content.length - 1; index >= 0; index--) {
    const item = content[index];
    if (item.type !== 'text') continue;
    try {
      if (isRecord(JSON.parse(item.text))) {
        content[index] = { ...item, text: JSON.stringify(payload) };
        replaced = true;
        break;
      }
    } catch {
      // Keep non-JSON diagnostics intact and add the structured cancellation block.
    }
  }
  if (!replaced) content.push({ type: 'text', text: JSON.stringify(payload) });

  return {
    ...(result || {}),
    content,
    structuredContent: payload,
    isError: true,
    _meta: {
      ...(isRecord(result?._meta) ? result._meta : {}),
      cancellation,
    },
  };
}

export function postActionUnknownResult(
  result: CallToolResult,
  options: {
    taskId: string;
    name: string;
    tabId: number;
    reason:
      | 'navigation_loading_timeout'
      | 'navigation_identity_lost'
      | 'document_identity_changed'
      | 'post_action_verification_failed';
    error?: unknown;
  },
): CallToolResult {
  const postAction = {
    status: 'unknown',
    outcome: 'unknown',
    retry: false,
    reason: options.reason,
    taskId: options.taskId,
    tool: options.name,
    message:
      options.reason === 'navigation_loading_timeout'
        ? `Tab ${options.tabId} remained loading after ${options.name}; inspect task status and the current receipt before any explicit retry`
        : options.reason === 'navigation_identity_lost'
          ? `Tab ${options.tabId} disappeared or changed browser identity after ${options.name}; inspect task status and the current receipt before any explicit recovery`
          : options.reason === 'document_identity_changed'
            ? `Tab ${options.tabId} changed its main document during ${options.name}; the receipt was preserved, but it cannot be attributed to the verified task document. Inspect the page and adopt the pending document before acting again`
            : `Post-action verification failed after ${options.name} was dispatched (${errorMessage(options.error)}); the action result and receipt were preserved, but task identity was not verified. Inspect task status and fresh browser inventory before any explicit recovery; it must not be replayed`,
    ...(options.error !== undefined ? { error: errorMessage(options.error) } : {}),
  };
  const payload = {
    ...(tryParseCallResult(result) || {}),
    status: 'unknown',
    outcome: 'unknown',
    retry: false,
    postAction,
  };
  const content = [...(result.content || [])];
  let replaced = false;
  for (let index = content.length - 1; index >= 0; index--) {
    const item = content[index];
    if (item.type !== 'text') continue;
    try {
      if (isRecord(JSON.parse(item.text))) {
        content[index] = { ...item, text: JSON.stringify(payload) };
        replaced = true;
        break;
      }
    } catch {
      // Keep non-JSON diagnostics intact and add the structured post-action block.
    }
  }
  if (!replaced) content.push({ type: 'text', text: JSON.stringify(payload) });

  return {
    ...result,
    content,
    structuredContent: payload,
    isError: true,
    _meta: {
      ...(isRecord(result._meta) ? result._meta : {}),
      postAction,
    },
  };
}

export function resultText(result: CallToolResult): string {
  return (result.content || [])
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('\n');
}

export function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} is required`);
  return value.trim();
}
