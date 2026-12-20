import {
  SearchCoreProviderError,
  type ProviderSearchContext,
  type RawSourceHit,
  type SearchCoreTimeRange,
  type SearchProviderAdapter,
} from '../types';
import { assertSourceHttpSuccess, fetchSourcePostJson } from './common';

export const exaAdapter: SearchProviderAdapter = {
  capability: {
    provider: 'exa',
    kind: 'api',
    label: 'Exa Search API',
    envVar: 'EXA_API_KEY',
    defaultWeight: 1.2,
    defaultTimeoutMs: 12_000,
    nativeTimeRanges: ['day', 'week', 'month', 'year'],
  },
  async search(context: ProviderSearchContext): Promise<RawSourceHit[]> {
    const apiKey = context.apiKey?.trim();
    if (!apiKey) {
      throw new SearchCoreProviderError(
        'Provider exa requires EXA_API_KEY.',
        'MISSING_API_KEY',
        'exa',
      );
    }
    const payload: Record<string, unknown> = {
      query: context.effectiveQuery,
      numResults: Math.min(20, Math.max(1, context.limit)),
      contents: { text: { maxCharacters: 400 } },
    };
    if (context.time) {
      const dayMs = 86_400_000;
      const offsetDays: Record<SearchCoreTimeRange, number> = {
        day: 1,
        week: 7,
        month: 30,
        year: 365,
      };
      payload.startPublishedDate = new Date(
        context.now() - offsetDays[context.time] * dayMs,
      ).toISOString();
    }

    const response = await fetchSourcePostJson(
      'exa',
      'https://api.exa.ai/search',
      { 'x-api-key': apiKey },
      payload,
      context,
    );
    assertSourceHttpSuccess('exa', response.status, response.headers, response.text, context);

    let parsed: { results?: Array<Record<string, unknown>> };
    try {
      parsed = JSON.parse(response.text) as { results?: Array<Record<string, unknown>> };
    } catch {
      throw new SearchCoreProviderError(
        'Exa API returned invalid JSON.',
        'PARSE_ERROR',
        'exa',
        undefined,
        context.keyProfileId,
      );
    }
    const hits: RawSourceHit[] = [];
    for (const entry of parsed.results ?? []) {
      const title = typeof entry.title === 'string' ? entry.title : '';
      const url = typeof entry.url === 'string' ? entry.url : '';
      const snippet = typeof entry.text === 'string' ? entry.text : '';
      const publishedAt =
        typeof entry.publishedDate === 'string' && entry.publishedDate
          ? entry.publishedDate
          : undefined;
      if (title && url) {
        hits.push({
          title,
          url,
          snippet,
          publishedAt,
          provider: 'exa',
          rankInSource: hits.length + 1,
          keyProfileId: context.keyProfileId,
        });
      }
    }
    if (hits.length === 0) {
      throw new SearchCoreProviderError(
        'Exa API returned 0 search results.',
        'NO_RESULTS',
        'exa',
        undefined,
        context.keyProfileId,
      );
    }
    return hits;
  },
};
