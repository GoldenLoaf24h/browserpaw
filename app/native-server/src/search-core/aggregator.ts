import { checkLiveGrant, checkResearchTarget, requireGatewayTarget } from '../gateway-policy';
import { isGatewayDomainAllowed } from '../gateway-clients';
import {
  SEARCH_CORE_MAX_QUERY_LENGTH,
  SEARCH_CORE_PROVIDERS,
  isSearchCoreApiProvider,
  isSearchCoreApiProviderId,
} from 'chrome-mcp-shared';
import { resolveSiteMemoryHome, runWebfetch } from '../webfetch';
import { WebfetchError, type WebfetchErrorCode } from '../webfetch/fetch';
import { buildSiteMemoryEscalation, normalizeSiteHost, readSiteMemory } from '../site-memory';
import {
  NEGATIVE_CACHE_TTL_MS,
  PARTIAL_CACHE_TTL_MS,
  POSITIVE_CACHE_TTL_MS,
  SearchCoreCache,
} from './cache';
import { constrainHits } from './constraints';
import { SearchCircuitBreaker } from './circuit-breaker';
import {
  clearEnvCooldownsForTests,
  envProfileHealth,
  envProfileIdentity,
  listAvailableKeyIds,
} from './credentials';
import {
  DEFAULT_SEARCH_LIMIT,
  DEFAULT_SEARCH_TIMEOUT_MS,
  buildSearchCoreConfigView,
  buildEffectiveProviderEnv,
  isRegisteredSearchProvider,
  loadSearchCoreConfig,
  resolveSearchCoreHome,
  type LiveEnvLookupFn,
} from './config';
import { deduplicateAndMergeHits } from './dedupe';
import {
  getProviderAdapter,
  SECONDARY_PROVIDERS,
  providerTimeSupportNote,
  resolveEligibleProviders,
} from './provider-registry';
import { fuseAndRankCandidates, searchFocus, selectItemsForContentFetch } from './rank-fusion';
import { executeAdapterWithKeyRotation, type AdapterExecutionOutcome } from './retry-policy';
import {
  type RawSourceHit,
  type SearchCoreCitation,
  type SearchCoreConfigView,
  type SearchCoreDeps,
  type SearchCoreErrorCode,
  type SearchCoreFallbackHint,
  type SearchCoreIntent,
  type SearchCoreProviderId,
  type SearchCoreRequest,
  type SearchCoreResponse,
  type SearchCoreResultItem,
  type SearchCoreSourceAttempt,
  type SearchFetchedPage,
} from './types';

export const SEARCH_CORE_MAX_LIMIT = 100;
export const SEARCH_CORE_MAX_FETCH = 8;
export const SEARCH_CORE_DEFAULT_FETCH_CHARS = 4000;
export const SEARCH_CORE_MAX_FETCH_CHARS = 32_768;
const FETCH_CONCURRENCY = 4;
const SINGLE_SOURCE_GRACE_MS = 2400;
const MULTI_SOURCE_GRACE_MS = 650;
const API_IN_FLIGHT_GRACE_MS = 1800;
const BLOCKED_FETCH_CODES = new Set<WebfetchErrorCode>([
  'RESTRICTED_URL',
  'PRIVATE_NETWORK',
  'INVALID_URL',
  'UNSUPPORTED_SCHEME',
]);

const runtimeCache = new SearchCoreCache();
const runtimeCircuitBreaker = new SearchCircuitBreaker();

export function resetSearchCoreStateForTests(): void {
  runtimeCache.clear();
  runtimeCircuitBreaker.clear();
  clearEnvCooldownsForTests();
}

export function getSearchCoreConfigView(options?: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  envLookup?: LiveEnvLookupFn;
  vault?: SearchCoreDeps['credentialVault'];
  freshEnv?: boolean;
  nowMs?: number;
}): SearchCoreConfigView {
  const config = loadSearchCoreConfig(options?.homeDir);
  const nowMs = options?.nowMs ?? Date.now();
  const resolvedEnv = buildEffectiveProviderEnv(options?.env, {
    fresh: options?.freshEnv ?? true,
    lookup: options?.envLookup,
    nowMs,
  });
  return buildSearchCoreConfigView({
    config,
    env: resolvedEnv.env,
    envStatuses: resolvedEnv.statuses,
    availableIds: config.keys.length
      ? listAvailableKeyIds(options?.homeDir, options?.vault)
      : undefined,
    nowMs,
    getCircuitStatus: (provider) => runtimeCircuitBreaker.status(provider, nowMs),
    getEnvHealth: (provider) =>
      envProfileHealth(envProfileIdentity(provider, resolvedEnv.env, options?.homeDir), nowMs),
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
  if (/(?:^|\s)site:/i.test(trimmedQuery)) return trimmedQuery;
  return `${trimmedQuery} site:${normalizedSite}`;
}

function classifyDefaultIntent(request: SearchCoreRequest): SearchCoreIntent {
  if (request.intent && request.intent !== 'auto') return request.intent;
  if (request.site?.trim()) return 'site';
  if (/^https?:\/\//i.test(request.query.trim())) return 'url';
  return 'research';
}

function parseSearchCursor(cursor: string | undefined): number | null {
  if (cursor === undefined || cursor === '') return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown };
    if (
      typeof parsed?.o === 'number' &&
      Number.isSafeInteger(parsed.o) &&
      parsed.o >= 0 &&
      parsed.o <= 500
    ) {
      return parsed.o;
    }
  } catch {
    return null;
  }
  return null;
}

function encodeSearchCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

function buildCacheKey(
  request: SearchCoreRequest,
  effectiveQuery: string,
  limit: number,
  timeoutMs: number,
  providers: readonly SearchCoreProviderId[],
): string {
  return JSON.stringify({
    query: effectiveQuery,
    site: request.site ?? null,
    escalation: request.browserEscalationPolicy ?? 'auto',
    intent: request.intent ?? 'auto',
    limit,
    cursor: request.cursor ?? null,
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
  site?: string,
): { recommended: true; reason: string; code: string; suggestedCommand: string } {
  const provider =
    attempts.find((entry) => entry.code === 'ANTI_BOT')?.provider ?? attempts[0]?.provider;
  const engines: Record<string, string> = {
    duckduckgo: 'https://duckduckgo.com/',
    brave: 'https://search.brave.com/search',
    bing: 'https://www.bing.com/search',
    yahoo_jp: 'https://search.yahoo.co.jp/search',
    seznam: 'https://search.seznam.cz/',
  };
  const engine = engines[provider ?? ''] ?? 'https://www.google.com/search';
  const siteEngine =
    site === 'x.com' || site === 'twitter.com'
      ? 'https://x.com/search'
      : site === 'github.com'
        ? 'https://github.com/search'
        : undefined;
  const parameter = !siteEngine && provider === 'yahoo_jp' ? 'p' : 'q';
  const searchUrl = `${siteEngine ?? engine}?${parameter}=${encodeURIComponent(siteEngine ? query.replace(/\bsite:\S+/gi, '').trim() : query)}`;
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
  if (attempts.length > 1 && attempts.every((entry) => entry.code === 'MISSING_API_KEY')) {
    return {
      code: 'MISSING_API_KEY',
      error: 'None of the selected search providers has a configured key.',
    };
  }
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
  const grant = checkLiveGrant('search');
  if (grant) {
    checkResearchTarget(request.query, request.site);
    if ((request.fetchCount ?? 0) > 0) checkLiveGrant('webfetch');
  }
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const normalizedQuery = normalizeSearchQuery(request.query ?? '');
  const config = loadSearchCoreConfig(deps.homeDir);
  const inlineSites = Array.from(normalizedQuery.matchAll(/(?:^|\s)site:(\S*)/gi), (match) =>
    match[1].toLowerCase().replace(/\.$/, ''),
  );
  const site = request.site?.trim().toLowerCase().replace(/\.$/, '') ?? inlineSites[0];
  const intent = classifyDefaultIntent({ ...request, site });
  const invalidSite =
    site !== undefined &&
    (!site ||
      inlineSites.some((entry) => entry !== site) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(site));
  const tooLong = request.query?.length > SEARCH_CORE_MAX_QUERY_LENGTH;
  if (!normalizedQuery || tooLong || invalidSite) {
    return {
      ok: false,
      query: tooLong ? '' : (request.query ?? ''),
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
      code: invalidSite ? 'INVALID_INPUT' : 'INVALID_QUERY',
      error: invalidSite
        ? 'Specify a single consistent site using a bare domain name.'
        : tooLong
          ? `Search query cannot exceed ${SEARCH_CORE_MAX_QUERY_LENGTH} characters.`
          : 'Search query must be non-empty.',
    };
  }

  const explicitProviders =
    request.provider && request.provider !== 'auto'
      ? [request.provider, ...(request.providers ?? [])]
      : (request.providers ?? []);
  const invalidProvider = explicitProviders.find(
    (provider) => !isRegisteredSearchProvider(provider, config),
  );
  const cursorOffset = parseSearchCursor(request.cursor);
  const invalidCursor = cursorOffset === null;
  const invalidLimits = [
    request.fetchCount,
    request.limit,
    request.fetchChars,
    request.timeoutMs,
  ].some((value) => value !== undefined && !Number.isSafeInteger(value));
  const conflictingProviders = request.provider && request.provider !== 'auto' && request.providers;
  if (
    invalidCursor ||
    invalidLimits ||
    conflictingProviders ||
    request.providers?.length === 0 ||
    invalidProvider !== undefined ||
    explicitProviders.some(
      (provider) =>
        (request.sourcePolicy === 'api_only' && !isSearchCoreApiProviderId(provider)) ||
        (request.sourcePolicy === 'keyless_only' && isSearchCoreApiProviderId(provider)) ||
        request.sourcePolicy === 'plugin_only',
    )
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
      error: invalidCursor
        ? 'Invalid search pagination cursor.'
        : invalidLimits
          ? 'Search and extraction limits and timeout must be integers.'
          : conflictingProviders || request.providers?.length === 0
            ? 'Specify a single provider or a non-empty list of providers, not both.'
            : invalidProvider !== undefined
              ? `Unsupported search provider "${String(invalidProvider)}". Supported providers: ${[...SEARCH_CORE_PROVIDERS, ...config.customApis.map((item) => item.id)].join(', ')}.`
              : 'Provider conflicts with the selected source policy.',
    };
  }

  const useApi =
    request.sourcePolicy !== 'keyless_only' &&
    (!explicitProviders.length || explicitProviders.some(isSearchCoreApiProviderId));
  const env =
    deps.env ??
    (useApi
      ? buildEffectiveProviderEnv(undefined, { lookup: deps.envLookup, fresh: true }).env
      : {});
  const limit = Math.min(
    SEARCH_CORE_MAX_LIMIT,
    Math.max(1, request.limit ?? config.defaultLimit ?? DEFAULT_SEARCH_LIMIT),
  );
  const offset = cursorOffset;
  const fetchCount = Math.min(SEARCH_CORE_MAX_FETCH, Math.max(0, request.fetchCount ?? 0));
  const fetchChars = Math.min(
    SEARCH_CORE_MAX_FETCH_CHARS,
    Math.max(200, request.fetchChars ?? SEARCH_CORE_DEFAULT_FETCH_CHARS),
  );
  const format = request.format ?? 'markdown';
  const timeoutMs = Math.min(
    60_000,
    Math.max(1_000, request.timeoutMs ?? config.defaultTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS),
  );
  const effectiveQuery = buildEffectiveQuery(normalizedQuery, site);
  const focus = searchFocus(normalizedQuery);
  const deadline = startedAt + timeoutMs;
  const skippedSources: NonNullable<SearchCoreResponse['skippedSources']> = [];

  const eligibleProviders = resolveEligibleProviders({
    skippedSources,
    verificationTarget: deps.verificationTarget,
    provider: request.provider,
    providers: request.providers,
    sourcePolicy: request.sourcePolicy,
    config,
    env,
    time: request.time,
  });

  const customFetchInjected = deps.fetchImpl !== undefined || deps.runWebfetch !== undefined;
  const useCache =
    deps.disableCache === true || request.noCache === true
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

  const cacheKey = JSON.stringify([
    resolveSearchCoreHome(deps.homeDir),
    grant ? [grant.client.id, grant.client.allowedDomains, grant.profileScope] : null,
    config.domainDiversityCap,
    config.maxConcurrentSources,
    config.providers,
    config.customApis,
    config.keys.filter((key) => key.enabled).map((key) => key.id),
    eligibleProviders
      .filter(isSearchCoreApiProvider)
      .map((provider) => envProfileIdentity(provider, env, deps.homeDir)),
    explicitProviders,
    skippedSources,
    buildCacheKey(request, effectiveQuery, limit, timeoutMs, eligibleProviders),
  ]);
  let baseResponse: SearchCoreResponse | undefined;
  let fromCache = false;

  if (useCache && !signal.aborted) {
    const cached = runtimeCache.get(cacheKey, now());
    if (cached) {
      baseResponse = cached;
      fromCache = true;
    }
  }

  if (!baseResponse) {
    const rawHits: RawSourceHit[] = [];
    const attemptedSources: SearchCoreSourceAttempt[] = [];
    const providersToRun: SearchCoreProviderId[] = [];

    for (const provider of eligibleProviders) {
      const note = providerTimeSupportNote(provider, request.time, config);
      if (useCircuitBreaker) {
        const openMs = runtimeCircuitBreaker.openRemainingMs(provider, now());
        if (openMs > 0) {
          attemptedSources.push({
            sourceKind: getProviderAdapter(provider, config).capability.kind,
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

    const adaptive = !explicitProviders.length && request.sourcePolicy !== 'all_enabled';
    const reserves = adaptive
      ? providersToRun.filter((provider) => SECONDARY_PROVIDERS.has(provider))
      : [];
    const primary = providersToRun.filter((provider) => !reserves.includes(provider));
    const searchDeadline =
      deadline - (fetchCount > 0 ? Math.min(2000, Math.floor(timeoutMs / 4)) : 0);
    const runBatch = async (providers: SearchCoreProviderId[], deadline: number) => {
      const enoughResults = new AbortController();
      const batchSignal = AbortSignal.any([signal, enoughResults.signal]);
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let graceDeadline = deadline;
      const available = [...rawHits];
      const contributing = new Set(available.map((hit) => hit.provider));
      const completedProviders = new Set<SearchCoreProviderId>();
      const scheduleAdaptiveAbort = () => {
        if (!adaptive || providers.length < 2) return;
        const { candidates } = deduplicateAndMergeHits(available);
        if (candidates.length < offset + limit || !focus.satisfied(candidates)) return;
        const hasInFlightApi = providers.some(
          (candidate) => isSearchCoreApiProviderId(candidate) && !completedProviders.has(candidate),
        );
        const grace =
          contributing.size > 1
            ? hasInFlightApi
              ? API_IN_FLIGHT_GRACE_MS
              : MULTI_SOURCE_GRACE_MS
            : SINGLE_SOURCE_GRACE_MS;
        if (now() + grace >= graceDeadline) return;
        graceDeadline = now() + grace;
        clearTimeout(graceTimer);
        graceTimer = setTimeout(() => enoughResults.abort(), grace);
      };
      const collect = (outcome: AdapterExecutionOutcome) => {
        const domains = grant?.client.allowedDomains;
        const hits = domains?.length
          ? outcome.hits.filter((hit) => {
              try {
                return isGatewayDomainAllowed(new URL(hit.url).hostname, domains);
              } catch {
                return false;
              }
            })
          : outcome.hits;
        const filtered = constrainHits(hits, site, request.time, now());
        outcome.hits = filtered.hits;
        outcome.attempt.resultCount = filtered.hits.length;
        if (filtered.note)
          outcome.attempt.note = [outcome.attempt.note, filtered.note].filter(Boolean).join(' ');
        if (!filtered.hits.length) {
          outcome.attempt.ok = false;
          outcome.attempt.code = 'NO_RESULTS';
          outcome.attempt.reason = 'No safe results matched the requested constraints.';
          return;
        }
        if (!adaptive || providers.length < 2) return;
        available.push(...filtered.hits);
        contributing.add(filtered.hits[0].provider);
        scheduleAdaptiveAbort();
      };
      const outcomes = await mapWithConcurrency(
        providers,
        config.maxConcurrentSources,
        async (provider): Promise<AdapterExecutionOutcome> => {
          const adapter = getProviderAdapter(provider, config);
          const providerTimeout = Math.min(
            deadline - now(),
            config.providers[provider]?.timeoutMs ?? adapter.capability.defaultTimeoutMs,
          );
          if (batchSignal.aborted || providerTimeout <= 0) {
            completedProviders.add(provider);
            return {
              hits: [],
              attempt: {
                provider,
                sourceKind: adapter.capability.kind,
                ok: false,
                durationMs: 0,
                code: signal.aborted
                  ? 'ABORTED'
                  : enoughResults.signal.aborted
                    ? 'ENOUGH_RESULTS'
                    : 'TIMEOUT',
                reason: signal.aborted
                  ? 'Cancelled before dispatch.'
                  : enoughResults.signal.aborted
                    ? 'Enough matches arrived before dispatch.'
                    : 'Search budget exhausted before dispatch.',
              },
            };
          }
          const providerTargetLimit =
            offset > 0
              ? Math.min(SEARCH_CORE_MAX_LIMIT, Math.max(10, offset + limit + 5))
              : Math.min(SEARCH_CORE_MAX_LIMIT, Math.max(10, limit * 2));
          const providerPage =
            offset + limit > SEARCH_CORE_MAX_LIMIT
              ? Math.floor(offset / Math.max(1, limit)) + 1
              : 1;
          const outcome = await executeAdapterWithKeyRotation({
            adapter,
            effectiveQuery:
              site && (provider === 'exa' || provider === 'tavily')
                ? normalizedQuery.replace(/\bsite:\S+/gi, '').trim() || site
                : effectiveQuery,
            site,
            limit: providerTargetLimit,
            page: providerPage,
            offset: providerPage > 1 ? offset : 0,
            time: request.time,
            lang: request.lang,
            timeoutMs: providerTimeout,
            noThrottle: request.noThrottle === true,
            signal: batchSignal,
            env,
            homeDir: deps.homeDir,
            vault: deps.credentialVault,
            deps,
            now,
            note: providerTimeSupportNote(provider, request.time, config),
            ignoreCooldown: deps.ignoreCooldown,
          });
          completedProviders.add(provider);
          if (
            enoughResults.signal.aborted &&
            !signal.aborted &&
            outcome.attempt.code === 'ABORTED'
          ) {
            outcome.attempt.code = 'ENOUGH_RESULTS';
            outcome.attempt.reason = 'Adaptive wait ended after enough matching results arrived.';
            return outcome;
          }
          if (useCircuitBreaker) {
            if (outcome.attempt.ok) {
              runtimeCircuitBreaker.recordSuccess(provider);
            } else if (outcome.error) {
              runtimeCircuitBreaker.recordFailure(
                provider,
                outcome.error.code,
                now(),
                outcome.error.retryAfterMs,
                outcome.error.retryScope === 'service',
              );
            }
          }
          if (outcome.attempt.ok) collect(outcome);
          else scheduleAdaptiveAbort();
          return outcome;
        },
      ).finally(() => clearTimeout(graceTimer));

      for (const outcome of outcomes) {
        attemptedSources.push(outcome.attempt);
        if (outcome.attempt.ok) rawHits.push(...outcome.hits);
      }
    };

    if (site && reserves.length) {
      const first: SearchCoreProviderId[] = primary.filter(isSearchCoreApiProviderId).slice(0, 1);
      await runBatch(
        [...first, ...reserves, ...primary.filter((provider) => !first.includes(provider))],
        searchDeadline,
      );
    } else {
      const primaryDeadline = reserves.length
        ? startedAt + Math.floor(timeoutMs * 0.6)
        : searchDeadline;
      await runBatch(primary, primaryDeadline);
      const usable = attemptedSources.filter((attempt) => attempt.ok).length;
      const { candidates: firstResults } = deduplicateAndMergeHits(rawHits);
      const uniqueCount = firstResults.length;
      if (
        reserves.length &&
        !signal.aborted &&
        (usable < 2 ||
          !focus.satisfied(firstResults) ||
          uniqueCount < Math.min(offset + limit, 2) ||
          (attemptedSources.some((attempt) => !attempt.ok) && uniqueCount < offset + limit))
      ) {
        await runBatch(reserves, searchDeadline);
      }
    }
    attemptedSources.sort(
      (left, right) =>
        eligibleProviders.indexOf(left.provider as SearchCoreProviderId) -
        eligibleProviders.indexOf(right.provider as SearchCoreProviderId),
    );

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
    const missingFocus = candidates.length > 0 && !focus.satisfied(candidates);
    const gaps = missingFocus
      ? [
          focus.versioned
            ? 'No document title or path confirms the requested version.'
            : 'No matching chapter found.',
        ]
      : [];
    const relevant =
      focus.versioned && !candidates.some((item) => focus.assess(item).related) ? [] : candidates;
    const rankPoolLimit = Math.min(200, offset + limit + 1);
    const rankedPool = fuseAndRankCandidates(relevant, {
      query: normalizedQuery,
      lang: request.lang,
      limit: rankPoolLimit,
      domainDiversityCap: config.domainDiversityCap,
      explicitSite: site,
      nowMs: now(),
      providerWeight: (providerId) =>
        isRegisteredSearchProvider(providerId, config)
          ? (config.providers[providerId]?.weight ??
            getProviderAdapter(providerId, config).capability.defaultWeight)
          : 1.0,
      providerHealthFactor: (providerId) =>
        isRegisteredSearchProvider(providerId, config)
          ? runtimeCircuitBreaker.healthFactor(providerId, now())
          : 1.0,
    });
    const rankedResults = rankedPool.slice(offset, offset + limit).map((item, index) => ({
      ...item,
      rank: index + 1,
    }));
    const hasMore = rankedPool.length > offset + limit;
    const nextCursor = hasMore ? encodeSearchCursor(offset + rankedResults.length) : undefined;
    const stopReason: SearchCoreResponse['stopReason'] = aborted
      ? 'aborted'
      : timedOut
        ? 'timeout'
        : rankedResults.length >= limit
          ? 'limit_reached'
          : failedSourcesCount > 0
            ? 'partial_sources'
            : 'exhausted';

    const stale =
      useCache &&
      !aborted &&
      !request.time &&
      !rankedResults.length &&
      attemptedSources.some((entry) => entry.code !== 'NO_RESULTS') &&
      attemptedSources.every(
        (entry) =>
          entry.code === 'NO_RESULTS' ||
          (entry.code === 'HTTP_ERROR' && (entry.httpStatus ?? 0) >= 500) ||
          [
            'NETWORK_ERROR',
            'TIMEOUT',
            'CIRCUIT_OPEN',
            'RATE_LIMITED',
            'ANTI_BOT',
            'PARSE_ERROR',
          ].includes(entry.code ?? ''),
      )
        ? runtimeCache.get(cacheKey, now(), true)
        : undefined;
    if (
      stale?.ok &&
      !attemptedSources.some(
        (entry) => entry.code === 'NO_RESULTS' && stale.providersUsed.includes(entry.provider),
      )
    ) {
      fromCache = true;
      baseResponse = {
        ...stale,
        partial: true,
        timedOut,
        attemptedSources,
        attemptedProviders: attemptedSources,
      };
    } else if (rankedResults.length === 0) {
      const { code, error } =
        !aborted && missingFocus
          ? {
              code: 'NO_RESULTS' as const,
              error: 'Search results do not match the requested subject or version.',
            }
          : !aborted && !attemptedSources.length && skippedSources.length
            ? {
                code: skippedSources[0].code,
                error: {
                  MISSING_API_KEY: 'Configure an API key before searching.',
                  UNVERIFIED_API: 'Verify the API provider with a real search first.',
                  DISABLED_API: 'Enable the API provider before searching.',
                }[skippedSources[0].code],
              }
            : summarizeAllFailedError(attemptedSources, aborted, timedOut);
      const suppressEscalation =
        request.browserEscalationPolicy === 'never' ||
        code === 'MISSING_API_KEY' ||
        code === 'UNVERIFIED_API' ||
        code === 'DISABLED_API' ||
        code === 'CREDENTIAL_UNAVAILABLE' ||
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
        skippedSources,
        attemptedSources,
        attemptedProviders: attemptedSources,
        results: [],
        citations: [],
        requestedCount: limit,
        returnedCount: 0,
        hasMore: false,
        stopReason,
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
        ...(gaps.length ? { gaps } : {}),
        ...(suppressEscalation
          ? {}
          : { escalation: buildSearchEscalation(effectiveQuery, attemptedSources, site) }),
      };
      if (
        useCache &&
        !aborted &&
        attemptedSources.length &&
        attemptedSources.every((attempt) => attempt.code === 'NO_RESULTS')
      ) {
        runtimeCache.set(cacheKey, failResponse, NEGATIVE_CACHE_TTL_MS, now());
      }
      return failResponse;
    } else {
      const partial = failedSourcesCount > 0 || aborted || gaps.length > 0;
      baseResponse = {
        ok: true,
        query: request.query,
        normalizedQuery,
        effectiveQuery,
        intent,
        selectedPath: 'search_core',
        provider: providersUsed.length > 1 ? 'multi' : providersUsed[0],
        providersUsed,
        skippedSources,
        attemptedSources,
        attemptedProviders: attemptedSources,
        results: rankedResults,
        requestedCount: limit,
        returnedCount: rankedResults.length,
        hasMore,
        ...(nextCursor ? { nextCursor } : {}),
        stopReason,
        ...(gaps.length ? { gaps } : {}),
        depthTier: reserves.some((provider) => providersUsed.includes(provider))
          ? 'adaptive_deep'
          : 'fast',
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
      if (useCache && !aborted) {
        runtimeCache.set(
          cacheKey,
          baseResponse,
          partial ? PARTIAL_CACHE_TTL_MS : POSITIVE_CACHE_TTL_MS,
          now(),
        );
      }
    }
  }

  const response: SearchCoreResponse = {
    ...baseResponse,
    query: request.query,
    cached: fromCache,
    results: baseResponse.results.map((item) => ({
      ...item,
      sources: item.sources.map((src) => ({ ...src })),
    })),
    fallbackUrls: [...baseResponse.fallbackUrls],
  };

  if (fetchCount > 0 && response.results.length > 0 && !signal.aborted) {
    const runFetch = deps.runWebfetch ?? runWebfetch;
    const selectedForFetch = selectItemsForContentFetch(
      response.results,
      fetchCount + Math.min(3, fetchCount),
    );
    const memoryHome =
      deps.siteMemory === false || request.noMemory === true
        ? undefined
        : resolveSiteMemoryHome(deps);
    const memory = memoryHome ? readSiteMemory(memoryHome, now()) : undefined;
    const fetchStart = now();
    const totalBudgetMs = Math.max(
      0,
      Math.min(deps.totalFetchBudgetMs ?? timeoutMs, deadline - fetchStart),
    );
    const budgetController = new AbortController();
    let budgetExpired = totalBudgetMs <= 0;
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
      let cursor = 0;
      while (cursor < selectedForFetch.length && fetchedCount < fetchCount && !signal.aborted) {
        const batch = selectedForFetch.slice(cursor, cursor + fetchCount - fetchedCount);
        if (!batch.length) break;
        cursor += batch.length;
        await mapWithConcurrency(batch, FETCH_CONCURRENCY, async (item: SearchCoreResultItem) => {
          if (signal.aborted) return;
          const remaining = totalBudgetMs - Math.max(0, now() - fetchStart);
          if (budgetExpired || remaining <= 0) {
            budgetExpired = true;
            fetchFailures += 1;
            fallbackUrls.push(
              buildFetchFailureHint(
                item.url,
                'fetch_deadline',
                'Search content extraction budget exhausted.',
              ),
            );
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
            fetchFailures += 1;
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
                validateUrl(target, signal) {
                  const host = target.hostname.replace(/\.$/, '');
                  requireGatewayTarget(host, 'webfetch');
                  if (site && host !== site && !host.endsWith(`.${site}`)) {
                    throw new WebfetchError(
                      'Redirect outside the requested search site.',
                      'RESTRICTED_URL',
                    );
                  }
                  return deps.validateUrl?.(target, signal);
                },
                homeDir: deps.homeDir,
                siteMemory: deps.siteMemory,
                now,
              },
            );

            if (page.ok && !page.escalation && page.content.trim()) {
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
              fetchFailures += 1;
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
              fallbackUrls.push(
                buildFetchFailureHint(
                  item.url,
                  'fetch_failed',
                  `HTTP ${page.status} extraction failed`,
                ),
              );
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
            if (!isBlocked && !signal.aborted)
              fallbackUrls.push(buildFetchFailureHint(item.url, code, message));
            item.extractionStatus = isBlocked ? 'blocked' : 'error';
            item.fetched = {
              status: isBlocked ? 'blocked' : 'error',
              code,
              error: message,
            };
          }
        });
        if (budgetExpired || now() - fetchStart >= totalBudgetMs) break;
      }
    } finally {
      clearTimeout(budgetTimer);
      signal.removeEventListener('abort', onCallerAbort);
    }

    response.fetchedCount = fetchedCount;
    response.fallbackUrls = fallbackUrls;
    if (signal.aborted) response.aborted = response.partial = true;
    if (budgetExpired) response.timedOut = response.partial = true;
    if (fetchFailures > 0) {
      response.fetchFailures = fetchFailures;
      response.partial = true;
    }
    if (fetchedCount) {
      const evidenceScore = (item: SearchCoreResultItem) => {
        const matched = focus.assess(item);
        if (matched.conflicting) return -1;
        if (item.extractionStatus !== 'ok') return matched.strong ? 1 : 0;
        const body = typeof item.fetched?.content === 'string' ? item.fetched.content : '';
        const evidence = focus.assess({
          title: body,
          canonicalUrl: item.canonicalUrl,
          snippet: '',
        });
        return evidence.strong ? 3 : matched.strong ? 2 : 1;
      };
      const priority = new Map(response.results.map((item) => [item, evidenceScore(item)]));
      response.results.sort((left, right) => priority.get(right)! - priority.get(left)!);
      response.results.forEach((item, index) => {
        item.rank = index + 1;
      });
      response.depthTier = 'adaptive_deep';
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
