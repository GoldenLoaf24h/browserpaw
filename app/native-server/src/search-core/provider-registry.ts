import {
  SEARCH_CORE_API_PROVIDERS,
  SEARCH_CORE_KEYLESS_PROVIDERS,
  SEARCH_CORE_PROVIDERS,
  isSearchCoreApiProvider,
  isSearchCoreProviderName,
  type SearchCoreProviderName,
  type SearchCoreProviderSelection,
  type SearchCoreSourcePolicy,
  type SearchCoreTimeRange,
} from 'chrome-mcp-shared';
import { PROVIDER_ENV_VARS, type StoredSearchCoreConfig } from './config';
import { bingAdapter } from './sources/bing';
import { braveAdapter } from './sources/brave';
import { duckduckgoAdapter } from './sources/duckduckgo';
import { exaAdapter } from './sources/exa';
import { serperAdapter } from './sources/serper';
import { tavilyAdapter } from './sources/tavily';
import type { SearchProviderAdapter, SearchProviderCapability } from './types';

const ADAPTER_REGISTRY: Readonly<Record<SearchCoreProviderName, SearchProviderAdapter>> = {
  bing: bingAdapter,
  duckduckgo: duckduckgoAdapter,
  brave: braveAdapter,
  exa: exaAdapter,
  tavily: tavilyAdapter,
  serper: serperAdapter,
};

export const SEARCH_CORE_API_ORDER: readonly SearchCoreProviderName[] = [
  'brave',
  'tavily',
  'exa',
  'serper',
];
export const SEARCH_CORE_KEYLESS_ORDER: readonly SearchCoreProviderName[] = ['bing', 'duckduckgo'];
const YEAR_KEYLESS_ORDER: readonly SearchCoreProviderName[] = ['duckduckgo', 'bing'];

export function getProviderAdapter(provider: SearchCoreProviderName): SearchProviderAdapter {
  return ADAPTER_REGISTRY[provider];
}

export function getProviderCapability(provider: SearchCoreProviderName): SearchProviderCapability {
  return ADAPTER_REGISTRY[provider].capability;
}

export function providerTimeSupportNote(
  provider: SearchCoreProviderName,
  time?: SearchCoreTimeRange,
): string | undefined {
  if (!time) return undefined;
  const capability = getProviderCapability(provider);
  if (capability.nativeTimeRanges.includes(time)) return undefined;
  return (
    capability.notes?.[time] ??
    `Provider ${provider} does not natively support time=${time}; results are not time-filtered.`
  );
}

function hasConfiguredKey(
  provider: SearchCoreProviderName,
  config: StoredSearchCoreConfig,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!isSearchCoreApiProvider(provider)) return true;
  const envVar = PROVIDER_ENV_VARS[provider];
  if (typeof env[envVar] === 'string' && env[envVar]!.trim().length > 0) return true;
  return config.keys.some((item) => item.provider === provider && item.enabled);
}

export function resolveEligibleProviders(options: {
  provider?: SearchCoreProviderSelection;
  providers?: readonly SearchCoreProviderName[];
  sourcePolicy?: SearchCoreSourcePolicy;
  config: StoredSearchCoreConfig;
  env: NodeJS.ProcessEnv;
  time?: SearchCoreTimeRange;
}): SearchCoreProviderName[] {
  if (options.providers && options.providers.length > 0) {
    const seen = new Set<SearchCoreProviderName>();
    const explicit: SearchCoreProviderName[] = [];
    for (const candidate of options.providers) {
      if (!isSearchCoreProviderName(candidate) || seen.has(candidate)) continue;
      seen.add(candidate);
      explicit.push(candidate);
    }
    return explicit;
  }

  if (options.provider && options.provider !== 'auto') {
    return [options.provider];
  }

  const policy = options.sourcePolicy ?? 'auto';
  if (policy === 'plugin_only') return [];

  const apiCandidates = SEARCH_CORE_API_ORDER.filter((provider) => {
    if (policy === 'keyless_only') return false;
    const settings = options.config.providers[provider];
    if (settings && !settings.enabled) return false;
    return hasConfiguredKey(provider, options.config, options.env);
  });

  const keylessBase = options.time === 'year' ? YEAR_KEYLESS_ORDER : SEARCH_CORE_KEYLESS_ORDER;
  const keylessCandidates = keylessBase.filter((provider) => {
    if (policy === 'api_only') return false;
    const settings = options.config.providers[provider];
    return !settings || settings.enabled;
  });

  return [...apiCandidates, ...keylessCandidates];
}

export { SEARCH_CORE_API_PROVIDERS, SEARCH_CORE_KEYLESS_PROVIDERS, SEARCH_CORE_PROVIDERS };
