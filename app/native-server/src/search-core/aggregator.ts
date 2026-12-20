import { isSearchCoreProviderName } from 'chrome-mcp-shared';
import { resolveSiteMemoryHome, runWebfetch, type WebfetchEscalation } from '../webfetch';
import { WebfetchError, type WebfetchErrorCode } from '../webfetch/fetch';
import { buildSiteMemoryEscalation, normalizeSiteHost, readSiteMemory } from '../site-memory';
import { NEGATIVE_CACHE_TTL_MS, POSITIVE_CACHE_TTL_MS, SearchCoreCache } from './cache';
import { SearchCircuitBreaker } from './circuit-breaker';
import {
  DEFAULT_SEARCH_LIMIT,
  DEFAULT_SEARCH_TIMEOUT_MS,
  buildSearchCoreConfigView,
  loadSearchCoreConfig,
} from './config';
import { deduplicateAndMergeHits } from './dedupe';
import {
  getProviderAdapter,
  providerTimeSupportNote,
  resolveEligibleProviders,
} from './provider-registry';
import { fuseAndRankCandidates, selectItemsForContentFetch } from './rank-fusion';
import { executeAdapterWithKeyRotation } from './retry-policy';
import {
  type RawSourceHit,
  type SearchCoreCitation,
  type SearchCoreConfigView,
  type SearchCoreDeps,
  type SearchCoreErrorCode,
  type SearchCoreFallbackHint,
  type SearchCoreIntent,
  type SearchCoreProviderName,
  type SearchCoreRequest,
  type SearchCoreResponse,
  type SearchCoreResultItem,
  type SearchCoreSourceAttempt,
  type SearchFetchedPage,
} from './types';

export const SEARCH_CORE_MAX_LIMIT = 20;
export const SEARCH_CORE_MAX_FETCH = 8;
export const SEARCH_CORE_DEFAULT_FETCH_CHARS = 4000;
export const SEARCH_CORE_MAX_FETCH_CHARS = 32_768;
const FETCH_CONCURRENCY = 4;
const BLOCKED_FETCH_CODES = new Set<WebfetchErrorCode>(['RESTRICTED_URL', 'PRIVATE_NETWORK']);

const runtimeCache = new SearchCoreCache();
const runtimeCircuitBreaker = new SearchCircuitBreaker();

export function resetSearchCoreStateForTests(): void {
  runtimeCache.clear();
  runtimeCircuitBreaker.clear();
}

export function getSearchCoreConfigView(options?: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
}): SearchCoreConfigView {
  const config = loadSearchCoreConfig(options?.homeDir);
  const nowMs = options?.nowMs ?? Date.now();
  return buildSearchCoreConfigView({
    config,
    env: options?.env,
    nowMs,
    getCircuitStatus: (provider) => runtimeCircuitBreaker.status(provider, nowMs),
  });
}

export function normalizeSearchQuery(rawQuery: string): string {
  return rawQuery.replace(/\s+/g, ' ').trim();
}

function buildEffectiveQuery(query: string, site?: string): string {
  const trimmedQuery = normalizeSearchQuery(query);
  if (!site) return trimmedQuery;
  const normalizedSite = site
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
  if (!normalizedSite) return trimmedQuery;
  if (/\bsite:/i.test(trimmedQuery)) return trimmedQuery;
  return `${trimmedQuery} site:${normalizedSite}`;
}

function classifyDefaultIntent(request: SearchCoreRequest): SearchCoreIntent {
  if (request.intent && request.intent !== 'auto') return request.intent;
  if (request.site?.trim()) return 'site';
  if (/^https?:\/\//i.test(request.query.trim())) return 'url';
  return 'research';
}

function buildCacheKey(
  request: SearchCoreRequest,
  effectiveQuery: string,
  limit: number,
  timeoutMs: number,
  providers: readonly SearchCoreProviderName[],
): string {
  return JSON.stringify({
    query: effectiveQuery,
    limit,
    providers,
    sourcePolicy: request.sourcePolicy ?? 'auto',
    time: request.time ?? null,
    lang: request.lang ?? null,
    noThrottle: request.noThrottle === true,
    noMemory: request.noMemory === true,
    timeoutMs,
  });
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const laneCount = Math.max(1, Math.min(concurrency, items.length));
  const runLane = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: laneCount }, () => runLane()));
  return results;
}

function buildFetchFailureHint(
  url: string,
  code: string,
  reason: string,
  suggestedCommand?: string,
): SearchCoreFallbackHint {
  return {
    url,
    code,
    reason,
    suggestedCommand: suggestedCommand ?? `browserpaw open ${JSON.stringify(url)} --json`,
  };
}

function buildSearchEscalation(
  query: string,
  attempts: readonly SearchCoreSourceAttempt[],
): { recommended: true; reason: string; code: string; suggestedCommand: string } {
  const searchUrl = `https://www.bing.com/search?q=${encodeURIComponent(query)}`;
  const antiBot = attempts.some((entry) => entry.code === 'ANTI_BOT');
  return {
    recommended: true,
    code: 'BROWSER_FALLBACK',
    reason: antiBot
      ? 'Search sources returned anti-bot challenges; open the search engine in a browser tab instead.'
      : 'All eligible search sources failed or returned no usable results.',
    suggestedCommand: `browserpaw open ${JSON.stringify(searchUrl)} --json`,
  };
}

function summarizeAllFailedError(
  attempts: readonly SearchCoreSourceAttempt[],
  aborted: boolean,
  timedOut: boolean,
): { code: SearchCoreErrorCode; error: string } {
  if (aborted) return { code: 'ABORTED', error: 'Search aborted before completion.' };
  if (attempts.length === 1 && attempts[0].code) {
    return {
      code: attempts[0].code,
      error: attempts[0].reason ?? `Search provider ${attempts[0].provider} failed.`,
    };
  }
  if (timedOut) {
    return { code: 'TIMEOUT', error: 'All eligible search sources timed out.' };
  }
  const summary = attempts.map((entry) => `${entry.provider}: ${entry.code ?? 'ERROR'}`).join(', ');
  return {
    code: 'ALL_PROVIDERS_FAILED',
    error: summary ? `All search sources failed (${summary}).` : 'No eligible search sources.',
  };
}

export async function runSearchCore(
  request: SearchCoreRequest,
  signal: AbortSignal,
  deps: SearchCoreDeps = {},
): Promise<SearchCoreResponse> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const normalizedQuery = normalizeSearchQuery(request.query ?? '');
  const intent = classifyDefaultIntent(request);
  const config = loadSearchCoreConfig(deps.homeDir);

  if (!normalizedQuery) {
    return {
      ok: false,
      query: request.query ?? '',
      normalizedQuery: '',
      effectiveQuery: '',
      intent,
      selectedPath: 'search_core',
      providersUsed: [],
      attemptedSources: [],
      attemptedProviders: [],
      results: [],
      citations: [],
      fetchedCount: 0,
      fallbackUrls: [],
      durationMs: Math.max(0, now() - startedAt),
      partial: false,
      aborted: false,
      timedOut: false,
      cached: false,
      dedupedCount: 0,
      code: 'INVALID_QUERY',
      error: 'Search query must be non-empty.',
    };
  }

  if (
    request.provider &&
    request.provider !== 'auto' &&
    !isSearchCoreProviderName(request.provider)
  ) {
    return {
      ok: false,
      query: request.query,
      normalizedQuery,
      effectiveQuery: buildEffectiveQuery(normalizedQuery, request.site),
      intent,
      selectedPath: 'search_core',
      providersUsed: [],
      attemptedSources: [],
      attemptedProviders: [],
      results: [],
      citations: [],
      fetchedCount: 0,
      fallbackUrls: [],
      durationMs: Math.max(0, now() - startedAt),
      partial: false,
      aborted: false,
      timedOut: false,
      cached: false,
      dedupedCount: 0,
      code: 'INVALID_INPUT',
      error: `Unsupported search provider "${String(request.provider)}". Supported providers: bing, duckduckgo, brave, exa, tavily, serper.`,
    };
  }

  const env = deps.env ?? process.env;
  const limit = Math.min(
    SEARCH_CORE_MAX_LIMIT,
    Math.max(1, request.limit ?? config.defaultLimit ?? DEFAULT_SEARCH_LIMIT),
  );
  const fetchCount = Math.min(SEARCH_CORE_MAX_FETCH, Math.max(0, request.fetchCount ?? 0));
  const fetchChars = Math.min(
    SEARCH_CORE_MAX_FETCH_CHARS,
    Math.max(200, request.fetchChars ?? SEARCH_CORE_DEFAULT_FETCH_CHARS),
  );
  const format = request.format ?? 'markdown';
  const timeoutMs = Math.max(
    1_000,
    request.timeoutMs ?? config.defaultTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS,
  );
  const effectiveQuery = buildEffectiveQuery(normalizedQuery, request.site);

  const eligibleProviders = resolveEligibleProviders({
    provider: request.provider,
    providers: request.providers,
    sourcePolicy: request.sourcePolicy,
    config,
    env,
    time: request.time,
  });

  const customFetchInjected = deps.fetchImpl !== undefined || deps.runWebfetch !== undefined;
  const useCache =
    deps.disableCache === true
      ? false
      : deps.enableRuntimeCache === true
        ? true
        : !customFetchInjected;
  const useCircuitBreaker =
    deps.disableCircuitBreaker === true
      ? false
      : deps.enableCircuitBreaker === true
        ? true
        : !customFetchInjected;

  const cacheKey = buildCacheKey(request, effectiveQuery, limit, timeoutMs, eligibleProviders);
  let baseResponse: SearchCoreResponse | undefined;
  let fromCache = false;

  if (useCache) {
    const cached = runtimeCache.get(cacheKey, now());
    if (cached) {
      baseResponse = cached;
      fromCache = true;
    }
  }

  if (!baseResponse) {
    const rawHits: RawSourceHit[] = [];
    const attemptedSources: SearchCoreSourceAttempt[] = [];
    const providersToRun: SearchCoreProviderName[] = [];

    for (const provider of eligibleProviders) {
      const note = providerTimeSupportNote(provider, request.time);
      if (useCircuitBreaker) {
        const openMs = runtimeCircuitBreaker.openRemainingMs(provider, now());
        if (openMs > 0) {
          attemptedSources.push({
            sourceKind: getProviderAdapter(provider).capability.kind,
            provider,
            ok: false,
            code: 'CIRCUIT_OPEN',
            reason: `Circuit breaker open for ${provider} (${Math.ceil(openMs / 1000)}s remaining).`,
            retryAfterMs: openMs,
            ...(note ? { note } : {}),
            durationMs: 0,
          });
          continue;
        }
      }
      providersToRun.push(provider);
    }

    const outcomes = await mapWithConcurrency(
      providersToRun,
      config.maxConcurrentSources,
      async (provider) => {
        const adapter = getProviderAdapter(provider);
        const providerTimeout = Math.min(
          timeoutMs,
          config.providers[provider]?.timeoutMs ?? adapter.capability.defaultTimeoutMs,
        );
        const outcome = await executeAdapterWithKeyRotation({
          adapter,
          effectiveQuery,
          limit,
          time: request.time,
          lang: request.lang,
          timeoutMs: providerTimeout,
          noThrottle: request.noThrottle === true,
          signal,
          env,
          homeDir: deps.homeDir,
          vault: deps.credentialVault,
          deps,
          now,
          note: providerTimeSupportNote(provider, request.time),
        });
        if (useCircuitBreaker) {
          if (outcome.attempt.ok) {
            runtimeCircuitBreaker.recordSuccess(provider);
          } else if (outcome.error) {
            runtimeCircuitBreaker.recordFailure(
              provider,
              outcome.error.code,
              now(),
              outcome.error.retryAfterMs,
            );
          }
        }
        return outcome;
      },
    );

    for (const outcome of outcomes) {
      attemptedSources.push(outcome.attempt);
      if (outcome.attempt.ok && outcome.hits.length > 0) {
        rawHits.push(...outcome.hits);
      }
    }

    const providersUsed = attemptedSources
      .filter((entry) => entry.ok && (entry.resultCount ?? 0) > 0)
      .map((entry) => entry.provider);
    const failedSourcesCount = attemptedSources.filter((entry) => !entry.ok).length;
    const aborted = signal.aborted || attemptedSources.some((entry) => entry.code === 'ABORTED');
    const timedOut =
      !aborted &&
      attemptedSources.length > 0 &&
      attemptedSources.every((entry) => entry.code === 'TIMEOUT');

    const { candidates, dedupedCount } = deduplicateAndMergeHits(rawHits);
    const rankedResults = fuseAndRankCandidates(candidates, {
      query: normalizedQuery,
      limit,
      domainDiversityCap: config.domainDiversityCap,
      explicitSite: request.site,
      nowMs: now(),
      providerWeight: (providerId) =>
        isSearchCoreProviderName(providerId)
          ? (config.providers[providerId]?.weight ??
            getProviderAdapter(providerId).capability.defaultWeight)
          : 1.0,
      providerHealthFactor: (providerId) =>
        isSearchCoreProviderName(providerId)
          ? runtimeCircuitBreaker.healthFactor(providerId, now())
          : 1.0,
    });

    if (rankedResults.length === 0) {
      const { code, error } = summarizeAllFailedError(attemptedSources, aborted, timedOut);
      const suppressEscalation =
        request.browserEscalationPolicy === 'never' ||
        code === 'MISSING_API_KEY' ||
        code === 'AUTH_FAILED' ||
        code === 'INVALID_INPUT' ||
        code === 'INVALID_QUERY' ||
        aborted;
      const failResponse: SearchCoreResponse = {
        ok: false,
        query: request.query,
        normalizedQuery,
        effectiveQuery,
        intent,
        selectedPath: suppressEscalation ? 'search_core' : 'browser_escalation',
        providersUsed: [],
        attemptedSources,
        attemptedProviders: attemptedSources,
        results: [],
        citations: [],
        fetchedCount: 0,
        fallbackUrls: [],
        durationMs: Math.max(0, now() - startedAt),
        partial: false,
        aborted,
        timedOut,
        cached: false,
        dedupedCount,
        code,
        error,
        ...(suppressEscalation
          ? {}
          : { escalation: buildSearchEscalation(effectiveQuery, attemptedSources) }),
      };
      if (useCache && !aborted) {
        runtimeCache.set(cacheKey, failResponse, NEGATIVE_CACHE_TTL_MS, now());
      }
      return failResponse;
    }

    const partial = failedSourcesCount > 0 || aborted;
    baseResponse = {
      ok: true,
      query: request.query,
      normalizedQuery,
      effectiveQuery,
      intent,
      selectedPath: 'search_core',
      provider: rankedResults[0]?.provider ?? providersUsed[0],
      providersUsed,
      attemptedSources,
      attemptedProviders: attemptedSources,
      results: rankedResults,
      citations: rankedResults.map((item) => ({
        index: item.rank,
        title: item.title,
        url: item.url,
        canonicalUrl: item.canonicalUrl,
        domain: item.domain,
        sources: item.sources.map((src) => src.id),
        fetched: false,
        coverage: item.coverage,
      })),
      fetchedCount: 0,
      fallbackUrls: [],
      durationMs: Math.max(0, now() - startedAt),
      partial,
      aborted,
      timedOut: false,
      cached: false,
      dedupedCount,
    };
    if (useCache && !partial && !aborted) {
      runtimeCache.set(cacheKey, baseResponse, POSITIVE_CACHE_TTL_MS, now());
    }
  }

  const response: SearchCoreResponse = {
    ...baseResponse,
    cached: fromCache,
    results: baseResponse.results.map((item) => ({
      ...item,
      sources: item.sources.map((src) => ({ ...src })),
    })),
    fallbackUrls: [...baseResponse.fallbackUrls],
  };

  if (fetchCount > 0 && response.results.length > 0 && !signal.aborted) {
    const runFetch = deps.runWebfetch ?? runWebfetch;
    const selectedForFetch = selectItemsForContentFetch(response.results, fetchCount);
    const memoryHome =
      deps.siteMemory === false || request.noMemory === true
        ? undefined
        : resolveSiteMemoryHome(deps);
    const memory = memoryHome ? readSiteMemory(memoryHome, now()) : undefined;
    const totalBudgetMs = deps.totalFetchBudgetMs ?? Math.max(timeoutMs * 2, 20_000);
    const fetchStart = now();
    const budgetController = new AbortController();
    let budgetExpired = false;
    const onCallerAbort = () => budgetController.abort();
    if (signal.aborted) budgetController.abort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
    const budgetTimer = setTimeout(() => {
      budgetExpired = true;
      budgetController.abort();
    }, totalBudgetMs);
    let fetchedCount = 0;
    let fetchFailures = 0;
    const fallbackUrls: SearchCoreFallbackHint[] = [];

    try {
      await mapWithConcurrency(
        selectedForFetch,
        FETCH_CONCURRENCY,
        async (item: SearchCoreResultItem) => {
          if (signal.aborted) return;
          const remaining = totalBudgetMs - Math.max(0, now() - fetchStart);
          if (budgetExpired || remaining <= 0) {
            fetchFailures += 1;
            item.extractionStatus = 'error';
            item.fetched = {
              status: 'error',
              code: 'fetch_deadline',
              error: 'Search content extraction budget exhausted.',
            };
            return;
          }

          const host = normalizeSiteHost(item.domain);
          const remembered = host ? memory?.sites[host] : undefined;
          if (remembered?.verdict === 'browser_required') {
            const escalation = buildSiteMemoryEscalation(item.url, remembered);
            item.extractionStatus = 'escalated';
            item.fetched = {
              status: 'escalated',
              code: escalation.code,
              escalation,
              durationMs: 0,
            };
            fallbackUrls.push(
              buildFetchFailureHint(
                item.url,
                escalation.code,
                escalation.reason,
                escalation.suggestedCommand,
              ),
            );
            return;
          }

          try {
            const page = await runFetch(
              {
                url: item.url,
                format,
                maxChars: fetchChars,
                timeoutMs: Math.max(1, Math.min(timeoutMs, remaining)),
                noThrottle: request.noThrottle === true,
                noMemory: request.noMemory === true,
              },
              budgetController.signal,
              {
                fetchImpl: deps.fetchImpl,
                lookupImpl: deps.lookupImpl,
                homeDir: deps.homeDir,
                siteMemory: deps.siteMemory,
                now,
              },
            );

            if (page.ok) {
              fetchedCount += 1;
              item.extractionStatus = 'ok';
              const fetched: SearchFetchedPage = {
                status: 'ok',
                finalUrl: page.finalUrl,
                httpStatus: page.status,
                title: page.title,
                format,
                tier: page.tier,
                content: page.content,
                bytes: page.bytes,
                truncated: page.truncated,
                durationMs: page.durationMs,
              };
              item.fetched = fetched as unknown as Record<string, unknown>;
            } else if (page.escalation) {
              item.extractionStatus = 'escalated';
              item.fetched = {
                status: 'escalated',
                finalUrl: page.finalUrl,
                httpStatus: page.status,
                code: page.escalation.code,
                escalation: page.escalation,
                durationMs: page.durationMs,
              };
              fallbackUrls.push(
                buildFetchFailureHint(
                  page.finalUrl ?? item.url,
                  page.escalation.code,
                  page.escalation.reason,
                  page.escalation.suggestedCommand,
                ),
              );
            } else {
              fetchFailures += 1;
              item.extractionStatus = 'error';
              item.fetched = {
                status: 'error',
                finalUrl: page.finalUrl,
                httpStatus: page.status,
                error: `HTTP ${page.status} extraction failed`,
                durationMs: page.durationMs,
              };
            }
          } catch (error) {
            fetchFailures += 1;
            const isBlocked = error instanceof WebfetchError && BLOCKED_FETCH_CODES.has(error.code);
            const code =
              budgetExpired && !signal.aborted
                ? 'fetch_deadline'
                : error instanceof WebfetchError
                  ? error.code.toLowerCase()
                  : 'fetch_failed';
            const message = error instanceof Error ? error.message : String(error);
            item.extractionStatus = isBlocked ? 'blocked' : 'error';
            item.fetched = {
              status: isBlocked ? 'blocked' : 'error',
              code,
              error: message,
            };
          }
        },
      );
    } finally {
      clearTimeout(budgetTimer);
      signal.removeEventListener('abort', onCallerAbort);
    }

    response.fetchedCount = fetchedCount;
    response.fallbackUrls = fallbackUrls;
    if (fetchFailures > 0) {
      response.fetchFailures = fetchFailures;
      response.partial = true;
    }
    response.citations = response.results.map((item): SearchCoreCitation => ({
      index: item.rank,
      title: item.title,
      url: item.url,
      canonicalUrl: item.canonicalUrl,
      domain: item.domain,
      sources: item.sources.map((src) => src.id),
      fetched: item.extractionStatus === 'ok',
      coverage: item.coverage,
    }));
  }

  response.durationMs = Math.max(0, now() - startedAt);
  return response;
}
