import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  CUSTOM_SEARCH_API_ICON_PRESETS,
  CUSTOM_SEARCH_PROVIDER_PREFIX,
  SEARCH_CORE_API_PROVIDERS,
  SEARCH_CORE_KEYLESS_PROVIDERS,
  SEARCH_CORE_PROVIDERS,
  isCustomSearchProviderId,
  isSearchCoreApiProvider,
  isSearchCoreApiProviderId,
  isSearchCoreProviderId,
  isSearchCoreProviderName,
  type CustomSearchApiAuthMode,
  type CustomSearchApiDefinition,
  type CustomSearchApiFieldMapping,
  type CustomSearchApiIcon,
  type CustomSearchApiIconPreset,
  type CustomSearchApiTemplateId,
  type CustomSearchProviderId,
  type LocalManagementBoundaryView,
  type SearchCoreApiProvider,
  type SearchCoreApiProviderId,
  type SearchCoreConfigView,
  type SearchCoreErrorCode,
  type SearchCoreProviderId,
  type SearchCoreProviderName,
  type SearchKeyHealthState,
  type SearchKeyProfileView,
  type SearchProviderConfigView,
} from 'chrome-mcp-shared';
import { atomicWrite, ensureDirectory, readJson } from '../cli-files';
import { assertStaticSafeUrl } from '../webfetch/fetch';

const FORBIDDEN_TEMPLATE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface CustomApiTemplateVars {
  query: string;
  limit: number;
  page: number;
  offset: number;
  site: string;
  lang: string;
  time: string;
  apiKey: string;
}

export function interpolateTemplateString(template: string, vars: CustomApiTemplateVars): string {
  return template.replace(
    /\{\{\s*(query|limit|page|offset|site|lang|time|apiKey)\s*\}\}/g,
    (_full, key: keyof CustomApiTemplateVars) => String(vars[key] ?? ''),
  );
}

function substituteTemplateNode(node: unknown, vars: CustomApiTemplateVars): unknown {
  if (typeof node === 'string') {
    const exact = /^\{\{\s*(query|limit|page|offset|site|lang|time|apiKey)\s*\}\}$/.exec(
      node.trim(),
    );
    if (exact) return vars[exact[1] as keyof CustomApiTemplateVars];
    return interpolateTemplateString(node, vars);
  }
  if (Array.isArray(node)) return node.map((item) => substituteTemplateNode(item, vars));
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_TEMPLATE_KEYS.has(key)) continue;
      out[key] = substituteTemplateNode(value, vars);
    }
    return out;
  }
  return node;
}

export function renderCustomApiBodyTemplate(
  template: string | undefined,
  vars: CustomApiTemplateVars,
): Record<string, unknown> {
  const trimmed = template?.trim();
  if (!trimmed) return { query: vars.query, limit: vars.limit };
  const preNormalized = trimmed.replace(
    /(:\s*)\{\{\s*(limit|page|offset)\s*\}\}/g,
    (_full, prefix: string, key: 'limit' | 'page' | 'offset') => `${prefix}${vars[key]}`,
  );
  const parsed = JSON.parse(preNormalized);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Custom API body template must be a JSON object.');
  }
  return substituteTemplateNode(parsed, vars) as Record<string, unknown>;
}

export const SEARCH_CORE_CONFIG_FILE = 'search-core.json';
export const DEFAULT_MAX_CONCURRENT_SOURCES = 4;
export const DEFAULT_SEARCH_TIMEOUT_MS = 12_000;
export const DEFAULT_SEARCH_LIMIT = 30;
export const SEARCH_CORE_MAX_DEFAULT_LIMIT = 100;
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
  checkedCredentialHash?: string;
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
  provider: SearchCoreProviderId,
  config: StoredSearchCoreConfig,
  envValue?: string,
): string {
  if (!isSearchCoreApiProviderId(provider)) return 'keyless';
  const enabledKeyIds = config.keys
    .filter((item) => item.provider === provider && item.enabled)
    .map((item) => `${item.id}:${item.maskedHint}`)
    .sort();
  const envDigest = envValue?.trim()
    ? createHash('sha256').update(envValue.trim()).digest('hex').slice(0, 16)
    : 'no-env';
  if (isCustomSearchProviderId(provider)) {
    const customApi = config.customApis.find((item) => item.id === provider);
    return createHash('sha256')
      .update(
        JSON.stringify({
          provider,
          keys: enabledKeyIds,
          customApi: customApi
            ? {
                endpointUrl: customApi.endpointUrl,
                method: customApi.method,
                authMode: customApi.authMode,
                authHeaderName: customApi.authHeaderName ?? '',
                authQueryParam: customApi.authQueryParam ?? '',
                authBodyField: customApi.authBodyField ?? '',
                authPrefix: customApi.authPrefix ?? '',
                queryParamName: customApi.queryParamName ?? '',
                limitParamName: customApi.limitParamName ?? '',
                pageParamName: customApi.pageParamName ?? '',
                staticQueryParams: customApi.staticQueryParams ?? {},
                headers: customApi.headers ?? {},
                bodyTemplate: customApi.bodyTemplate ?? '',
                mapping: customApi.mapping,
              }
            : null,
        }),
      )
      .digest('hex')
      .slice(0, 24);
  }
  return createHash('sha256')
    .update(JSON.stringify({ provider, keys: enabledKeyIds, envDigest }))
    .digest('hex')
    .slice(0, 24);
}

export interface StoredKeyProfileMetadata {
  id: string;
  provider: SearchCoreApiProviderId;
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
  defaultLimitCustomized?: boolean;
  domainDiversityCap: number;
  providers: Record<string, StoredProviderSettings>;
  customApis: CustomSearchApiDefinition[];
  keys: StoredKeyProfileMetadata[];
}

export function resolveSearchCoreHome(homeDir?: string): string {
  if (homeDir) return resolve(homeDir);
  return resolve(process.env.BROWSERPAW_HOME || join(homedir(), '.browserpaw'));
}

export function searchCoreConfigPath(homeDir?: string): string {
  return join(resolveSearchCoreHome(homeDir), SEARCH_CORE_CONFIG_FILE);
}

export function defaultProviderSettings(provider: SearchCoreProviderId): StoredProviderSettings {
  const isApi = isSearchCoreApiProviderId(provider);
  return {
    enabled: !isApi,
    weight: isApi ? 1.15 : 1.0,
    timeoutMs: provider === 'seznam' || provider === 'yahoo_jp' ? 8_000 : DEFAULT_SEARCH_TIMEOUT_MS,
  };
}

export function createDefaultSearchCoreConfig(): StoredSearchCoreConfig {
  const providers: Record<string, StoredProviderSettings> = {};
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
    customApis: [],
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

const ALLOWED_AUTH_MODES = new Set<CustomSearchApiAuthMode>([
  'none',
  'bearer',
  'header',
  'query',
  'body',
]);
const ALLOWED_TEMPLATE_IDS = new Set<CustomSearchApiTemplateId>([
  'blank',
  'brave',
  'exa',
  'tavily',
  'serper',
]);
const ALLOWED_ICON_PRESETS = new Set<string>(CUSTOM_SEARCH_API_ICON_PRESETS);
const SAFE_IMAGE_DATA_URL_PATTERN = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]+$/;
const PARAM_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

function sanitizeStringRecord(
  value: unknown,
  keyPattern: RegExp,
  maxEntries = 16,
): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(value as Record<string, unknown>)) {
    if (count >= maxEntries) break;
    const key = rawKey.trim();
    if (!key || !keyPattern.test(key) || typeof rawVal !== 'string') continue;
    const cleaned = rawVal
      .replace(/[\r\n]/g, '')
      .trim()
      .slice(0, 512);
    if (!cleaned) continue;
    out[key] = cleaned;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

export function sanitizeCustomApiIcon(value: unknown): CustomSearchApiIcon | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  if (
    rec.kind === 'preset' &&
    typeof rec.value === 'string' &&
    ALLOWED_ICON_PRESETS.has(rec.value)
  ) {
    return { kind: 'preset', value: rec.value as CustomSearchApiIconPreset };
  }
  if (rec.kind === 'emoji' && typeof rec.value === 'string') {
    const emoji = rec.value.trim().slice(0, 8);
    if (emoji) return { kind: 'emoji', value: emoji };
  }
  if (rec.kind === 'image_url' && typeof rec.value === 'string') {
    const rawUrl = rec.value.trim();
    if (rawUrl.length > 65_536) return undefined;
    if (SAFE_IMAGE_DATA_URL_PATTERN.test(rawUrl)) {
      return { kind: 'image_url', value: rawUrl };
    }
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'https:') {
        assertStaticSafeUrl(parsed, false);
        return { kind: 'image_url', value: parsed.toString() };
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function sanitizeMapping(value: unknown): CustomSearchApiFieldMapping | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  const resultsPath =
    typeof rec.resultsPath === 'string' ? rec.resultsPath.trim().slice(0, 128) : '';
  const titlePath = typeof rec.titlePath === 'string' ? rec.titlePath.trim().slice(0, 128) : '';
  const urlPath = typeof rec.urlPath === 'string' ? rec.urlPath.trim().slice(0, 128) : '';
  if (!titlePath || !urlPath) return undefined;
  const snippetPath =
    typeof rec.snippetPath === 'string' && rec.snippetPath.trim()
      ? rec.snippetPath.trim().slice(0, 128)
      : undefined;
  const publishedAtPath =
    typeof rec.publishedAtPath === 'string' && rec.publishedAtPath.trim()
      ? rec.publishedAtPath.trim().slice(0, 128)
      : undefined;
  return {
    resultsPath,
    titlePath,
    urlPath,
    ...(snippetPath ? { snippetPath } : {}),
    ...(publishedAtPath ? { publishedAtPath } : {}),
  };
}

function sanitizeCustomApiRecord(raw: unknown): CustomSearchApiDefinition | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const item = raw as Record<string, unknown>;
  if (!isCustomSearchProviderId(item.id)) return undefined;
  const name = typeof item.name === 'string' ? item.name.trim().slice(0, 64) : '';
  const endpointRaw = typeof item.endpointUrl === 'string' ? item.endpointUrl.trim() : '';
  if (!name || !endpointRaw) return undefined;
  let endpointUrl: string;
  try {
    const parsed = new URL(endpointRaw);
    assertStaticSafeUrl(parsed, false);
    endpointUrl = parsed.toString();
  } catch {
    return undefined;
  }
  const method = item.method === 'POST' ? 'POST' : 'GET';
  const authMode: CustomSearchApiAuthMode =
    typeof item.authMode === 'string' &&
    ALLOWED_AUTH_MODES.has(item.authMode as CustomSearchApiAuthMode)
      ? (item.authMode as CustomSearchApiAuthMode)
      : 'none';
  const mapping = sanitizeMapping(item.mapping);
  if (!mapping) return undefined;
  const templateId =
    typeof item.templateId === 'string' &&
    ALLOWED_TEMPLATE_IDS.has(item.templateId as CustomSearchApiTemplateId)
      ? (item.templateId as CustomSearchApiTemplateId)
      : undefined;
  const icon = sanitizeCustomApiIcon(item.icon);
  const authHeaderName =
    typeof item.authHeaderName === 'string' && HEADER_NAME_PATTERN.test(item.authHeaderName.trim())
      ? item.authHeaderName.trim().slice(0, 64)
      : undefined;
  const authQueryParam =
    typeof item.authQueryParam === 'string' && PARAM_NAME_PATTERN.test(item.authQueryParam.trim())
      ? item.authQueryParam.trim()
      : undefined;
  const authBodyField =
    typeof item.authBodyField === 'string' && PARAM_NAME_PATTERN.test(item.authBodyField.trim())
      ? item.authBodyField.trim()
      : undefined;
  const authPrefix =
    typeof item.authPrefix === 'string'
      ? item.authPrefix.replace(/[\r\n]/g, '').slice(0, 32)
      : undefined;
  const queryParamName =
    typeof item.queryParamName === 'string' && PARAM_NAME_PATTERN.test(item.queryParamName.trim())
      ? item.queryParamName.trim()
      : undefined;
  const limitParamName =
    typeof item.limitParamName === 'string' && PARAM_NAME_PATTERN.test(item.limitParamName.trim())
      ? item.limitParamName.trim()
      : undefined;
  const pageParamName =
    typeof item.pageParamName === 'string' && PARAM_NAME_PATTERN.test(item.pageParamName.trim())
      ? item.pageParamName.trim()
      : undefined;
  const staticQueryParams = sanitizeStringRecord(item.staticQueryParams, PARAM_NAME_PATTERN);
  const headers = sanitizeStringRecord(item.headers, HEADER_NAME_PATTERN);
  const bodyTemplate =
    typeof item.bodyTemplate === 'string' && item.bodyTemplate.trim()
      ? item.bodyTemplate.trim().slice(0, 4096)
      : undefined;
  const nowIso = new Date(0).toISOString();
  return {
    id: item.id,
    name,
    ...(templateId ? { templateId } : {}),
    ...(icon ? { icon } : {}),
    endpointUrl,
    method,
    authMode,
    ...(authHeaderName ? { authHeaderName } : {}),
    ...(authQueryParam ? { authQueryParam } : {}),
    ...(authBodyField ? { authBodyField } : {}),
    ...(authPrefix !== undefined ? { authPrefix } : {}),
    ...(queryParamName ? { queryParamName } : {}),
    ...(limitParamName ? { limitParamName } : {}),
    ...(pageParamName ? { pageParamName } : {}),
    ...(staticQueryParams ? { staticQueryParams } : {}),
    ...(headers ? { headers } : {}),
    ...(bodyTemplate ? { bodyTemplate } : {}),
    mapping,
    createdAt: typeof item.createdAt === 'string' && item.createdAt ? item.createdAt : nowIso,
    updatedAt: typeof item.updatedAt === 'string' && item.updatedAt ? item.updatedAt : nowIso,
  };
}

function sanitizeCustomApis(value: unknown): CustomSearchApiDefinition[] {
  if (!Array.isArray(value)) return [];
  const out: CustomSearchApiDefinition[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const cleaned = sanitizeCustomApiRecord(raw);
    if (!cleaned || seen.has(cleaned.id)) continue;
    seen.add(cleaned.id);
    out.push(cleaned);
    if (out.length >= 24) break;
  }
  return out;
}

function sanitizeKeyMetadata(
  value: unknown,
  customApiIds: ReadonlySet<string>,
): StoredKeyProfileMetadata[] {
  if (!Array.isArray(value)) return [];
  const out: StoredKeyProfileMetadata[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== 'string' || !item.id.trim() || seen.has(item.id)) continue;
    const isKnownApi =
      isSearchCoreApiProvider(item.provider) ||
      (isCustomSearchProviderId(item.provider) && customApiIds.has(item.provider));
    if (!isKnownApi) continue;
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
      provider: item.provider as SearchCoreApiProviderId,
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

  const customApis = sanitizeCustomApis(parsed.customApis);
  const customApiIds = new Set<string>(customApis.map((item) => item.id));
  const allProviderIds: SearchCoreProviderId[] = [
    ...SEARCH_CORE_PROVIDERS,
    ...customApis.map((item) => item.id),
  ];
  const providers = { ...defaults.providers };
  let needsMigration = false;
  for (const custom of customApis) {
    providers[custom.id] = defaultProviderSettings(custom.id);
  }
  if (parsed.providers && typeof parsed.providers === 'object') {
    for (const provider of allProviderIds) {
      const rawProvider = (parsed.providers as Record<string, unknown>)[provider];
      if (!rawProvider || typeof rawProvider !== 'object') continue;
      const rec = rawProvider as Record<string, unknown>;
      const fallback = providers[provider] ?? defaultProviderSettings(provider);
      const isApi = isSearchCoreApiProviderId(provider);
      const verificationStatus =
        rec.verificationStatus === 'verified' ||
        rec.verificationStatus === 'failed' ||
        rec.verificationStatus === 'unverified'
          ? rec.verificationStatus
          : undefined;
      const verifiedCredentialHash =
        typeof rec.verifiedCredentialHash === 'string' && rec.verifiedCredentialHash.trim()
          ? rec.verifiedCredentialHash.trim().slice(0, 64)
          : undefined;
      const checkedCredentialHash =
        typeof rec.checkedCredentialHash === 'string' && rec.checkedCredentialHash.trim()
          ? rec.checkedCredentialHash.trim().slice(0, 64)
          : undefined;
      // API providers cannot remain enabled without a verified credential hash.
      const enabled = isApi
        ? rec.enabled === true &&
          verificationStatus === 'verified' &&
          Boolean(verifiedCredentialHash)
        : rec.enabled !== false;
      if (isApi && rec.enabled === true && !enabled) needsMigration = true;
      providers[provider] = {
        enabled,
        weight: clampNumber(rec.weight, 0.1, 3.0, fallback.weight),
        timeoutMs: Math.round(clampNumber(rec.timeoutMs, 1_000, 60_000, fallback.timeoutMs)),
        ...(verificationStatus ? { verificationStatus } : {}),
        ...(typeof rec.lastVerifiedAt === 'string' && rec.lastVerifiedAt.trim()
          ? { lastVerifiedAt: rec.lastVerifiedAt.trim().slice(0, 64) }
          : {}),
        ...(typeof rec.lastVerificationError === 'string' && rec.lastVerificationError.trim()
          ? { lastVerificationError: rec.lastVerificationError.trim().slice(0, 240) }
          : {}),
        ...(verifiedCredentialHash ? { verifiedCredentialHash } : {}),
        ...(checkedCredentialHash ? { checkedCredentialHash } : {}),
      };
    }
  }

  const defaultLimitCustomized = parsed.defaultLimitCustomized === true;
  const legacyDefaultLimit = parsed.defaultLimit === 8 && !defaultLimitCustomized;
  if (legacyDefaultLimit) needsMigration = true;
  const rawDefaultLimit = legacyDefaultLimit ? DEFAULT_SEARCH_LIMIT : parsed.defaultLimit;

  const result: StoredSearchCoreConfig = {
    version: 1,
    autoAddResearchPlugins: parsed.autoAddResearchPlugins === true,
    researchPluginIds: sanitizePluginIds(parsed.researchPluginIds),
    maxConcurrentSources: Math.round(
      clampNumber(parsed.maxConcurrentSources, 1, 6, defaults.maxConcurrentSources),
    ),
    defaultTimeoutMs: Math.round(
      clampNumber(parsed.defaultTimeoutMs, 1_000, 60_000, defaults.defaultTimeoutMs),
    ),
    defaultLimit: Math.round(
      clampNumber(rawDefaultLimit, 1, SEARCH_CORE_MAX_DEFAULT_LIMIT, defaults.defaultLimit),
    ),
    ...(defaultLimitCustomized ? { defaultLimitCustomized: true } : {}),
    domainDiversityCap: Math.round(
      clampNumber(parsed.domainDiversityCap, 1, 10, defaults.domainDiversityCap),
    ),
    providers,
    customApis,
    keys: sanitizeKeyMetadata(parsed.keys, customApiIds),
  };
  if (needsMigration) {
    try {
      saveSearchCoreConfig(result, homeDir);
    } catch {
      // Keep in-memory migration usable when the config directory is read-only.
    }
  }
  return result;
}

export function saveSearchCoreConfig(config: StoredSearchCoreConfig, homeDir?: string): void {
  const filePath = searchCoreConfigPath(homeDir);
  ensureDirectory(dirname(filePath));
  const customApis = sanitizeCustomApis(config.customApis);
  const customApiIds = new Set<string>(customApis.map((item) => item.id));
  const cleanProviders: Record<string, StoredProviderSettings> = {};
  for (const provider of [...SEARCH_CORE_PROVIDERS, ...customApis.map((item) => item.id)]) {
    const raw = config.providers[provider];
    if (raw) {
      const isApi = isSearchCoreApiProviderId(provider);
      cleanProviders[provider] = isApi
        ? {
            ...raw,
            enabled:
              raw.enabled === true &&
              raw.verificationStatus === 'verified' &&
              Boolean(raw.verifiedCredentialHash),
          }
        : raw;
    }
  }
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
    defaultLimit: Math.round(
      clampNumber(config.defaultLimit, 1, SEARCH_CORE_MAX_DEFAULT_LIMIT, DEFAULT_SEARCH_LIMIT),
    ),
    ...(config.defaultLimitCustomized ? { defaultLimitCustomized: true } : {}),
    domainDiversityCap: Math.round(
      clampNumber(config.domainDiversityCap, 1, 10, DEFAULT_DOMAIN_DIVERSITY_CAP),
    ),
    providers: cleanProviders,
    customApis,
    keys: sanitizeKeyMetadata(config.keys, customApiIds),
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
      ? {
          defaultLimit: Math.round(
            clampNumber(patch.defaultLimit, 1, SEARCH_CORE_MAX_DEFAULT_LIMIT, current.defaultLimit),
          ),
          defaultLimitCustomized: true,
        }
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
  provider: SearchCoreProviderId,
  patch: Partial<StoredProviderSettings>,
  homeDir?: string,
): StoredSearchCoreConfig {
  const current = loadSearchCoreConfig(homeDir);
  const isRegisteredCustom =
    isCustomSearchProviderId(provider) && current.customApis.some((item) => item.id === provider);
  if (!isSearchCoreProviderName(provider) && !isRegisteredCustom) {
    throw new Error(`Unsupported search provider: ${String(provider)}`);
  }
  const existing = current.providers[provider] ?? defaultProviderSettings(provider);
  if (
    patch.enabled &&
    isSearchCoreApiProviderId(provider) &&
    (existing.verificationStatus !== 'verified' || !existing.verifiedCredentialHash)
  ) {
    throw new Error('Verify the API provider before enabling it.');
  }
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
  provider: SearchCoreProviderId;
  status: 'unverified' | 'verified' | 'failed';
  error?: string;
  credentialHash?: string;
  homeDir?: string;
  nowMs?: number;
}): StoredSearchCoreConfig {
  const current = loadSearchCoreConfig(options.homeDir);
  const isRegisteredCustom =
    isCustomSearchProviderId(options.provider) &&
    current.customApis.some((item) => item.id === options.provider);
  if (!isSearchCoreProviderName(options.provider) && !isRegisteredCustom) {
    throw new Error(`Unsupported search provider: ${String(options.provider)}`);
  }
  const existing = current.providers[options.provider] ?? defaultProviderSettings(options.provider);
  const isApi = isSearchCoreApiProviderId(options.provider);
  const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
  current.providers[options.provider] = {
    enabled: options.status === 'verified' ? existing.enabled : isApi ? false : existing.enabled,
    weight: existing.weight,
    timeoutMs: existing.timeoutMs,
    verificationStatus: options.status,
    lastVerifiedAt: nowIso,
    ...(options.status === 'failed' && options.error?.trim()
      ? { lastVerificationError: options.error.trim().slice(0, 240) }
      : {}),
    ...(options.status === 'verified' && options.credentialHash
      ? { verifiedCredentialHash: options.credentialHash }
      : {}),
    ...(options.status !== 'unverified' && options.credentialHash
      ? { checkedCredentialHash: options.credentialHash }
      : {}),
  };
  saveSearchCoreConfig(current, options.homeDir);
  return current;
}

export function invalidateProviderVerification(
  provider: SearchCoreProviderId,
  homeDir?: string,
): StoredSearchCoreConfig {
  const current = loadSearchCoreConfig(homeDir);
  const existing = current.providers[provider];
  if (!existing) return current;
  const isApi = isSearchCoreApiProviderId(provider);
  current.providers[provider] = {
    enabled: isApi ? false : existing.enabled,
    weight: existing.weight,
    timeoutMs: existing.timeoutMs,
    verificationStatus: 'unverified',
  };
  saveSearchCoreConfig(current, homeDir);
  return current;
}

export function isProviderVerified(options: {
  provider: SearchCoreProviderId;
  config: StoredSearchCoreConfig;
  env: NodeJS.ProcessEnv;
  availableIds?: ReadonlySet<string>;
}): boolean {
  const { provider, config, env } = options;
  if (!isSearchCoreApiProviderId(provider)) return true;
  const settings = config.providers[provider];
  if (!settings || settings.verificationStatus !== 'verified' || !settings.verifiedCredentialHash) {
    return false;
  }
  const storedKeys = config.keys.filter((item) => item.provider === provider && item.enabled);
  const unavailable =
    options.availableIds !== undefined &&
    storedKeys.some((item) => !options.availableIds!.has(item.id));
  if (unavailable) return false;
  if (isCustomSearchProviderId(provider)) {
    const def = config.customApis.find((item) => item.id === provider);
    if (!def) return false;
    if (def.authMode !== 'none' && storedKeys.length === 0) return false;
    return settings.verifiedCredentialHash === computeProviderCredentialHash(provider, config);
  }
  const envVar = PROVIDER_ENV_VARS[provider];
  const envVal = typeof env[envVar] === 'string' ? env[envVar]!.trim() : '';
  if (storedKeys.length === 0 && !envVal) return false;
  return (
    settings.verifiedCredentialHash ===
    computeProviderCredentialHash(provider, config, envVal || undefined)
  );
}

export interface UpsertCustomSearchApiInput {
  id?: string;
  name: string;
  templateId?: CustomSearchApiTemplateId;
  icon?: CustomSearchApiIcon;
  endpointUrl: string;
  method: 'GET' | 'POST';
  authMode: CustomSearchApiAuthMode;
  authHeaderName?: string;
  authQueryParam?: string;
  authBodyField?: string;
  authPrefix?: string;
  queryParamName?: string;
  limitParamName?: string;
  pageParamName?: string;
  staticQueryParams?: Record<string, string>;
  headers?: Record<string, string>;
  bodyTemplate?: string;
  mapping: CustomSearchApiFieldMapping;
}

function generateCustomApiId(
  name: string,
  existingIds: ReadonlySet<string>,
): CustomSearchProviderId {
  const baseSlug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const candidateBase = `${CUSTOM_SEARCH_PROVIDER_PREFIX}${baseSlug || 'api'}`;
  if (isCustomSearchProviderId(candidateBase) && !existingIds.has(candidateBase)) {
    return candidateBase;
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const suffix = randomBytes(3).toString('hex');
    const id = `${CUSTOM_SEARCH_PROVIDER_PREFIX}${(baseSlug || 'api').slice(0, 24)}-${suffix}`;
    if (isCustomSearchProviderId(id) && !existingIds.has(id)) return id;
  }
  return `${CUSTOM_SEARCH_PROVIDER_PREFIX}${randomBytes(6).toString('hex')}` as CustomSearchProviderId;
}

export function upsertCustomSearchApi(
  input: UpsertCustomSearchApiInput,
  homeDir?: string,
  nowMs?: number,
): { definition: CustomSearchApiDefinition; config: StoredSearchCoreConfig; invalidated: boolean } {
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 64) : '';
  if (!name) throw new Error('Custom API name is required.');
  const endpointRaw = typeof input.endpointUrl === 'string' ? input.endpointUrl.trim() : '';
  if (!endpointRaw) throw new Error('Custom API endpoint URL is required.');
  let endpointUrl: string;
  try {
    const parsed = new URL(endpointRaw);
    assertStaticSafeUrl(parsed, false);
    endpointUrl = parsed.toString();
  } catch (error) {
    throw new Error(
      `Custom API endpoint URL is invalid or blocked: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const method = input.method === 'POST' ? 'POST' : 'GET';
  if (!ALLOWED_AUTH_MODES.has(input.authMode)) {
    throw new Error('Unsupported authentication mode for custom API.');
  }
  const mapping = sanitizeMapping(input.mapping);
  if (!mapping) {
    throw new Error('Field mapping requires non-empty titlePath and urlPath.');
  }
  if (method === 'POST' && input.bodyTemplate?.trim()) {
    try {
      renderCustomApiBodyTemplate(input.bodyTemplate, {
        query: 'test',
        limit: 5,
        page: 1,
        offset: 0,
        site: '',
        lang: '',
        time: '',
        apiKey: 'sample',
      });
    } catch (error) {
      throw new Error(
        `Invalid POST body template JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const current = loadSearchCoreConfig(homeDir);
  const existingIds = new Set<string>(current.customApis.map((item) => item.id));
  const existingIndex = input.id
    ? current.customApis.findIndex((item) => item.id === input.id)
    : -1;
  if (input.id && existingIndex === -1 && !isCustomSearchProviderId(input.id)) {
    throw new Error('Invalid custom API provider identifier.');
  }
  if (existingIndex === -1 && current.customApis.length >= 24) {
    throw new Error('Maximum of 24 custom search APIs reached.');
  }
  const existing = existingIndex >= 0 ? current.customApis[existingIndex] : undefined;
  const id = existing
    ? existing.id
    : input.id && isCustomSearchProviderId(input.id)
      ? input.id
      : generateCustomApiId(name, existingIds);
  const nowIso = new Date(nowMs ?? Date.now()).toISOString();
  const cleaned = sanitizeCustomApiRecord({
    ...input,
    id,
    name,
    endpointUrl,
    method,
    mapping,
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
  });
  if (!cleaned) {
    throw new Error('Custom API configuration failed validation.');
  }

  const beforeHash = existing ? computeProviderCredentialHash(id, current) : undefined;
  if (existingIndex >= 0) current.customApis[existingIndex] = cleaned;
  else current.customApis.push(cleaned);
  if (!current.providers[id]) {
    current.providers[id] = defaultProviderSettings(id);
  }
  const afterHash = computeProviderCredentialHash(id, current);
  const invalidated = !existing || beforeHash !== afterHash;
  if (invalidated) {
    current.providers[id] = {
      ...current.providers[id],
      enabled: false,
      verificationStatus: 'unverified',
      lastVerifiedAt: undefined,
      lastVerificationError: undefined,
      verifiedCredentialHash: undefined,
      checkedCredentialHash: undefined,
    };
  }
  saveSearchCoreConfig(current, homeDir);
  return { definition: cleaned, config: current, invalidated };
}

export function deleteCustomSearchApi(
  id: CustomSearchProviderId,
  homeDir?: string,
): { deleted: boolean; config: StoredSearchCoreConfig } {
  const current = loadSearchCoreConfig(homeDir);
  const nextCustomApis = current.customApis.filter((item) => item.id !== id);
  if (nextCustomApis.length === current.customApis.length) {
    return { deleted: false, config: current };
  }
  current.customApis = nextCustomApis;
  delete current.providers[id];
  current.keys = current.keys.filter((item) => item.provider !== id);
  saveSearchCoreConfig(current, homeDir);
  return { deleted: true, config: current };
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
  const sanitizedProviders: Record<
    string,
    { enabled: boolean; weight: number; timeoutMs: number }
  > = {};
  for (const provider of [...SEARCH_CORE_PROVIDERS, ...current.customApis.map((item) => item.id)]) {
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
    customApis: current.customApis,
  };
}

export function buildSearchCoreConfigView(options: {
  config: StoredSearchCoreConfig;
  env?: NodeJS.ProcessEnv;
  envStatuses?: Partial<Record<SearchCoreApiProvider, 'present' | 'missing' | 'unknown'>>;
  envLookup?: LiveEnvLookupFn;
  freshEnv?: boolean;
  nowMs?: number;
  getCircuitStatus?: (provider: SearchCoreProviderId) => { open: boolean; openUntil?: number };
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
  const customById = new Map<string, CustomSearchApiDefinition>(
    options.config.customApis.map((item) => [item.id, item]),
  );
  const allProviderIds: SearchCoreProviderId[] = [
    ...SEARCH_CORE_PROVIDERS,
    ...options.config.customApis.map((item) => item.id),
  ];
  const providers: SearchProviderConfigView[] = allProviderIds.map((provider) => {
    const settings = options.config.providers[provider] ?? defaultProviderSettings(provider);
    const isCustom = isCustomSearchProviderId(provider);
    const customApi = isCustom ? customById.get(provider) : undefined;
    const isBuiltInApi = isSearchCoreApiProvider(provider);
    const isApi = isBuiltInApi || isCustom;
    const requiresKey = isBuiltInApi || (isCustom && customApi?.authMode !== 'none');
    const envVar = isBuiltInApi ? PROVIDER_ENV_VARS[provider] : undefined;
    const envVarStatus: 'present' | 'missing' | 'unknown' | undefined = isBuiltInApi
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
      : !requiresKey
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
    const verifiedMatches =
      settings.verificationStatus === 'verified' &&
      Boolean(settings.verifiedCredentialHash) &&
      settings.verifiedCredentialHash === currentCredentialHash &&
      !unavailable &&
      (!requiresKey || hasEnabledSavedKey || envKeyPresent);
    const failedMatches =
      settings.verificationStatus === 'failed' &&
      (settings.checkedCredentialHash ?? settings.verifiedCredentialHash) ===
        currentCredentialHash &&
      !unavailable;
    const verificationStatus: SearchProviderConfigView['verificationStatus'] = verifiedMatches
      ? 'verified'
      : failedMatches
        ? 'failed'
        : 'unverified';
    const canEnable = !isApi || verifiedMatches;
    const effectiveEnabled = isApi ? settings.enabled && canEnable : settings.enabled;

    if (isBuiltInApi && envKeyPresent && envVar) {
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
      ...(customApi ? { displayName: customApi.name, isCustom: true, customApi } : {}),
      ...(isApi ? { requiresKey } : {}),
      canEnable,
      enabled: effectiveEnabled,
      weight: settings.weight,
      timeoutMs: settings.timeoutMs,
      ...(envVar ? { envVar, hasEnvFallback: envKeyPresent, envVarStatus } : {}),
      effectiveKeySource,
      verificationStatus,
      ...((verifiedMatches || failedMatches) && settings.lastVerifiedAt
        ? { lastVerifiedAt: settings.lastVerifiedAt }
        : {}),
      ...(failedMatches && settings.lastVerificationError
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

export function isRegisteredSearchProvider(
  provider: unknown,
  config: StoredSearchCoreConfig,
): provider is SearchCoreProviderId {
  if (!isSearchCoreProviderId(provider)) return false;
  if (isSearchCoreProviderName(provider)) return true;
  return config.customApis.some((item) => item.id === provider);
}

export { SEARCH_CORE_API_PROVIDERS, SEARCH_CORE_KEYLESS_PROVIDERS };
