import type { MergedSearchCandidate } from './dedupe';
import type { SearchCoreResultItem } from './types';

const RRF_K = 60;
const RELEVANCE_WEIGHT = 0.08;
const FRESHNESS_WEIGHT = 0.025;
const MULTI_SOURCE_BONUS = 0.015;
const SNIPPET_BONUS = 0.008;
const HTTPS_BONUS = 0.004;

const QUERY_STOPWORDS = new Set([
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
  'be',
  'as',
  'from',
  'that',
  'this',
  'it',
  'was',
  'were',
  'not',
  'no',
  'but',
]);

export function tokenizeSearchQuery(query: string): string[] {
  const withoutSite = query.replace(/\bsite:\S+/gi, ' ');
  const tokens = new Set<string>();
  for (const word of withoutSite.toLowerCase().match(/[a-z0-9][a-z0-9._+-]*/g) ?? []) {
    if (word.length < 2 || QUERY_STOPWORDS.has(word)) continue;
    tokens.add(word);
  }
  for (const run of withoutSite.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? []) {
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    tokens.add(run);
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return [...tokens];
}

function computeRelevanceScore(
  candidate: MergedSearchCandidate,
  tokens: readonly string[],
): number {
  if (tokens.length === 0) return 0;
  const title = candidate.title.toLowerCase();
  const snippet = candidate.snippet.toLowerCase();
  const domain = candidate.domain.toLowerCase();
  let matched = 0;
  for (const token of tokens) {
    if (title.includes(token)) matched += 1;
    else if (snippet.includes(token)) matched += 0.6;
    else if (domain.includes(token)) matched += 0.5;
  }
  return Number((matched / tokens.length).toFixed(4));
}

function computeFreshnessScore(publishedAt: string | undefined, nowMs: number): number {
  if (!publishedAt) return 0;
  const parsed = Date.parse(publishedAt);
  if (!Number.isFinite(parsed)) return 0;
  const ageDays = Math.max(0, (nowMs - parsed) / 86_400_000);
  if (ageDays <= 1) return 1;
  if (ageDays <= 7) return 0.85;
  if (ageDays <= 30) return 0.6;
  if (ageDays <= 180) return 0.35;
  if (ageDays <= 365) return 0.15;
  return 0.05;
}

export interface RankFusionOptions {
  query: string;
  limit: number;
  domainDiversityCap: number;
  explicitSite?: string;
  nowMs: number;
  providerWeight: (providerId: string) => number;
  providerHealthFactor: (providerId: string) => number;
}

export function fuseAndRankCandidates(
  candidates: readonly MergedSearchCandidate[],
  options: RankFusionOptions,
): SearchCoreResultItem[] {
  const tokens = tokenizeSearchQuery(options.query);
  const scored = candidates.map((candidate) => {
    let rrf = 0;
    for (const source of candidate.sources) {
      const rank = Math.max(1, source.rankInSource ?? 10);
      const weight = options.providerWeight(source.id);
      const health = options.providerHealthFactor(source.id);
      rrf += (weight * health) / (RRF_K + rank);
    }
    const relevanceScore = computeRelevanceScore(candidate, tokens);
    const freshnessScore = computeFreshnessScore(candidate.publishedAt, options.nowMs);
    const multiSourceBonus = Math.max(0, candidate.sources.length - 1) * MULTI_SOURCE_BONUS;
    const qualityBonus =
      (candidate.snippet ? SNIPPET_BONUS : 0) +
      (candidate.canonicalUrl.startsWith('https:') ? HTTPS_BONUS : 0);
    const totalScore = Number(
      (
        rrf +
        relevanceScore * RELEVANCE_WEIGHT +
        freshnessScore * FRESHNESS_WEIGHT +
        multiSourceBonus +
        qualityBonus
      ).toFixed(6),
    );
    return { candidate, totalScore, relevanceScore, freshnessScore };
  });

  // Strictly order-independent deterministic comparator:
  // score desc -> corroborating sources desc -> canonical URL asc.
  scored.sort((left, right) => {
    if (right.totalScore !== left.totalScore) return right.totalScore - left.totalScore;
    if (right.candidate.sources.length !== left.candidate.sources.length) {
      return right.candidate.sources.length - left.candidate.sources.length;
    }
    return left.candidate.canonicalUrl.localeCompare(right.candidate.canonicalUrl);
  });

  const targetLimit = Math.max(0, options.limit);
  const enforceDiversity = !options.explicitSite;
  const cap = Math.max(1, options.domainDiversityCap);
  const domainCounts = new Map<string, number>();
  const selected: typeof scored = [];
  const overflow: typeof scored = [];

  for (const entry of scored) {
    if (!enforceDiversity) {
      selected.push(entry);
      if (selected.length >= targetLimit) break;
      continue;
    }
    const count = domainCounts.get(entry.candidate.domain) ?? 0;
    if (count < cap) {
      domainCounts.set(entry.candidate.domain, count + 1);
      selected.push(entry);
      if (selected.length >= targetLimit) break;
    } else {
      overflow.push(entry);
    }
  }

  // If diversity cap left fewer results than limit, fill from overflow in deterministic rank order.
  for (const entry of overflow) {
    if (selected.length >= targetLimit) break;
    selected.push(entry);
  }

  return selected.map((entry, idx) => ({
    rank: idx + 1,
    title: entry.candidate.title,
    url: entry.candidate.url,
    canonicalUrl: entry.candidate.canonicalUrl,
    domain: entry.candidate.domain,
    snippet: entry.candidate.snippet,
    ...(entry.candidate.publishedAt ? { publishedAt: entry.candidate.publishedAt } : {}),
    score: entry.totalScore,
    freshnessScore: entry.freshnessScore,
    relevanceScore: entry.relevanceScore,
    provider: entry.candidate.primaryProvider,
    sources: entry.candidate.sources,
    coverage: 'public_http',
    extractionStatus: 'not_requested',
  }));
}

export function selectItemsForContentFetch(
  items: readonly SearchCoreResultItem[],
  count: number,
  maxPerDomain = 2,
): SearchCoreResultItem[] {
  if (count <= 0 || items.length === 0) return [];
  const targetCount = Math.min(count, items.length);
  const buckets = new Map<string, SearchCoreResultItem[]>();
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

  const selected: SearchCoreResultItem[] = [];
  const selectedRanks = new Set<number>();
  for (let round = 0; round < maxPerDomain && selected.length < targetCount; round += 1) {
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
