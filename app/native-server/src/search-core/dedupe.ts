import { isIP } from 'node:net';
import {
  isCloudMetadataUrl,
  isPrivateOrLoopbackIp,
  isRestrictedChromeUrl,
  isSearchCoreApiProviderId,
} from 'chrome-mcp-shared';
import type { RawSourceHit, SearchCoreSourceIdentity } from './types';

const TRACKING_EXACT_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'spm',
  'spm_id_from',
  'from_spmid',
  'vd_source',
  'srsltid',
  'ref_src',
  'ref_url',
  'igshid',
  'yclid',
  'mkt_tok',
  '_hsenc',
  '_hsmi',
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

export function canonicalizeSearchUrl(rawUrl: string): { url: string; domain: string } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (isRestrictedChromeUrl(parsed.href) || isCloudMetadataUrl(parsed.href)) return null;
  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !bareHost ||
    bareHost === 'localhost' ||
    LOCAL_HOST_SUFFIXES.some((suffix) => bareHost.endsWith(suffix)) ||
    (isIP(bareHost) !== 0 && isPrivateOrLoopbackIp(bareHost))
  ) {
    return null;
  }

  if (
    parsed.hash === '#top' ||
    /^#(?:[?&]|[^#]*\b(?:token|password|session|key)=)/i.test(parsed.hash)
  )
    parsed.hash = '';
  else parsed.hash = parsed.hash.split(':~:text=')[0];
  parsed.hostname = parsed.hostname.toLowerCase();
  if (
    (parsed.protocol === 'http:' && parsed.port === '80') ||
    (parsed.protocol === 'https:' && parsed.port === '443')
  ) {
    parsed.port = '';
  }

  const keptParams: Array<[string, string]> = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith('utm_') || TRACKING_EXACT_PARAMS.has(lowerKey)) continue;
    keptParams.push([key, value]);
  }
  keptParams.sort(([leftKey, leftValue], [rightKey, rightValue]) => {
    if (leftKey !== rightKey) return leftKey.localeCompare(rightKey);
    return leftValue.localeCompare(rightValue);
  });

  parsed.search = '';
  for (const [key, value] of keptParams) {
    parsed.searchParams.append(key, value);
  }

  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  }

  const domain = parsed.hostname.replace(/^www\./, '');
  return { url: parsed.href, domain };
}

function canonicalUrlKey(canonicalUrl: string): string {
  const parsed = new URL(canonicalUrl);
  const host = parsed.hostname.replace(/^www\./, '');
  const port = parsed.port ? `:${parsed.port}` : '';
  return `${host}${port}${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export interface MergedSearchCandidate {
  title: string;
  url: string;
  canonicalUrl: string;
  domain: string;
  snippet: string;
  publishedAt?: string;
  primaryProvider: string;
  sources: SearchCoreSourceIdentity[];
  duplicateHitsMerged: number;
}

function makeSourceIdentity(hit: RawSourceHit): SearchCoreSourceIdentity {
  return {
    kind: isSearchCoreApiProviderId(hit.provider) ? 'api' : 'keyless',
    id: hit.provider,
    label: hit.provider,
    ...(hit.rankInSource !== undefined ? { rankInSource: hit.rankInSource } : {}),
    ...(hit.keyProfileId ? { keyProfileId: hit.keyProfileId } : {}),
  };
}

function mergeHitIntoCandidate(existing: MergedSearchCandidate, hit: RawSourceHit): void {
  existing.duplicateHitsMerged += 1;
  const sourceEntry = makeSourceIdentity(hit);
  const priorSource = existing.sources.find(
    (entry) => entry.kind === sourceEntry.kind && entry.id === sourceEntry.id,
  );
  if (!priorSource) {
    existing.sources.push(sourceEntry);
  } else if (
    sourceEntry.rankInSource !== undefined &&
    (priorSource.rankInSource === undefined || sourceEntry.rankInSource < priorSource.rankInSource)
  ) {
    priorSource.rankInSource = sourceEntry.rankInSource;
  }
}

export function deduplicateAndMergeHits(hits: readonly RawSourceHit[]): {
  candidates: MergedSearchCandidate[];
  dedupedCount: number;
} {
  const byCanonicalKey = new Map<string, MergedSearchCandidate>();
  const candidates: MergedSearchCandidate[] = [];
  let dedupedCount = 0;

  const normalizedHits: Array<{
    hit: RawSourceHit;
    canonical: { url: string; domain: string };
    title: string;
    snippet: string;
  }> = [];
  for (const hit of hits) {
    const canonical = canonicalizeSearchUrl(hit.url);
    if (!canonical) continue;
    const title = hit.title.replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const snippet = hit.snippet.replace(/\s+/g, ' ').trim();
    normalizedHits.push({ hit, canonical, title, snippet });
  }
  normalizedHits.sort((left, right) => {
    const leftHttps = left.canonical.url.startsWith('https:') ? 0 : 1;
    const rightHttps = right.canonical.url.startsWith('https:') ? 0 : 1;
    if (leftHttps !== rightHttps) return leftHttps - rightHttps;
    const leftApi = isSearchCoreApiProviderId(left.hit.provider) ? 0 : 1;
    const rightApi = isSearchCoreApiProviderId(right.hit.provider) ? 0 : 1;
    if (leftApi !== rightApi) return leftApi - rightApi;
    const leftRank = left.hit.rankInSource ?? 999;
    const rightRank = right.hit.rankInSource ?? 999;
    if (leftRank !== rightRank) return leftRank - rightRank;
    if (left.canonical.url.length !== right.canonical.url.length) {
      return left.canonical.url.length - right.canonical.url.length;
    }
    const urlCmp = left.canonical.url.localeCompare(right.canonical.url);
    if (urlCmp !== 0) return urlCmp;
    if (Boolean(left.snippet) !== Boolean(right.snippet)) return left.snippet ? -1 : 1;
    if (Boolean(left.hit.publishedAt) !== Boolean(right.hit.publishedAt))
      return left.hit.publishedAt ? -1 : 1;
    const providerCmp = left.hit.provider.localeCompare(right.hit.provider);
    if (providerCmp !== 0) return providerCmp;
    const titleCmp = left.title.localeCompare(right.title);
    if (titleCmp !== 0) return titleCmp;
    return (
      left.snippet.localeCompare(right.snippet) ||
      (left.hit.publishedAt ?? '').localeCompare(right.hit.publishedAt ?? '')
    );
  });

  for (const { hit, canonical, title, snippet } of normalizedHits) {
    const key = canonicalUrlKey(canonical.url);
    const exact = byCanonicalKey.get(key);
    if (exact) {
      dedupedCount += 1;
      mergeHitIntoCandidate(exact, hit);
      continue;
    }

    const created: MergedSearchCandidate = {
      title,
      url: canonical.url,
      canonicalUrl: canonical.url,
      domain: canonical.domain,
      snippet,
      ...(hit.publishedAt ? { publishedAt: hit.publishedAt } : {}),
      primaryProvider: hit.provider,
      sources: [makeSourceIdentity(hit)],
      duplicateHitsMerged: 0,
    };
    byCanonicalKey.set(key, created);
    candidates.push(created);
  }

  // Sort sources deterministically inside each merged candidate so arrival order never alters output.
  for (const candidate of candidates) {
    candidate.sources.sort((a, b) => {
      const rankA = a.rankInSource ?? 999;
      const rankB = b.rankInSource ?? 999;
      if (rankA !== rankB) return rankA - rankB;
      return a.id.localeCompare(b.id);
    });
  }

  return { candidates, dedupedCount };
}
