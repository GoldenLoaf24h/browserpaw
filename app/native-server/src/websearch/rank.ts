import { isIP } from 'node:net';
import {
  isCloudMetadataUrl,
  isPrivateOrLoopbackIp,
  isRestrictedChromeUrl,
} from 'chrome-mcp-shared';
import type { RawSearchHit, WebsearchResultItem } from './types';

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'spm',
  'ref_src',
  'ref_url',
  'igshid',
  'yclid',
  'mkt_tok',
  'source',
  'share',
  'si',
  'feature',
  'ved',
  'ei',
  'sa',
  'usg',
  'oq',
  'gs_lcrp',
  'fb_action_ids',
  'gbraid',
  'wbraid',
  'ck_subscriber_id',
  's_cid',
  '_ga',
  '_gl',
]);

const LOCAL_HOST_SUFFIXES = ['.localhost', '.local', '.lan', '.internal', '.home.arpa'];
const RERANK_K = 6;
const COVERAGE_WEIGHT = 0.12;
const SNIPPET_BONUS = 0.03;
const HTTPS_BONUS = 0.01;
const TOKEN_STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'how',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'site',
  'that',
  'the',
  'this',
  'to',
  'was',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'with',
]);

function isTrackingParam(name: string, value: string): boolean {
  const lowered = name.toLowerCase();
  if (lowered.startsWith('utm_') || TRACKING_PARAMS.has(lowered)) return true;
  // Keep numeric `ref` values (often real anchors/ids) while dropping share-style refs.
  if (lowered === 'ref') return !/^\d+$/.test(value.trim());
  return false;
}

function isDisallowedResultUrl(parsed: URL): boolean {
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
  if (isRestrictedChromeUrl(parsed.href) || isCloudMetadataUrl(parsed.href)) return true;
  const host = parsed.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host || host === 'localhost') return true;
  if (LOCAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  if (isIP(host) && isPrivateOrLoopbackIp(host)) return true;
  return false;
}

export function canonicalizeSearchUrl(rawUrl: string): { url: string; domain: string } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (isDisallowedResultUrl(parsed)) return null;

  parsed.hash = '';
  const keptEntries: Array<[string, string]> = [];
  for (const [paramName, paramValue] of parsed.searchParams.entries()) {
    if (isTrackingParam(paramName, paramValue)) continue;
    keptEntries.push([paramName, paramValue]);
  }
  parsed.search = '';
  for (const [paramName, paramValue] of keptEntries) {
    parsed.searchParams.append(paramName, paramValue);
  }
  parsed.searchParams.sort();

  const domain = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const href =
    parsed.pathname === '/' && !parsed.search ? parsed.href.replace(/\/$/, '') : parsed.href;
  return { url: href, domain };
}

function dedupeKey(canonicalUrl: string): string {
  try {
    const parsed = new URL(canonicalUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const normalizedPath = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${host}${normalizedPath}${parsed.search}`;
  } catch {
    return canonicalUrl.toLowerCase();
  }
}

export function normalizeAndDedupeHits(
  hits: readonly RawSearchHit[],
  limit: number,
  query?: string,
): WebsearchResultItem[] {
  const seen = new Map<string, WebsearchResultItem>();
  const ordered: WebsearchResultItem[] = [];

  for (const hit of hits) {
    const canonical = canonicalizeSearchUrl(hit.url);
    if (!canonical) continue;
    const title = hit.title.replace(/\s+/g, ' ').trim();
    const snippet = hit.snippet.replace(/\s+/g, ' ').trim();
    if (!title) continue;

    const key = dedupeKey(canonical.url);
    const existing = seen.get(key);
    if (existing) {
      if (canonical.url.startsWith('https:') && !existing.url.startsWith('https:')) {
        existing.url = canonical.url;
        existing.domain = canonical.domain;
      }
      if (snippet.length > existing.snippet.length) existing.snippet = snippet;
      if (!existing.publishedAt && hit.publishedAt) existing.publishedAt = hit.publishedAt;
      continue;
    }

    const item: WebsearchResultItem = {
      rank: ordered.length + 1,
      title,
      url: canonical.url,
      domain: canonical.domain,
      snippet,
      ...(hit.publishedAt ? { publishedAt: hit.publishedAt } : {}),
      provider: hit.provider,
    };
    seen.set(key, item);
    ordered.push(item);
  }

  const ranked = query && query.trim() ? rerankByRelevance(ordered, query) : ordered;
  const limited = ranked.slice(0, Math.max(0, limit));
  return limited.map((item, index) => ({ ...item, rank: index + 1 }));
}

function tokenizeQuery(query: string): string[] {
  const withoutSite = query.replace(/\bsite:\S+/gi, ' ');
  const tokens = new Set<string>();
  for (const word of withoutSite.toLowerCase().match(/[a-z0-9][a-z0-9._+-]*/g) ?? []) {
    if (word.length < 2 || TOKEN_STOPWORDS.has(word)) continue;
    tokens.add(word);
  }
  for (const run of withoutSite.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? []) {
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    tokens.add(run);
    for (let index = 0; index < run.length - 1; index++) {
      tokens.add(run.slice(index, index + 2));
    }
  }
  return [...tokens];
}

function coverageScore(item: WebsearchResultItem, tokens: readonly string[]): number {
  if (tokens.length === 0) return 0;
  const title = item.title.toLowerCase();
  const snippet = item.snippet.toLowerCase();
  const domain = item.domain.toLowerCase();
  let matched = 0;
  for (const token of tokens) {
    if (title.includes(token)) matched += 1;
    else if (snippet.includes(token)) matched += 0.6;
    else if (domain.includes(token)) matched += 0.5;
  }
  return matched / tokens.length;
}

function rerankByRelevance(
  items: readonly WebsearchResultItem[],
  query: string,
): WebsearchResultItem[] {
  const tokens = tokenizeQuery(query);
  const scored = items.map((item, index) => {
    let score = 1 / (RERANK_K + index);
    score += coverageScore(item, tokens) * COVERAGE_WEIGHT;
    if (item.snippet) score += SNIPPET_BONUS;
    if (item.url.startsWith('https:')) score += HTTPS_BONUS;
    return { item, index, score };
  });
  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    if (left.index !== right.index) return left.index - right.index;
    return left.item.url.localeCompare(right.item.url);
  });
  return scored.map((entry) => entry.item);
}

export function selectItemsForFetch(
  items: readonly WebsearchResultItem[],
  count: number,
  maxPerDomain = 2,
): WebsearchResultItem[] {
  if (count <= 0 || items.length === 0) return [];
  const targetCount = Math.min(count, items.length);
  const buckets = new Map<string, WebsearchResultItem[]>();
  const domainOrder: string[] = [];

  for (const item of items) {
    let bucket = buckets.get(item.domain);
    if (!bucket) {
      bucket = [];
      buckets.set(item.domain, bucket);
      domainOrder.push(item.domain);
    }
    bucket.push(item);
  }

  const selected: WebsearchResultItem[] = [];
  const selectedRanks = new Set<number>();
  for (let round = 0; round < maxPerDomain && selected.length < targetCount; round++) {
    for (const domain of domainOrder) {
      const candidate = buckets.get(domain)?.[round];
      if (!candidate) continue;
      selected.push(candidate);
      selectedRanks.add(candidate.rank);
      if (selected.length >= targetCount) break;
    }
  }

  if (selected.length < targetCount) {
    for (const item of items) {
      if (selectedRanks.has(item.rank)) continue;
      selected.push(item);
      selectedRanks.add(item.rank);
      if (selected.length >= targetCount) break;
    }
  }

  return selected;
}
