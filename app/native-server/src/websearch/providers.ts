import {
  SEARCH_CORE_PROVIDERS,
  createDefaultSearchCoreConfig,
  decodeHtmlEntities,
  executeAdapterWithKeyRotation,
  getProviderAdapter,
  parseBingRssXml,
  parseDuckDuckGoHtml,
  providerTimeSupportNote,
  redactSearchSecrets,
  resolveEligibleProviders,
  unwrapDuckDuckGoUrl,
} from '../search-core';
import type { FetchDeps } from '../webfetch/fetch';
import type {
  RawSearchHit,
  WebsearchProviderName,
  WebsearchProviderSelection,
  WebsearchTimeRange,
} from './types';

export const WEBSEARCH_PROVIDERS: readonly WebsearchProviderName[] = SEARCH_CORE_PROVIDERS;

export {
  decodeHtmlEntities,
  parseBingRssXml,
  parseDuckDuckGoHtml,
  providerTimeSupportNote,
  unwrapDuckDuckGoUrl,
};

export function sanitizeSecretMessage(message: string, secrets: readonly string[]): string {
  return redactSearchSecrets(message, secrets);
}

export function resolveProviderOrder(
  selection: WebsearchProviderSelection,
  env: NodeJS.ProcessEnv,
  time?: WebsearchTimeRange,
): WebsearchProviderName[] {
  const config = createDefaultSearchCoreConfig();
  return resolveEligibleProviders({
    provider: selection,
    config,
    env,
    time,
  });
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

export async function executeSearchProvider(
  provider: WebsearchProviderName,
  request: ProviderSearchRequest,
): Promise<RawSearchHit[]> {
  const outcome = await executeAdapterWithKeyRotation({
    adapter: getProviderAdapter(provider),
    effectiveQuery: request.effectiveQuery,
    limit: request.limit,
    time: request.time,
    lang: request.lang,
    timeoutMs: request.timeoutMs,
    noThrottle: request.noThrottle,
    signal: request.signal,
    env: request.env,
    deps: request.deps,
    now: Date.now,
  });
  if (outcome.error) throw outcome.error;
  return outcome.hits;
}
