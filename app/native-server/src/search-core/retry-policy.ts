import { setTimeout as delay } from 'node:timers/promises';
import { isSearchCoreApiProvider, isSearchCoreApiProviderId } from 'chrome-mcp-shared';
import { PROVIDER_ENV_VARS } from './config';
import {
  envProfileIdentity,
  recordApiKeyFailure,
  recordApiKeySuccess,
  redactSearchSecrets,
  selectOrderedApiKeyCandidates,
} from './credentials';
import {
  SearchCoreProviderError,
  type OsCredentialVault,
  type ProviderSearchContext,
  type RawSourceHit,
  type SearchCoreSourceAttempt,
  type SearchProviderAdapter,
} from './types';
import type { FetchDeps } from '../webfetch/fetch';

const MAX_KEY_ATTEMPTS = 4;

export interface AdapterExecutionOutcome {
  hits: RawSourceHit[];
  attempt: SearchCoreSourceAttempt;
  error?: SearchCoreProviderError;
}

export async function executeAdapterWithKeyRotation(options: {
  adapter: SearchProviderAdapter;
  effectiveQuery: string;
  site?: string;
  limit: number;
  page?: number;
  offset?: number;
  time?: ProviderSearchContext['time'];
  lang?: string;
  timeoutMs: number;
  noThrottle: boolean;
  signal: AbortSignal;
  env: NodeJS.ProcessEnv;
  homeDir?: string;
  vault?: OsCredentialVault;
  deps: FetchDeps;
  now: () => number;
  note?: string;
  ignoreCooldown?: boolean;
}): Promise<AdapterExecutionOutcome> {
  const { adapter, now, homeDir, env } = options;
  const { provider, kind: sourceKind, envVar, requiresKey } = adapter.capability;
  const needsKey = isSearchCoreApiProviderId(provider) && requiresKey !== false;
  const startedAt = now();
  const elapsed = () => Math.max(0, now() - startedAt);
  const deadline = AbortSignal.timeout(Math.max(1, Math.ceil(options.timeoutMs)));
  const signal = AbortSignal.any([options.signal, deadline]);
  let attempts = 0;
  let keyProfileId: string | undefined;
  const metadata = () => ({
    sourceKind,
    provider,
    ...(keyProfileId ? { keyProfileId } : {}),
    ...(attempts > 1 ? { retries: attempts - 1 } : {}),
    ...(options.note ? { note: options.note } : {}),
    durationMs: elapsed(),
  });
  const failure = (error: SearchCoreProviderError): AdapterExecutionOutcome => ({
    hits: [],
    error,
    attempt: {
      ...metadata(),
      ok: false,
      code: error.code,
      reason: error.message,
      ...(error.httpStatus ? { httpStatus: error.httpStatus } : {}),
      ...(error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {}),
    },
  });
  const interrupted = () =>
    failure(
      options.signal.aborted
        ? new SearchCoreProviderError(`Search provider ${provider} aborted.`, 'ABORTED', provider)
        : new SearchCoreProviderError(
            `Search provider ${provider} timed out.`,
            'TIMEOUT',
            provider,
          ),
    );
  if (signal.aborted || options.timeoutMs <= 0) return interrupted();
  const secrets: string[] = [];
  const excludeIds = new Set<string>();
  let transportRetried = false;
  let lastError: SearchCoreProviderError | undefined;
  for (let index = 0; index < MAX_KEY_ATTEMPTS; index++) {
    if (signal.aborted || elapsed() >= options.timeoutMs) return interrupted();
    const selection = needsKey
      ? selectOrderedApiKeyCandidates({
          provider: provider as Parameters<typeof selectOrderedApiKeyCandidates>[0]['provider'],
          homeDir,
          env,
          vault: options.vault,
          nowMs: now(),
          excludeIds,
          firstOnly: true,
          ignoreCooldown: options.ignoreCooldown,
        })
      : undefined;
    if (selection && !selection.candidates.length) {
      if (lastError) return failure(lastError);
      if (selection.hasUnavailableKeys) {
        return failure(
          new SearchCoreProviderError(
            'Saved credential could not be read. Check the local credential store.',
            'CREDENTIAL_UNAVAILABLE',
            provider,
          ),
        );
      }
      if (selection.hasAuthFailedKeys) {
        return failure(
          new SearchCoreProviderError(
            `API keys for ${provider} failed authentication. Check the configured credentials.`,
            'AUTH_FAILED',
            provider,
          ),
        );
      }
      if (selection.hasCoolingDownKeys) {
        return failure(
          new SearchCoreProviderError(
            `API keys for ${provider} are in cooldown.`,
            'KEY_COOLDOWN',
            provider,
          ),
        );
      }
      return failure(
        new SearchCoreProviderError(
          envVar
            ? `Provider ${provider} requires an API key in BrowserPaw settings or ${envVar}.`
            : `Provider ${provider} requires an API key in BrowserPaw settings.`,
          'MISSING_API_KEY',
          provider,
        ),
      );
    }
    const candidate = selection?.candidates[0];
    if (candidate) {
      excludeIds.add(candidate.id);
      if (secrets.includes(candidate.secret)) continue;
      secrets.push(candidate.secret);
    }
    for (;;) {
      const remaining = options.timeoutMs - elapsed();
      if (signal.aborted || remaining <= 0) return interrupted();
      if (lastError && remaining < 250) return failure(lastError);
      keyProfileId = candidate?.id;
      attempts++;
      try {
        const hits = await adapter.search({
          effectiveQuery: options.effectiveQuery,
          site: options.site,
          limit: options.limit,
          page: options.page,
          offset: options.offset,
          time: options.time,
          lang: options.lang,
          timeoutMs: remaining,
          noThrottle: options.noThrottle,
          signal,
          apiKey: candidate?.secret,
          keyProfileId,
          secretsToRedact: secrets,
          deps: options.deps,
          now,
        });
        if (signal.aborted) return interrupted();
        if (candidate)
          recordApiKeySuccess({
            keyId: candidate.id,
            homeDir,
            nowMs: now(),
            envIdentity:
              isSearchCoreApiProvider(candidate.provider) &&
              candidate.secret === env[PROVIDER_ENV_VARS[candidate.provider]]?.trim()
                ? envProfileIdentity(candidate.provider, env, homeDir)
                : undefined,
          });
        if (!hits.length)
          return failure(
            new SearchCoreProviderError(`${provider} returned no results.`, 'NO_RESULTS', provider),
          );
        return {
          hits: hits.map((hit, index) => ({
            ...hit,
            rankInSource: hit.rankInSource ?? index + 1,
            ...(keyProfileId ? { keyProfileId } : {}),
          })),
          attempt: { ...metadata(), ok: true, resultCount: hits.length },
        };
      } catch (error) {
        if (signal.aborted) return interrupted();
        const detail = error instanceof SearchCoreProviderError ? error : undefined;
        lastError = new SearchCoreProviderError(
          redactSearchSecrets(error instanceof Error ? error.message : String(error), secrets),
          detail?.code ?? 'NETWORK_ERROR',
          provider,
          detail?.retryAfterMs,
          keyProfileId,
          detail?.retryScope,
          detail?.httpStatus,
        );
        if (
          detail?.retryScope === 'transport' &&
          !transportRetried &&
          options.timeoutMs - elapsed() >= 600
        ) {
          transportRetried = true;
          await delay(150, undefined, { signal }).catch(() => undefined);
          continue;
        }
        if (!candidate || detail?.retryScope !== 'key') return failure(lastError);
        const failed = {
          code: lastError.code,
          retryAfterMs: lastError.retryAfterMs,
          homeDir,
          nowMs: now(),
        };
        if (candidate.storage === 'os_credential_store')
          recordApiKeyFailure({ ...failed, keyId: candidate.id });
        if (
          isSearchCoreApiProvider(candidate.provider) &&
          candidate.secret === env[PROVIDER_ENV_VARS[candidate.provider]]?.trim()
        ) {
          recordApiKeyFailure({
            ...failed,
            keyId: `env:${candidate.provider}`,
            envIdentity: envProfileIdentity(candidate.provider, env, homeDir),
          });
        }
        break;
      }
    }
  }
  return lastError ? failure(lastError) : interrupted();
}
