import { isIP } from 'node:net';
import {
  isCloudMetadataUrl,
  isPrivateOrLoopbackIp,
  isRestrictedChromeUrl,
  isSearchCoreApiProvider,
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

const TITLE_STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'of',
  'to',
  'in',
  'for',
  'on',
  'with',
  'by',
  'at',
  'is',
  'are',
  'how',
  'what',
]);

const MULTILINGUAL_WORD_PATTERN =
  /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}0-9][\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{M}0-9._+-]*/gu;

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

  parsed.hash = '';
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
  return `${host}${port}${parsed.pathname}${parsed.search}`;
}

function normalizeTitleTokens(title: string): Set<string> {
  const tokens = new Set<string>();
  const lower = title.normalize('NFKC').toLowerCase();
  for (const raw of lower.match(MULTILINGUAL_WORD_PATTERN) ?? []) {
    const word = raw.replace(/[._-]+$/, '');
    if (word.length < 2 || TITLE_STOPWORDS.has(word)) continue;
    tokens.add(word);
  }
  for (const kana of lower.match(/[\u30a0-\u30ffー]{2,}|[\u3040-\u309f]{2,}/g) ?? []) {
    tokens.add(kana);
  }
  for (const hangul of lower.match(/[\uac00-\ud7af]{2,}/g) ?? []) {
    tokens.add(hangul);
  }
  for (const run of lower.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? []) {
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return tokens;
}

function jaccardSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const token of left) {
    if (right.has(token)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  return union > 0 ? intersection / union : 0;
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
  titleTokens: Set<string>;
  snippetTokens: Set<string>;
  duplicateHitsMerged: number;
}

function makeSourceIdentity(hit: RawSourceHit): SearchCoreSourceIdentity {
  return {
    kind: isSearchCoreApiProvider(hit.provider) ? 'api' : 'keyless',
    id: hit.provider,
    label: hit.provider,
    ...(hit.rankInSource !== undefined ? { rankInSource: hit.rankInSource } : {}),
    ...(hit.keyProfileId ? { keyProfileId: hit.keyProfileId } : {}),
  };
}

function mergeHitIntoCandidate(
  existing: MergedSearchCandidate,
  hit: RawSourceHit,
  canonical: { url: string; domain: string },
  title: string,
  snippet: string,
): void {
  existing.duplicateHitsMerged += 1;
  if (canonical.url.startsWith('https:') && !existing.url.startsWith('https:')) {
    existing.url = canonical.url;
    existing.canonicalUrl = canonical.url;
    existing.domain = canonical.domain;
  }
  if (
    snippet.length > existing.snippet.length ||
    (snippet.length === existing.snippet.length && snippet.localeCompare(existing.snippet) < 0)
  ) {
    existing.snippet = snippet;
    existing.snippetTokens = normalizeTitleTokens(snippet);
  }
  const existingShort = existing.title.length < 18;
  const incomingShort = title.length < 18;
  if (
    (existingShort && !incomingShort) ||
    (existingShort === incomingShort &&
      (title.length > existing.title.length ||
        (title.length === existing.title.length && title.localeCompare(existing.title) < 0)))
  ) {
    existing.title = title;
    existing.titleTokens = normalizeTitleTokens(title);
  }
  if (
    hit.publishedAt &&
    (!existing.publishedAt || hit.publishedAt.localeCompare(existing.publishedAt) < 0)
  ) {
    existing.publishedAt = hit.publishedAt;
  }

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

function isNearDuplicate(
  existing: MergedSearchCandidate,
  domain: string,
  titleTokens: ReadonlySet<string>,
  snippetTokens: ReadonlySet<string>,
): boolean {
  if (titleTokens.size < 3 || existing.titleTokens.size < 3) return false;
  const titleSim = jaccardSimilarity(existing.titleTokens, titleTokens);
  if (existing.domain === domain && titleSim >= 0.8) {
    return true;
  }
  if (titleSim >= 0.92 && snippetTokens.size >= 4 && existing.snippetTokens.size >= 4) {
    const snippetSim = jaccardSimilarity(existing.snippetTokens, snippetTokens);
    if (snippetSim >= 0.65) return true;
  }
  return false;
}

export function deduplicateAndMergeHits(hits: readonly RawSourceHit[]): {
  candidates: MergedSearchCandidate[];
  dedupedCount: number;
} {
  const byCanonicalKey = new Map<string, MergedSearchCandidate>();
  const candidates: MergedSearchCandidate[] = [];
  let dedupedCount = 0;

  // Normalize and pre-sort valid hits deterministically so exact & near-duplicate
  // clustering is 100% invariant to upstream source arrival order.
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
    const leftApi = isSearchCoreApiProvider(left.hit.provider) ? 0 : 1;
    const rightApi = isSearchCoreApiProvider(right.hit.provider) ? 0 : 1;
    if (leftApi !== rightApi) return leftApi - rightApi;
    const leftRank = left.hit.rankInSource ?? 999;
    const rightRank = right.hit.rankInSource ?? 999;
    if (leftRank !== rightRank) return leftRank - rightRank;
    if (left.canonical.url.length !== right.canonical.url.length) {
      return left.canonical.url.length - right.canonical.url.length;
    }
    const urlCmp = left.canonical.url.localeCompare(right.canonical.url);
    if (urlCmp !== 0) return urlCmp;
    const providerCmp = left.hit.provider.localeCompare(right.hit.provider);
    if (providerCmp !== 0) return providerCmp;
    const titleCmp = left.title.localeCompare(right.title);
    if (titleCmp !== 0) return titleCmp;
    return left.snippet.localeCompare(right.snippet);
  });

  for (const { hit, canonical, title, snippet } of normalizedHits) {
    const key = canonicalUrlKey(canonical.url);
    const exact = byCanonicalKey.get(key);
    if (exact) {
      dedupedCount += 1;
      mergeHitIntoCandidate(exact, hit, canonical, title, snippet);
      continue;
    }

    const titleTokens = normalizeTitleTokens(title);
    const snippetTokens = normalizeTitleTokens(snippet);
    const near = candidates.find((candidate) =>
      isNearDuplicate(candidate, canonical.domain, titleTokens, snippetTokens),
    );
    if (near) {
      dedupedCount += 1;
      mergeHitIntoCandidate(near, hit, canonical, title, snippet);
      byCanonicalKey.set(key, near);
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
      titleTokens,
      snippetTokens,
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
    candidate.primaryProvider = candidate.sources[0]?.id ?? candidate.primaryProvider;
  }

  return { candidates, dedupedCount };
}
