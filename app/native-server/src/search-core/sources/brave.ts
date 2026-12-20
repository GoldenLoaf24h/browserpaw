import {
  SearchCoreProviderError,
  type ProviderSearchContext,
  type RawSourceHit,
  type SearchProviderAdapter,
} from '../types';
import { assertSourceHttpSuccess, fetchSourceGet } from './common';

export const braveAdapter: SearchProviderAdapter = {
  capability: {
    provider: 'brave',
    kind: 'api',
    label: 'Brave Search API',
    envVar: 'BRAVE_SEARCH_API_KEY',
    defaultWeight: 1.15,
    defaultTimeoutMs: 12_000,
    nativeTimeRanges: ['day', 'week', 'month', 'year'],
  },
  async search(context: ProviderSearchContext): Promise<RawSourceHit[]> {
    const apiKey = context.apiKey?.trim();
    if (!apiKey) {
      throw new SearchCoreProviderError(
        'Provider brave requires BRAVE_SEARCH_API_KEY.',
        'MISSING_API_KEY',
        'brave',
      );
    }
    const params = new URLSearchParams({
      q: context.effectiveQuery,
      count: String(Math.min(20, Math.max(1, context.limit))),
    });
    if (context.time === 'day') params.set('freshness', 'pd');
    else if (context.time === 'week') params.set('freshness', 'pw');
    else if (context.time === 'month') params.set('freshness', 'pm');
    else if (context.time === 'year') params.set('freshness', 'py');
    if (context.lang) params.set('search_lang', context.lang.split('-')[0].toLowerCase());

    const response = await fetchSourceGet(
      'brave',
      `https://api.search.brave.com/res/v1/web/search?${params.toString()}`,
      {
        Accept: 'application/json',
        'X-Subscription-Token': apiKey,
      },
      context,
    );
    assertSourceHttpSuccess('brave', response.status, response.headers, response.text, context);

    let parsed: { web?: { results?: Array<Record<string, unknown>> } };
    try {
      parsed = JSON.parse(response.text) as { web?: { results?: Array<Record<string, unknown>> } };
    } catch {
      throw new SearchCoreProviderError(
        'Brave API returned invalid JSON.',
        'PARSE_ERROR',
        'brave',
        undefined,
        context.keyProfileId,
      );
    }
    const hits: RawSourceHit[] = [];
    for (const entry of parsed.web?.results ?? []) {
      const title = typeof entry.title === 'string' ? entry.title : '';
      const url = typeof entry.url === 'string' ? entry.url : '';
      const snippet = typeof entry.description === 'string' ? entry.description : '';
      const publishedAt = typeof entry.age === 'string' && entry.age ? entry.age : undefined;
      if (title && url) {
        hits.push({
          title,
          url,
          snippet,
          publishedAt,
          provider: 'brave',
          rankInSource: hits.length + 1,
          keyProfileId: context.keyProfileId,
        });
      }
    }
    if (hits.length === 0) {
      throw new SearchCoreProviderError(
        'Brave API returned 0 search results.',
        'NO_RESULTS',
        'brave',
        undefined,
        context.keyProfileId,
      );
    }
    return hits;
  },
};
