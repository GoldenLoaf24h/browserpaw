import {
  DEFAULT_SEARCH_LIMIT,
  DEFAULT_SEARCH_TIMEOUT_MS,
  SEARCH_CORE_DEFAULT_FETCH_CHARS,
  SEARCH_CORE_MAX_FETCH,
  SEARCH_CORE_MAX_FETCH_CHARS,
  SEARCH_CORE_MAX_LIMIT,
  resetSearchCoreStateForTests,
  runSearchCore,
} from '../search-core';
import type { WebsearchDeps, WebsearchResult, WebsearchRunOptions } from './types';

export { WEBSEARCH_PROVIDERS } from './providers';
export * from './types';

export const WEBSEARCH_DEFAULT_LIMIT = DEFAULT_SEARCH_LIMIT;
export const WEBSEARCH_MAX_LIMIT = SEARCH_CORE_MAX_LIMIT;
export const WEBSEARCH_MAX_FETCH = SEARCH_CORE_MAX_FETCH;
export const WEBSEARCH_DEFAULT_FETCH_CHARS = SEARCH_CORE_DEFAULT_FETCH_CHARS;
export const WEBSEARCH_MAX_FETCH_CHARS = SEARCH_CORE_MAX_FETCH_CHARS;
export const WEBSEARCH_DEFAULT_TIMEOUT_MS = DEFAULT_SEARCH_TIMEOUT_MS;

export function resetWebsearchStateForTests(): void {
  resetSearchCoreStateForTests();
}

export async function runWebsearch(
  options: WebsearchRunOptions,
  signal: AbortSignal,
  deps: WebsearchDeps = {},
): Promise<WebsearchResult> {
  const core = await runSearchCore(options, signal, deps);
  const legacy = { ...core } as unknown as WebsearchResult;
  if (!core.cached) delete legacy.cached;
  if (!core.aborted) delete legacy.aborted;
  return legacy;
}
