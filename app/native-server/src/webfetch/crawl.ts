import { requireGatewayTarget } from '../gateway-policy';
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

const AGENT = 'BrowserPaw';
const HEADERS = {
  'User-Agent': `${AGENT}/1.0`,
  Accept: 'text/html, application/xhtml+xml, text/plain',
};
const MAX_QUEUE = 128;
const MAX_PAGE_LINKS = 1_500;
const MAX_PAGE_NODES = 18_000;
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
  frontierTruncated?: boolean;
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
  if (
    ACTION_PATH.test(path) ||
    BINARY_PATH.test(path) ||
    /%[a-f0-9]{2}|[;\\?#\p{Cc}\p{Zl}\p{Zp}]/iu.test(path)
  )
    return false;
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
    if (
      /^(?:utm_.+|fbclid|gclid|dclid|msclkid|spm|spm_id_from|from_spmid|srsltid|igshid|ref_src|mc_cid|mc_eid)$/i.test(
        key,
      )
    )
      url.searchParams.delete(key);
  }
}

function collectLinks(
  html: string,
  finalUrl: string,
  headers: Record<string, string>,
  skipped: CrawlReport['skipped'],
  known: ReadonlySet<string>,
  visited: ReadonlySet<string>,
  allowed: (url: URL) => boolean,
): { links: URL[]; truncated: boolean } {
  const { document } = parseHTML(html);
  const directives = Array.from(document.querySelectorAll('meta[name][content]'))
    .filter((meta) => /^(robots|browserpaw)$/i.test(meta.getAttribute('name') ?? ''))
    .map((meta) => meta.getAttribute('content'));
  if (/\b(?:nofollow|none)\b/i.test([headers['x-robots-tag'], ...directives].join(' '))) {
    skipped.nofollow++;
    return { links: [], truncated: false };
  }
  const base = resolveDocumentBase(document, finalUrl);
  const root =
    document.querySelector('main, [role="main"]') ??
    document.querySelector('article') ??
    document.body ??
    document.documentElement;
  const directory = new URL('.', finalUrl);
  const candidates = new Map<string, { url: URL; rank: number }>();
  let inspected = 0;
  let walked = 0;
  let truncated = false;
  const consider = (link: Element, next: boolean) => {
    if (
      /\b(nofollow|sponsored|ugc)\b/i.test(link.getAttribute('rel') ?? '') ||
      link.hasAttribute('download') ||
      link.closest('form, [inert], [hidden], [aria-hidden="true" i], template, noscript')
    ) {
      skipped.nofollow++;
      return;
    }
    const href = link.getAttribute('href')?.trim();
    if (!href || href.startsWith('#') || href.length > 2048) return;
    const url = URL.parse(href, base);
    if (!url) return;
    stripTracking(url);
    if (!publicTarget(url, directory)) {
      skipped.outOfScope++;
      return;
    }
    const canonical = crawlCanonicalKey(url.href);
    if (known.has(canonical) || visited.has(canonical)) {
      skipped.duplicate++;
      return;
    }
    if (!allowed(url)) {
      skipped.robots++;
      return;
    }
    const boilerplate = link.closest(
      'header, footer, aside, nav, [role="navigation"], [role="contentinfo"]',
    );
    const rank = next
      ? 0
      : (url.pathname.startsWith(directory.pathname) ? 1 : 2) + (boilerplate ? 2 : 0);
    const previous = candidates.get(canonical);
    if (previous) {
      skipped.duplicate++;
      if (previous.rank <= rank) return;
    }
    candidates.set(canonical, { url, rank });
  };
  for (const link of Array.from(document.querySelectorAll('link[rel][href]'))) {
    if (!/\bnext\b/i.test(link.getAttribute('rel') ?? '')) continue;
    if (++inspected > MAX_PAGE_LINKS) {
      truncated = true;
      break;
    }
    consider(link, true);
  }
  let node: Element | null = document.documentElement;
  while (node) {
    if (++walked > MAX_PAGE_NODES || inspected > MAX_PAGE_LINKS) {
      truncated = true;
      break;
    }
    const tag = node.localName;
    if (tag === 'a' && node.hasAttribute('href')) {
      const next = /\bnext\b/i.test(node.getAttribute('rel') ?? '');
      if (next || root.contains(node)) {
        if (++inspected > MAX_PAGE_LINKS) {
          truncated = true;
          break;
        }
        consider(node, next);
      }
    }
    if (
      node.firstElementChild &&
      !['template', 'script', 'style', 'noscript', 'svg'].includes(tag)
    ) {
      node = node.firstElementChild;
    } else {
      while (node && !node.nextElementSibling) node = node.parentElement;
      node = node?.nextElementSibling ?? null;
    }
  }
  const links = Array.from(candidates.values())
    .sort((left, right) => left.rank - right.rank)
    .map((candidate) => candidate.url);
  return { links, truncated };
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
  let frontierTruncated = false;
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
      ...(frontierTruncated ? { frontierTruncated: true } : {}),
      partial:
        pages.length > 0 &&
        (!complete || failures.length > 0 || (frontierTruncated && stopReason === 'EXHAUSTED')),
      citations: pages.map((page, index) => ({
        index: index + 1,
        title: page.title ?? page.finalUrl,
        url: page.finalUrl,
        canonicalUrl: canonicalizeSearchUrl(page.finalUrl)!.url,
        domain: new URL(page.finalUrl).hostname,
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
  const policies = new Map<string, ReturnType<typeof robotsParser> | null>();
  let nextRequest = now();
  const ensurePolicy = async (origin: string, checkSignal: AbortSignal) => {
    requireGatewayTarget(new URL(origin).hostname, 'webfetch');
    if (policies.has(origin)) return policies.get(origin);
    policies.set(origin, null);
    const robotsUrl = new URL('/robots.txt', origin);
    try {
      const robots = await fetchWebPage(
        robotsUrl.href,
        {
          headers: HEADERS,
          timeoutMs: Math.min(remaining(), 8_000),
          maxBytes: 512_000,
          signal: checkSignal,
          throttleHops: true,
        },
        {
          ...deps,
          validateUrl(target, validationSignal) {
            requireGatewayTarget(target.hostname, 'webfetch');
            if (!publicTarget(target, seed) || target.pathname !== '/robots.txt' || target.search)
              throw new WebfetchError('Unsafe robots redirect.', 'RESTRICTED_URL');
            return deps.validateUrl?.(target, validationSignal);
          },
        },
      );
      const absent = [404, 410].includes(robots.status);
      const text = absent ? '' : Buffer.from(robots.body).toString('utf8');
      if (
        !absent &&
        (robots.status !== 200 ||
          /<(?:!doctype|html|body|script)\b/i.test(text) ||
          (text.trim() && !/^\s*(?:user-agent\s*:|sitemap\s*:|#)/im.test(text)))
      )
        return null;
      const policy = robotsParser(robotsUrl.href, text);
      policies.set(origin, policy);
      nextRequest = Math.max(nextRequest, now() + crawlDelay(policy));
      return policy;
    } catch {
      return null;
    }
  };
  const crawlDelay = (policy: ReturnType<typeof robotsParser>) =>
    Math.max(250, Math.ceil((policy.getCrawlDelay(AGENT) ?? 0) * 1000));
  const allowed = (url: URL) =>
    !policies.has(url.origin) || policies.get(url.origin)?.isAllowed(url.href, AGENT) === true;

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
    const targetUrl = new URL(target.url);
    const policy = await ensurePolicy(targetUrl.origin, combined);
    if (!policy) {
      if (!target.depth) return finish('ROBOTS_UNAVAILABLE');
      failures.push({ ...target, code: 'ROBOTS_UNAVAILABLE' });
      continue;
    }
    if (!allowed(targetUrl)) {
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
          timeoutMs: remaining(),
        },
        combined,
        {
          ...deps,
          async validateUrl(url, checkSignal) {
            requireGatewayTarget(url.hostname, 'webfetch');
            if (!publicTarget(url, seed))
              throw new WebfetchError('Crawl redirect is out of scope.', 'RESTRICTED_URL');
            const redirectPolicy = await ensurePolicy(url.origin, checkSignal);
            if (!redirectPolicy || !allowed(url)) {
              skipped.robots++;
              throw new WebfetchError('Crawl redirect blocked by robots policy.', 'RESTRICTED_URL');
            }
            const canonical = crawlCanonicalKey(url.href);
            if (visited.has(canonical) && canonical !== key)
              throw new WebfetchError('Crawl redirect already visited.', 'RESTRICTED_URL');
            visited.add(canonical);
            const wait = nextRequest - now();
            if (wait >= remaining())
              throw new WebfetchError('Crawl delay exceeds remaining time.', 'TIMEOUT');
            if (wait > 0) await delay(wait, undefined, { signal: checkSignal });
            await deps.validateUrl?.(url, checkSignal);
            nextRequest = now() + crawlDelay(redirectPolicy);
          },
          onHtml(html, url, headers) {
            if (target.depth < depth && pages.length + failures.length + 1 < limit) {
              const frontier = collectLinks(html, url, headers, skipped, known, visited, allowed);
              links = frontier.links;
              frontierTruncated ||= frontier.truncated;
            }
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
        if (queue.length >= MAX_QUEUE) {
          frontierTruncated = true;
          break;
        }
        known.add(crawlCanonicalKey(link.href));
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
