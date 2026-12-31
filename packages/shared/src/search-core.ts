import type { MediaDependencyTool } from './management';

export const SEARCH_CORE_KEYLESS_PROVIDERS = ['bing', 'duckduckgo', 'yahoo_jp', 'seznam'] as const;
export const SEARCH_CORE_MAX_QUERY_LENGTH = 512;
export const SEARCH_CORE_API_PROVIDERS = ['brave', 'exa', 'tavily', 'serper'] as const;
export const SEARCH_CORE_PROVIDERS = [
  ...SEARCH_CORE_KEYLESS_PROVIDERS,
  ...SEARCH_CORE_API_PROVIDERS,
] as const;

export type SearchCoreKeylessProvider = (typeof SEARCH_CORE_KEYLESS_PROVIDERS)[number];
export type SearchCoreApiProvider = (typeof SEARCH_CORE_API_PROVIDERS)[number];
export type SearchCoreProviderName = (typeof SEARCH_CORE_PROVIDERS)[number];
export type SearchCoreProviderSelection = 'auto' | SearchCoreProviderName;

export type SearchCoreIntent = 'auto' | 'research' | 'site' | 'url' | 'download';
export type SearchCoreTimeRange = 'day' | 'week' | 'month' | 'year';
export type SearchCoreFetchFormat = 'markdown' | 'text';
export type SearchCoreCoverage =
  | 'public_http'
  | 'visible_only'
  | 'authenticated_page'
  | 'partial_due_to_loading'
  | 'plugin_structured';
export type SearchCoreSelectedPath =
  'native_http' | 'search_core' | 'site_plugin' | 'browser_escalation';
export type SearchCoreSourcePolicy =
  'auto' | 'keyless_only' | 'api_only' | 'all_enabled' | 'plugin_only';
export type SearchCoreEscalationPolicy = 'auto' | 'never' | 'prefer_browser';
export type SearchCorePluginCandidatePolicy = 'auto' | 'enabled_only' | 'disabled';

export type SearchCoreErrorCode =
  | 'INVALID_QUERY'
  | 'INVALID_INPUT'
  | 'MISSING_API_KEY'
  | 'CREDENTIAL_UNAVAILABLE'
  | 'AUTH_FAILED'
  | 'ANTI_BOT'
  | 'RATE_LIMITED'
  | 'ENOUGH_RESULTS'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'HTTP_ERROR'
  | 'PARSE_ERROR'
  | 'NO_RESULTS'
  | 'CIRCUIT_OPEN'
  | 'KEY_COOLDOWN'
  | 'ABORTED'
  | 'PLUGIN_UNAVAILABLE'
  | 'PLUGIN_DOMAIN_MISMATCH'
  | 'REQUIRES_AUTH'
  | 'ALL_PROVIDERS_FAILED';

export type SearchKeyHealthState =
  'healthy' | 'cooldown' | 'auth_failed' | 'unavailable' | 'disabled';
export type SearchKeyStorageKind = 'os_credential_store' | 'env_fallback';

export interface SearchKeyProfileView {
  id: string;
  provider: SearchCoreApiProvider;
  label: string;
  enabled: boolean;
  storage: SearchKeyStorageKind;
  maskedHint?: string;
  health: SearchKeyHealthState;
  consecutiveFailures: number;
  cooldownUntil?: string;
  lastUsedAt?: string;
  lastErrorCode?: SearchCoreErrorCode;
  createdAt: string;
}

export interface SearchProviderConfigView {
  provider: SearchCoreProviderName;
  kind: 'keyless' | 'api';
  enabled: boolean;
  weight: number;
  timeoutMs: number;
  envVar?: string;
  hasEnvFallback?: boolean;
  envVarStatus?: 'present' | 'missing' | 'unknown';
  effectiveKeySource?: 'keyless' | 'saved_key' | 'env_var' | 'both' | 'none' | 'unknown';
  verificationStatus?: 'unverified' | 'verified' | 'failed';
  lastVerifiedAt?: string;
  lastVerificationError?: string;
  keys: SearchKeyProfileView[];
  circuitState: 'closed' | 'open';
  circuitOpenUntil?: string;
}

export interface LocalManagementBoundaryView {
  listenHost: '127.0.0.1';
  remoteTransportEnabled: false;
  remoteTransportInterface: 'reserved_v1';
}

export interface SearchCoreConfigView {
  version: 1;
  autoAddResearchPlugins: boolean;
  researchPluginIds: string[];
  maxConcurrentSources: number;
  defaultTimeoutMs: number;
  defaultLimit: number;
  domainDiversityCap: number;
  providers: SearchProviderConfigView[];
  localManagement: LocalManagementBoundaryView;
}

export interface SearchCoreRequest {
  query: string;
  intent?: SearchCoreIntent;
  site?: string;
  lang?: string;
  time?: SearchCoreTimeRange;
  limit?: number;
  fetchCount?: number;
  fetchChars?: number;
  format?: SearchCoreFetchFormat;
  sourcePolicy?: SearchCoreSourcePolicy;
  provider?: SearchCoreProviderSelection;
  providers?: SearchCoreProviderName[];
  timeoutMs?: number;
  browserEscalationPolicy?: SearchCoreEscalationPolicy;
  pluginCandidatePolicy?: SearchCorePluginCandidatePolicy;
  noCache?: boolean;
  noThrottle?: boolean;
  noMemory?: boolean;
}

export interface SearchCoreSourceIdentity {
  kind: 'keyless' | 'api' | 'site_plugin';
  id: string;
  label: string;
  rankInSource?: number;
  keyProfileId?: string;
}

export interface SearchCorePluginCapabilityRef {
  pluginId: string;
  capability: string;
  domain: string;
  coverage: SearchCoreCoverage;
}

export interface SearchCoreSourceAttempt {
  sourceKind: 'keyless' | 'api' | 'site_plugin';
  provider: string;
  ok: boolean;
  resultCount?: number;
  code?: SearchCoreErrorCode;
  httpStatus?: number;
  reason?: string;
  retryAfterMs?: number;
  retries?: number;
  note?: string;
  keyProfileId?: string;
  durationMs: number;
}

export interface SearchCoreCitation {
  index: number;
  title: string;
  url: string;
  canonicalUrl: string;
  domain: string;
  sources: string[];
  fetched: boolean;
  coverage?: SearchCoreCoverage;
}

export interface SearchCoreFallbackHint {
  url: string;
  code: string;
  reason: string;
  suggestedCommand: string;
}

export interface SearchCoreResultItem {
  rank: number;
  title: string;
  url: string;
  canonicalUrl: string;
  domain: string;
  snippet: string;
  publishedAt?: string;
  score: number;
  freshnessScore: number;
  relevanceScore: number;
  provider: string;
  sources: SearchCoreSourceIdentity[];
  coverage?: SearchCoreCoverage;
  extractionStatus: 'not_requested' | 'ok' | 'escalated' | 'blocked' | 'error';
  pluginCapability?: SearchCorePluginCapabilityRef;
  fetched?: Record<string, unknown>;
}

export interface SearchCoreResponse {
  ok: boolean;
  query: string;
  normalizedQuery: string;
  effectiveQuery: string;
  intent: SearchCoreIntent;
  selectedPath: SearchCoreSelectedPath;
  provider?: string;
  providersUsed: string[];
  skippedSources?: Array<{ provider: SearchCoreProviderName; code: 'MISSING_API_KEY' }>;
  pluginCapabilityUsed?: SearchCorePluginCapabilityRef;
  attemptedSources: SearchCoreSourceAttempt[];
  attemptedProviders: SearchCoreSourceAttempt[];
  results: SearchCoreResultItem[];
  citations: SearchCoreCitation[];
  fetchedCount: number;
  fallbackUrls: SearchCoreFallbackHint[];
  durationMs: number;
  partial: boolean;
  aborted: boolean;
  timedOut: boolean;
  cached: boolean;
  staleAgeMs?: number;
  dedupedCount: number;
  fetchFailures?: number;
  depthTier?: 'fast' | 'adaptive_deep';
  gaps?: string[];
  error?: string;
  code?: SearchCoreErrorCode;
  escalation?: {
    recommended: true;
    reason: string;
    code: string;
    suggestedCommand: string;
  };
}

export interface CapabilityPreflightHint {
  site: string;
  skippedReason?: 'research_not_enabled';
  capabilityId: string;
  installed: boolean;
  active: boolean;
  verified: boolean;
  loginRequired: boolean;
  profileConfigured?: boolean;
  mediaToolsRequired?: MediaDependencyTool[];
  missingMediaTools?: MediaDependencyTool[];
  recoveryCommand?: string;
  suggestedCommand?: string;
}

export const XIAOHONGSHU_LOGIN_STATES = [
  'ready_public',
  'ready_authenticated',
  'login_page_detected',
  'qr_login_available',
  'sms_login_available',
  'captcha_required',
  'loading_timeout',
  'blocked_or_unsupported',
] as const;

export type XiaohongshuLoginState = (typeof XIAOHONGSHU_LOGIN_STATES)[number];

export type XiaohongshuCapability =
  'search' | 'dots_search' | 'note_detail' | 'author_summary' | 'media_discovery';

export interface ChromeProfileEntry {
  id: string;
  directory: string;
  displayName: string;
  emailHint?: string;
  isDefault: boolean;
  exists: boolean;
}

export interface XiaohongshuHandoffAgentView {
  handoffId: string;
  site: 'xiaohongshu.com';
  profileDirectory: string;
  profileName: string;
  state: XiaohongshuLoginState;
  qrAvailable: boolean;
  userActionRequired: boolean;
  handoffUrl?: string;
  recoveryMessage: string;
  expiresAt?: string;
}

export interface XiaohongshuQrHandoffUserSurface extends XiaohongshuHandoffAgentView {
  qrImageDataUrl?: string;
  qrBounds?: { x: number; y: number; width: number; height: number };
}

export function isSearchCoreProviderName(value: unknown): value is SearchCoreProviderName {
  return typeof value === 'string' && (SEARCH_CORE_PROVIDERS as readonly string[]).includes(value);
}

export function isSearchCoreApiProvider(value: unknown): value is SearchCoreApiProvider {
  return (
    typeof value === 'string' && (SEARCH_CORE_API_PROVIDERS as readonly string[]).includes(value)
  );
}

export function isSearchCoreKeylessProvider(value: unknown): value is SearchCoreKeylessProvider {
  return (
    typeof value === 'string' &&
    (SEARCH_CORE_KEYLESS_PROVIDERS as readonly string[]).includes(value)
  );
}

export function maskSecretHint(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 4) return '••••';
  return `••••${trimmed.slice(-4)}`;
}

export function stripQrPayloadForAgent(
  surface: XiaohongshuQrHandoffUserSurface,
): XiaohongshuHandoffAgentView {
  return {
    handoffId: surface.handoffId,
    site: surface.site,
    profileDirectory: surface.profileDirectory,
    profileName: surface.profileName,
    state: surface.state,
    qrAvailable: surface.qrAvailable,
    userActionRequired: surface.userActionRequired,
    ...(surface.handoffUrl ? { handoffUrl: surface.handoffUrl } : {}),
    recoveryMessage: surface.recoveryMessage,
    ...(surface.expiresAt ? { expiresAt: surface.expiresAt } : {}),
  };
}
