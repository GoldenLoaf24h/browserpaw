import type { MergedSearchCandidate } from './dedupe';
import type { SearchCoreResultItem } from './types';

const RRF_K = 24;
const RELEVANCE_WEIGHT = 0.08;
const FRESHNESS_WEIGHT = 0.002;
const MULTI_SOURCE_BONUS = 0.008;
const SNIPPET_BONUS = 0.008;
const HTTPS_BONUS = 0.004;
const LOCALE_PREFIX = /^\/([a-z]{2}-(?:[a-z]{4}(?:-(?:[a-z]{2}|\d{3}))?|[a-z]{2}|\d{3}))\//i;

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

const CHINESE_QUERY_FILLERS = /请问|为什么|怎么|如何|什么|哪些|[的了吗呢吧啊]/g;
const WORD_TOKEN_PATTERN =
  /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}0-9][\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{M}0-9._+-]*/gu;

function normalizeTerms(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/([a-z])[-_\s‐‑–]+(?=\d)/g, '$1')
    .replace(/(\d)[-_‐‑–](?=\d)/g, '$1.');
}

export function tokenizeSearchQuery(query: string): string[] {
  const withoutSite = normalizeTerms(query.replace(/\bsite:\S+/gi, ' '));
  const tokens = new Set<string>();
  for (const raw of withoutSite.match(WORD_TOKEN_PATTERN) ?? []) {
    const word = raw.replace(/[._-]+$/, '');
    if (word.length < 2 || QUERY_STOPWORDS.has(word)) continue;
    tokens.add(word);
  }
  for (const kana of withoutSite.match(/[\u30a0-\u30ffー]{2,}|[\u3040-\u309f]{2,}/g) ?? []) {
    tokens.add(kana);
    if (kana.length > 3) {
      for (let i = 0; i < kana.length - 1; i += 1) {
        tokens.add(kana.slice(i, i + 2));
      }
    }
  }
  for (const hangul of withoutSite.match(/[\uac00-\ud7af]{2,}/g) ?? []) {
    tokens.add(hangul);
    if (hangul.length > 2) {
      for (let i = 0; i < hangul.length - 1; i += 1) {
        tokens.add(hangul.slice(i, i + 2));
      }
    }
  }
  for (const run of withoutSite.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? []) {
    const segments = run
      .split(CHINESE_QUERY_FILLERS)
      .map((part) => part.trim())
      .filter(Boolean);
    const effectiveSegments = segments.length > 0 ? segments : [run];
    for (const seg of effectiveSegments) {
      if (seg.length === 1) {
        if (run.length === 1) tokens.add(seg);
        continue;
      }
      if (seg.length <= 4) {
        tokens.add(seg);
      }
      if (seg.length >= 3) {
        for (let i = 0; i < seg.length - 1; i += 1) {
          tokens.add(seg.slice(i, i + 2));
        }
      }
    }
  }
  return [...tokens];
}

function containsTerm(text: string, term: string): boolean {
  const start = text.indexOf(term);
  if (start < 0) return false;
  if (/^[a-z]{1,3}$/.test(term)) {
    return new RegExp(`(?:^|[^a-z0-9])${term}(?:$|[^a-z0-9])`).test(text);
  }
  if (!/\d/.test(term)) return true;
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?![0-9]|\\.[0-9])`).test(text);
}

function computeRelevanceScore(
  candidate: MergedSearchCandidate,
  tokens: readonly string[],
): number {
  if (tokens.length === 0) return 0;
  const title = normalizeTerms(candidate.title);
  const snippet = normalizeTerms(candidate.snippet);
  const domain = candidate.domain.toLowerCase();
  let matched = 0;
  for (const token of tokens) {
    if (containsTerm(title, token)) matched += 1;
    else if (containsTerm(snippet, token)) matched += 0.6;
    else if (containsTerm(domain, token)) matched += 0.5;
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
  lang?: string;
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
  const versions = tokens.filter((token) => /\d+\.\d+/.test(token));
  const scored = candidates.map((candidate) => {
    let rrf = 0;
    for (const source of candidate.sources) {
      const rank = Math.max(1, source.rankInSource ?? 10);
      const weight = options.providerWeight(source.id);
      const health = options.providerHealthFactor(source.id);
      rrf += (weight * health) / (RRF_K + rank);
    }
    const relevanceScore = computeRelevanceScore(candidate, tokens);
    const title = normalizeTerms(candidate.title);
    const versionMatch = versions.some((term) => containsTerm(title, term));
    const precisionBonus =
      (tokens.length > 1 && relevanceScore === 1 ? 0.025 : 0) + (versionMatch ? 0.045 : 0);
    const url = new URL(candidate.canonicalUrl);
    const path = normalizeTerms(url.pathname).replace(/[-_/]+/g, ' ');
    const pathMatch = tokens.length > 1 && tokens.every((token) => containsTerm(path, token));
    const pathTerms = path.trim().split(/\s+/);
    const exactPath =
      pathMatch &&
      pathTerms.length === tokens.length &&
      pathTerms.every((part) => tokens.includes(part));
    const locale = LOCALE_PREFIX.exec(url.pathname)?.[1].toLowerCase();
    const variantKey = url.host + url.pathname.replace(LOCALE_PREFIX, '/') + url.search;
    const preferred = options.lang?.toLowerCase();
    const localeWeight = !locale
      ? 1
      : !preferred
        ? 0
        : preferred === locale
          ? 3
          : locale.startsWith(`${preferred}-`) || locale.replace(/-[a-z]{4}-/, '-') === preferred
            ? 2
            : 0;
    const publisher = candidate.domain.split('.')[0];
    const brandedTitle =
      publisher.length >= 3 &&
      title.split(/\s+[-|–—·]\s+/).some((part) => part.replace(/\s/g, '') === publisher);
    const primarySourceBonus = relevanceScore === 1 && pathMatch ? (brandedTitle ? 0.06 : 0.01) : 0;
    const freshnessScore = computeFreshnessScore(candidate.publishedAt, options.nowMs);
    const multiSourceBonus = Math.max(0, candidate.sources.length - 1) * MULTI_SOURCE_BONUS;
    const qualityBonus =
      (candidate.snippet ? SNIPPET_BONUS : 0) +
      (candidate.canonicalUrl.startsWith('https:') ? HTTPS_BONUS : 0);
    const totalScore = Number(
      (
        rrf +
        (exactPath ? 0.06 : 0) +
        precisionBonus +
        primarySourceBonus +
        relevanceScore * RELEVANCE_WEIGHT +
        freshnessScore * FRESHNESS_WEIGHT +
        multiSourceBonus +
        qualityBonus
      ).toFixed(6),
    );
    return { candidate, totalScore, relevanceScore, freshnessScore, variantKey, localeWeight };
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
  const variants: typeof scored = [];
  const preferredVariants = new Map<string, (typeof scored)[number]>();
  for (const entry of scored) {
    const current = preferredVariants.get(entry.variantKey);
    if (!current || entry.localeWeight > current.localeWeight)
      preferredVariants.set(entry.variantKey, entry);
  }

  for (const entry of scored) {
    if (preferredVariants.get(entry.variantKey) !== entry) {
      variants.push(entry);
      continue;
    }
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
  for (const entry of [...overflow, ...variants]) {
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
