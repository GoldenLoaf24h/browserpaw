import { detectAntiBotChallenge } from '../../webfetch/anti-bot';
import { parseHTML } from '../../webfetch/extract';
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

export function unwrapBingRedirectUrl(rawHref: string): string {
  const trimmed = decodeHtmlEntities(rawHref).trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed, 'https://www.bing.com');
    if (
      (parsed.hostname === 'www.bing.com' || parsed.hostname === 'bing.com') &&
      parsed.pathname.startsWith('/ck/a')
    ) {
      const encoded = parsed.searchParams.get('u');
      if (encoded && encoded.startsWith('a1')) {
        const payload = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/');
        const padded = payload.padEnd(Math.ceil(payload.length / 4) * 4, '=');
        const decoded = Buffer.from(padded, 'base64').toString('utf8').trim();
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    }
    return parsed.href;
  } catch {
    return trimmed;
  }
}

export function parseBingHtml(html: string): RawSourceHit[] {
  const { document } = parseHTML(html);
  const hits: RawSourceHit[] = [];
  for (const card of Array.from(document.querySelectorAll('li.b_algo'))) {
    if (card.closest('.b_ad, .sb_add, [data-ad]')) continue;
    const link = card.querySelector('h2 a[href]');
    if (!link) continue;
    const title = (link.textContent ?? '').replace(/\s+/g, ' ').trim();
    const rawHref = link.getAttribute('href') ?? '';
    const url = unwrapBingRedirectUrl(rawHref);
    if (!title || !url || !/^https?:\/\//i.test(url)) continue;
    const dateNode = card.querySelector('.news_dt');
    const publishedAt = (dateNode?.textContent ?? '').replace(/\s+/g, ' ').trim() || undefined;
    const captionNode = card.querySelector(
      '.b_caption p, .b_lineclamp2, .b_lineclamp3, .b_lineclamp4, .b_algoSlug',
    );
    let snippet = (captionNode?.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (publishedAt && snippet.startsWith(publishedAt)) {
      snippet = snippet
        .slice(publishedAt.length)
        .replace(/^\s*[·\-—]\s*/, '')
        .trim();
    }
    hits.push({
      title,
      url,
      snippet,
      ...(publishedAt ? { publishedAt } : {}),
      provider: 'bing',
      rankInSource: hits.length + 1,
    });
  }
  return hits;
}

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
      year: 'Bing RSS supports day/week/month only; year is filtered locally by publication date.',
    },
  },
  async search(context: ProviderSearchContext): Promise<RawSourceHit[]> {
    const params = new URLSearchParams({
      format: 'rss',
      q: context.effectiveQuery,
    });
    const startFirst = Math.max(1, (context.offset ?? 0) + 1);
    if (startFirst > 1) params.set('first', String(startFirst));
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
      if (/<li\b[^>]*\bb_algo\b/i.test(response.text)) {
        const htmlHits = parseBingHtml(response.text);
        if (htmlHits.length > 0) return htmlHits;
      }
      throw new SearchCoreProviderError('Bing did not return an RSS feed.', 'PARSE_ERROR', 'bing');
    }

    const hits = parseBingRssXml(response.text);
    if (hits.length === 0) {
      const htmlParams = new URLSearchParams(params);
      htmlParams.delete('format');
      try {
        const htmlResponse = await fetchSourceGet(
          'bing',
          `https://www.bing.com/search?${htmlParams.toString()}`,
          {
            'User-Agent': DEFAULT_SEARCH_USER_AGENT,
            Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
            'Accept-Language': acceptLang,
          },
          context,
        );
        if (htmlResponse.status >= 200 && htmlResponse.status < 300) {
          const antiBot = detectAntiBotChallenge({
            status: htmlResponse.status,
            headers: htmlResponse.headers,
            html: htmlResponse.text,
          });
          if (!antiBot.blocked) {
            const fallbackHits = parseBingHtml(htmlResponse.text);
            if (fallbackHits.length > 0) return fallbackHits;
          }
        }
      } catch (error) {
        if (context.signal.aborted) throw error;
      }
      throw new SearchCoreProviderError(
        'Bing RSS returned 0 search results.',
        'NO_RESULTS',
        'bing',
      );
    }
    const targetLimit = Math.min(100, Math.max(1, context.limit));
    if (targetLimit > hits.length && hits.length >= 8 && !context.signal.aborted) {
      const seenUrls = new Set(hits.map((item) => item.url));
      const maxExtraPages = Math.min(4, Math.ceil((targetLimit - hits.length) / 10));
      for (let page = 1; page <= maxExtraPages && hits.length < targetLimit; page += 1) {
        if (context.signal.aborted) break;
        const pageParams = new URLSearchParams(params);
        pageParams.set('first', String(startFirst + page * 10));
        try {
          const pageResponse = await fetchSourceGet(
            'bing',
            `https://www.bing.com/search?${pageParams.toString()}`,
            {
              'User-Agent': DEFAULT_SEARCH_USER_AGENT,
              Accept: 'application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.8',
              'Accept-Language': acceptLang,
            },
            context,
          );
          if (pageResponse.status < 200 || pageResponse.status >= 300) break;
          const pageHits =
            /<rss\b/i.test(pageResponse.text) && /<channel\b/i.test(pageResponse.text)
              ? parseBingRssXml(pageResponse.text)
              : /<li\b[^>]*\bb_algo\b/i.test(pageResponse.text)
                ? parseBingHtml(pageResponse.text)
                : [];
          let added = 0;
          for (const item of pageHits) {
            if (seenUrls.has(item.url)) continue;
            seenUrls.add(item.url);
            hits.push({ ...item, rankInSource: hits.length + 1 });
            added += 1;
            if (hits.length >= targetLimit) break;
          }
          if (added < 5) break;
        } catch (error) {
          if (context.signal.aborted) throw error;
          break;
        }
      }
    }
    return hits;
  },
};
