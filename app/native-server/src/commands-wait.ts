import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';
import { isRecord, tryParseCallResult } from './browser-task-results';
import type { CommandContext } from './command-context';
import { commandFailed } from './command-result';
import { argumentCount, CommandError, integer } from './command-utils';

export interface UrlExpectationMatch {
  matched: boolean;
  mode: 'full-url' | 'path' | 'search' | 'glob';
}

const WAIT_INPAGE_CHUNK_MS = 2500;
const TRANSIENT_NAV_CONTEXT_ERROR =
  /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed/i;

function buildTextObserverCode(expectedText: string, gone: boolean, chunkMs: number): string {
  const needle = JSON.stringify(expectedText);
  const waitMs = Math.max(50, Math.floor(chunkMs));
  return `return await new Promise((resolve) => {
    const needle = ${needle};
    const expectAbsent = ${gone ? 'true' : 'false'};
    const readHasText = () => {
      const root = document.body || document.documentElement;
      if (!root) return null;
      if (String(root.innerText ?? root.textContent ?? '').includes(needle)) return true;
      const roots = [root];
      let budget = 12000;
      for (const scope of roots) {
        const walk = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
        for (let host = walk.nextNode(); host; host = walk.nextNode()) {
          if (--budget < 0) return null;
          const shadow = host.shadowRoot;
          if (!shadow) continue;
          roots.push(shadow);
          for (const child of shadow.childNodes) {
            if (child.nodeType === Node.TEXT_NODE) {
              if (child.textContent.includes(needle) && host.checkVisibility({visibilityProperty:true})) return true;
            } else if (child.nodeType === Node.ELEMENT_NODE && child.checkVisibility({visibilityProperty:true}) &&
                String(child.innerText ?? child.textContent ?? '').includes(needle)) return true;
          }
        }
      }
      return false;
    };
    const initialMatched = readHasText();
    if (initialMatched !== null && initialMatched !== expectAbsent) {
      resolve({ matched: initialMatched, done: true });
      return;
    }
    let settled = false;
    let pendingCheck = 0;
    let observer = null;
    const cleanup = () => {
      if (observer) {
        try { observer.disconnect(); } catch {}
        observer = null;
      }
      if (pendingCheck) {
        clearTimeout(pendingCheck);
        pendingCheck = 0;
      }
      clearInterval(fallbackTimer);
      clearTimeout(chunkTimer);
    };
    const finish = (matched, done) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ matched, done });
    };
    const evaluate = () => {
      if (settled) return;
      const matched = readHasText();
      if (matched !== null && matched !== expectAbsent) finish(matched, true);
    };
    const scheduleCheck = () => {
      if (settled || pendingCheck) return;
      pendingCheck = setTimeout(() => {
        pendingCheck = 0;
        evaluate();
      }, 48);
    };
    try {
      const targetNode = document.documentElement || document;
      if (targetNode && typeof MutationObserver === 'function') {
        observer = new MutationObserver(scheduleCheck);
        observer.observe(targetNode, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'],
        });
      }
    } catch {}
    const fallbackTimer = setInterval(evaluate, 200);
    const chunkTimer = setTimeout(() => {
      const matched = readHasText();
      finish(matched, matched !== null && matched !== expectAbsent);
    }, ${waitMs});
  });`;
}

function buildUrlChangeObserverCode(lastSeenUrl: string, chunkMs: number): string {
  const previous = JSON.stringify(lastSeenUrl);
  const waitMs = Math.max(50, Math.floor(chunkMs));
  return `return await new Promise((resolve) => {
    const previous = ${previous};
    if (location.href !== previous) {
      resolve({ url: location.href, changed: true });
      return;
    }
    let settled = false;
    const nav = typeof window.navigation === 'object' && window.navigation ? window.navigation : null;
    const finish = (changed) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('popstate', onUrlEvent);
      window.removeEventListener('hashchange', onUrlEvent);
      if (nav && typeof nav.removeEventListener === 'function') {
        try { nav.removeEventListener('currententrychange', onUrlEvent); } catch {}
      }
      clearInterval(pollTimer);
      clearTimeout(chunkTimer);
      resolve({ url: location.href, changed });
    };
    const onUrlEvent = () => {
      if (location.href !== previous) finish(true);
    };
    window.addEventListener('popstate', onUrlEvent);
    window.addEventListener('hashchange', onUrlEvent);
    if (nav && typeof nav.addEventListener === 'function') {
      try { nav.addEventListener('currententrychange', onUrlEvent); } catch {}
    }
    const pollTimer = setInterval(onUrlEvent, 25);
    const chunkTimer = setTimeout(() => finish(location.href !== previous), ${waitMs});
  });`;
}

function isTransientNavigationFailure(result: CallToolResult, hasTask: boolean): boolean {
  if (hasTask) return false;
  const data = tryParseCallResult(result);
  const code = typeof data?.code === 'string' ? data.code : '';
  if (code === 'domain_policy_blocked' || code === 'blocked' || code === 'cancelled') return false;
  const textParts = [
    typeof data?.error === 'string' ? data.error : '',
    ...(Array.isArray(result.content)
      ? result.content
          .filter((item): item is { type: 'text'; text: string } => item?.type === 'text')
          .map((item) => item.text)
      : []),
  ];
  return TRANSIENT_NAV_CONTEXT_ERROR.test(textParts.join(' '));
}

function readWaitValue(result: CallToolResult): unknown {
  const receipt = tryParseCallResult(result);
  if (
    !receipt ||
    receipt.truncated === true ||
    receipt.redacted === true ||
    (isRecord(receipt.resultMeta) && receipt.resultMeta.structuralTruncated === true)
  )
    return;
  const value = receipt.resultValue ?? receipt.result;
  if (typeof value !== 'string' || !value.trimStart().startsWith('{')) return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function unreadableWaitResult(): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: 'Cannot verify the wait condition from an incomplete observation. Re-observe the tab.',
      },
    ],
    isError: true,
  };
}

function normalizePathname(pathname: string): string {
  if (pathname.length <= 1) return pathname;
  return pathname.replace(/\/+$/, '') || '/';
}

function globPattern(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
}

function pathnameMatches(expected: string, actual: string): boolean {
  const normalizedExpected = normalizePathname(expected);
  const normalizedActual = normalizePathname(actual);
  if (normalizedExpected === '*') return true;
  if (normalizedExpected === '/') return true;
  if (normalizedExpected.includes('*') || normalizedExpected.includes('?')) {
    return (
      globPattern(normalizedExpected).test(normalizedActual) ||
      globPattern(normalizedExpected).test(actual)
    );
  }
  return (
    normalizedActual === normalizedExpected || normalizedActual.startsWith(normalizedExpected + '/')
  );
}

function queryParamsMatch(expected: URLSearchParams, actual: URLSearchParams): boolean {
  for (const key of expected.keys()) {
    if (actual.get(key) === null) return false;
    for (const value of expected.getAll(key)) {
      if (!actual.getAll(key).includes(value)) return false;
    }
  }
  return true;
}

/**
 * Matches a wait URL expectation without inspecting unrelated query values.
 * A full URL requires the same origin and a path prefix plus every declared
 * query parameter; a path or glob is matched against pathname (and structured
 * query parameters when the expectation contains "?").
 */
export function matchesUrlExpectation(expected: string, actualUrl: string): UrlExpectationMatch {
  let actual: URL;
  try {
    actual = new URL(actualUrl);
  } catch {
    return { matched: false, mode: /^https?:\/\//i.test(expected) ? 'full-url' : 'path' };
  }
  if (/^https?:\/\//i.test(expected)) {
    let target: URL;
    try {
      target = new URL(expected);
    } catch {
      return { matched: false, mode: 'full-url' };
    }
    if (actual.origin !== target.origin || (target.hash && target.hash !== actual.hash))
      return { matched: false, mode: 'full-url' };
    if (!pathnameMatches(target.pathname, actual.pathname)) {
      return { matched: false, mode: 'full-url' };
    }
    const hasExpectedQuery = [...target.searchParams.keys()].length > 0;
    if (hasExpectedQuery && !queryParamsMatch(target.searchParams, actual.searchParams)) {
      return { matched: false, mode: 'full-url' };
    }
    return { matched: true, mode: 'full-url' };
  }

  const queryOnly = expected.startsWith('?');
  const parsed = new URL(queryOnly ? `/${expected}` : expected, 'https://wait.invalid');
  if (parsed.hash && parsed.hash !== actual.hash) return { matched: false, mode: 'path' };
  const expectedQuery = [...parsed.searchParams.keys()];
  const expectedPath = parsed.pathname;
  const hasGlob = expectedPath.includes('*') || expectedPath.includes('?');
  if (!queryOnly && expectedPath !== '/' && !pathnameMatches(expectedPath, actual.pathname)) {
    return { matched: false, mode: hasGlob ? 'glob' : 'path' };
  }
  if (expectedQuery.length > 0 && !queryParamsMatch(parsed.searchParams, actual.searchParams)) {
    return { matched: false, mode: 'search' };
  }
  if (queryOnly || expectedQuery.length > 0) return { matched: true, mode: 'search' };
  return { matched: true, mode: hasGlob || expectedPath === '*' ? 'glob' : 'path' };
}

export async function dispatchWait(
  command: ParsedCommand,
  context: CommandContext,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { options } = command;
  const [first] = command.operands;
  const { run, batchAction, target, frameId, timeoutMs } = context;
  argumentCount(command, 0, 1);
  if (
    [first, options.text, options.url, options.response].filter((part) => part !== undefined)
      .length !== 1
  )
    throw new CommandError('Provide one target, --text TEXT, --url URL, or --response PATTERN.');
  if (options.status !== undefined && options.response === undefined)
    throw new CommandError('--status requires --response.');
  if (options.response !== undefined) {
    if (options.gone || frameId !== undefined)
      throw new CommandError(
        '--response waits for a tab-level response and cannot use --gone or --frame.',
      );
    const pattern = options.response;
    if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 256)
      throw new CommandError('Response pattern must have 1 to 256 characters.');
    if (pattern.startsWith('/') && pattern.endsWith('/') && pattern.length >= 2) {
      const expression = pattern.slice(1, -1);
      if (!expression) throw new CommandError('Response regular expression cannot be empty.');
      try {
        void new RegExp(expression);
      } catch {
        throw new CommandError('Invalid response regular expression.');
      }
    }
    return run('chrome_network_capture', {
      action: 'wait',
      responsePattern: pattern,
      ...(options.status === undefined
        ? {}
        : { status: integer(options.status, 'HTTP status', 100, 599) }),
      timeoutMs: timeoutMs ?? 10000,
    });
  }
  if (first) {
    return batchAction({
      type: 'assert',
      ...target(first),
      condition: options.gone ? 'not_visible' : 'visible',
      timeoutMs: timeoutMs ?? 10000,
    });
  }
  const expectedUrl = options.url === undefined ? undefined : String(options.url);
  const expectedText = options.text === undefined ? undefined : String(options.text);
  if (expectedUrl?.trim() === '' || expectedText === '')
    throw new CommandError('A nonempty wait condition is required.');
  const gone = Boolean(options.gone);
  const hasTask = Boolean(context.taskId);
  const deadlineAt = Date.now() + (timeoutMs ?? 10000);
  let lastSeenUrl: string | null = null;
  for (;;) {
    signal.throwIfAborted();
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) break;
    const chunkMs = Math.min(WAIT_INPAGE_CHUNK_MS, remaining);
    const startedAt = Date.now();
    const result: CallToolResult =
      expectedUrl !== undefined
        ? await run('chrome_javascript', {
            code:
              lastSeenUrl === null
                ? 'location.href'
                : buildUrlChangeObserverCode(lastSeenUrl, chunkMs),
            ...(frameId === undefined ? {} : { frameId }),
            timeoutMs: Math.max(250, Math.min(remaining + 500, chunkMs + 1000)),
          })
        : await run('chrome_javascript', {
            code: buildTextObserverCode(expectedText ?? '', gone, chunkMs),
            ...(frameId === undefined ? {} : { frameId }),
            timeoutMs: Math.max(250, Math.min(remaining + 500, chunkMs + 1000)),
          });
    if (commandFailed(result)) {
      if (isTransientNavigationFailure(result, hasTask) && Date.now() < deadlineAt) {
        lastSeenUrl = null;
        const backoffMs = Math.min(50, deadlineAt - Date.now());
        if (backoffMs > 0) await new Promise((resolve) => setTimeout(resolve, backoffMs));
        continue;
      }
      return result;
    }
    const rawResult = readWaitValue(result);
    if (expectedUrl !== undefined) {
      const urlValue = isRecord(rawResult) ? rawResult.url : rawResult;
      if (typeof urlValue !== 'string' || !URL.canParse(urlValue)) return unreadableWaitResult();
      lastSeenUrl = urlValue;
      const urlMatch = matchesUrlExpectation(expectedUrl, urlValue);
      if (urlMatch.matched !== gone) {
        return {
          content: [],
          structuredContent: {
            matched: urlMatch.matched,
            conditionMet: true,
            actualUrl: urlValue,
            expectedUrl,
            matchMode: urlMatch.mode,
          },
        };
      }
    } else {
      const structured = isRecord(rawResult);
      const matched = structured
        ? rawResult.matched
        : typeof rawResult === 'string'
          ? rawResult.includes(expectedText ?? '')
          : undefined;
      if (
        typeof matched !== 'boolean' ||
        (structured && rawResult.done === false && matched !== gone)
      )
        return unreadableWaitResult();
      if (matched !== gone) {
        return {
          content: [],
          structuredContent: {
            matched,
            conditionMet: true,
            expectedText,
          },
        };
      }
      if (structured && Date.now() >= deadlineAt) break;
    }
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs < 20) {
      const sleepMs = Math.min(50, deadlineAt - Date.now());
      if (sleepMs <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
  }
  return { content: [{ type: 'text', text: 'Wait timed out.' }], isError: true };
}
