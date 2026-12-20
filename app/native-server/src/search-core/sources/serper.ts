import {
  SearchCoreProviderError,
  type ProviderSearchContext,
  type RawSourceHit,
  type SearchCoreTimeRange,
  type SearchProviderAdapter,
} from '../types';
import { assertSourceHttpSuccess, fetchSourcePostJson } from './common';

export const serperAdapter: SearchProviderAdapter = {
  capability: {
    provider: 'serper',
    kind: 'api',
    label: 'Serper Search API',
    envVar: 'SERPER_API_KEY',
    defaultWeight: 1.15,
    defaultTimeoutMs: 12_000,
    nativeTimeRanges: ['day', 'week', 'month', 'year'],
  },
  async search(context: ProviderSearchContext): Promise<RawSourceHit[]> {
    const apiKey = context.apiKey?.trim();
    if (!apiKey) {
      throw new SearchCoreProviderError(
        'Provider serper requires SERPER_API_KEY.',
        'MISSING_API_KEY',
        'serper',
      );
    }
    const tbsMap: Record<SearchCoreTimeRange, string> = {
      day: 'qdr:d',
      week: 'qdr:w',
      month: 'qdr:m',
      year: 'qdr:y',
    };
    const payload: Record<string, unknown> = {
      q: context.effectiveQuery,
      num: Math.min(20, Math.max(1, context.limit)),
    };
    if (context.time) payload.tbs = tbsMap[context.time];
    if (context.lang) payload.hl = context.lang.split('-')[0].toLowerCase();

    const response = await fetchSourcePostJson(
      'serper',
      'https://google.serper.dev/search',
      { 'X-API-KEY': apiKey },
      payload,
      context,
    );
    assertSourceHttpSuccess('serper', response.status, response.headers, response.text, context);

    let parsed: { organic?: Array<Record<string, unknown>> };
    try {
      parsed = JSON.parse(response.text) as { organic?: Array<Record<string, unknown>> };
    } catch {
      throw new SearchCoreProviderError(
        'Serper API returned invalid JSON.',
        'PARSE_ERROR',
        'serper',
        undefined,
        context.keyProfileId,
      );
    }
    const hits: RawSourceHit[] = [];
    for (const entry of parsed.organic ?? []) {
      const title = typeof entry.title === 'string' ? entry.title : '';
      const url = typeof entry.link === 'string' ? entry.link : '';
      const snippet = typeof entry.snippet === 'string' ? entry.snippet : '';
      const publishedAt = typeof entry.date === 'string' && entry.date ? entry.date : undefined;
      if (title && url) {
        hits.push({
          title,
          url,
          snippet,
          publishedAt,
          provider: 'serper',
          rankInSource: hits.length + 1,
          keyProfileId: context.keyProfileId,
        });
      }
    }
    if (hits.length === 0) {
      throw new SearchCoreProviderError(
        'Serper API returned 0 search results.',
        'NO_RESULTS',
        'serper',
        undefined,
        context.keyProfileId,
      );
    }
    return hits;
  },
};
