import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';
import { tryParseCallResult } from './browser-tasks';
import type { CommandContext } from './command-context';
import { commandFailed } from './command-result';
import { argumentCount, CommandError } from './command-utils';

export interface UrlExpectationMatch {
  matched: boolean;
  mode: 'full-url' | 'path' | 'search' | 'glob';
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
    if (actual.origin !== target.origin) return { matched: false, mode: 'full-url' };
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
  if ([first, options.text, options.url].filter((part) => part !== undefined).length !== 1)
    throw new CommandError('Provide one target, --text TEXT, or --url URL.');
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
  const deadlineAt = Date.now() + (timeoutMs ?? 10000);
  for (;;) {
    signal.throwIfAborted();
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) break;
    const result =
      expectedUrl !== undefined
        ? await run('chrome_javascript', {
            code: 'location.href',
            ...(frameId === undefined ? {} : { frameId }),
            timeoutMs: Math.max(100, remaining),
          })
        : await run('chrome_javascript', {
            code: 'String((document.body && (document.body.innerText || document.body.textContent)) || "")',
            ...(frameId === undefined ? {} : { frameId }),
            timeoutMs: Math.max(100, remaining),
          });
    if (commandFailed(result)) return result;
    const value = String(tryParseCallResult(result)?.result ?? '');
    const urlMatch =
      expectedUrl === undefined ? undefined : matchesUrlExpectation(expectedUrl, value);
    const matched = urlMatch ? urlMatch.matched : value.includes(expectedText ?? '');
    if (matched !== !!options.gone) {
      return {
        content: [],
        structuredContent: {
          matched,
          conditionMet: true,
          ...(urlMatch
            ? { actualUrl: value, expectedUrl, matchMode: urlMatch.mode }
            : { expectedText }),
        },
      };
    }
    const sleepMs = Math.min(150, deadlineAt - Date.now());
    if (sleepMs <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }
  return { content: [{ type: 'text', text: 'Wait timed out.' }], isError: true };
}
