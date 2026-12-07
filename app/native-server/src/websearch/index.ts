import { resolveSiteMemoryHome, runWebfetch, type WebfetchEscalation } from '../webfetch';
import { WebfetchError, type WebfetchErrorCode } from '../webfetch/fetch';
import { buildSiteMemoryEscalation, normalizeSiteHost, readSiteMemory } from '../site-memory';
import { executeSearchProvider, resolveProviderOrder } from './providers';
import { normalizeAndDedupeHits, selectItemsForFetch } from './rank';
import {
  WebsearchProviderError,
  type WebsearchCitation,
  type WebsearchDeps,
  type WebsearchFallbackHint,
  type WebsearchFetchedPage,
  type WebsearchProviderAttempt,
  type WebsearchProviderName,
  type WebsearchResult,
  type WebsearchResultItem,
  type WebsearchRunOptions,
} from './types';

export { WEBSEARCH_PROVIDERS } from './providers';
export * from './types';

export const WEBSEARCH_DEFAULT_LIMIT = 8;
export const WEBSEARCH_MAX_LIMIT = 20;
export const WEBSEARCH_MAX_FETCH = 8;
export const WEBSEARCH_DEFAULT_FETCH_CHARS = 4000;
export const WEBSEARCH_MAX_FETCH_CHARS = 32_768;
export const WEBSEARCH_DEFAULT_TIMEOUT_MS = 12_000;
const WEBSEARCH_FETCH_CONCURRENCY = 4;
const BLOCKED_FETCH_CODES = new Set<WebfetchErrorCode>(['RESTRICTED_URL', 'PRIVATE_NETWORK']);

function buildEffectiveQuery(query: string, site?: string): string {
  const trimmed = query.trim();
  if (!site) return trimmed;
  const normalizedSite = site
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  if (!normalizedSite) return trimmed;
  const siteToken = `site:${normalizedSite}`;
  if (trimmed.toLowerCase().includes(siteToken)) return trimmed;
  return `${trimmed} ${siteToken}`;
}

function browserSearchEscalation(effectiveQuery: string, reason: string): WebfetchEscalation {
  const searchUrl = `https://www.bing.com/search?q=${encodeURIComponent(effectiveQuery)}`;
  return {
    recommended: true,
    code: 'BROWSER_FALLBACK',
    reason,
    suggestedCommand: `browserpaw open ${JSON.stringify(searchUrl)}`,
  };
}

async function runPool<TItem>(
  items: readonly TItem[],
  concurrency: number,
  worker: (item: TItem) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const currentIndex = cursor++;
        await worker(items[currentIndex]);
      }
    }),
  );
}

export async function runWebsearch(
  options: WebsearchRunOptions,
  signal: AbortSignal,
  deps: WebsearchDeps = {},
): Promise<WebsearchResult> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const rawQuery = options.query.trim();
  if (!rawQuery) {
    throw new WebsearchProviderError('Search query must not be empty.', 'INVALID_QUERY', 'bing');
  }

  const limit = Math.max(
    1,
    Math.min(WEBSEARCH_MAX_LIMIT, options.limit ?? WEBSEARCH_DEFAULT_LIMIT),
  );
  const providerSelection = options.provider ?? 'auto';
  const fetchCount = Math.max(0, Math.min(WEBSEARCH_MAX_FETCH, options.fetchCount ?? 0));
  const fetchChars = Math.max(
    200,
    Math.min(WEBSEARCH_MAX_FETCH_CHARS, options.fetchChars ?? WEBSEARCH_DEFAULT_FETCH_CHARS),
  );
  const format = options.format ?? 'markdown';
  const timeoutMs = Math.max(
    1_000,
    Math.min(60_000, options.timeoutMs ?? WEBSEARCH_DEFAULT_TIMEOUT_MS),
  );
  const noThrottle = options.noThrottle === true;
  const noMemory = options.noMemory === true;
  const memoryHome = resolveSiteMemoryHome(deps);
  const env = deps.env ?? process.env;
  const effectiveQuery = buildEffectiveQuery(rawQuery, options.site);

  const providerOrder = resolveProviderOrder(providerSelection, env);
  const attemptedProviders: WebsearchProviderAttempt[] = [];
  let chosenProvider: WebsearchProviderName | undefined;
  let results: WebsearchResultItem[] = [];

  for (const candidateProvider of providerOrder) {
    if (signal.aborted) {
      return {
        ok: false,
        query: rawQuery,
        effectiveQuery,
        attemptedProviders,
        results: [],
        citations: [],
        fetchedCount: 0,
        fallbackUrls: [],
        durationMs: now() - startedAt,
        code: 'TIMEOUT',
        error: 'Search aborted.',
      };
    }

    const attemptStarted = now();
    try {
      const rawHits = await executeSearchProvider(candidateProvider, {
        effectiveQuery,
        limit,
        time: options.time,
        lang: options.lang,
        timeoutMs,
        noThrottle,
        signal,
        env,
        deps,
      });
      const deduped = normalizeAndDedupeHits(rawHits, limit);
      if (deduped.length === 0) {
        attemptedProviders.push({
          provider: candidateProvider,
          ok: false,
          resultCount: 0,
          code: 'NO_RESULTS',
          reason: `Provider ${candidateProvider} returned no usable public HTTP(S) results.`,
          durationMs: now() - attemptStarted,
        });
        continue;
      }
      attemptedProviders.push({
        provider: candidateProvider,
        ok: true,
        resultCount: deduped.length,
        durationMs: now() - attemptStarted,
      });
      chosenProvider = candidateProvider;
      results = deduped;
      break;
    } catch (error) {
      const providerError =
        error instanceof WebsearchProviderError
          ? error
          : new WebsearchProviderError(
              error instanceof Error ? error.message : String(error),
              'NETWORK_ERROR',
              candidateProvider,
            );
      attemptedProviders.push({
        provider: candidateProvider,
        ok: false,
        code: providerError.code,
        reason: providerError.message,
        durationMs: now() - attemptStarted,
      });
      if (providerSelection !== 'auto') {
        break;
      }
    }
  }

  if (!chosenProvider) {
    const lastAttempt = attemptedProviders[attemptedProviders.length - 1];
    const isMissingKey = providerSelection !== 'auto' && lastAttempt?.code === 'MISSING_API_KEY';
    const failureCode = isMissingKey
      ? 'MISSING_API_KEY'
      : providerSelection !== 'auto' && lastAttempt?.code
        ? lastAttempt.code
        : 'ALL_PROVIDERS_FAILED';
    const reason =
      lastAttempt?.reason ?? 'All configured websearch providers failed to return results.';
    return {
      ok: false,
      query: rawQuery,
      effectiveQuery,
      attemptedProviders,
      results: [],
      citations: [],
      fetchedCount: 0,
      fallbackUrls: [],
      durationMs: now() - startedAt,
      code: failureCode,
      error: reason,
      ...(isMissingKey ? {} : { escalation: browserSearchEscalation(effectiveQuery, reason) }),
    };
  }

  let fetchedCount = 0;

  if (fetchCount > 0 && results.length > 0) {
    const targets = selectItemsForFetch(results, fetchCount);
    const fetchRunner = deps.runWebfetch ?? runWebfetch;
    const pageTimeoutMs = Math.min(timeoutMs, 15_000);
    const memorySites =
      memoryHome && !noMemory ? readSiteMemory(memoryHome, now()).sites : undefined;

    await runPool(targets, WEBSEARCH_FETCH_CONCURRENCY, async (item) => {
      if (signal.aborted) return;
      if (memorySites) {
        const host = normalizeSiteHost(item.url);
        const remembered = host ? memorySites[host] : undefined;
        if (remembered?.verdict === 'browser_required') {
          item.fetched = {
            status: 'escalated',
            finalUrl: item.url,
            ...(remembered.httpStatus !== undefined ? { httpStatus: remembered.httpStatus } : {}),
            format,
            tier: 'none',
            bytes: 0,
            truncated: false,
            durationMs: 0,
            escalation: buildSiteMemoryEscalation(item.url, remembered),
          };
          return;
        }
      }
      try {
        const fetched = await fetchRunner(
          {
            url: item.url,
            format,
            maxChars: fetchChars,
            timeoutMs: pageTimeoutMs,
            noThrottle,
            noMemory,
          },
          signal,
          deps,
        );
        if (fetched.escalation) {
          item.fetched = {
            status: 'escalated',
            finalUrl: fetched.finalUrl,
            httpStatus: fetched.status,
            title: fetched.title,
            format,
            tier: fetched.tier,
            bytes: fetched.bytes,
            truncated: fetched.truncated,
            durationMs: fetched.durationMs,
            escalation: fetched.escalation,
          };
          return;
        }
        const page: WebsearchFetchedPage = {
          status: fetched.ok ? 'ok' : 'error',
          finalUrl: fetched.finalUrl,
          httpStatus: fetched.status,
          title: fetched.title,
          format,
          tier: fetched.tier,
          content: fetched.content,
          bytes: fetched.bytes,
          truncated: fetched.truncated,
          durationMs: fetched.durationMs,
          ...(fetched.ok ? {} : { error: `HTTP ${fetched.status}` }),
        };
        item.fetched = page;
        if (fetched.ok) fetchedCount++;
      } catch (error) {
        if (error instanceof WebfetchError) {
          const isBlocked = BLOCKED_FETCH_CODES.has(error.code);
          item.fetched = {
            status: isBlocked ? 'blocked' : 'error',
            code: error.code.toLowerCase(),
            error: error.message,
          };
          return;
        }
        item.fetched = {
          status: 'error',
          code: 'fetch_failed',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    });
  }

  const fallbackUrls: WebsearchFallbackHint[] = [];
  for (const item of results) {
    if (item.fetched?.status === 'escalated' && item.fetched.escalation) {
      fallbackUrls.push({
        url: item.url,
        code: item.fetched.escalation.code,
        reason: item.fetched.escalation.reason,
        suggestedCommand: item.fetched.escalation.suggestedCommand,
      });
    }
  }

  const citations: WebsearchCitation[] = results.map((item) => ({
    index: item.rank,
    title: item.title,
    url: item.url,
    domain: item.domain,
    fetched: item.fetched?.status === 'ok',
  }));

  return {
    ok: true,
    query: rawQuery,
    effectiveQuery,
    provider: chosenProvider,
    attemptedProviders,
    results,
    citations,
    fetchedCount,
    fallbackUrls,
    durationMs: now() - startedAt,
  };
}
