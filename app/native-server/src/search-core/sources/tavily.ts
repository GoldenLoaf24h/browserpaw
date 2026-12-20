import {
  SearchCoreProviderError,
  type ProviderSearchContext,
  type RawSourceHit,
  type SearchCoreTimeRange,
  type SearchProviderAdapter,
} from '../types';
import { assertSourceHttpSuccess, fetchSourcePostJson } from './common';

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
    const daysMap: Record<SearchCoreTimeRange, number> = { day: 1, week: 7, month: 30, year: 365 };
    const payload: Record<string, unknown> = {
      api_key: apiKey,
      query: context.effectiveQuery,
      max_results: Math.min(20, Math.max(1, context.limit)),
      search_depth: 'basic',
    };
    if (context.time) payload.days = daysMap[context.time];

    const response = await fetchSourcePostJson(
      'tavily',
      'https://api.tavily.com/search',
      {},
      payload,
      context,
    );
    assertSourceHttpSuccess('tavily', response.status, response.headers, response.text, context);

    let parsed: { results?: Array<Record<string, unknown>> };
    try {
      parsed = JSON.parse(response.text) as { results?: Array<Record<string, unknown>> };
    } catch {
      throw new SearchCoreProviderError(
        'Tavily API returned invalid JSON.',
        'PARSE_ERROR',
        'tavily',
        undefined,
        context.keyProfileId,
      );
    }
    const hits: RawSourceHit[] = [];
    for (const entry of parsed.results ?? []) {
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
