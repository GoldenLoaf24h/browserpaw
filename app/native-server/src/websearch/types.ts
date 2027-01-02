import type { WebfetchEscalation } from '../webfetch';
import {
  SearchCoreProviderError,
  type RawSourceHit,
  type SearchCoreCitation,
  type SearchCoreDeps,
  type SearchCoreErrorCode,
  type SearchCoreFallbackHint,
  type SearchCoreFetchFormat,
  type SearchCoreIntent,
  type SearchCoreProviderId,
  type SearchCoreProviderSelection,
  type SearchCoreRequest,
  type SearchCoreResponse,
  type SearchCoreResultItem,
  type SearchCoreSourceAttempt,
  type SearchCoreSourcePolicy,
  type SearchCoreTimeRange,
  type SearchFetchedPage,
} from '../search-core/types';

export type WebsearchProviderName = SearchCoreProviderId;
export type WebsearchProviderSelection = SearchCoreProviderSelection;
export type WebsearchTimeRange = SearchCoreTimeRange;
export type WebsearchFetchFormat = SearchCoreFetchFormat;
export type WebsearchErrorCode = SearchCoreErrorCode;
export type WebsearchIntent = SearchCoreIntent;
export type WebsearchSourcePolicy = SearchCoreSourcePolicy;

export const WebsearchProviderError = SearchCoreProviderError;
export type RawSearchHit = RawSourceHit;
export type WebsearchFetchedPage = SearchFetchedPage;

export interface WebsearchResultItem {
  rank: number;
  title: string;
  url: string;
  canonicalUrl?: string;
  domain: string;
  snippet: string;
  publishedAt?: string;
  score?: number;
  freshnessScore?: number;
  relevanceScore?: number;
  provider: WebsearchProviderName | string;
  sources?: SearchCoreResultItem['sources'];
  coverage?: SearchCoreResultItem['coverage'];
  extractionStatus?: SearchCoreResultItem['extractionStatus'];
  pluginCapability?: SearchCoreResultItem['pluginCapability'];
  fetched?: WebsearchFetchedPage;
}

export interface WebsearchProviderAttempt extends Omit<SearchCoreSourceAttempt, 'sourceKind'> {
  sourceKind?: SearchCoreSourceAttempt['sourceKind'];
}

export interface WebsearchCitation extends Omit<SearchCoreCitation, 'canonicalUrl' | 'sources'> {
  canonicalUrl?: string;
  sources?: string[];
}

export type WebsearchFallbackHint = SearchCoreFallbackHint;
export type WebsearchRunOptions = SearchCoreRequest;

export interface WebsearchResult {
  ok: boolean;
  query: string;
  normalizedQuery?: string;
  effectiveQuery: string;
  intent?: SearchCoreIntent;
  selectedPath?: SearchCoreResponse['selectedPath'];
  provider?: WebsearchProviderName | string;
  providersUsed?: string[];
  skippedSources?: SearchCoreResponse['skippedSources'];
  pluginCapabilityUsed?: SearchCoreResponse['pluginCapabilityUsed'];
  attemptedSources?: SearchCoreSourceAttempt[];
  attemptedProviders: WebsearchProviderAttempt[];
  results: WebsearchResultItem[];
  citations: WebsearchCitation[];
  requestedCount?: number;
  returnedCount?: number;
  hasMore?: boolean;
  nextCursor?: string;
  stopReason?: SearchCoreResponse['stopReason'];
  fetchedCount: number;
  fallbackUrls: WebsearchFallbackHint[];
  durationMs: number;
  error?: string;
  code?: WebsearchErrorCode;
  escalation?: WebfetchEscalation;
  partial?: boolean;
  fetchFailures?: number;
  aborted?: boolean;
  timedOut?: boolean;
  cached?: boolean;
  staleAgeMs?: number;
  dedupedCount?: number;
}

export type WebsearchDeps = SearchCoreDeps;
