import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';
import { argumentCount, CommandError, integer } from './command-utils';
import { runWebfetch, type WebfetchFormat } from './webfetch';
import { WEBFETCH_MAX_BYTES, WebfetchError, type WebfetchErrorCode } from './webfetch/fetch';

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const ARGUMENT_ERROR_CODES = new Set<WebfetchErrorCode>(['INVALID_URL', 'UNSUPPORTED_SCHEME']);
const BLOCKED_ERROR_CODES = new Set<WebfetchErrorCode>(['RESTRICTED_URL', 'PRIVATE_NETWORK']);

function parseFormat(value: unknown): WebfetchFormat {
  if (value === undefined) return 'markdown';
  if (value === 'markdown' || value === 'text' || value === 'html') return value;
  throw new CommandError('--format must be one of markdown, text, or html.');
}

function parseHeaders(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const values = Array.isArray(value) ? value : [value];
  const headers: Record<string, string> = {};
  for (const raw of values) {
    if (typeof raw !== 'string') throw new CommandError('--header requires KEY:VALUE.');
    const separator = raw.indexOf(':');
    if (separator <= 0) throw new CommandError('--header requires KEY:VALUE.');
    const name = raw.slice(0, separator).trim();
    const headerValue = raw.slice(separator + 1).trim();
    if (!HEADER_NAME.test(name)) throw new CommandError(`Invalid header name: ${name}.`);
    if (/[\r\n]/.test(headerValue))
      throw new CommandError('Header values cannot contain newlines.');
    headers[name] = headerValue;
  }
  return headers;
}

export async function dispatchWebfetch(
  command: ParsedCommand,
  signal: AbortSignal,
): Promise<CallToolResult> {
  argumentCount(command, 1);
  const format = parseFormat(command.options.format);
  const maxChars =
    command.options['max-chars'] === undefined
      ? undefined
      : integer(command.options['max-chars'], 'Character limit', 1, WEBFETCH_MAX_BYTES);
  const timeoutMs =
    command.options.timeout === undefined
      ? undefined
      : integer(command.options.timeout, 'Timeout', 1, 60_000);
  const headers = parseHeaders(command.options.header);
  let result;
  try {
    result = await runWebfetch(
      {
        url: command.operands[0],
        format,
        ...(maxChars === undefined ? {} : { maxChars }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(headers === undefined ? {} : { headers }),
        raw: command.options.raw === true,
        noThrottle: command.options['no-throttle'] === true,
        noMemory: command.options['no-memory'] === true,
      },
      signal,
    );
  } catch (error) {
    if (error instanceof WebfetchError) {
      const code = error.code.toLowerCase();
      if (ARGUMENT_ERROR_CODES.has(error.code)) {
        throw new CommandError(error.message, code);
      }
      const payload = {
        ok: false,
        status: BLOCKED_ERROR_CODES.has(error.code) ? 'blocked' : 'failed',
        code,
        error: error.message,
        url: command.operands[0],
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
        isError: true,
      };
    }
    throw error;
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    structuredContent: result as unknown as Record<string, unknown>,
    isError: !result.ok,
  };
}
