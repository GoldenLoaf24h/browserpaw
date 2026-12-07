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
]);

const LOCAL_HOST_SUFFIXES = ['.localhost', '.local', '.lan', '.internal', '.home.arpa'];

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
    const lowered = paramName.toLowerCase();
    if (lowered.startsWith('utm_') || TRACKING_PARAMS.has(lowered)) continue;
    keptEntries.push([paramName, paramValue]);
  }
  parsed.search = '';
  for (const [paramName, paramValue] of keptEntries) {
    parsed.searchParams.append(paramName, paramValue);
  }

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
      if (!existing.snippet && snippet) existing.snippet = snippet;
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
    if (ordered.length >= limit) break;
  }

  return ordered;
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
