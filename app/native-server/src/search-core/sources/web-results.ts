import { detectAntiBotChallenge } from '../../webfetch/anti-bot';
import { parseHTML } from '../../webfetch/extract';
import { canonicalizeSearchUrl } from '../dedupe';
import { SearchCoreProviderError, type RawSourceHit, type SearchProviderAdapter } from '../types';
import { DEFAULT_SEARCH_USER_AGENT, assertSourceHttpSuccess, fetchSourceGet } from './common';

type HtmlProvider = 'yahoo_jp' | 'seznam';

const engines = {
  yahoo_jp: {
    label: 'Yahoo! JAPAN',
    endpoint: 'https://search.yahoo.co.jp/search',
    parameter: 'p',
    selectors: '.Algo a.sw-Card__titleInner[href], .Algo h3 a[href], .Algo a[href] > h3',
  },
  seznam: {
    label: 'Seznam',
    endpoint: 'https://search.seznam.cz/',
    parameter: 'q',
    selectors: '.Layout--left h3 a[href], #searchpage-root h3 a[href]',
  },
} as const;

function compactText(element: Element | null | undefined, maxLength: number): string {
  return (element?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function extractDate(card: Element, snippet: string): string | undefined {
  const datetime = card.querySelector('time[datetime]')?.getAttribute('datetime');
  if (datetime) return datetime;
  const absolute = /^(\d{4})[年/.-](\d{1,2})[月/.-](\d{1,2})(?:日|\b)/.exec(snippet);
  if (absolute)
    return `${absolute[1]}-${absolute[2].padStart(2, '0')}-${absolute[3].padStart(2, '0')}`;
  const relative = /^(\d+)\s*(分|時間|日|週間|か月|年)前/.exec(snippet);
  if (!relative) return undefined;
  const units: Record<string, string> = {
    分: 'minute',
    時間: 'hour',
    日: 'day',
    週間: 'week',
    か月: 'month',
    年: 'year',
  };
  return `${relative[1]} ${units[relative[2]]}s ago`;
}

export function parseWebResults(
  provider: HtmlProvider,
  html: string,
  limit: number,
): RawSourceHit[] {
  const { document } = parseHTML(html);
  const engine = engines[provider];
  const hits: RawSourceHit[] = [];
  const seen = new Set<string>();
  for (const node of Array.from(document.querySelectorAll(engine.selectors))) {
    const link = node.closest('a[href]');
    const card =
      provider === 'yahoo_jp' ? node.closest('.Algo') : node.closest('h3')?.parentElement;
    if (!card || !link || card.closest('[data-ad], [data-advertisement], .Ad, .sponsored'))
      continue;
    const title = compactText(link.querySelector('h3') ?? link, 300);
    const url = link.getAttribute('href')?.trim();
    if (!title || !url) continue;
    const canonical = canonicalizeSearchUrl(url);
    if (
      !canonical ||
      seen.has(canonical.url) ||
      canonical.domain === new URL(engine.endpoint).hostname
    )
      continue;
    const summary =
      provider === 'yahoo_jp'
        ? card.querySelector('.sw-Card__summary, .Algo__summary, p')
        : (card.querySelector('p, [itemprop="description"]') ?? card.lastElementChild);
    const snippet = summary?.contains(link) ? '' : compactText(summary, 700);
    const publishedAt = extractDate(card, snippet);
    hits.push({ provider, title, url, snippet, publishedAt, rankInSource: hits.length + 1 });
    seen.add(canonical.url);
    if (hits.length >= limit) break;
  }
  return hits;
}

function createWebAdapter(provider: HtmlProvider): SearchProviderAdapter {
  const engine = engines[provider];
  return {
    capability: {
      provider,
      kind: 'keyless',
      label: engine.label,
      defaultWeight: 1,
      defaultTimeoutMs: 8000,
      nativeTimeRanges: [],
    },
    async search(context) {
      const target = new URL(engine.endpoint);
      target.searchParams.set(engine.parameter, context.effectiveQuery);
      const response = await fetchSourceGet(
        provider,
        target.href,
        {
          'User-Agent': DEFAULT_SEARCH_USER_AGENT,
          'Accept-Language': context.lang ?? 'en-US,en;q=0.8',
          Accept: 'text/html,application/xhtml+xml',
        },
        context,
      );
      const destination = new URL(response.finalUrl);
      const challenge = detectAntiBotChallenge({
        status: response.status,
        headers: response.headers,
        html: response.text,
      });
      if (
        response.status === 202 ||
        challenge.code === 'BROWSER_FALLBACK' ||
        destination.origin !== target.origin ||
        /^\/(verify|captcha)(?:\/|$)/i.test(destination.pathname)
      ) {
        throw new SearchCoreProviderError(
          `${engine.label} requires browser verification.`,
          'ANTI_BOT',
          provider,
        );
      }
      assertSourceHttpSuccess(provider, response.status, response.headers, response.text, context);
      const hits = parseWebResults(provider, response.text, context.limit);
      if (!hits.length) {
        const empty =
          /一致する.*見つかりません|見つかりませんでした|nenašli|žádné výsledky|no results found/i.test(
            response.text,
          );
        throw new SearchCoreProviderError(
          `${engine.label} returned no readable organic results.`,
          empty ? 'NO_RESULTS' : 'PARSE_ERROR',
          provider,
        );
      }
      return hits;
    },
  };
}

export const yahooJpAdapter = createWebAdapter('yahoo_jp');
export const seznamAdapter = createWebAdapter('seznam');
