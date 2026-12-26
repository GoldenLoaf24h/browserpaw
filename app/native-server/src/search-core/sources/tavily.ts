import {
  SearchCoreProviderError,
  type ProviderSearchContext,
  type RawSourceHit,
  type SearchProviderAdapter,
} from '../types';
import { assertSourceHttpSuccess, fetchSourcePostJson, parseApiEntries } from './common';

export const tavilyAdapter: SearchProviderAdapter = {
  capability: {
    provider: 'tavily',
    kind: 'api',
    label: 'Tavily Search API',
    envVar: 'TAVILY_API_KEY',
    defaultWeight: 1.15,
    defaultTimeoutMs: 12_000,
    nativeTimeRanges: ['day', 'week', 'month', 'year'],
  },
  async search(context: ProviderSearchContext): Promise<RawSourceHit[]> {
    const apiKey = context.apiKey?.trim();
    if (!apiKey) {
      throw new SearchCoreProviderError(
        'Provider tavily requires TAVILY_API_KEY.',
        'MISSING_API_KEY',
        'tavily',
      );
    }
    const payload: Record<string, unknown> = {
      query: context.effectiveQuery,
      ...(context.site ? { include_domains: [context.site] } : {}),
      max_results: Math.min(20, Math.max(1, context.limit)),
      search_depth: 'basic',
    };
    if (context.time) payload.time_range = context.time;

    const response = await fetchSourcePostJson(
      'tavily',
      'https://api.tavily.com/search',
      { Authorization: `Bearer ${apiKey}` },
      payload,
      context,
    );
    assertSourceHttpSuccess('tavily', response.status, response.headers, response.text, context);

    const hits: RawSourceHit[] = [];
    for (const entry of parseApiEntries('tavily', response.text, context)) {
      const title = typeof entry.title === 'string' ? entry.title : '';
      const url = typeof entry.url === 'string' ? entry.url : '';
      const snippet = typeof entry.content === 'string' ? entry.content : '';
      const publishedAt =
        typeof entry.published_date === 'string' && entry.published_date
          ? entry.published_date
          : undefined;
      if (title && url) {
        hits.push({
          title,
          url,
          snippet,
          publishedAt,
          provider: 'tavily',
          rankInSource: hits.length + 1,
          keyProfileId: context.keyProfileId,
        });
      }
    }
    if (hits.length === 0) {
      throw new SearchCoreProviderError(
        'Tavily API returned 0 search results.',
        'NO_RESULTS',
        'tavily',
        undefined,
        context.keyProfileId,
      );
    }
    return hits;
  },
};
