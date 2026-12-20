import type { SearchCoreResponse } from './types';

export const CACHE_MAX_ENTRIES = 64;
export const POSITIVE_CACHE_TTL_MS = 120_000;
export const NEGATIVE_CACHE_TTL_MS = 20_000;

interface CacheEntry {
  value: SearchCoreResponse;
  expiresAt: number;
}

export function cloneSearchCoreResponse(response: SearchCoreResponse): SearchCoreResponse {
  return {
    ...response,
    providersUsed: [...response.providersUsed],
    attemptedSources: response.attemptedSources.map((entry) => ({ ...entry })),
    attemptedProviders: response.attemptedProviders.map((entry) => ({ ...entry })),
    results: response.results.map((item) => ({
      ...item,
      sources: item.sources.map((src) => ({ ...src })),
      ...(item.pluginCapability ? { pluginCapability: { ...item.pluginCapability } } : {}),
      ...(item.fetched ? { fetched: { ...item.fetched } } : {}),
    })),
    citations: response.citations.map((entry) => ({
      ...entry,
      sources: [...entry.sources],
    })),
    fallbackUrls: response.fallbackUrls.map((entry) => ({ ...entry })),
    ...(response.pluginCapabilityUsed
      ? { pluginCapabilityUsed: { ...response.pluginCapabilityUsed } }
      : {}),
    ...(response.escalation ? { escalation: { ...response.escalation } } : {}),
  };
}

export class SearchCoreCache {
  private readonly entries = new Map<string, CacheEntry>();

  clear(): void {
    this.entries.clear();
  }

  get(key: string, nowMs: number): SearchCoreResponse | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= nowMs) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return cloneSearchCoreResponse(entry.value);
  }

  set(key: string, value: SearchCoreResponse, ttlMs: number, nowMs: number): void {
    this.entries.delete(key);
    this.entries.set(key, { value: cloneSearchCoreResponse(value), expiresAt: nowMs + ttlMs });
    while (this.entries.size > CACHE_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}
