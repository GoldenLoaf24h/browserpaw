import { detectAntiBotChallenge } from '../../webfetch/anti-bot';
import {
  SearchCoreProviderError,
  type ProviderSearchContext,
  type RawSourceHit,
  type SearchProviderAdapter,
} from '../types';
import {
  DEFAULT_SEARCH_USER_AGENT,
  assertSourceHttpSuccess,
  decodeHtmlEntities,
  fetchSourceGet,
  stripHtmlTags,
} from './common';

export function parseBingRssXml(xml: string): RawSourceHit[] {
  const hits: RawSourceHit[] = [];
  const itemPattern = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemPattern.exec(xml)) !== null) {
    const block = match[1];
    const extractTag = (tagName: string): string => {
      const tagMatch = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i').exec(
        block,
      );
      return tagMatch ? decodeHtmlEntities(tagMatch[1]).trim() : '';
    };
    const title = stripHtmlTags(extractTag('title'));
    const url = extractTag('link');
    const snippet = stripHtmlTags(extractTag('description'));
    const publishedAt = extractTag('pubDate') || undefined;
    if (!title || !url) continue;
    hits.push({
      title,
      url,
      snippet,
      publishedAt,
      provider: 'bing',
      rankInSource: hits.length + 1,
    });
  }
  return hits;
}

export const bingAdapter: SearchProviderAdapter = {
  capability: {
    provider: 'bing',
    kind: 'keyless',
    label: 'Bing RSS',
    defaultWeight: 1.0,
    defaultTimeoutMs: 12_000,
    nativeTimeRanges: ['day', 'week', 'month'],
    notes: {
      year: 'Bing native RSS filters support day/week/month only; time=year is not applied.',
    },
  },
  async search(context: ProviderSearchContext): Promise<RawSourceHit[]> {
    const params = new URLSearchParams({
      format: 'rss',
      q: context.effectiveQuery,
    });
    if (context.lang) params.set('setlang', context.lang);
    if (context.time === 'day') params.set('filters', 'ex1:"ez1"');
    else if (context.time === 'week') params.set('filters', 'ex1:"ez2"');
    else if (context.time === 'month') params.set('filters', 'ex1:"ez3"');

    const acceptLang = context.lang ? `${context.lang},en;q=0.8` : 'en-US,en;q=0.9,zh-CN;q=0.8';
    const response = await fetchSourceGet(
      'bing',
      `https://www.bing.com/search?${params.toString()}`,
      {
        'User-Agent': DEFAULT_SEARCH_USER_AGENT,
        Accept: 'application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': acceptLang,
      },
      context,
    );

    assertSourceHttpSuccess('bing', response.status, response.headers, response.text, context);

    const isRss = /<rss\b/i.test(response.text) && /<channel\b/i.test(response.text);
    if (!isRss) {
      const antiBot = detectAntiBotChallenge({
        status: response.status,
        headers: response.headers,
        html: response.text,
      });
      if (antiBot.blocked) {
        throw new SearchCoreProviderError(
          antiBot.reason ?? 'Bing returned an anti-bot challenge page.',
          'ANTI_BOT',
          'bing',
        );
      }
      throw new SearchCoreProviderError('Bing did not return an RSS feed.', 'PARSE_ERROR', 'bing');
    }

    const hits = parseBingRssXml(response.text);
    if (hits.length === 0) {
      throw new SearchCoreProviderError(
        'Bing RSS returned 0 search results.',
        'NO_RESULTS',
        'bing',
      );
    }
    return hits;
  },
};
