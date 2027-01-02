import {
  SEARCH_CORE_API_PROVIDERS,
  SEARCH_CORE_KEYLESS_PROVIDERS,
  SEARCH_CORE_PROVIDERS,
  isCustomSearchProviderId,
  isSearchCoreApiProvider,
  isSearchCoreApiProviderId,
  isSearchCoreProviderName,
  type SearchCoreProviderId,
  type SearchCoreProviderName,
  type SearchCoreProviderSelection,
  type SearchCoreResponse,
  type SearchCoreSourcePolicy,
  type SearchCoreTimeRange,
} from 'chrome-mcp-shared';
import {
  PROVIDER_ENV_VARS,
  isProviderVerified,
  isRegisteredSearchProvider,
  type StoredSearchCoreConfig,
} from './config';
import { bingAdapter } from './sources/bing';
import { braveAdapter } from './sources/brave';
import { createCustomApiAdapter } from './sources/custom';
import { duckduckgoAdapter } from './sources/duckduckgo';
import { exaAdapter } from './sources/exa';
import { seznamAdapter, yahooJpAdapter } from './sources/web-results';
import { serperAdapter } from './sources/serper';
import { tavilyAdapter } from './sources/tavily';
import type { SearchProviderAdapter, SearchProviderCapability } from './types';

const ADAPTER_REGISTRY: Readonly<Record<SearchCoreProviderName, SearchProviderAdapter>> = {
  bing: bingAdapter,
  duckduckgo: duckduckgoAdapter,
  yahoo_jp: yahooJpAdapter,
  seznam: seznamAdapter,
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
export const SEARCH_CORE_KEYLESS_ORDER = SEARCH_CORE_KEYLESS_PROVIDERS;
export const SECONDARY_PROVIDERS = new Set<SearchCoreProviderId>(['yahoo_jp', 'seznam']);
const YEAR_KEYLESS_ORDER: readonly SearchCoreProviderName[] = [
  'duckduckgo',
  'bing',
  'yahoo_jp',
  'seznam',
];

export function getProviderAdapter(
  provider: SearchCoreProviderId,
  config?: StoredSearchCoreConfig,
): SearchProviderAdapter {
  if (isSearchCoreProviderName(provider)) return ADAPTER_REGISTRY[provider];
  const customDef = config?.customApis.find((item) => item.id === provider);
  if (!customDef) {
    throw new Error(`Custom search provider not found: ${provider}`);
  }
  return createCustomApiAdapter(customDef);
}

export function getProviderCapability(
  provider: SearchCoreProviderId,
  config?: StoredSearchCoreConfig,
): SearchProviderCapability {
  return getProviderAdapter(provider, config).capability;
}

export function providerTimeSupportNote(
  provider: SearchCoreProviderId,
  time?: SearchCoreTimeRange,
  config?: StoredSearchCoreConfig,
): string | undefined {
  if (!time) return undefined;
  const capability = getProviderCapability(provider, config);
  if (capability.nativeTimeRanges.includes(time)) return undefined;
  return (
    capability.notes?.[time] ??
    `Provider ${provider} does not natively support time=${time}; publication dates are filtered locally.`
  );
}

function hasConfiguredKey(
  provider: SearchCoreProviderId,
  config: StoredSearchCoreConfig,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!isSearchCoreApiProviderId(provider)) return true;
  if (isCustomSearchProviderId(provider)) {
    const def = config.customApis.find((item) => item.id === provider);
    if (!def) return false;
    if (def.authMode === 'none') return true;
    return config.keys.some((item) => item.provider === provider && item.enabled);
  }
  if (isSearchCoreApiProvider(provider)) {
    const envVar = PROVIDER_ENV_VARS[provider];
    if (typeof env[envVar] === 'string' && env[envVar]!.trim().length > 0) return true;
  }
  return config.keys.some((item) => item.provider === provider && item.enabled);
}

export function resolveEligibleProviders(options: {
  provider?: SearchCoreProviderSelection;
  providers?: readonly SearchCoreProviderId[];
  sourcePolicy?: SearchCoreSourcePolicy;
  config: StoredSearchCoreConfig;
  env: NodeJS.ProcessEnv;
  time?: SearchCoreTimeRange;
  skippedSources?: SearchCoreResponse['skippedSources'];
  verificationTarget?: SearchCoreProviderId;
}): SearchCoreProviderId[] {
  const { config, env } = options;
  const eligible = (provider: SearchCoreProviderId) => {
    if (!isRegisteredSearchProvider(provider, config)) return false;
    if (!isSearchCoreApiProviderId(provider)) return true;
    if (!hasConfiguredKey(provider, config, env)) {
      options.skippedSources?.push({ provider, code: 'MISSING_API_KEY' });
      return false;
    }
    if (provider === options.verificationTarget) return true;
    if (!isProviderVerified({ provider, config, env })) {
      options.skippedSources?.push({ provider, code: 'UNVERIFIED_API' });
      return false;
    }
    if (!config.providers[provider]?.enabled) {
      options.skippedSources?.push({ provider, code: 'DISABLED_API' });
      return false;
    }
    return true;
  };
  if (options.providers?.length) return [...new Set(options.providers)].filter(eligible);
  if (options.provider && options.provider !== 'auto') return [options.provider].filter(eligible);

  const policy = options.sourcePolicy ?? 'auto';
  if (policy === 'plugin_only') return [];

  const orderedApiIds: SearchCoreProviderId[] = [
    ...SEARCH_CORE_API_ORDER,
    ...config.customApis.map((item) => item.id),
  ];
  const apiCandidates = orderedApiIds.filter(
    (provider) =>
      policy !== 'keyless_only' && config.providers[provider]?.enabled && eligible(provider),
  );

  const keylessBase = options.time === 'year' ? YEAR_KEYLESS_ORDER : SEARCH_CORE_KEYLESS_ORDER;
  const keylessCandidates = keylessBase.filter((provider) => {
    if (policy === 'api_only') return false;
    const settings = options.config.providers[provider];
    return !settings || settings.enabled;
  });

  return [...apiCandidates, ...keylessCandidates];
}

export { SEARCH_CORE_API_PROVIDERS, SEARCH_CORE_KEYLESS_PROVIDERS, SEARCH_CORE_PROVIDERS };
