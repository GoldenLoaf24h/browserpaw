import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  verificationStatus?: 'unverified' | 'verified' | 'failed';
  lastVerifiedAt?: string;
  lastVerificationError?: string;
  verifiedCredentialHash?: string;
}

export type LiveEnvEntry =
  { status: 'present'; value: string } | { status: 'missing' } | { status: 'unknown' };

export type LiveEnvLookupFn = (varName: string) => LiveEnvEntry;

const ALLOWED_PROVIDER_ENV_VARS = new Set<string>(Object.values(PROVIDER_ENV_VARS));
const LIVE_ENV_CACHE_TTL_MS = 1_500;
const liveEnvCache = new Map<string, { at: number; entry: LiveEnvEntry }>();

export function invalidateLiveEnvCache(): void {
  liveEnvCache.clear();
}

function parseRegQueryValue(output: string, varName: string): LiveEnvEntry {
  const lines = output.split(/\r?\n/);
  const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^\\s*${escaped}\\s+REG_(?:EXPAND_)?SZ\\s*(.*)$`, 'i');
  for (const line of lines) {
    const match = pattern.exec(line);
    if (!match) continue;
    const raw = (match[1] ?? '').trim();
    return raw ? { status: 'present', value: raw } : { status: 'missing' };
  }
  return { status: 'missing' };
}

function querySingleRegistryEnvVar(hivePath: string, varName: string): LiveEnvEntry {
  if (!ALLOWED_PROVIDER_ENV_VARS.has(varName)) return { status: 'unknown' };
  try {
    const res = spawnSync('reg.exe', ['query', hivePath, '/v', varName], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 1_500,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.error) return { status: 'unknown' };
    if (res.status === 0) {
      return parseRegQueryValue(res.stdout ?? '', varName);
    }
    const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    if (/unable to find/i.test(combined) || res.status === 1) {
      return { status: 'missing' };
    }
    return { status: 'unknown' };
  } catch {
    return { status: 'unknown' };
  }
}

export function queryWindowsRegistryEnvVar(varName: string): LiveEnvEntry {
  if (!ALLOWED_PROVIDER_ENV_VARS.has(varName)) return { status: 'unknown' };
  const userEntry = querySingleRegistryEnvVar('HKCU\\Environment', varName);
  if (userEntry.status === 'present') return userEntry;
  const machineEntry = querySingleRegistryEnvVar(
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
    varName,
  );
  if (machineEntry.status === 'present') return machineEntry;
  if (userEntry.status === 'unknown' || machineEntry.status === 'unknown') {
    return { status: 'unknown' };
  }
  return { status: 'missing' };
}

export function resolveProviderEnvEntry(
  provider: SearchCoreApiProvider,
  explicitEnv?: NodeJS.ProcessEnv,
  options?: { fresh?: boolean; lookup?: LiveEnvLookupFn; nowMs?: number },
): LiveEnvEntry {
  const envVar = PROVIDER_ENV_VARS[provider];
  if (explicitEnv !== undefined) {
    const value = typeof explicitEnv[envVar] === 'string' ? explicitEnv[envVar]!.trim() : '';
    return value ? { status: 'present', value } : { status: 'missing' };
  }
  if (options?.lookup || process.platform === 'win32') {
    const nowMs = options?.nowMs ?? Date.now();
    if (!options?.fresh && !options?.lookup) {
      const cached = liveEnvCache.get(envVar);
      if (cached && nowMs - cached.at < LIVE_ENV_CACHE_TTL_MS) {
        return cached.entry;
      }
    }
    const entry = (options?.lookup ?? queryWindowsRegistryEnvVar)(envVar);
    if (!options?.lookup) {
      liveEnvCache.set(envVar, { at: nowMs, entry });
    }
    return entry;
  }
  const value = typeof process.env[envVar] === 'string' ? process.env[envVar]!.trim() : '';
  return value ? { status: 'present', value } : { status: 'missing' };
}

export function buildEffectiveProviderEnv(
  explicitEnv?: NodeJS.ProcessEnv,
  options?: { fresh?: boolean; lookup?: LiveEnvLookupFn; nowMs?: number },
): {
  env: NodeJS.ProcessEnv;
  statuses: Record<SearchCoreApiProvider, 'present' | 'missing' | 'unknown'>;
} {
  const env: NodeJS.ProcessEnv = {};
  const statuses = {} as Record<SearchCoreApiProvider, 'present' | 'missing' | 'unknown'>;
  for (const provider of SEARCH_CORE_API_PROVIDERS) {
    const entry = resolveProviderEnvEntry(provider, explicitEnv, options);
    statuses[provider] = entry.status;
    if (entry.status === 'present') {
      env[PROVIDER_ENV_VARS[provider]] = entry.value;
    }
  }
  return { env, statuses };
}

export function computeProviderCredentialHash(
  provider: SearchCoreProviderName,
  config: StoredSearchCoreConfig,
  envValue?: string,
): string {
  if (!isSearchCoreApiProvider(provider)) return 'keyless';
  const enabledKeyIds = config.keys
    .filter((item) => item.provider === provider && item.enabled)
    .map((item) => `${item.id}:${item.maskedHint}`)
    .sort();
  const envDigest = envValue?.trim()
    ? createHash('sha256').update(envValue.trim()).digest('hex').slice(0, 16)
    : 'no-env';
  return createHash('sha256')
    .update(JSON.stringify({ provider, keys: enabledKeyIds, envDigest }))
    .digest('hex')
    .slice(0, 24);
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
        ...(rec.verificationStatus === 'verified' ||
        rec.verificationStatus === 'failed' ||
        rec.verificationStatus === 'unverified'
          ? { verificationStatus: rec.verificationStatus }
          : {}),
        ...(typeof rec.lastVerifiedAt === 'string' && rec.lastVerifiedAt.trim()
          ? { lastVerifiedAt: rec.lastVerifiedAt.trim().slice(0, 64) }
          : {}),
        ...(typeof rec.lastVerificationError === 'string' && rec.lastVerificationError.trim()
          ? { lastVerificationError: rec.lastVerificationError.trim().slice(0, 240) }
          : {}),
        ...(typeof rec.verifiedCredentialHash === 'string' && rec.verifiedCredentialHash.trim()
          ? { verifiedCredentialHash: rec.verifiedCredentialHash.trim().slice(0, 64) }
          : {}),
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
    ...existing,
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

export function updateProviderVerificationMetadata(options: {
  provider: SearchCoreProviderName;
  status: 'unverified' | 'verified' | 'failed';
  error?: string;
  credentialHash?: string;
  homeDir?: string;
  nowMs?: number;
}): StoredSearchCoreConfig {
  if (!isSearchCoreProviderName(options.provider)) {
    throw new Error(`Unsupported search provider: ${String(options.provider)}`);
  }
  const current = loadSearchCoreConfig(options.homeDir);
  const existing = current.providers[options.provider] ?? defaultProviderSettings(options.provider);
  const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
  current.providers[options.provider] = {
    enabled: existing.enabled,
    weight: existing.weight,
    timeoutMs: existing.timeoutMs,
    verificationStatus: options.status,
    lastVerifiedAt: nowIso,
    ...(options.status === 'failed' && options.error?.trim()
      ? { lastVerificationError: options.error.trim().slice(0, 240) }
      : {}),
    ...(options.credentialHash ? { verifiedCredentialHash: options.credentialHash } : {}),
  };
  saveSearchCoreConfig(current, options.homeDir);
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
  const sanitizedProviders = {} as Record<
    SearchCoreProviderName,
    { enabled: boolean; weight: number; timeoutMs: number }
  >;
  for (const provider of SEARCH_CORE_PROVIDERS) {
    const entry = current.providers[provider] ?? defaultProviderSettings(provider);
    sanitizedProviders[provider] = {
      enabled: entry.enabled,
      weight: entry.weight,
      timeoutMs: entry.timeoutMs,
    };
  }
  return {
    version: current.version,
    autoAddResearchPlugins: current.autoAddResearchPlugins,
    researchPluginIds: [...current.researchPluginIds],
    maxConcurrentSources: current.maxConcurrentSources,
    defaultTimeoutMs: current.defaultTimeoutMs,
    defaultLimit: current.defaultLimit,
    domainDiversityCap: current.domainDiversityCap,
    providers: sanitizedProviders,
  };
}

export function buildSearchCoreConfigView(options: {
  config: StoredSearchCoreConfig;
  env?: NodeJS.ProcessEnv;
  envStatuses?: Partial<Record<SearchCoreApiProvider, 'present' | 'missing' | 'unknown'>>;
  envLookup?: LiveEnvLookupFn;
  freshEnv?: boolean;
  nowMs?: number;
  getCircuitStatus?: (provider: SearchCoreProviderName) => { open: boolean; openUntil?: number };
  getEnvHealth?: (provider: SearchCoreApiProvider) => Partial<SearchKeyProfileView> | undefined;
  availableIds?: ReadonlySet<string>;
}): SearchCoreConfigView {
  const resolved = options.envStatuses
    ? { env: options.env ?? {}, statuses: options.envStatuses }
    : buildEffectiveProviderEnv(options.env, {
        fresh: options.freshEnv,
        lookup: options.envLookup,
        nowMs: options.nowMs,
      });
  const env = resolved.env;
  const nowMs = options.nowMs ?? Date.now();
  const providers: SearchProviderConfigView[] = SEARCH_CORE_PROVIDERS.map((provider) => {
    const settings = options.config.providers[provider] ?? defaultProviderSettings(provider);
    const isApi = isSearchCoreApiProvider(provider);
    const envVar = isApi ? PROVIDER_ENV_VARS[provider] : undefined;
    const envVarStatus: 'present' | 'missing' | 'unknown' | undefined = isApi
      ? (resolved.statuses[provider] ??
        (envVar && typeof env[envVar] === 'string' && env[envVar]?.trim() ? 'present' : 'missing'))
      : undefined;
    const envKeyPresent = envVarStatus === 'present';
    const storedKeys: SearchKeyProfileView[] = isApi
      ? options.config.keys
          .filter((item) => item.provider === provider)
          .map((item) => {
            const cooldownActive = item.cooldownUntil && Date.parse(item.cooldownUntil) > nowMs;
            const effectiveHealth: SearchKeyHealthState = !item.enabled
              ? 'disabled'
              : options.availableIds && !options.availableIds.has(item.id)
                ? 'unavailable'
                : item.health === 'auth_failed'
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

    const hasEnabledSavedKey =
      isApi && storedKeys.some((item) => item.enabled && item.health !== 'unavailable');
    const unavailable = storedKeys.some((item) => item.health === 'unavailable');
    const effectiveKeySource: SearchProviderConfigView['effectiveKeySource'] = !isApi
      ? 'keyless'
      : hasEnabledSavedKey && envKeyPresent
        ? 'both'
        : hasEnabledSavedKey
          ? 'saved_key'
          : envKeyPresent
            ? 'env_var'
            : unavailable || envVarStatus === 'unknown'
              ? 'unknown'
              : 'none';

    const currentCredentialHash = computeProviderCredentialHash(
      provider,
      options.config,
      envVar && envKeyPresent ? env[envVar] : undefined,
    );
    const verificationMatches =
      settings.verificationStatus &&
      settings.verificationStatus !== 'unverified' &&
      settings.verifiedCredentialHash === currentCredentialHash &&
      !unavailable;
    const verificationStatus: SearchProviderConfigView['verificationStatus'] = verificationMatches
      ? settings.verificationStatus
      : 'unverified';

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
      ...(envVar ? { envVar, hasEnvFallback: envKeyPresent, envVarStatus } : {}),
      effectiveKeySource,
      verificationStatus,
      ...(verificationMatches && settings.lastVerifiedAt
        ? { lastVerifiedAt: settings.lastVerifiedAt }
        : {}),
      ...(verificationMatches &&
      settings.verificationStatus === 'failed' &&
      settings.lastVerificationError
        ? { lastVerificationError: settings.lastVerificationError }
        : {}),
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
