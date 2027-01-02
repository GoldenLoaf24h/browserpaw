import type {
  CustomSearchApiDefinition,
  CustomSearchApiFieldMapping,
  CustomSearchApiIcon,
  CustomSearchProviderId,
  SearchCoreApiProvider,
  SearchCoreApiProviderId,
  SearchCoreCitation,
  SearchCoreConfigView,
  SearchCoreCoverage,
  SearchCoreErrorCode,
  SearchCoreEscalationPolicy,
  SearchCoreFallbackHint,
  SearchCoreFetchFormat,
  SearchCoreIntent,
  SearchCoreKeylessProvider,
  SearchCorePluginCapabilityRef,
  SearchCorePluginCandidatePolicy,
  SearchCoreProviderId,
  SearchCoreProviderName,
  SearchCoreProviderSelection,
  SearchCoreRequest,
  SearchCoreResponse,
  SearchCoreResultItem,
  SearchCoreSelectedPath,
  SearchCoreSourceAttempt,
  SearchCoreSourceIdentity,
  SearchCoreSourcePolicy,
  SearchCoreTimeRange,
  SearchKeyHealthState,
  SearchKeyProfileView,
  SearchProviderConfigView,
} from 'chrome-mcp-shared';
import type { FetchDeps } from '../webfetch/fetch';
import type { LiveEnvLookupFn } from './config';
import type {
  WebfetchDeps,
  WebfetchEscalation,
  WebfetchResult,
  WebfetchRunOptions,
  WebfetchTier,
} from '../webfetch';

export type {
  CustomSearchApiDefinition,
  CustomSearchApiFieldMapping,
  CustomSearchApiIcon,
  CustomSearchProviderId,
  SearchCoreApiProvider,
  SearchCoreApiProviderId,
  SearchCoreCitation,
  SearchCoreConfigView,
  SearchCoreCoverage,
  SearchCoreErrorCode,
  SearchCoreEscalationPolicy,
  SearchCoreFallbackHint,
  SearchCoreFetchFormat,
  SearchCoreIntent,
  SearchCoreKeylessProvider,
  SearchCorePluginCapabilityRef,
  SearchCorePluginCandidatePolicy,
  SearchCoreProviderId,
  SearchCoreProviderName,
  SearchCoreProviderSelection,
  SearchCoreRequest,
  SearchCoreResponse,
  SearchCoreResultItem,
  SearchCoreSelectedPath,
  SearchCoreSourceAttempt,
  SearchCoreSourceIdentity,
  SearchCoreSourcePolicy,
  SearchCoreTimeRange,
  SearchKeyHealthState,
  SearchKeyProfileView,
  SearchProviderConfigView,
};

export class SearchCoreProviderError extends Error {
  constructor(
    message: string,
    readonly code: SearchCoreErrorCode,
    readonly provider: SearchCoreProviderId,
    readonly retryAfterMs?: number,
    readonly keyProfileId?: string,
    readonly retryScope?: 'transport' | 'key' | 'service',
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = 'SearchCoreProviderError';
  }
}

export interface RawSourceHit {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
  provider: SearchCoreProviderId;
  rankInSource?: number;
  keyProfileId?: string;
}

export interface SearchFetchedPage {
  status: 'ok' | 'escalated' | 'blocked' | 'error';
  finalUrl?: string;
  httpStatus?: number;
  title?: string;
  format?: SearchCoreFetchFormat;
  tier?: WebfetchTier;
  content?: string;
  bytes?: number;
  truncated?: boolean;
  durationMs?: number;
  escalation?: WebfetchEscalation;
  code?: string;
  error?: string;
}

export interface ProviderSearchContext {
  effectiveQuery: string;
  site?: string;
  limit: number;
  page?: number;
  offset?: number;
  time?: SearchCoreTimeRange;
  lang?: string;
  timeoutMs: number;
  noThrottle: boolean;
  signal: AbortSignal;
  apiKey?: string;
  keyProfileId?: string;
  secretsToRedact: readonly string[];
  deps: FetchDeps;
  now: () => number;
}

export interface SearchProviderCapability {
  provider: SearchCoreProviderId;
  kind: 'keyless' | 'api';
  label: string;
  envVar?: string;
  requiresKey?: boolean;
  defaultWeight: number;
  defaultTimeoutMs: number;
  nativeTimeRanges: readonly SearchCoreTimeRange[];
  notes?: Partial<Record<SearchCoreTimeRange, string>>;
}

export interface SearchProviderAdapter {
  readonly capability: SearchProviderCapability;
  search(context: ProviderSearchContext): Promise<RawSourceHit[]>;
}

export interface OsCredentialVault {
  readonly backendName: string;
  setSecret(homeDir: string, refId: string, secret: string): void;
  getSecret(homeDir: string, refId: string): string | undefined;
  deleteSecret(homeDir: string, refId: string): void;
  listSecretIds(homeDir: string): string[];
}

export interface SearchCoreDeps extends FetchDeps {
  runWebfetch?: (
    options: WebfetchRunOptions,
    signal: AbortSignal,
    deps?: WebfetchDeps,
  ) => Promise<WebfetchResult>;
  env?: NodeJS.ProcessEnv;
  envLookup?: LiveEnvLookupFn;
  now?: () => number;
  homeDir?: string;
  siteMemory?: false;
  disableCache?: boolean;
  enableRuntimeCache?: boolean;
  disableCircuitBreaker?: boolean;
  enableCircuitBreaker?: boolean;
  ignoreCooldown?: boolean;
  verificationTarget?: SearchCoreProviderId;
  totalFetchBudgetMs?: number;
  credentialVault?: OsCredentialVault;
}
