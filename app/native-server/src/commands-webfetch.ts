import type { CallToolResult, ParsedCommand, SearchCoreIntent } from 'chrome-mcp-shared';
import { argumentCount, CommandError, integer } from './command-utils';
import { SEARCH_CORE_MAX_LIMIT } from './search-core/aggregator';
import { runWebfetchCapability } from './search-core/plugin-bridge';
import { gatewayRequestPolicy } from './server/gateway-auth';
import * as webfetchModule from './webfetch';
import type { WebfetchFormat } from './webfetch';
import { WEBFETCH_MAX_BYTES, WebfetchError, type WebfetchErrorCode } from './webfetch/fetch';

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const DOMAIN_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const VALID_INTENTS = new Set<string>(['auto', 'url', 'research', 'site', 'download']);
const ARGUMENT_ERROR_CODES = new Set<WebfetchErrorCode>(['INVALID_URL', 'UNSUPPORTED_SCHEME']);
const BLOCKED_ERROR_CODES = new Set<WebfetchErrorCode>(['RESTRICTED_URL', 'PRIVATE_NETWORK']);

function parseFormat(value: unknown): WebfetchFormat {
  if (value === undefined) return 'markdown';
  if (value === 'markdown' || value === 'text' || value === 'html') return value;
  throw new CommandError('--format must be one of markdown, text, or html.');
}

function parseIntent(value: unknown): SearchCoreIntent | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && VALID_INTENTS.has(value.toLowerCase())) {
    return value.toLowerCase() as SearchCoreIntent;
  }
  throw new CommandError('--intent must be one of: auto, url, research, site, download.');
}

function parseSite(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new CommandError('--site requires a bare domain name.');
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  if (!DOMAIN_PATTERN.test(normalized)) {
    throw new CommandError('--site must be a bare domain name (for example, x.com).');
  }
  return normalized;
}

function parsePluginId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !PLUGIN_ID_PATTERN.test(value.trim())) {
    throw new CommandError('--plugin must be a valid lowercase plugin identifier.');
  }
  return value.trim();
}

function parsePluginInputs(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new CommandError('--input requires a JSON object.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new CommandError('--input must be valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CommandError('--input must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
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
  const pluginId = parsePluginId(command.options.plugin);
  argumentCount(command, pluginId ? 0 : 1, Infinity);
  const format = parseFormat(command.options.format);
  const intent = parseIntent(command.options.intent);
  const site = parseSite(command.options.site);
  const pluginInputs = parsePluginInputs(command.options.input);
  const maxChars =
    command.options['max-chars'] === undefined
      ? undefined
      : integer(command.options['max-chars'], 'Character limit', 1, WEBFETCH_MAX_BYTES);
  const timeoutMs =
    command.options.timeout === undefined
      ? undefined
      : integer(command.options.timeout, 'Timeout', 1, 60_000);
  const limit =
    command.options.limit === undefined
      ? undefined
      : integer(command.options.limit, 'Result limit', 1, SEARCH_CORE_MAX_LIMIT);
  const cursor = command.options.cursor;
  if (cursor !== undefined && (typeof cursor !== 'string' || !cursor.trim()))
    throw new CommandError('--cursor requires a non-empty token.');
  const headers = parseHeaders(command.options.header);
  const target = command.operands.join(' ').trim();
  const gwPolicy = gatewayRequestPolicy.getStore();
  const allowPlugin =
    gwPolicy && !gwPolicy.allowPlugins
      ? false
      : command.options['no-plugin'] === true
        ? false
        : undefined;
  const allowSearch = command.options['allow-search'] === true ? true : undefined;
  const crawl =
    command.options.crawl === undefined
      ? undefined
      : integer(command.options.crawl, 'Crawl pages', 1, 8);
  const depth =
    command.options.depth === undefined
      ? undefined
      : integer(command.options.depth, 'Crawl depth', 0, 3);
  if (depth !== undefined && crawl === undefined)
    throw new CommandError('--depth requires --crawl N.');
  let result;
  try {
    result = await runWebfetchCapability(
      {
        ...(target ? { url: target } : {}),
        ...(crawl !== undefined ? { crawl, depth } : {}),
        format,
        ...(intent === undefined ? {} : { intent }),
        ...(site === undefined ? {} : { site }),
        ...(pluginId === undefined ? {} : { pluginId }),
        ...(pluginInputs === undefined ? {} : { pluginInputs }),
        ...(typeof cursor === 'string' ? { cursor: cursor.trim() } : {}),
        ...(limit === undefined ? {} : { limit }),
        ...(maxChars === undefined ? {} : { maxChars }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(headers === undefined ? {} : { headers }),
        raw: command.options.raw === true,
        ...(command.options['no-cache'] === true ? { noCache: true } : {}),
        noThrottle: command.options['no-throttle'] === true,
        noMemory: command.options['no-memory'] === true,
        ...(allowPlugin === undefined ? {} : { allowPlugin }),
        ...(allowSearch === undefined ? {} : { allowSearch }),
        ...(gwPolicy && !gwPolicy.allowBrowserEscalation
          ? { browserEscalationPolicy: 'never' as const }
          : {}),
      },
      signal,
      {
        runWebfetch: (opts, sig, innerDeps) =>
          innerDeps
            ? webfetchModule.runWebfetch(opts, sig, innerDeps)
            : webfetchModule.runWebfetch(opts, sig),
      },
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
        url: target,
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
