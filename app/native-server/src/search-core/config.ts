import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  SEARCH_CORE_API_PROVIDERS,
  SEARCH_CORE_KEYLESS_PROVIDERS,
  SEARCH_CORE_PROVIDERS,
  isSearchCoreApiProvider,
  isSearchCoreProviderName,
  type LocalManagementBoundaryView,
  type SearchCoreApiProvider,
  type SearchCoreConfigView,
  type SearchCoreErrorCode,
  type SearchCoreProviderName,
  type SearchKeyHealthState,
  type SearchKeyProfileView,
  type SearchProviderConfigView,
} from 'chrome-mcp-shared';
import { atomicWrite, ensureDirectory, readJson } from '../cli-files';

export const SEARCH_CORE_CONFIG_FILE = 'search-core.json';
export const DEFAULT_MAX_CONCURRENT_SOURCES = 4;
export const DEFAULT_SEARCH_TIMEOUT_MS = 12_000;
export const DEFAULT_SEARCH_LIMIT = 8;
export const DEFAULT_DOMAIN_DIVERSITY_CAP = 2;

export const PROVIDER_ENV_VARS: Readonly<Record<SearchCoreApiProvider, string>> = {
  brave: 'BRAVE_SEARCH_API_KEY',
  exa: 'EXA_API_KEY',
  tavily: 'TAVILY_API_KEY',
  serper: 'SERPER_API_KEY',
};

export const LOCAL_MANAGEMENT_BOUNDARY: LocalManagementBoundaryView = Object.freeze({
  listenHost: '127.0.0.1',
  remoteTransportEnabled: false,
  remoteTransportInterface: 'reserved_v1',
});

export interface StoredProviderSettings {
  enabled: boolean;
  weight: number;
  timeoutMs: number;
}

export interface StoredKeyProfileMetadata {
  id: string;
  provider: SearchCoreApiProvider;
  label: string;
  enabled: boolean;
  maskedHint: string;
  health: SearchKeyHealthState;
  consecutiveFailures: number;
  cooldownUntil?: string;
  lastUsedAt?: string;
  lastErrorCode?: SearchCoreErrorCode;
  createdAt: string;
}

export interface StoredSearchCoreConfig {
  version: 1;
  autoAddResearchPlugins: boolean;
  researchPluginIds: string[];
  maxConcurrentSources: number;
  defaultTimeoutMs: number;
  defaultLimit: number;
  domainDiversityCap: number;
  providers: Record<SearchCoreProviderName, StoredProviderSettings>;
  keys: StoredKeyProfileMetadata[];
}

export function resolveSearchCoreHome(homeDir?: string): string {
  if (homeDir) return resolve(homeDir);
  return resolve(process.env.BROWSERPAW_HOME || join(homedir(), '.browserpaw'));
}

export function searchCoreConfigPath(homeDir?: string): string {
  return join(resolveSearchCoreHome(homeDir), SEARCH_CORE_CONFIG_FILE);
}

export function defaultProviderSettings(provider: SearchCoreProviderName): StoredProviderSettings {
  const isApi = isSearchCoreApiProvider(provider);
  return {
    enabled: true,
    weight: isApi ? 1.15 : 1.0,
    timeoutMs: provider === 'seznam' || provider === 'yahoo_jp' ? 8_000 : DEFAULT_SEARCH_TIMEOUT_MS,
  };
}

export function createDefaultSearchCoreConfig(): StoredSearchCoreConfig {
  const providers = {} as Record<SearchCoreProviderName, StoredProviderSettings>;
  for (const provider of SEARCH_CORE_PROVIDERS) {
    providers[provider] = defaultProviderSettings(provider);
  }
  return {
    version: 1,
    autoAddResearchPlugins: false,
    researchPluginIds: [],
    maxConcurrentSources: DEFAULT_MAX_CONCURRENT_SOURCES,
    defaultTimeoutMs: DEFAULT_SEARCH_TIMEOUT_MS,
    defaultLimit: DEFAULT_SEARCH_LIMIT,
    domainDiversityCap: DEFAULT_DOMAIN_DIVERSITY_CAP,
    providers,
    keys: [],
  };
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function sanitizePluginIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sanitizeKeyMetadata(value: unknown): StoredKeyProfileMetadata[] {
  if (!Array.isArray(value)) return [];
  const out: StoredKeyProfileMetadata[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== 'string' || !item.id.trim() || seen.has(item.id)) continue;
    if (!isSearchCoreApiProvider(item.provider)) continue;
    seen.add(item.id);
    const health =
      item.health === 'healthy' ||
      item.health === 'cooldown' ||
      item.health === 'auth_failed' ||
      item.health === 'disabled'
        ? item.health
        : 'healthy';
    out.push({
      id: item.id.trim(),
      provider: item.provider,
      label:
        typeof item.label === 'string' && item.label.trim()
          ? item.label.trim().slice(0, 64)
          : `${item.provider} key`,
      enabled: item.enabled !== false,
      maskedHint:
        typeof item.maskedHint === 'string' && item.maskedHint.trim()
          ? item.maskedHint.trim().slice(0, 16)
          : '••••',
      health,
      consecutiveFailures: Math.max(
        0,
        Math.floor(typeof item.consecutiveFailures === 'number' ? item.consecutiveFailures : 0),
      ),
      ...(typeof item.cooldownUntil === 'string' ? { cooldownUntil: item.cooldownUntil } : {}),
      ...(typeof item.lastUsedAt === 'string' ? { lastUsedAt: item.lastUsedAt } : {}),
      ...(typeof item.lastErrorCode === 'string'
        ? { lastErrorCode: item.lastErrorCode as SearchCoreErrorCode }
        : {}),
      createdAt:
        typeof item.createdAt === 'string' && item.createdAt
          ? item.createdAt
          : new Date(0).toISOString(),
    });
  }
  return out;
}

export function loadSearchCoreConfig(homeDir?: string): StoredSearchCoreConfig {
  const defaults = createDefaultSearchCoreConfig();
  const filePath = searchCoreConfigPath(homeDir);
  let parsed: Partial<StoredSearchCoreConfig> | undefined;
  try {
    parsed = readJson<Partial<StoredSearchCoreConfig>>(filePath);
  } catch {
    return defaults;
  }
  if (!parsed || typeof parsed !== 'object') return defaults;

  const providers = { ...defaults.providers };
  if (parsed.providers && typeof parsed.providers === 'object') {
    for (const provider of SEARCH_CORE_PROVIDERS) {
      const rawProvider = (parsed.providers as Record<string, unknown>)[provider];
      if (!rawProvider || typeof rawProvider !== 'object') continue;
      const rec = rawProvider as Record<string, unknown>;
      const fallback = defaults.providers[provider];
      providers[provider] = {
        enabled: rec.enabled !== false,
        weight: clampNumber(rec.weight, 0.1, 3.0, fallback.weight),
        timeoutMs: Math.round(clampNumber(rec.timeoutMs, 1_000, 60_000, fallback.timeoutMs)),
      };
    }
  }

  return {
    version: 1,
    autoAddResearchPlugins: parsed.autoAddResearchPlugins === true,
    researchPluginIds: sanitizePluginIds(parsed.researchPluginIds),
    maxConcurrentSources: Math.round(
      clampNumber(parsed.maxConcurrentSources, 1, 6, defaults.maxConcurrentSources),
    ),
    defaultTimeoutMs: Math.round(
      clampNumber(parsed.defaultTimeoutMs, 1_000, 60_000, defaults.defaultTimeoutMs),
    ),
    defaultLimit: Math.round(clampNumber(parsed.defaultLimit, 1, 20, defaults.defaultLimit)),
    domainDiversityCap: Math.round(
      clampNumber(parsed.domainDiversityCap, 1, 10, defaults.domainDiversityCap),
    ),
    providers,
    keys: sanitizeKeyMetadata(parsed.keys),
  };
}

export function saveSearchCoreConfig(config: StoredSearchCoreConfig, homeDir?: string): void {
  const filePath = searchCoreConfigPath(homeDir);
  ensureDirectory(dirname(filePath));
  // Never persist raw secret material in config JSON; only opaque metadata is written.
  const clean: StoredSearchCoreConfig = {
    version: 1,
    autoAddResearchPlugins: config.autoAddResearchPlugins === true,
    researchPluginIds: sanitizePluginIds(config.researchPluginIds),
    maxConcurrentSources: Math.round(
      clampNumber(config.maxConcurrentSources, 1, 6, DEFAULT_MAX_CONCURRENT_SOURCES),
    ),
    defaultTimeoutMs: Math.round(
      clampNumber(config.defaultTimeoutMs, 1_000, 60_000, DEFAULT_SEARCH_TIMEOUT_MS),
    ),
    defaultLimit: Math.round(clampNumber(config.defaultLimit, 1, 20, DEFAULT_SEARCH_LIMIT)),
    domainDiversityCap: Math.round(
      clampNumber(config.domainDiversityCap, 1, 10, DEFAULT_DOMAIN_DIVERSITY_CAP),
    ),
    providers: { ...config.providers },
    keys: sanitizeKeyMetadata(config.keys),
  };
  atomicWrite(filePath, JSON.stringify(clean, null, 2) + '\n');
}

export function updateSearchCoreSettings(
  patch: Partial<
    Pick<
      StoredSearchCoreConfig,
      | 'autoAddResearchPlugins'
      | 'researchPluginIds'
      | 'maxConcurrentSources'
      | 'defaultTimeoutMs'
      | 'defaultLimit'
      | 'domainDiversityCap'
    >
  >,
  homeDir?: string,
): StoredSearchCoreConfig {
  const current = loadSearchCoreConfig(homeDir);
  const next: StoredSearchCoreConfig = {
    ...current,
    ...(typeof patch.autoAddResearchPlugins === 'boolean'
      ? { autoAddResearchPlugins: patch.autoAddResearchPlugins }
      : {}),
    ...(patch.researchPluginIds !== undefined
      ? { researchPluginIds: sanitizePluginIds(patch.researchPluginIds) }
      : {}),
    ...(patch.maxConcurrentSources !== undefined
      ? {
          maxConcurrentSources: Math.round(
            clampNumber(patch.maxConcurrentSources, 1, 6, current.maxConcurrentSources),
          ),
        }
      : {}),
    ...(patch.defaultTimeoutMs !== undefined
      ? {
          defaultTimeoutMs: Math.round(
            clampNumber(patch.defaultTimeoutMs, 1_000, 60_000, current.defaultTimeoutMs),
          ),
        }
      : {}),
    ...(patch.defaultLimit !== undefined
      ? { defaultLimit: Math.round(clampNumber(patch.defaultLimit, 1, 20, current.defaultLimit)) }
      : {}),
    ...(patch.domainDiversityCap !== undefined
      ? {
          domainDiversityCap: Math.round(
            clampNumber(patch.domainDiversityCap, 1, 10, current.domainDiversityCap),
          ),
        }
      : {}),
  };
  saveSearchCoreConfig(next, homeDir);
  return next;
}

export function updateSearchProviderSettings(
  provider: SearchCoreProviderName,
  patch: Partial<StoredProviderSettings>,
  homeDir?: string,
): StoredSearchCoreConfig {
  if (!isSearchCoreProviderName(provider)) {
    throw new Error(`Unsupported search provider: ${String(provider)}`);
  }
  const current = loadSearchCoreConfig(homeDir);
  const existing = current.providers[provider] ?? defaultProviderSettings(provider);
  current.providers[provider] = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : existing.enabled,
    weight:
      patch.weight !== undefined
        ? clampNumber(patch.weight, 0.1, 3.0, existing.weight)
        : existing.weight,
    timeoutMs:
      patch.timeoutMs !== undefined
        ? Math.round(clampNumber(patch.timeoutMs, 1_000, 60_000, existing.timeoutMs))
        : existing.timeoutMs,
  };
  saveSearchCoreConfig(current, homeDir);
  return current;
}

export function toggleResearchPluginCandidate(
  pluginId: string,
  enabled: boolean,
  homeDir?: string,
): StoredSearchCoreConfig {
  const cleanId = pluginId.trim();
  const current = loadSearchCoreConfig(homeDir);
  const nextIds = new Set(current.researchPluginIds);
  if (enabled && cleanId) nextIds.add(cleanId);
  else nextIds.delete(cleanId);
  current.researchPluginIds = [...nextIds];
  saveSearchCoreConfig(current, homeDir);
  return current;
}

export function exportSearchCoreConfigForBackup(homeDir?: string): Record<string, unknown> {
  const current = loadSearchCoreConfig(homeDir);
  // Backup flows strictly exclude key profiles and secret material.
  return {
    version: current.version,
    autoAddResearchPlugins: current.autoAddResearchPlugins,
    researchPluginIds: [...current.researchPluginIds],
    maxConcurrentSources: current.maxConcurrentSources,
    defaultTimeoutMs: current.defaultTimeoutMs,
    defaultLimit: current.defaultLimit,
    domainDiversityCap: current.domainDiversityCap,
    providers: current.providers,
  };
}

export function buildSearchCoreConfigView(options: {
  config: StoredSearchCoreConfig;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
  getCircuitStatus?: (provider: SearchCoreProviderName) => { open: boolean; openUntil?: number };
  getEnvHealth?: (provider: SearchCoreApiProvider) => Partial<SearchKeyProfileView> | undefined;
}): SearchCoreConfigView {
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? Date.now();
  const providers: SearchProviderConfigView[] = SEARCH_CORE_PROVIDERS.map((provider) => {
    const settings = options.config.providers[provider] ?? defaultProviderSettings(provider);
    const isApi = isSearchCoreApiProvider(provider);
    const envVar = isApi ? PROVIDER_ENV_VARS[provider] : undefined;
    const envKeyPresent = Boolean(envVar && typeof env[envVar] === 'string' && env[envVar]?.trim());
    const storedKeys: SearchKeyProfileView[] = isApi
      ? options.config.keys
          .filter((item) => item.provider === provider)
          .map((item) => {
            const cooldownActive = item.cooldownUntil && Date.parse(item.cooldownUntil) > nowMs;
            const effectiveHealth: SearchKeyHealthState = !item.enabled
              ? 'disabled'
              : cooldownActive && item.health === 'auth_failed'
                ? 'auth_failed'
                : cooldownActive
                  ? 'cooldown'
                  : 'healthy';
            return {
              id: item.id,
              provider: item.provider,
              label: item.label,
              enabled: item.enabled,
              storage: 'os_credential_store',
              maskedHint: item.maskedHint,
              health: effectiveHealth,
              consecutiveFailures: item.consecutiveFailures,
              ...(cooldownActive && item.cooldownUntil
                ? { cooldownUntil: item.cooldownUntil }
                : {}),
              ...(item.lastUsedAt ? { lastUsedAt: item.lastUsedAt } : {}),
              ...(item.lastErrorCode ? { lastErrorCode: item.lastErrorCode } : {}),
              createdAt: item.createdAt,
            };
          })
      : [];

    if (isApi && envKeyPresent && envVar) {
      storedKeys.push({
        id: `env:${provider}`,
        provider,
        label: `${envVar} (env fallback)`,
        enabled: true,
        storage: 'env_fallback',
        maskedHint: `env:${envVar}`,
        health: 'healthy',
        consecutiveFailures: 0,
        createdAt: new Date(0).toISOString(),
        ...options.getEnvHealth?.(provider),
      });
    }

    const circuit = options.getCircuitStatus?.(provider) ?? { open: false };
    return {
      provider,
      kind: isApi ? 'api' : 'keyless',
      enabled: settings.enabled,
      weight: settings.weight,
      timeoutMs: settings.timeoutMs,
      ...(envVar ? { envVar, hasEnvFallback: envKeyPresent } : {}),
      keys: storedKeys,
      circuitState: circuit.open ? 'open' : 'closed',
      ...(circuit.open && circuit.openUntil
        ? { circuitOpenUntil: new Date(circuit.openUntil).toISOString() }
        : {}),
    };
  });

  return {
    version: 1,
    autoAddResearchPlugins: options.config.autoAddResearchPlugins === true,
    researchPluginIds: [...options.config.researchPluginIds],
    maxConcurrentSources: options.config.maxConcurrentSources,
    defaultTimeoutMs: options.config.defaultTimeoutMs,
    defaultLimit: options.config.defaultLimit,
    domainDiversityCap: options.config.domainDiversityCap,
    providers,
    localManagement: LOCAL_MANAGEMENT_BOUNDARY,
  };
}

export { SEARCH_CORE_API_PROVIDERS, SEARCH_CORE_KEYLESS_PROVIDERS };
