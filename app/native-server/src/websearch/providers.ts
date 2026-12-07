import { parseRetryAfterMs } from 'chrome-mcp-shared';
import { detectAntiBotChallenge } from '../webfetch/anti-bot';
import { decodeResponseBody } from '../webfetch/decode';
import { fetchWebPage, WebfetchError, type FetchDeps } from '../webfetch/fetch';
import {
  notifyHostBackoff,
  normalizeThrottleHost,
  runThrottledForHost,
} from '../webfetch/throttle-registry';
import {
  WebsearchProviderError,
  type RawSearchHit,
  type WebsearchProviderName,
  type WebsearchProviderSelection,
  type WebsearchTimeRange,
} from './types';

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SEARCH_MAX_BYTES = 1024 * 1024;
const MAX_BACKOFF_MS = 60_000;

const API_PROVIDER_PRIORITY: readonly WebsearchProviderName[] = [
  'searxng',
  'brave',
  'tavily',
  'exa',
  'serper',
];
const KEYLESS_PROVIDER_PRIORITY: readonly WebsearchProviderName[] = ['bing', 'duckduckgo'];
const YEAR_CAPABLE_KEYLESS_PRIORITY: readonly WebsearchProviderName[] = ['duckduckgo', 'bing'];

export const WEBSEARCH_PROVIDERS: readonly WebsearchProviderName[] = [
  ...API_PROVIDER_PRIORITY,
  ...KEYLESS_PROVIDER_PRIORITY,
];

export interface WebsearchProviderCapability {
  nativeTimeRanges: readonly WebsearchTimeRange[];
  notes?: Partial<Record<WebsearchTimeRange, string>>;
}

export const WEBSEARCH_PROVIDER_CAPABILITIES: Record<
  WebsearchProviderName,
  WebsearchProviderCapability
> = {
  bing: {
    nativeTimeRanges: ['day', 'week', 'month'],
    notes: {
      year: 'Bing native RSS filters support day/week/month only; time=year is not applied.',
    },
  },
  duckduckgo: { nativeTimeRanges: ['day', 'week', 'month', 'year'] },
  searxng: { nativeTimeRanges: ['day', 'week', 'month', 'year'] },
  brave: { nativeTimeRanges: ['day', 'week', 'month', 'year'] },
  tavily: { nativeTimeRanges: ['day', 'week', 'month', 'year'] },
  exa: { nativeTimeRanges: ['day', 'week', 'month', 'year'] },
  serper: { nativeTimeRanges: ['day', 'week', 'month', 'year'] },
};

export function providerTimeSupportNote(
  provider: WebsearchProviderName,
  time?: WebsearchTimeRange,
): string | undefined {
  if (!time) return undefined;
  const capability = WEBSEARCH_PROVIDER_CAPABILITIES[provider];
  if (capability.nativeTimeRanges.includes(time)) return undefined;
  return (
    capability.notes?.[time] ??
    `Provider ${provider} does not natively support time=${time}; results are not time-filtered.`
  );
}

export interface ProviderSearchRequest {
  effectiveQuery: string;
  limit: number;
  time?: WebsearchTimeRange;
  lang?: string;
  timeoutMs: number;
  noThrottle: boolean;
  signal: AbortSignal;
  env: NodeJS.ProcessEnv;
  deps: FetchDeps;
}

export function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_whole, hex: string) => {
      const codePoint = Number.parseInt(hex, 16);
      return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : '';
    })
    .replace(/&#(\d+);/g, (_whole, decimal: string) => {
      const codePoint = Number.parseInt(decimal, 10);
      return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : '';
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function sanitizeSecretMessage(message: string, secrets: readonly string[]): string {
  let sanitized = message;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      sanitized = sanitized.split(secret).join('<redacted>');
    }
  }
  return sanitized;
}

function envValue(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  return typeof value === 'string' ? value.trim() : '';
}

function providerEnvKey(provider: WebsearchProviderName): string | null {
  switch (provider) {
    case 'searxng':
      return 'BROWSERPAW_SEARXNG_URL';
    case 'brave':
      return 'BRAVE_SEARCH_API_KEY';
    case 'tavily':
      return 'TAVILY_API_KEY';
    case 'exa':
      return 'EXA_API_KEY';
    case 'serper':
      return 'SERPER_API_KEY';
    default:
      return null;
  }
}

export function resolveProviderOrder(
  selection: WebsearchProviderSelection,
  env: NodeJS.ProcessEnv,
  time?: WebsearchTimeRange,
): WebsearchProviderName[] {
  if (selection !== 'auto') return [selection];
  const configuredApi = API_PROVIDER_PRIORITY.filter((provider) => {
    const key = providerEnvKey(provider);
    return key !== null && envValue(env, key).length > 0;
  });
  const keyless = time === 'year' ? YEAR_CAPABLE_KEYLESS_PRIORITY : KEYLESS_PROVIDER_PRIORITY;
  return [...configuredApi, ...keyless];
}

async function runProviderThrottle<T>(
  host: string,
  noThrottle: boolean,
  signal: AbortSignal,
  task: () => Promise<T>,
): Promise<T> {
  return runThrottledForHost(normalizeThrottleHost(host), task, {
    signal,
    disabled: noThrottle,
  });
}

async function fetchProviderGet(
  provider: WebsearchProviderName,
  url: string,
  headers: Record<string, string>,
  request: ProviderSearchRequest,
  secrets: readonly string[],
  allowPrivateNetwork = false,
): Promise<{ status: number; text: string; contentType: string; headers: Record<string, string> }> {
  const parsed = new URL(url);
  try {
    const response = await runProviderThrottle(
      parsed.hostname,
      request.noThrottle,
      request.signal,
      () =>
        fetchWebPage(
          url,
          {
            headers,
            timeoutMs: request.timeoutMs,
            maxBytes: SEARCH_MAX_BYTES,
            signal: request.signal,
            allowPrivateNetwork,
          },
          request.deps,
        ),
    );
    return {
      status: response.status,
      text: decodeResponseBody(response.body, response.contentType).text,
      contentType: response.contentType,
      headers: response.headers,
    };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const safeMessage = sanitizeSecretMessage(rawMessage, secrets);
    if (error instanceof WebfetchError && error.code === 'TIMEOUT') {
      throw new WebsearchProviderError(safeMessage, 'TIMEOUT', provider);
    }
    throw new WebsearchProviderError(safeMessage, 'NETWORK_ERROR', provider);
  }
}

async function fetchProviderPostJson(
  provider: WebsearchProviderName,
  url: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  request: ProviderSearchRequest,
  secrets: readonly string[],
): Promise<{ status: number; text: string; headers: Record<string, string> }> {
  const parsed = new URL(url);
  const fetchImpl = request.deps.fetchImpl ?? fetch;
  const execute = async () => {
    const controller = new AbortController();
    let didTimeout = false;
    const timer = setTimeout(() => {
      didTimeout = true;
      controller.abort();
    }, request.timeoutMs);
    const onAbort = () => controller.abort();
    if (request.signal.aborted) controller.abort();
    else request.signal.addEventListener('abort', onAbort, { once: true });

    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...headers,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key.toLowerCase()] = value;
      });
      const declaredLength = Number.parseInt(responseHeaders['content-length'] ?? '', 10);
      if (Number.isFinite(declaredLength) && declaredLength > SEARCH_MAX_BYTES) {
        throw new WebsearchProviderError(
          `Provider ${provider} response exceeded ${SEARCH_MAX_BYTES} bytes.`,
          'PARSE_ERROR',
          provider,
        );
      }
      const text = await response.text();
      if (response.status === 429 || response.status === 503) {
        const retryAfterMs = parseRetryAfterMs(
          responseHeaders['retry-after'] ?? '',
          Date.now(),
          MAX_BACKOFF_MS,
        );
        notifyHostBackoff(
          normalizeThrottleHost(parsed.hostname),
          retryAfterMs > 0 ? retryAfterMs : 1_000,
        );
      }
      return { status: response.status, text, headers: responseHeaders };
    } catch (error) {
      if (error instanceof WebsearchProviderError) throw error;
      if (didTimeout && !request.signal.aborted) {
        throw new WebsearchProviderError(
          `Search provider ${provider} timed out after ${request.timeoutMs}ms.`,
          'TIMEOUT',
          provider,
        );
      }
      const safeMessage = sanitizeSecretMessage(
        error instanceof Error ? error.message : String(error),
        secrets,
      );
      throw new WebsearchProviderError(safeMessage, 'NETWORK_ERROR', provider);
    } finally {
      clearTimeout(timer);
      request.signal.removeEventListener('abort', onAbort);
    }
  };
  return runProviderThrottle(parsed.hostname, request.noThrottle, request.signal, execute);
}

function assertHttpSuccess(
  provider: WebsearchProviderName,
  status: number,
  headers: Record<string, string>,
  body: string,
  secrets: readonly string[],
): void {
  const retryAfterHeader = headers['retry-after'] ?? '';
  const rateLimit503 =
    status === 503 &&
    ('retry-after' in headers ||
      /rate.?limit|too many requests|throttl|quota|try again later|temporarily unavailable/i.test(
        body,
      ));
  if (status === 429 || rateLimit503) {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader, Date.now(), MAX_BACKOFF_MS);
    throw new WebsearchProviderError(
      `Provider ${provider} returned HTTP ${status} (rate limited).`,
      'RATE_LIMITED',
      provider,
      retryAfterMs || undefined,
    );
  }
  if (status < 200 || status >= 300) {
    const preview = sanitizeSecretMessage(body.slice(0, 160).replace(/\s+/g, ' '), secrets);
    throw new WebsearchProviderError(
      `Provider ${provider} returned HTTP ${status}${preview ? `: ${preview}` : ''}`,
      'HTTP_ERROR',
      provider,
    );
  }
}

export function parseBingRssXml(xml: string): RawSearchHit[] {
  const hits: RawSearchHit[] = [];
  const itemPattern = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemPattern.exec(xml)) !== null) {
    const block = match[1];
    const extractTag = (tagName: string): string => {
      const tagMatch = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i').exec(
        block,
      );
      return tagMatch ? decodeHtmlEntities(tagMatch[1]).trim() : '';
    };
    const title = stripHtmlTags(extractTag('title'));
    const url = extractTag('link');
    const snippet = stripHtmlTags(extractTag('description'));
    const publishedAt = extractTag('pubDate') || undefined;
    if (!title || !url) continue;
    hits.push({ title, url, snippet, publishedAt, provider: 'bing' });
  }
  return hits;
}

async function searchBing(request: ProviderSearchRequest): Promise<RawSearchHit[]> {
  const params = new URLSearchParams({
    format: 'rss',
    q: request.effectiveQuery,
  });
  if (request.lang) params.set('setlang', request.lang);
  if (request.time === 'day') params.set('filters', 'ex1:"ez1"');
  else if (request.time === 'week') params.set('filters', 'ex1:"ez2"');
  else if (request.time === 'month') params.set('filters', 'ex1:"ez3"');

  const acceptLang = request.lang ? `${request.lang},en;q=0.8` : 'en-US,en;q=0.9,zh-CN;q=0.8';
  const response = await fetchProviderGet(
    'bing',
    `https://www.bing.com/search?${params.toString()}`,
    {
      'User-Agent': DEFAULT_USER_AGENT,
      Accept: 'application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': acceptLang,
    },
    request,
    [],
  );

  assertHttpSuccess('bing', response.status, response.headers, response.text, []);

  const isRss = /<rss\b/i.test(response.text) && /<channel\b/i.test(response.text);
  if (!isRss) {
    const antiBot = detectAntiBotChallenge({
      status: response.status,
      headers: response.headers,
      html: response.text,
    });
    if (antiBot.blocked) {
      throw new WebsearchProviderError(
        antiBot.reason ?? 'Bing returned an anti-bot challenge page.',
        'ANTI_BOT',
        'bing',
      );
    }
    throw new WebsearchProviderError('Bing did not return an RSS feed.', 'PARSE_ERROR', 'bing');
  }

  const hits = parseBingRssXml(response.text);
  if (hits.length === 0) {
    throw new WebsearchProviderError('Bing RSS returned 0 search results.', 'NO_RESULTS', 'bing');
  }
  return hits;
}

export function unwrapDuckDuckGoUrl(rawHref: string): string {
  const decodedHref = decodeHtmlEntities(rawHref).trim();
  if (!decodedHref) return '';
  const normalized = decodedHref.startsWith('//') ? `https:${decodedHref}` : decodedHref;
  try {
    const parsed = new URL(normalized, 'https://duckduckgo.com');
    const uddg = parsed.searchParams.get('uddg');
    if (uddg) return uddg;
    return parsed.href;
  } catch {
    return decodedHref;
  }
}

function extractHtmlAttribute(tagAttrs: string, attrName: string): string {
  const pattern = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = pattern.exec(tagAttrs);
  return match ? (match[1] ?? match[2] ?? '') : '';
}

export function parseDuckDuckGoHtml(html: string): RawSearchHit[] {
  const hits: RawSearchHit[] = [];
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const anchorMatches: Array<{ href: string; title: string; index: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = anchorPattern.exec(html)) !== null) {
    const attrs = match[1];
    const className = extractHtmlAttribute(attrs, 'class');
    if (!/\bresult__a\b/.test(className)) continue;
    const href = extractHtmlAttribute(attrs, 'href');
    if (!href) continue;
    anchorMatches.push({
      href,
      title: stripHtmlTags(match[2]),
      index: match.index,
    });
  }

  for (let cursor = 0; cursor < anchorMatches.length; cursor++) {
    const current = anchorMatches[cursor];
    const nextIndex =
      anchorMatches[cursor + 1]?.index ?? Math.min(html.length, current.index + 2400);
    const slice = html.slice(current.index, nextIndex);
    const snippetMatch =
      /<(?:a|div|span)\b[^>]*class=(?:"[^"]*\bresult__snippet\b[^"]*"|'[^']*\bresult__snippet\b[^']*')[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(
        slice,
      );
    const url = unwrapDuckDuckGoUrl(current.href);
    const snippet = snippetMatch ? stripHtmlTags(snippetMatch[1]) : '';
    if (!current.title || !url) continue;
    hits.push({ title: current.title, url, snippet, provider: 'duckduckgo' });
  }
  return hits;
}

async function searchDuckDuckGo(request: ProviderSearchRequest): Promise<RawSearchHit[]> {
  const params = new URLSearchParams({ q: request.effectiveQuery });
  if (request.time === 'day') params.set('df', 'd');
  else if (request.time === 'week') params.set('df', 'w');
  else if (request.time === 'month') params.set('df', 'm');
  else if (request.time === 'year') params.set('df', 'y');

  const acceptLang = request.lang ? `${request.lang},en;q=0.8` : 'en-US,en;q=0.9';
  const response = await fetchProviderGet(
    'duckduckgo',
    `https://html.duckduckgo.com/html/?${params.toString()}`,
    {
      'User-Agent': DEFAULT_USER_AGENT,
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      'Accept-Language': acceptLang,
    },
    request,
    [],
  );

  if (response.status === 202) {
    throw new WebsearchProviderError(
      'DuckDuckGo returned HTTP 202 anti-bot challenge.',
      'ANTI_BOT',
      'duckduckgo',
    );
  }
  assertHttpSuccess('duckduckgo', response.status, response.headers, response.text, []);

  const hits = parseDuckDuckGoHtml(response.text);
  if (hits.length === 0) {
    const antiBot = detectAntiBotChallenge({
      status: response.status,
      headers: response.headers,
      html: response.text,
    });
    if (
      antiBot.blocked ||
      /anomaly-modal|bots use duckduckgo|select all squares|challenge-form/i.test(response.text)
    ) {
      throw new WebsearchProviderError(
        antiBot.reason ?? 'DuckDuckGo returned an anti-bot challenge page.',
        'ANTI_BOT',
        'duckduckgo',
      );
    }
    throw new WebsearchProviderError(
      'DuckDuckGo HTML returned 0 search results.',
      'NO_RESULTS',
      'duckduckgo',
    );
  }
  return hits;
}

async function searchSearxng(request: ProviderSearchRequest): Promise<RawSearchHit[]> {
  const rawBase = envValue(request.env, 'BROWSERPAW_SEARXNG_URL');
  if (!rawBase) {
    throw new WebsearchProviderError(
      'Provider searxng requires BROWSERPAW_SEARXNG_URL.',
      'MISSING_API_KEY',
      'searxng',
    );
  }
  let endpoint: URL;
  try {
    const baseUrl = new URL(rawBase);
    if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') {
      throw new Error('Unsupported protocol');
    }
    if (/\/search\/?$/i.test(baseUrl.pathname)) {
      endpoint = new URL(baseUrl.href);
    } else {
      const normalizedBase = baseUrl.href.endsWith('/') ? baseUrl.href : `${baseUrl.href}/`;
      endpoint = new URL('search', normalizedBase);
    }
  } catch {
    throw new WebsearchProviderError(
      'BROWSERPAW_SEARXNG_URL is not a valid http(s) URL.',
      'INVALID_QUERY',
      'searxng',
    );
  }
  endpoint.searchParams.set('format', 'json');
  endpoint.searchParams.set('q', request.effectiveQuery);
  if (request.time) endpoint.searchParams.set('time_range', request.time);
  if (request.lang) endpoint.searchParams.set('language', request.lang);

  const response = await fetchProviderGet(
    'searxng',
    endpoint.href,
    { Accept: 'application/json', 'User-Agent': DEFAULT_USER_AGENT },
    request,
    [],
    true,
  );
  assertHttpSuccess('searxng', response.status, response.headers, response.text, []);

  let parsed: { results?: Array<Record<string, unknown>> };
  try {
    parsed = JSON.parse(response.text) as { results?: Array<Record<string, unknown>> };
  } catch {
    throw new WebsearchProviderError('SearXNG returned invalid JSON.', 'PARSE_ERROR', 'searxng');
  }
  const hits: RawSearchHit[] = [];
  for (const entry of parsed.results ?? []) {
    const title = typeof entry.title === 'string' ? entry.title : '';
    const url = typeof entry.url === 'string' ? entry.url : '';
    const snippet = typeof entry.content === 'string' ? entry.content : '';
    const publishedAt =
      typeof entry.publishedDate === 'string' && entry.publishedDate
        ? entry.publishedDate
        : undefined;
    if (title && url) hits.push({ title, url, snippet, publishedAt, provider: 'searxng' });
  }
  if (hits.length === 0) {
    throw new WebsearchProviderError('SearXNG returned 0 search results.', 'NO_RESULTS', 'searxng');
  }
  return hits;
}

async function searchBrave(request: ProviderSearchRequest): Promise<RawSearchHit[]> {
  const apiKey = envValue(request.env, 'BRAVE_SEARCH_API_KEY');
  if (!apiKey) {
    throw new WebsearchProviderError(
      'Provider brave requires BRAVE_SEARCH_API_KEY.',
      'MISSING_API_KEY',
      'brave',
    );
  }
  const params = new URLSearchParams({
    q: request.effectiveQuery,
    count: String(Math.min(20, Math.max(1, request.limit))),
  });
  if (request.time === 'day') params.set('freshness', 'pd');
  else if (request.time === 'week') params.set('freshness', 'pw');
  else if (request.time === 'month') params.set('freshness', 'pm');
  else if (request.time === 'year') params.set('freshness', 'py');
  if (request.lang) params.set('search_lang', request.lang.split('-')[0].toLowerCase());

  const response = await fetchProviderGet(
    'brave',
    `https://api.search.brave.com/res/v1/web/search?${params.toString()}`,
    {
      Accept: 'application/json',
      'X-Subscription-Token': apiKey,
    },
    request,
    [apiKey],
  );
  assertHttpSuccess('brave', response.status, response.headers, response.text, [apiKey]);

  let parsed: { web?: { results?: Array<Record<string, unknown>> } };
  try {
    parsed = JSON.parse(response.text) as { web?: { results?: Array<Record<string, unknown>> } };
  } catch {
    throw new WebsearchProviderError('Brave API returned invalid JSON.', 'PARSE_ERROR', 'brave');
  }
  const hits: RawSearchHit[] = [];
  for (const entry of parsed.web?.results ?? []) {
    const title = typeof entry.title === 'string' ? entry.title : '';
    const url = typeof entry.url === 'string' ? entry.url : '';
    const snippet = typeof entry.description === 'string' ? entry.description : '';
    const publishedAt = typeof entry.age === 'string' && entry.age ? entry.age : undefined;
    if (title && url) hits.push({ title, url, snippet, publishedAt, provider: 'brave' });
  }
  if (hits.length === 0) {
    throw new WebsearchProviderError('Brave API returned 0 search results.', 'NO_RESULTS', 'brave');
  }
  return hits;
}

async function searchTavily(request: ProviderSearchRequest): Promise<RawSearchHit[]> {
  const apiKey = envValue(request.env, 'TAVILY_API_KEY');
  if (!apiKey) {
    throw new WebsearchProviderError(
      'Provider tavily requires TAVILY_API_KEY.',
      'MISSING_API_KEY',
      'tavily',
    );
  }
  const daysMap: Record<WebsearchTimeRange, number> = { day: 1, week: 7, month: 30, year: 365 };
  const payload: Record<string, unknown> = {
    api_key: apiKey,
    query: request.effectiveQuery,
    max_results: Math.min(20, Math.max(1, request.limit)),
    search_depth: 'basic',
  };
  if (request.time) payload.days = daysMap[request.time];

  const response = await fetchProviderPostJson(
    'tavily',
    'https://api.tavily.com/search',
    {},
    payload,
    request,
    [apiKey],
  );
  assertHttpSuccess('tavily', response.status, response.headers, response.text, [apiKey]);

  let parsed: { results?: Array<Record<string, unknown>> };
  try {
    parsed = JSON.parse(response.text) as { results?: Array<Record<string, unknown>> };
  } catch {
    throw new WebsearchProviderError('Tavily API returned invalid JSON.', 'PARSE_ERROR', 'tavily');
  }
  const hits: RawSearchHit[] = [];
  for (const entry of parsed.results ?? []) {
    const title = typeof entry.title === 'string' ? entry.title : '';
    const url = typeof entry.url === 'string' ? entry.url : '';
    const snippet = typeof entry.content === 'string' ? entry.content : '';
    const publishedAt =
      typeof entry.published_date === 'string' && entry.published_date
        ? entry.published_date
        : undefined;
    if (title && url) hits.push({ title, url, snippet, publishedAt, provider: 'tavily' });
  }
  if (hits.length === 0) {
    throw new WebsearchProviderError(
      'Tavily API returned 0 search results.',
      'NO_RESULTS',
      'tavily',
    );
  }
  return hits;
}

async function searchExa(request: ProviderSearchRequest): Promise<RawSearchHit[]> {
  const apiKey = envValue(request.env, 'EXA_API_KEY');
  if (!apiKey) {
    throw new WebsearchProviderError(
      'Provider exa requires EXA_API_KEY.',
      'MISSING_API_KEY',
      'exa',
    );
  }
  const payload: Record<string, unknown> = {
    query: request.effectiveQuery,
    numResults: Math.min(20, Math.max(1, request.limit)),
    contents: { text: { maxCharacters: 400 } },
  };
  if (request.time) {
    const dayMs = 86_400_000;
    const offsetDays: Record<WebsearchTimeRange, number> = {
      day: 1,
      week: 7,
      month: 30,
      year: 365,
    };
    payload.startPublishedDate = new Date(
      Date.now() - offsetDays[request.time] * dayMs,
    ).toISOString();
  }

  const response = await fetchProviderPostJson(
    'exa',
    'https://api.exa.ai/search',
    { 'x-api-key': apiKey },
    payload,
    request,
    [apiKey],
  );
  assertHttpSuccess('exa', response.status, response.headers, response.text, [apiKey]);

  let parsed: { results?: Array<Record<string, unknown>> };
  try {
    parsed = JSON.parse(response.text) as { results?: Array<Record<string, unknown>> };
  } catch {
    throw new WebsearchProviderError('Exa API returned invalid JSON.', 'PARSE_ERROR', 'exa');
  }
  const hits: RawSearchHit[] = [];
  for (const entry of parsed.results ?? []) {
    const title = typeof entry.title === 'string' ? entry.title : '';
    const url = typeof entry.url === 'string' ? entry.url : '';
    const snippet = typeof entry.text === 'string' ? entry.text : '';
    const publishedAt =
      typeof entry.publishedDate === 'string' && entry.publishedDate
        ? entry.publishedDate
        : undefined;
    if (title && url) hits.push({ title, url, snippet, publishedAt, provider: 'exa' });
  }
  if (hits.length === 0) {
    throw new WebsearchProviderError('Exa API returned 0 search results.', 'NO_RESULTS', 'exa');
  }
  return hits;
}

async function searchSerper(request: ProviderSearchRequest): Promise<RawSearchHit[]> {
  const apiKey = envValue(request.env, 'SERPER_API_KEY');
  if (!apiKey) {
    throw new WebsearchProviderError(
      'Provider serper requires SERPER_API_KEY.',
      'MISSING_API_KEY',
      'serper',
    );
  }
  const tbsMap: Record<WebsearchTimeRange, string> = {
    day: 'qdr:d',
    week: 'qdr:w',
    month: 'qdr:m',
    year: 'qdr:y',
  };
  const payload: Record<string, unknown> = {
    q: request.effectiveQuery,
    num: Math.min(20, Math.max(1, request.limit)),
  };
  if (request.time) payload.tbs = tbsMap[request.time];
  if (request.lang) payload.hl = request.lang.split('-')[0].toLowerCase();

  const response = await fetchProviderPostJson(
    'serper',
    'https://google.serper.dev/search',
    { 'X-API-KEY': apiKey },
    payload,
    request,
    [apiKey],
  );
  assertHttpSuccess('serper', response.status, response.headers, response.text, [apiKey]);

  let parsed: { organic?: Array<Record<string, unknown>> };
  try {
    parsed = JSON.parse(response.text) as { organic?: Array<Record<string, unknown>> };
  } catch {
    throw new WebsearchProviderError('Serper API returned invalid JSON.', 'PARSE_ERROR', 'serper');
  }
  const hits: RawSearchHit[] = [];
  for (const entry of parsed.organic ?? []) {
    const title = typeof entry.title === 'string' ? entry.title : '';
    const url = typeof entry.link === 'string' ? entry.link : '';
    const snippet = typeof entry.snippet === 'string' ? entry.snippet : '';
    const publishedAt = typeof entry.date === 'string' && entry.date ? entry.date : undefined;
    if (title && url) hits.push({ title, url, snippet, publishedAt, provider: 'serper' });
  }
  if (hits.length === 0) {
    throw new WebsearchProviderError(
      'Serper API returned 0 search results.',
      'NO_RESULTS',
      'serper',
    );
  }
  return hits;
}

export async function executeSearchProvider(
  provider: WebsearchProviderName,
  request: ProviderSearchRequest,
): Promise<RawSearchHit[]> {
  switch (provider) {
    case 'bing':
      return searchBing(request);
    case 'duckduckgo':
      return searchDuckDuckGo(request);
    case 'searxng':
      return searchSearxng(request);
    case 'brave':
      return searchBrave(request);
    case 'tavily':
      return searchTavily(request);
    case 'exa':
      return searchExa(request);
    case 'serper':
      return searchSerper(request);
  }
}
