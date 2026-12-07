import type { FetchDeps } from '../webfetch/fetch';
import type {
  WebfetchDeps,
  WebfetchEscalation,
  WebfetchResult,
  WebfetchRunOptions,
  WebfetchTier,
} from '../webfetch';

export type WebsearchProviderName =
  'bing' | 'duckduckgo' | 'searxng' | 'brave' | 'tavily' | 'exa' | 'serper';

export type WebsearchProviderSelection = 'auto' | WebsearchProviderName;
export type WebsearchTimeRange = 'day' | 'week' | 'month' | 'year';
export type WebsearchFetchFormat = 'markdown' | 'text';

export type WebsearchErrorCode =
  | 'INVALID_QUERY'
  | 'MISSING_API_KEY'
  | 'ANTI_BOT'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'HTTP_ERROR'
  | 'PARSE_ERROR'
  | 'NO_RESULTS'
  | 'CIRCUIT_OPEN'
  | 'ALL_PROVIDERS_FAILED';

export class WebsearchProviderError extends Error {
  constructor(
    message: string,
    readonly code: WebsearchErrorCode,
    readonly provider: WebsearchProviderName,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'WebsearchProviderError';
  }
}

export interface RawSearchHit {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
  provider: WebsearchProviderName;
}

export interface WebsearchFetchedPage {
  status: 'ok' | 'escalated' | 'blocked' | 'error';
  finalUrl?: string;
  httpStatus?: number;
  title?: string;
  format?: WebsearchFetchFormat;
  tier?: WebfetchTier;
  content?: string;
  bytes?: number;
  truncated?: boolean;
  durationMs?: number;
  escalation?: WebfetchEscalation;
  code?: string;
  error?: string;
}

export interface WebsearchResultItem {
  rank: number;
  title: string;
  url: string;
  domain: string;
  snippet: string;
  publishedAt?: string;
  provider: WebsearchProviderName;
  fetched?: WebsearchFetchedPage;
}

export interface WebsearchProviderAttempt {
  provider: WebsearchProviderName;
  ok: boolean;
  resultCount?: number;
  code?: WebsearchErrorCode;
  reason?: string;
  retryAfterMs?: number;
  note?: string;
  durationMs: number;
}

export interface WebsearchCitation {
  index: number;
  title: string;
  url: string;
  domain: string;
  fetched: boolean;
}

export interface WebsearchFallbackHint {
  url: string;
  code: string;
  reason: string;
  suggestedCommand: string;
}

export interface WebsearchRunOptions {
  query: string;
  limit?: number;
  provider?: WebsearchProviderSelection;
  site?: string;
  time?: WebsearchTimeRange;
  lang?: string;
  fetchCount?: number;
  fetchChars?: number;
  format?: WebsearchFetchFormat;
  timeoutMs?: number;
  noThrottle?: boolean;
  noMemory?: boolean;
}

export interface WebsearchResult {
  ok: boolean;
  query: string;
  effectiveQuery: string;
  provider?: WebsearchProviderName;
  attemptedProviders: WebsearchProviderAttempt[];
  results: WebsearchResultItem[];
  citations: WebsearchCitation[];
  fetchedCount: number;
  fallbackUrls: WebsearchFallbackHint[];
  durationMs: number;
  error?: string;
  code?: WebsearchErrorCode;
  escalation?: WebfetchEscalation;
  partial?: boolean;
  fetchFailures?: number;
  aborted?: boolean;
  cached?: boolean;
}

export interface WebsearchDeps extends FetchDeps {
  runWebfetch?: (
    options: WebfetchRunOptions,
    signal: AbortSignal,
    deps?: WebfetchDeps,
  ) => Promise<WebfetchResult>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  homeDir?: string;
  siteMemory?: false;
  disableCache?: boolean;
  enableRuntimeCache?: boolean;
  disableCircuitBreaker?: boolean;
  enableCircuitBreaker?: boolean;
  totalFetchBudgetMs?: number;
}
