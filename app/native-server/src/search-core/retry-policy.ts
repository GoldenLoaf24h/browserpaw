import { isSearchCoreApiProvider } from 'chrome-mcp-shared';
import {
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

const ROTATABLE_KEY_ERROR_CODES = new Set(['RATE_LIMITED', 'AUTH_FAILED', 'HTTP_ERROR']);
const MAX_KEY_ROTATIONS = 4;

export interface AdapterExecutionOutcome {
  hits: RawSourceHit[];
  attempt: SearchCoreSourceAttempt;
  error?: SearchCoreProviderError;
}

export async function executeAdapterWithKeyRotation(options: {
  adapter: SearchProviderAdapter;
  effectiveQuery: string;
  limit: number;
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
}): Promise<AdapterExecutionOutcome> {
  const { adapter, now } = options;
  const provider = adapter.capability.provider;
  const sourceKind = adapter.capability.kind;
  const startedAt = now();

  if (!isSearchCoreApiProvider(provider)) {
    try {
      const hits = await adapter.search({
        effectiveQuery: options.effectiveQuery,
        limit: options.limit,
        time: options.time,
        lang: options.lang,
        timeoutMs: options.timeoutMs,
        noThrottle: options.noThrottle,
        signal: options.signal,
        secretsToRedact: [],
        deps: options.deps,
        now,
      });
      return {
        hits: hits.map((hit, idx) => ({ ...hit, rankInSource: hit.rankInSource ?? idx + 1 })),
        attempt: {
          sourceKind,
          provider,
          ok: true,
          resultCount: hits.length,
          ...(options.note ? { note: options.note } : {}),
          durationMs: Math.max(0, now() - startedAt),
        },
      };
    } catch (error) {
      const providerError =
        error instanceof SearchCoreProviderError
          ? error
          : new SearchCoreProviderError(
              error instanceof Error ? error.message : String(error),
              options.signal.aborted ? 'ABORTED' : 'NETWORK_ERROR',
              provider,
            );
      return {
        hits: [],
        error: providerError,
        attempt: {
          sourceKind,
          provider,
          ok: false,
          code: providerError.code,
          reason: redactSearchSecrets(providerError.message, []),
          ...(providerError.retryAfterMs ? { retryAfterMs: providerError.retryAfterMs } : {}),
          ...(options.note ? { note: options.note } : {}),
          durationMs: Math.max(0, now() - startedAt),
        },
      };
    }
  }

  const triedKeyIds = new Set<string>();
  let lastError: SearchCoreProviderError | undefined;
  let lastKeyId: string | undefined;
  let allSecrets: string[] = [];

  for (let attemptIndex = 0; attemptIndex < MAX_KEY_ROTATIONS; attemptIndex += 1) {
    if (options.signal.aborted) {
      lastError = new SearchCoreProviderError(
        `Search provider ${provider} aborted.`,
        'ABORTED',
        provider,
      );
      break;
    }
    const elapsed = Math.max(0, now() - startedAt);
    const remainingTimeout = options.timeoutMs - elapsed;
    if (attemptIndex > 0 && remainingTimeout < 250) {
      lastError =
        lastError ??
        new SearchCoreProviderError(
          `Search provider ${provider} timed out before next key attempt.`,
          'TIMEOUT',
          provider,
        );
      break;
    }

    const selection = selectOrderedApiKeyCandidates({
      provider,
      homeDir: options.homeDir,
      env: options.env,
      vault: options.vault,
      nowMs: now(),
      excludeIds: triedKeyIds,
    });
    allSecrets = selection.allSecrets;
    const candidate = selection.candidates[0];
    if (!candidate) {
      if (!lastError) {
        if (selection.hasAuthFailedKeys) {
          lastError = new SearchCoreProviderError(
            `All configured API keys for ${provider} failed authentication and are cooling down.`,
            'AUTH_FAILED',
            provider,
          );
        } else if (selection.hasCoolingDownKeys) {
          lastError = new SearchCoreProviderError(
            `All configured API keys for ${provider} are currently in cooldown.`,
            'KEY_COOLDOWN',
            provider,
          );
        } else {
          const envVar = adapter.capability.envVar ?? `${provider.toUpperCase()}_API_KEY`;
          lastError = new SearchCoreProviderError(
            `Provider ${provider} requires an API key in BrowserPaw settings or ${envVar}.`,
            'MISSING_API_KEY',
            provider,
          );
        }
      }
      break;
    }

    triedKeyIds.add(candidate.id);
    lastKeyId = candidate.id;

    try {
      const hits = await adapter.search({
        effectiveQuery: options.effectiveQuery,
        limit: options.limit,
        time: options.time,
        lang: options.lang,
        timeoutMs: Math.max(250, remainingTimeout),
        noThrottle: options.noThrottle,
        signal: options.signal,
        apiKey: candidate.secret,
        keyProfileId: candidate.id,
        secretsToRedact: selection.allSecrets,
        deps: options.deps,
        now,
      });
      recordApiKeySuccess({ keyId: candidate.id, homeDir: options.homeDir, nowMs: now() });
      return {
        hits: hits.map((hit, idx) => ({
          ...hit,
          rankInSource: hit.rankInSource ?? idx + 1,
          keyProfileId: candidate.id,
        })),
        attempt: {
          sourceKind,
          provider,
          ok: true,
          resultCount: hits.length,
          keyProfileId: candidate.id,
          ...(options.note ? { note: options.note } : {}),
          durationMs: Math.max(0, now() - startedAt),
        },
      };
    } catch (error) {
      const rawError =
        error instanceof SearchCoreProviderError
          ? error
          : new SearchCoreProviderError(
              error instanceof Error ? error.message : String(error),
              options.signal.aborted ? 'ABORTED' : 'NETWORK_ERROR',
              provider,
              undefined,
              candidate.id,
            );
      const safeError = new SearchCoreProviderError(
        redactSearchSecrets(rawError.message, selection.allSecrets),
        rawError.code,
        provider,
        rawError.retryAfterMs,
        candidate.id,
      );
      lastError = safeError;
      recordApiKeyFailure({
        keyId: candidate.id,
        code: safeError.code,
        retryAfterMs: safeError.retryAfterMs,
        homeDir: options.homeDir,
        nowMs: now(),
      });
      if (!ROTATABLE_KEY_ERROR_CODES.has(safeError.code)) {
        break;
      }
    }
  }

  const finalError =
    lastError ??
    new SearchCoreProviderError(`Provider ${provider} failed.`, 'NETWORK_ERROR', provider);
  return {
    hits: [],
    error: finalError,
    attempt: {
      sourceKind,
      provider,
      ok: false,
      code: finalError.code,
      reason: redactSearchSecrets(finalError.message, allSecrets),
      ...(finalError.retryAfterMs ? { retryAfterMs: finalError.retryAfterMs } : {}),
      ...(lastKeyId ? { keyProfileId: lastKeyId } : {}),
      ...(options.note ? { note: options.note } : {}),
      durationMs: Math.max(0, now() - startedAt),
    },
  };
}
