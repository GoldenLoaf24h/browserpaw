import { resolveSiteMemoryHome, runWebfetch, type WebfetchEscalation } from '../webfetch';
import { WebfetchError, type WebfetchErrorCode } from '../webfetch/fetch';
import { buildSiteMemoryEscalation, normalizeSiteHost, readSiteMemory } from '../site-memory';
import { executeSearchProvider, providerTimeSupportNote, resolveProviderOrder } from './providers';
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
const CACHE_MAX_ENTRIES = 64;
const POSITIVE_CACHE_TTL_MS = 120_000;
const NEGATIVE_CACHE_TTL_MS = 20_000;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_BASE_OPEN_MS = 30_000;
const CIRCUIT_MAX_OPEN_MS = 120_000;
const CIRCUITABLE_CODES = new Set([
  'RATE_LIMITED',
  'ANTI_BOT',
  'TIMEOUT',
  'HTTP_ERROR',
  'NETWORK_ERROR',
]);

interface CacheEntry {
  value: WebsearchResult;
  expiresAt: number;
}

interface CircuitState {
  failures: number;
  openUntil?: number;
}

const searchCache = new Map<string, CacheEntry>();
const circuitStates = new Map<WebsearchProviderName, CircuitState>();

export function resetWebsearchStateForTests(): void {
  searchCache.clear();
  circuitStates.clear();
}

function cacheGet(key: string, nowMs: number): WebsearchResult | undefined {
  const entry = searchCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= nowMs) {
    searchCache.delete(key);
    return undefined;
  }
  searchCache.delete(key);
  searchCache.set(key, entry);
  return entry.value;
}

function cacheSet(key: string, value: WebsearchResult, ttlMs: number, nowMs: number): void {
  searchCache.delete(key);
  searchCache.set(key, { value, expiresAt: nowMs + ttlMs });
  while (searchCache.size > CACHE_MAX_ENTRIES) {
    const oldest = searchCache.keys().next().value;
    if (oldest === undefined) break;
    searchCache.delete(oldest);
  }
}

function cloneResult(result: WebsearchResult): WebsearchResult {
  return {
    ...result,
    attemptedProviders: result.attemptedProviders.map((entry) => ({ ...entry })),
    results: result.results.map((item) => ({
      ...item,
      ...(item.fetched ? { fetched: { ...item.fetched } } : {}),
    })),
    citations: result.citations.map((entry) => ({ ...entry })),
    fallbackUrls: result.fallbackUrls.map((entry) => ({ ...entry })),
  };
}

function buildCacheKey(
  options: WebsearchRunOptions,
  effectiveQuery: string,
  limit: number,
  timeoutMs: number,
): string {
  return JSON.stringify({
    query: effectiveQuery,
    limit,
    provider: options.provider ?? 'auto',
    time: options.time ?? null,
    lang: options.lang ?? null,
    noThrottle: options.noThrottle === true,
    noMemory: options.noMemory === true,
    timeoutMs,
  });
}

function circuitOpenRemainingMs(provider: WebsearchProviderName, nowMs: number): number {
  const state = circuitStates.get(provider);
  if (!state?.openUntil) return 0;
  const remaining = state.openUntil - nowMs;
  if (remaining > 0) return remaining;
  return 0;
}

function recordCircuitSuccess(provider: WebsearchProviderName): void {
  circuitStates.delete(provider);
}

function recordCircuitFailure(
  provider: WebsearchProviderName,
  error: WebsearchProviderError,
  nowMs: number,
): void {
  if (!CIRCUITABLE_CODES.has(error.code)) return;
  const state = circuitStates.get(provider) ?? { failures: 0 };
  state.failures += 1;
  if (state.failures >= CIRCUIT_FAILURE_THRESHOLD) {
    const requested = error.retryAfterMs ?? CIRCUIT_BASE_OPEN_MS;
    const openMs = Math.max(CIRCUIT_BASE_OPEN_MS, Math.min(requested, CIRCUIT_MAX_OPEN_MS));
    state.openUntil = nowMs + openMs;
  }
  circuitStates.set(provider, state);
}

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
  const cacheEnabled =
    deps.enableRuntimeCache === true ||
    (!deps.fetchImpl && deps.disableCache !== true && deps.enableRuntimeCache !== false);
  const circuitEnabled =
    deps.enableCircuitBreaker === true ||
    (!deps.fetchImpl && deps.disableCircuitBreaker !== true && deps.enableCircuitBreaker !== false);
  const cacheKey = cacheEnabled
    ? buildCacheKey(options, effectiveQuery, limit, timeoutMs)
    : undefined;
  let cachedSearch: WebsearchResult | undefined;
  if (cacheKey) {
    const cached = cacheGet(cacheKey, now());
    if (cached) {
      if (fetchCount === 0) {
        return { ...cloneResult(cached), cached: true };
      }
      cachedSearch = cloneResult(cached);
    }
  }

  const providerOrder = resolveProviderOrder(providerSelection, env, options.time);
  const attemptedProviders: WebsearchProviderAttempt[] = cachedSearch
    ? cachedSearch.attemptedProviders.map((entry) => ({ ...entry }))
    : [];
  let chosenProvider: WebsearchProviderName | undefined = cachedSearch?.provider;
  let results: WebsearchResultItem[] = cachedSearch
    ? cachedSearch.results.map((item) => ({ ...item }))
    : [];
  let providerOrderForRun = providerOrder;

  if (cachedSearch) {
    providerOrderForRun = [];
  } else if (circuitEnabled && providerSelection === 'auto') {
    const available = providerOrder.filter(
      (provider) => circuitOpenRemainingMs(provider, now()) === 0,
    );
    if (available.length > 0) {
      for (const provider of providerOrder) {
        if (available.includes(provider)) continue;
        const retryAfterMs = circuitOpenRemainingMs(provider, now());
        attemptedProviders.push({
          provider,
          ok: false,
          code: 'CIRCUIT_OPEN',
          reason: `Provider ${provider} circuit is open for another ${retryAfterMs}ms.`,
          retryAfterMs,
          note: 'Skipped because recent attempts kept failing.',
          durationMs: 0,
        });
      }
      providerOrderForRun = available;
    } else {
      let earliest: WebsearchProviderName | undefined;
      let earliestRemaining = Number.POSITIVE_INFINITY;
      for (const provider of providerOrder) {
        const remaining = circuitOpenRemainingMs(provider, now());
        if (remaining < earliestRemaining) {
          earliest = provider;
          earliestRemaining = remaining;
        }
      }
      providerOrderForRun = earliest ? [earliest] : providerOrder;
      for (const provider of providerOrder) {
        if (provider === earliest) continue;
        const retryAfterMs = circuitOpenRemainingMs(provider, now());
        attemptedProviders.push({
          provider,
          ok: false,
          code: 'CIRCUIT_OPEN',
          reason: `Provider ${provider} circuit is open for another ${retryAfterMs}ms.`,
          retryAfterMs,
          note: 'Skipped because recent attempts kept failing; probing the earliest half-open provider.',
          durationMs: 0,
        });
      }
    }
  }

  for (const candidateProvider of providerOrderForRun) {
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
      const deduped = normalizeAndDedupeHits(rawHits, limit, effectiveQuery);
      if (deduped.length === 0) {
        const note = providerTimeSupportNote(candidateProvider, options.time);
        attemptedProviders.push({
          provider: candidateProvider,
          ok: false,
          resultCount: 0,
          code: 'NO_RESULTS',
          reason: `Provider ${candidateProvider} returned no usable public HTTP(S) results.`,
          ...(note ? { note } : {}),
          durationMs: now() - attemptStarted,
        });
        continue;
      }
      if (circuitEnabled) recordCircuitSuccess(candidateProvider);
      const note = providerTimeSupportNote(candidateProvider, options.time);
      attemptedProviders.push({
        provider: candidateProvider,
        ok: true,
        resultCount: deduped.length,
        ...(note ? { note } : {}),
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
      if (circuitEnabled) recordCircuitFailure(candidateProvider, providerError, now());
      const note = providerTimeSupportNote(candidateProvider, options.time);
      attemptedProviders.push({
        provider: candidateProvider,
        ok: false,
        code: providerError.code,
        reason: providerError.message,
        ...(providerError.retryAfterMs !== undefined
          ? { retryAfterMs: providerError.retryAfterMs }
          : {}),
        ...(note ? { note } : {}),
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
    const failure: WebsearchResult = {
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
    if (cacheKey && failureCode === 'ALL_PROVIDERS_FAILED') {
      cacheSet(cacheKey, cloneResult(failure), NEGATIVE_CACHE_TTL_MS, now());
    }
    return failure;
  }

  let fetchedCount = 0;
  let fetchFailures = 0;
  let fetchAborted = false;

  if (fetchCount > 0 && results.length > 0) {
    const targets = selectItemsForFetch(results, fetchCount);
    const fetchRunner = deps.runWebfetch ?? runWebfetch;
    const pageTimeoutMs = Math.min(timeoutMs, 15_000);
    const totalFetchBudgetMs = deps.totalFetchBudgetMs ?? Math.max(timeoutMs, 15_000);
    const fetchDeadline = now() + totalFetchBudgetMs;
    const fetchController = new AbortController();
    const onCallerAbort = () => fetchController.abort();
    if (signal.aborted) fetchController.abort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
    const deadlineTimer = setTimeout(() => fetchController.abort(), totalFetchBudgetMs);
    const memorySites =
      memoryHome && !noMemory ? readSiteMemory(memoryHome, now()).sites : undefined;

    try {
      await runPool(targets, WEBSEARCH_FETCH_CONCURRENCY, async (item) => {
        if (signal.aborted) {
          item.fetched = {
            status: 'error',
            code: 'aborted',
            error: 'Fetch aborted by caller signal.',
          };
          return;
        }
        const remainingMs = fetchDeadline - now();
        if (remainingMs <= 0) {
          item.fetched = {
            status: 'error',
            code: 'fetch_deadline',
            error: `Fetch skipped after the ${totalFetchBudgetMs}ms total budget was exhausted.`,
          };
          return;
        }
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
          const remainingBeforeRequest = Math.max(0, fetchDeadline - now());
          if (remainingBeforeRequest <= 0) {
            item.fetched = {
              status: 'error',
              code: 'fetch_deadline',
              error: `Fetch skipped after the ${totalFetchBudgetMs}ms total budget was exhausted.`,
            };
            return;
          }
          const requestTimeoutMs = Math.min(pageTimeoutMs, Math.max(1_000, remainingBeforeRequest));
          const fetched = await fetchRunner(
            {
              url: item.url,
              format,
              maxChars: fetchChars,
              timeoutMs: requestTimeoutMs,
              noThrottle,
              noMemory,
            },
            fetchController.signal,
            deps,
          );
          if (now() > fetchDeadline) {
            item.fetched = {
              status: 'error',
              code: 'fetch_deadline',
              error: `Fetch completed after the ${totalFetchBudgetMs}ms total budget was exhausted.`,
            };
            return;
          }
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
    } finally {
      clearTimeout(deadlineTimer);
      signal.removeEventListener('abort', onCallerAbort);
    }

    for (const item of targets) {
      if (!item.fetched) {
        item.fetched = {
          status: 'error',
          code: signal.aborted ? 'aborted' : 'fetch_deadline',
          error: signal.aborted
            ? 'Fetch aborted by caller signal.'
            : `Fetch did not complete within the ${totalFetchBudgetMs}ms total budget.`,
        };
      }
      if (item.fetched.status !== 'ok') fetchFailures++;
    }
    fetchAborted = signal.aborted;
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

  const response: WebsearchResult = {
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
    ...(fetchFailures > 0 ? { fetchFailures, partial: true } : {}),
    ...(fetchAborted ? { aborted: true } : {}),
    ...(cachedSearch ? { cached: true } : {}),
  };
  if (cacheKey && !cachedSearch && fetchCount === 0) {
    const searchOnly: WebsearchResult = {
      ...response,
      results: response.results.map((item) => {
        const { fetched: _fetched, ...rest } = item;
        return rest;
      }),
    };
    cacheSet(cacheKey, cloneResult(searchOnly), POSITIVE_CACHE_TTL_MS, now());
  }
  return response;
}
