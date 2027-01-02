import {
  SEARCH_CORE_MAX_QUERY_LENGTH,
  isCustomSearchProviderId,
  type CallToolResult,
  type ParsedCommand,
} from 'chrome-mcp-shared';
import { CommandError, integer } from './command-utils';
import {
  runWebsearch,
  WEBSEARCH_DEFAULT_FETCH_CHARS,
  WEBSEARCH_MAX_FETCH,
  WEBSEARCH_MAX_FETCH_CHARS,
  WEBSEARCH_MAX_LIMIT,
  WEBSEARCH_PROVIDERS,
  type WebsearchFetchFormat,
  type WebsearchIntent,
  type WebsearchProviderName,
  type WebsearchProviderSelection,
  type WebsearchSourcePolicy,
  type WebsearchTimeRange,
} from './websearch';

const VALID_PROVIDERS = new Set<string>(['auto', ...WEBSEARCH_PROVIDERS]);
const VALID_SOURCE_POLICIES = new Set<string>(['auto', 'keyless_only', 'api_only', 'all_enabled']);
const VALID_INTENTS = new Set<string>(['auto', 'research', 'site', 'url', 'download']);
const VALID_TIMES = new Set<string>(['day', 'week', 'month', 'year']);
const DOMAIN_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const LANG_PATTERN = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;

function parseProvider(value: unknown): WebsearchProviderSelection {
  if (value === undefined) return 'auto';
  if (typeof value === 'string') {
    const lowered = value.toLowerCase();
    if (VALID_PROVIDERS.has(lowered) || isCustomSearchProviderId(lowered)) {
      return lowered as WebsearchProviderSelection;
    }
  }
  throw new CommandError(`--provider must be one of: auto, ${WEBSEARCH_PROVIDERS.join(', ')}.`);
}

function parseProvidersList(value: unknown): WebsearchProviderName[] | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new CommandError(
      `--providers requires a comma-separated list from: ${WEBSEARCH_PROVIDERS.join(', ')}.`,
    );
  }
  const parsed: WebsearchProviderName[] = [];
  for (const raw of value.split(',')) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    if (
      !(WEBSEARCH_PROVIDERS as readonly string[]).includes(name) &&
      !isCustomSearchProviderId(name)
    ) {
      throw new CommandError(
        `--providers entries must be drawn from: ${WEBSEARCH_PROVIDERS.join(', ')}.`,
      );
    }
    if (!parsed.includes(name as WebsearchProviderName)) {
      parsed.push(name as WebsearchProviderName);
    }
  }
  if (parsed.length === 0) {
    throw new CommandError(
      `--providers requires at least one provider from: ${WEBSEARCH_PROVIDERS.join(', ')}.`,
    );
  }
  return parsed;
}

function parseSourcePolicy(value: unknown): WebsearchSourcePolicy | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && VALID_SOURCE_POLICIES.has(value.toLowerCase())) {
    return value.toLowerCase() as WebsearchSourcePolicy;
  }
  throw new CommandError('--sources must be one of: auto, keyless_only, api_only, all_enabled.');
}

function parseIntent(value: unknown): WebsearchIntent | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && VALID_INTENTS.has(value.toLowerCase())) {
    return value.toLowerCase() as WebsearchIntent;
  }
  throw new CommandError('--intent must be one of: auto, research, site, url, download.');
}

function parseTimeRange(value: unknown): WebsearchTimeRange | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && VALID_TIMES.has(value.toLowerCase())) {
    return value.toLowerCase() as WebsearchTimeRange;
  }
  throw new CommandError('--time must be one of: day, week, month, year.');
}

function parseSite(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new CommandError('--site requires a bare domain name.');
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  if (!DOMAIN_PATTERN.test(normalized)) {
    throw new CommandError('--site must be a bare domain name (for example, docs.python.org).');
  }
  return normalized;
}

function parseLang(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !LANG_PATTERN.test(value.trim())) {
    throw new CommandError('--lang must be a valid language tag (for example, en-US or zh-CN).');
  }
  return value.trim();
}

function parseFormat(value: unknown): WebsearchFetchFormat {
  if (value === undefined) return 'markdown';
  if (value === 'markdown' || value === 'text') return value;
  throw new CommandError('--format must be markdown or text.');
}

export async function dispatchWebsearch(
  command: ParsedCommand,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const query = command.operands.join(' ').trim();
  if (!query) {
    throw new CommandError('websearch requires a non-empty search query.');
  }
  if (query.length > SEARCH_CORE_MAX_QUERY_LENGTH) {
    throw new CommandError(
      `Search query cannot exceed ${SEARCH_CORE_MAX_QUERY_LENGTH} characters.`,
    );
  }

  const limit =
    command.options.limit === undefined
      ? undefined
      : integer(command.options.limit, 'Result limit', 1, WEBSEARCH_MAX_LIMIT);
  const cursor =
    typeof command.options.cursor === 'string' && command.options.cursor.trim()
      ? command.options.cursor.trim()
      : undefined;
  const provider = parseProvider(command.options.provider);
  const providers = parseProvidersList(command.options.providers);
  const sourcePolicy = parseSourcePolicy(command.options.sources);
  const intent = parseIntent(command.options.intent);
  const site = parseSite(command.options.site);
  const time = parseTimeRange(command.options.time);
  const lang = parseLang(command.options.lang);
  const fetchCount =
    command.options.fetch === undefined
      ? 0
      : integer(command.options.fetch, 'Fetch count', 0, WEBSEARCH_MAX_FETCH);
  const fetchChars =
    command.options['fetch-chars'] === undefined
      ? WEBSEARCH_DEFAULT_FETCH_CHARS
      : integer(
          command.options['fetch-chars'],
          'Fetch character limit',
          200,
          WEBSEARCH_MAX_FETCH_CHARS,
        );
  const format = parseFormat(command.options.format);
  const timeoutMs =
    command.options.timeout === undefined
      ? undefined
      : integer(command.options.timeout, 'Timeout', 1_000, 60_000);
  const noThrottle = command.options['no-throttle'] === true;
  const noMemory = command.options['no-memory'] === true;

  const result = await runWebsearch(
    {
      query,
      limit,
      ...(cursor ? { cursor } : {}),
      provider,
      ...(providers ? { providers } : {}),
      ...(sourcePolicy ? { sourcePolicy } : {}),
      ...(intent ? { intent } : {}),
      site,
      time,
      lang,
      fetchCount,
      fetchChars,
      format,
      timeoutMs,
      ...(command.options['no-cache'] === true ? { noCache: true } : {}),
      noThrottle,
      noMemory,
    },
    signal,
  );

  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    structuredContent: result as unknown as Record<string, unknown>,
    isError: !result.ok,
  };
}
