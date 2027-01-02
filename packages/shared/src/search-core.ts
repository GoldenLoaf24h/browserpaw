import type { MediaDependencyTool } from './management';

export const SEARCH_CORE_KEYLESS_PROVIDERS = ['bing', 'duckduckgo', 'yahoo_jp', 'seznam'] as const;
export const SEARCH_CORE_MAX_QUERY_LENGTH = 512;
export const SEARCH_CORE_API_PROVIDERS = ['brave', 'exa', 'tavily', 'serper'] as const;
export const SEARCH_CORE_PROVIDERS = [
  ...SEARCH_CORE_KEYLESS_PROVIDERS,
  ...SEARCH_CORE_API_PROVIDERS,
] as const;
export const CUSTOM_SEARCH_PROVIDER_PREFIX = 'custom_' as const;
export const CUSTOM_SEARCH_PROVIDER_PATTERN = /^custom_[a-z0-9][a-z0-9_-]{1,39}$/;
export const CUSTOM_SEARCH_API_ICON_PRESETS = [
  'globe',
  'search',
  'sparkles',
  'database',
  'compass',
  'bolt',
  'terminal',
  'layers',
] as const;

export type SearchCoreKeylessProvider = (typeof SEARCH_CORE_KEYLESS_PROVIDERS)[number];
export type SearchCoreApiProvider = (typeof SEARCH_CORE_API_PROVIDERS)[number];
export type SearchCoreProviderName = (typeof SEARCH_CORE_PROVIDERS)[number];
export type CustomSearchProviderId = `${typeof CUSTOM_SEARCH_PROVIDER_PREFIX}${string}`;
export type SearchCoreApiProviderId = SearchCoreApiProvider | CustomSearchProviderId;
export type SearchCoreProviderId = SearchCoreProviderName | CustomSearchProviderId;
export type SearchCoreProviderSelection = 'auto' | SearchCoreProviderId;
export type CustomSearchApiTemplateId = 'blank' | SearchCoreApiProvider;
export type CustomSearchApiAuthMode = 'none' | 'bearer' | 'header' | 'query' | 'body';
export type CustomSearchApiIconPreset = (typeof CUSTOM_SEARCH_API_ICON_PRESETS)[number];
export type CustomSearchApiIcon =
  | { kind: 'preset'; value: CustomSearchApiIconPreset }
  | { kind: 'emoji'; value: string }
  | { kind: 'image_url'; value: string };

export interface CustomSearchApiFieldMapping {
  resultsPath: string;
  titlePath: string;
  urlPath: string;
  snippetPath?: string;
  publishedAtPath?: string;
}

export interface CustomSearchApiDefinition {
  id: CustomSearchProviderId;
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
  createdAt: string;
  updatedAt: string;
}

export interface CustomSearchApiTemplate {
  id: CustomSearchApiTemplateId;
  label: string;
  description: string;
  icon: CustomSearchApiIcon;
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

export const CUSTOM_SEARCH_API_TEMPLATES: readonly CustomSearchApiTemplate[] = [
  {
    id: 'blank',
    label: 'Custom HTTP JSON',
    description: 'Start from a clean GET/POST JSON endpoint with custom field mapping.',
    icon: { kind: 'preset', value: 'globe' },
    endpointUrl: '',
    method: 'GET',
    authMode: 'bearer',
    queryParamName: 'q',
    limitParamName: 'limit',
    mapping: {
      resultsPath: 'results',
      titlePath: 'title',
      urlPath: 'url',
      snippetPath: 'snippet',
      publishedAtPath: 'publishedAt',
    },
  },
  {
    id: 'brave',
    label: 'Brave-compatible GET',
    description: 'GET search endpoint using X-Subscription-Token and web.results mapping.',
    icon: { kind: 'preset', value: 'compass' },
    endpointUrl: 'https://api.search.brave.com/res/v1/web/search',
    method: 'GET',
    authMode: 'header',
    authHeaderName: 'X-Subscription-Token',
    queryParamName: 'q',
    limitParamName: 'count',
    pageParamName: 'offset',
    mapping: {
      resultsPath: 'web.results',
      titlePath: 'title',
      urlPath: 'url',
      snippetPath: 'description',
      publishedAtPath: 'age',
    },
  },
  {
    id: 'exa',
    label: 'Exa-compatible POST',
    description: 'POST JSON endpoint using x-api-key and results[] mapping.',
    icon: { kind: 'preset', value: 'sparkles' },
    endpointUrl: 'https://api.exa.ai/search',
    method: 'POST',
    authMode: 'header',
    authHeaderName: 'x-api-key',
    bodyTemplate: JSON.stringify(
      {
        query: '{{query}}',
        numResults: '{{limit}}',
        contents: { text: { maxCharacters: 400 } },
      },
      null,
      2,
    ),
    mapping: {
      resultsPath: 'results',
      titlePath: 'title',
      urlPath: 'url',
      snippetPath: 'text',
      publishedAtPath: 'publishedDate',
    },
  },
  {
    id: 'tavily',
    label: 'Tavily-compatible POST',
    description: 'POST JSON endpoint using Bearer auth and results[] content mapping.',
    icon: { kind: 'preset', value: 'search' },
    endpointUrl: 'https://api.tavily.com/search',
    method: 'POST',
    authMode: 'bearer',
    bodyTemplate: JSON.stringify(
      {
        query: '{{query}}',
        max_results: '{{limit}}',
        search_depth: 'basic',
      },
      null,
      2,
    ),
    mapping: {
      resultsPath: 'results',
      titlePath: 'title',
      urlPath: 'url',
      snippetPath: 'content',
      publishedAtPath: 'published_date',
    },
  },
  {
    id: 'serper',
    label: 'Serper-compatible POST',
    description: 'POST JSON endpoint using X-API-KEY and organic[] link mapping.',
    icon: { kind: 'preset', value: 'bolt' },
    endpointUrl: 'https://google.serper.dev/search',
    method: 'POST',
    authMode: 'header',
    authHeaderName: 'X-API-KEY',
    bodyTemplate: JSON.stringify(
      {
        q: '{{query}}',
        num: '{{limit}}',
        page: '{{page}}',
      },
      null,
      2,
    ),
    mapping: {
      resultsPath: 'organic',
      titlePath: 'title',
      urlPath: 'link',
      snippetPath: 'snippet',
      publishedAtPath: 'date',
    },
  },
] as const;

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
  | 'UNVERIFIED_API'
  | 'DISABLED_API'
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
  provider: SearchCoreApiProviderId;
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
  provider: SearchCoreProviderId;
  kind: 'keyless' | 'api';
  displayName?: string;
  isCustom?: boolean;
  customApi?: CustomSearchApiDefinition;
  requiresKey?: boolean;
  canEnable?: boolean;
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
  listenHost: string;
  remoteTransportEnabled: boolean;
  remoteTransportInterface: 'reserved_v1' | 'tailscale_v1';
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
  cursor?: string;
  fetchCount?: number;
  fetchChars?: number;
  format?: SearchCoreFetchFormat;
  sourcePolicy?: SearchCoreSourcePolicy;
  provider?: SearchCoreProviderSelection;
  providers?: SearchCoreProviderId[];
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
  skippedSources?: Array<{
    provider: SearchCoreProviderId;
    code: 'MISSING_API_KEY' | 'UNVERIFIED_API' | 'DISABLED_API';
  }>;
  pluginCapabilityUsed?: SearchCorePluginCapabilityRef;
  attemptedSources: SearchCoreSourceAttempt[];
  attemptedProviders: SearchCoreSourceAttempt[];
  results: SearchCoreResultItem[];
  citations: SearchCoreCitation[];
  requestedCount?: number;
  returnedCount?: number;
  hasMore?: boolean;
  nextCursor?: string;
  stopReason?: 'limit_reached' | 'exhausted' | 'timeout' | 'aborted' | 'partial_sources';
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

export function isCustomSearchProviderId(value: unknown): value is CustomSearchProviderId {
  return typeof value === 'string' && CUSTOM_SEARCH_PROVIDER_PATTERN.test(value);
}

export function isSearchCoreApiProviderId(value: unknown): value is SearchCoreApiProviderId {
  return isSearchCoreApiProvider(value) || isCustomSearchProviderId(value);
}

export function isSearchCoreProviderId(value: unknown): value is SearchCoreProviderId {
  return isSearchCoreProviderName(value) || isCustomSearchProviderId(value);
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
