import { setTimeout as delay } from 'node:timers/promises';
import robotsParser from 'robots-parser';
import { canonicalizeSearchUrl } from '../search-core/dedupe';
import type {
  WebfetchCapabilityRequest,
  WebfetchCapabilityResponse,
} from '../search-core/plugin-bridge';
import { parseHTML, resolveDocumentBase } from './extract';
import { assertStaticSafeUrl, fetchWebPage, WebfetchError } from './fetch';
import { runWebfetch, type WebfetchDeps, type WebfetchResult } from './index';
import { runThrottledForHost } from './throttle-registry';

const AGENT = 'BrowserPaw';
const HEADERS = {
  'User-Agent': `${AGENT}/1.0`,
  Accept: 'text/html, application/xhtml+xml, text/plain',
};
const MAX_QUEUE = 128;
const MAX_CRAWL_CHARS = 64_000;
const DEFAULT_PAGE_MAX_CHARS = 12_000;
const ACTION_PATH =
  /(?:^|[./_-])(?:auth|login|logoff|logout|sign[-_]?in|sign[-_]?out|oauth|account|admin|register|signup|checkout|cart|delete|remove|edit|create|buy|vote|unsubscribe|subscribe|download|upload|redirect|share|session|token|callback|reset|confirm|verify)(?:[./_;-]|$)/i;
const BINARY_PATH =
  /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp|mp[34]|mkv|avi|mov|wav|webm|zip|gz|rar|tar|7z|exe|msi|dmg|apk|js|css|woff2?|pdf|docx?|xlsx?)$/i;

interface CrawlTarget {
  url: string;
  depth: number;
  parent?: string;
}

export interface CrawlReport {
  pages: (CrawlTarget & WebfetchResult)[];
  failures: (CrawlTarget & { code: string; status?: number })[];
  skipped: { duplicate: number; outOfScope: number; robots: number; nofollow: number };
  fetchedCount: number;
  partial: boolean;
  stopReason: string;
}

function bareCrawlHost(hostname: string): string {
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  const stripped = lower.replace(/^www\./, '');
  return stripped.includes('.') ? stripped : lower;
}

function sameCrawlScope(candidate: URL, reference: URL): boolean {
  return (
    candidate.protocol === reference.protocol &&
    candidate.port === reference.port &&
    bareCrawlHost(candidate.hostname) === bareCrawlHost(reference.hostname)
  );
}

function crawlCanonicalKey(rawUrl: string): string {
  const canonical = canonicalizeSearchUrl(rawUrl)!.url;
  const parsed = new URL(canonical);
  const host = bareCrawlHost(parsed.hostname);
  const port = parsed.port ? `:${parsed.port}` : '';
  return `${parsed.protocol}//${host}${port}${parsed.pathname}${parsed.search}`;
}

function publicTarget(url: URL, scope: URL): boolean {
  if (!sameCrawlScope(url, scope) || url.username || url.password || url.href.length > 2048)
    return false;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }
  if (ACTION_PATH.test(path) || BINARY_PATH.test(path) || /%[a-f0-9]{2}/i.test(path)) return false;
  for (const [key, value] of url.searchParams) {
    if (
      !/^(?:p|page|start|offset|limit|lang|language|version|v|id|section|category|sort|order)$/i.test(
        key,
      ) ||
      !/^[\w.-]{1,64}$/.test(value)
    )
      return false;
  }
  return Boolean(canonicalizeSearchUrl(url.href));
}

function stripTracking(url: URL): void {
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:utm_.+|fbclid|gclid|msclkid|spm)$/i.test(key)) url.searchParams.delete(key);
  }
}

function collectLinks(
  html: string,
  finalUrl: string,
  headers: Record<string, string>,
  skipped: CrawlReport['skipped'],
): URL[] {
  const { document } = parseHTML(html);
  const directives = Array.from(document.querySelectorAll('meta[name][content]'))
    .filter((meta) => /^(robots|browserpaw)$/i.test(meta.getAttribute('name') ?? ''))
    .map((meta) => meta.getAttribute('content'));
  if (/\b(?:nofollow|none)\b/i.test([headers['x-robots-tag'], ...directives].join(' '))) {
    skipped.nofollow++;
    return [];
  }
  const base = resolveDocumentBase(document, finalUrl);
  const root =
    document.querySelector('main, [role="main"]') ??
    document.querySelector('article') ??
    document.body ??
    document.documentElement;
  const nextLinks = new Set(
    Array.from(document.querySelectorAll('link[rel~="next"][href], a[rel~="next"][href]')),
  );
  const links = new Set([...nextLinks, ...Array.from(root.querySelectorAll('a[href]'))]);
  const directory = new URL('.', finalUrl);
  const next: URL[] = [];
  const nearby: URL[] = [];
  const other: URL[] = [];
  let inspected = 0;
  for (const link of links) {
    if (++inspected > 1000 || next.length + nearby.length >= MAX_QUEUE) break;
    if (
      /\b(nofollow|sponsored|ugc)\b/i.test(link.getAttribute('rel') ?? '') ||
      link.hasAttribute('download') ||
      link.closest('form, [hidden], [aria-hidden="true"]')
    ) {
      skipped.nofollow++;
      continue;
    }
    const href = link.getAttribute('href')?.trim();
    if (!href || href.startsWith('#')) continue;
    const url = URL.parse(href, base);
    if (!url) continue;
    stripTracking(url);
    if (!sameCrawlScope(url, directory)) {
      skipped.outOfScope++;
      continue;
    }
    if (nextLinks.has(link)) next.push(url);
    else if (url.pathname.startsWith(directory.pathname)) nearby.push(url);
    else if (other.length < MAX_QUEUE) other.push(url);
  }
  return [...next, ...nearby, ...other];
}

export async function runWebCrawl(
  seed: URL,
  request: WebfetchCapabilityRequest,
  signal: AbortSignal,
  deps: WebfetchDeps,
): Promise<WebfetchCapabilityResponse> {
  const limit = request.crawl ?? 0;
  const depth = request.depth ?? 1;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 8 ||
    !Number.isInteger(depth) ||
    depth < 0 ||
    depth > 3
  ) {
    throw new WebfetchError('Crawl pages must be 1..8 and depth must be 0..3.', 'INVALID_URL');
  }
  assertStaticSafeUrl(seed);
  stripTracking(seed);
  if (!publicTarget(seed, seed))
    throw new WebfetchError(
      'Crawling requires a public read-only URL without sensitive parameters.',
      'INVALID_URL',
    );
  const now = deps.now ?? Date.now;
  const started = now();
  const timeoutMs = Math.floor(Math.min(60_000, Math.max(1, request.timeoutMs ?? 30_000)));
  const remaining = () => Math.max(0, timeoutMs - (now() - started));
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([signal, deadline]);
  const format = request.format === 'text' ? 'text' : 'markdown';
  const perPageCap = Math.max(
    1,
    Math.floor(Math.min(request.maxChars ?? DEFAULT_PAGE_MAX_CHARS, MAX_CRAWL_CHARS)),
  );
  let usedChars = 0;
  const pages: CrawlReport['pages'] = [];
  const failures: CrawlReport['failures'] = [];
  const skipped = { duplicate: 0, outOfScope: 0, robots: 0, nofollow: 0 };
  const queue: CrawlTarget[] = [{ url: seed.href, depth: 0 }];
  const known = new Set([crawlCanonicalKey(seed.href)]);
  const visited = new Set<string>();
  let first: WebfetchResult | undefined;
  const finish = (reason: string): WebfetchCapabilityResponse => {
    const stopReason = signal.aborted
      ? 'ABORTED'
      : deadline.aborted || !remaining()
        ? 'TIMEOUT'
        : reason;
    const complete = stopReason === 'PAGE_LIMIT' || stopReason === 'EXHAUSTED';
    return {
      url: seed.href,
      finalUrl: seed.href,
      status: 0,
      contentType: '',
      format,
      tier: 'none',
      content: '',
      bytes: 0,
      chars: 0,
      truncated: false,
      redirects: 0,
      ...first,
      ok: pages.length > 0,
      durationMs: now() - started,
      selectedPath: first?.escalation ? 'browser_escalation' : 'native_http',
      intent: 'url',
      coverage: 'public_http',
      pages,
      failures,
      skipped,
      fetchedCount: pages.length,
      stopReason,
      partial: pages.length > 0 && (!complete || failures.length > 0),
      citations: pages.map((page, index) => ({
        index: index + 1,
        title: page.title ?? page.finalUrl,
        url: page.finalUrl,
        canonicalUrl: canonicalizeSearchUrl(page.finalUrl)!.url,
        domain: seed.hostname,
        sources: ['native_http'],
        fetched: true,
        coverage: 'public_http',
      })),
      ...(pages.length
        ? {}
        : {
            code: stopReason,
            error: `Crawl stopped before extracting readable content (${stopReason}).`,
          }),
      ...(first?.escalation ? { recoveryCommand: first.escalation.suggestedCommand } : {}),
    };
  };
  if (combined.aborted) return finish('ABORTED');
  const robotsUrl = new URL('/robots.txt', seed);
  let policy: ReturnType<typeof robotsParser>;
  try {
    const robots = await runThrottledForHost(
      seed.hostname,
      () =>
        fetchWebPage(
          robotsUrl.href,
          {
            headers: HEADERS,
            timeoutMs: Math.min(remaining(), 8_000),
            maxBytes: 512_000,
            signal: combined,
          },
          {
            ...deps,
            validateUrl(target, checkSignal) {
              if (
                !publicTarget(target, seed) ||
                !target.pathname.endsWith('/robots.txt') ||
                target.search
              )
                throw new WebfetchError('Unsafe robots redirect.', 'RESTRICTED_URL');
              return deps.validateUrl?.(target, checkSignal);
            },
          },
        ),
      { signal: combined },
    );
    const absent = [404, 410].includes(robots.status);
    const text = absent ? '' : Buffer.from(robots.body).toString('utf8');
    if (
      !absent &&
      (robots.status !== 200 ||
        /<(?:!doctype|html|body|script)\b/i.test(text) ||
        (text.trim() && !/^\s*(?:user-agent\s*:|sitemap\s*:|#)/im.test(text)))
    )
      return finish('ROBOTS_UNAVAILABLE');
    policy = robotsParser(robotsUrl.href, text);
  } catch {
    return finish('ROBOTS_UNAVAILABLE');
  }
  const isAllowedByRobots = (rawTargetUrl: string): boolean => {
    const projected = new URL(rawTargetUrl);
    projected.hostname = robotsUrl.hostname;
    return policy.isAllowed(projected.href, AGENT) !== false;
  };
  const waitMs = Math.max(250, Math.ceil((policy.getCrawlDelay(AGENT) ?? 0) * 1000));
  let nextRequest = now() + waitMs;
  while (queue.length && pages.length + failures.length < limit) {
    if (combined.aborted || !remaining()) return finish('TIMEOUT');
    const remainingPool = MAX_CRAWL_CHARS - usedChars;
    if (remainingPool <= 0) return finish('PAGE_LIMIT');
    const remainingSlots = Math.max(1, limit - pages.length - failures.length);
    const pageMaxChars = Math.max(
      1,
      Math.min(
        perPageCap,
        remainingPool < perPageCap * 2 && remainingSlots > 1
          ? Math.floor(remainingPool / remainingSlots)
          : remainingPool,
      ),
    );
    const target = queue.shift()!;
    const key = crawlCanonicalKey(target.url);
    if (visited.has(key)) {
      skipped.duplicate++;
      continue;
    }
    if (!isAllowedByRobots(target.url)) {
      skipped.robots++;
      if (!target.depth) return finish('ROBOTS_DISALLOWED');
      continue;
    }
    let links: URL[] = [];
    try {
      const page = await runWebfetch(
        {
          url: target.url,
          headers: HEADERS,
          format,
          maxChars: pageMaxChars,
          noMemory: request.noMemory,
          noThrottle: true,
          timeoutMs: remaining(),
        },
        combined,
        {
          ...deps,
          async validateUrl(url, checkSignal) {
            if (!publicTarget(url, seed) || !isAllowedByRobots(url.href))
              throw new WebfetchError('Crawl redirect is out of scope.', 'RESTRICTED_URL');
            const canonical = crawlCanonicalKey(url.href);
            if (visited.has(canonical) && canonical !== key)
              throw new WebfetchError('Crawl redirect already visited.', 'RESTRICTED_URL');
            visited.add(canonical);
            const wait = nextRequest - now();
            if (wait >= remaining())
              throw new WebfetchError('Crawl delay exceeds remaining time.', 'TIMEOUT');
            if (wait > 0) await delay(wait, undefined, { signal: checkSignal });
            await deps.validateUrl?.(url, checkSignal);
            nextRequest = now() + waitMs;
          },
          onHtml(html, url, headers) {
            if (target.depth < depth && pages.length + failures.length + 1 < limit)
              links = collectLinks(html, url, headers, skipped);
          },
        },
      );
      first ??= page;
      if (!page.ok || page.escalation || !page.content.trim()) {
        const code =
          page.escalation?.code ?? (page.status >= 400 ? `HTTP_${page.status}` : 'EMPTY_CONTENT');
        failures.push({ ...target, code, status: page.status });
        if (!target.depth || page.escalation || [401, 403, 429, 503].includes(page.status))
          return finish(code);
        continue;
      }
      pages.push({ ...target, ...page });
      usedChars += page.chars ?? page.content.length;
      for (const link of links) {
        if (queue.length >= MAX_QUEUE) break;
        if (!publicTarget(link, seed)) {
          skipped.outOfScope++;
          continue;
        }
        const canonical = crawlCanonicalKey(link.href);
        if (known.has(canonical) || visited.has(canonical)) {
          skipped.duplicate++;
          continue;
        }
        known.add(canonical);
        if (!isAllowedByRobots(link.href)) {
          skipped.robots++;
          continue;
        }
        queue.push({ url: link.href, depth: target.depth + 1, parent: page.finalUrl });
      }
    } catch (error) {
      const code = error instanceof WebfetchError ? error.code : 'FETCH_FAILED';
      failures.push({ ...target, code });
      if (!target.depth || code === 'TIMEOUT' || combined.aborted) return finish(code);
    }
  }
  return finish(pages.length + failures.length >= limit ? 'PAGE_LIMIT' : 'EXHAUSTED');
}
