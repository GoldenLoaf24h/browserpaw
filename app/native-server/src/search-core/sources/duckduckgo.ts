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
  extractHtmlAttribute,
  fetchSourceGet,
  stripHtmlTags,
} from './common';

export function unwrapDuckDuckGoUrl(rawHref: string): string {
  const decodedHref = decodeHtmlEntities(rawHref).trim();
  if (!decodedHref) return '';
  const normalized = decodedHref.startsWith('//') ? `https:${decodedHref}` : decodedHref;
  try {
    const parsed = new URL(normalized, 'https://duckduckgo.com');
    const uddg = parsed.searchParams.get('uddg');
    if (uddg) return uddg;
    return parsed.href;
  } catch {
    return decodedHref;
  }
}

function isDuckDuckGoSponsoredAnchor(html: string, anchorIndex: number, rawHref: string): boolean {
  const decodedHref = decodeHtmlEntities(rawHref);
  if (/\/y\.js(?:[?#]|$)|[?&](?:ad_domain|ad_provider|ad_type)=/i.test(decodedHref)) {
    return true;
  }
  const lookbehind = html.slice(Math.max(0, anchorIndex - 600), anchorIndex);
  const resultDivs = lookbehind.match(/<div\b[^>]*class=(?:"[^"]*"|'[^']*')[^>]*>/gi);
  const nearestResultDiv = resultDivs
    ?.reverse()
    .find((tag) => /\bresults?_links\b|\bresult\b/i.test(tag));
  if (nearestResultDiv && /\bresult--ad\b/i.test(nearestResultDiv)) {
    return true;
  }
  return false;
}

export function parseDuckDuckGoHtml(html: string): RawSourceHit[] {
  const hits: RawSourceHit[] = [];
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const anchorMatches: Array<{ href: string; title: string; index: number; isAd: boolean }> = [];
  let match: RegExpExecArray | null;
  while ((match = anchorPattern.exec(html)) !== null) {
    const attrs = match[1];
    const className = extractHtmlAttribute(attrs, 'class');
    if (!/\bresult__a\b/.test(className)) continue;
    const href = extractHtmlAttribute(attrs, 'href');
    if (!href) continue;
    anchorMatches.push({
      href,
      title: stripHtmlTags(match[2]),
      index: match.index,
      isAd: isDuckDuckGoSponsoredAnchor(html, match.index, href),
    });
  }

  for (let cursor = 0; cursor < anchorMatches.length; cursor += 1) {
    const current = anchorMatches[cursor];
    if (current.isAd) continue;
    const nextIndex =
      anchorMatches[cursor + 1]?.index ?? Math.min(html.length, current.index + 2400);
    const slice = html.slice(current.index, nextIndex);
    const snippetMatch =
      /<(?:a|div|span)\b[^>]*class=(?:"[^"]*\bresult__snippet\b[^"]*"|'[^']*\bresult__snippet\b[^']*')[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(
        slice,
      );
    const url = unwrapDuckDuckGoUrl(current.href);
    const snippet = snippetMatch ? stripHtmlTags(snippetMatch[1]) : '';
    const publishedAt = /<span\b[^>]*class=["']result__timestamp["'][^>]*>([^<]+)<\/span>/i
      .exec(slice)?.[1]
      ?.trim();
    if (!current.title || !url) continue;
    hits.push({
      title: current.title,
      url,
      snippet,
      provider: 'duckduckgo',
      ...(publishedAt ? { publishedAt } : {}),
      rankInSource: hits.length + 1,
    });
  }
  return hits;
}

export const duckduckgoAdapter: SearchProviderAdapter = {
  capability: {
    provider: 'duckduckgo',
    kind: 'keyless',
    label: 'DuckDuckGo HTML',
    defaultWeight: 1.0,
    defaultTimeoutMs: 12_000,
    nativeTimeRanges: ['day', 'week', 'month', 'year'],
  },
  async search(context: ProviderSearchContext): Promise<RawSourceHit[]> {
    const params = new URLSearchParams({ q: context.effectiveQuery });
    if (context.time === 'day') params.set('df', 'd');
    else if (context.time === 'week') params.set('df', 'w');
    else if (context.time === 'month') params.set('df', 'm');
    else if (context.time === 'year') params.set('df', 'y');

    const acceptLang = context.lang ? `${context.lang},en;q=0.8` : 'en-US,en;q=0.9';
    const response = await fetchSourceGet(
      'duckduckgo',
      `https://html.duckduckgo.com/html/?${params.toString()}`,
      {
        'User-Agent': DEFAULT_SEARCH_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Language': acceptLang,
      },
      context,
    );

    if (response.status === 202) {
      throw new SearchCoreProviderError(
        'DuckDuckGo returned HTTP 202 anti-bot challenge.',
        'ANTI_BOT',
        'duckduckgo',
      );
    }
    assertSourceHttpSuccess(
      'duckduckgo',
      response.status,
      response.headers,
      response.text,
      context,
    );

    const hits = parseDuckDuckGoHtml(response.text);
    if (hits.length === 0) {
      const antiBot = detectAntiBotChallenge({
        status: response.status,
        headers: response.headers,
        html: response.text,
      });
      if (
        antiBot.blocked ||
        /anomaly-modal|bots use duckduckgo|select all squares|challenge-form/i.test(response.text)
      ) {
        throw new SearchCoreProviderError(
          antiBot.reason ?? 'DuckDuckGo returned an anti-bot challenge page.',
          'ANTI_BOT',
          'duckduckgo',
        );
      }
      throw new SearchCoreProviderError(
        'DuckDuckGo HTML returned 0 search results.',
        'NO_RESULTS',
        'duckduckgo',
      );
    }
    return hits;
  },
};
