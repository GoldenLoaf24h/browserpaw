import fs from 'node:fs';
import path from 'node:path';
import {
  isNewerVersion,
  type MarketplaceCatalogEntry,
  type OfficialDiscoveryInputSpec,
  type OfficialDiscoveryMetadata,
} from 'chrome-mcp-shared';
import { BUNDLED_RECIPE_ROUTES } from './bundled-recipe-routes';
import { assertNoLinks } from './cli-files';
import { coerceWorkflowInputs, matchSkillUrl, type RecipeInputSpec } from './learned-recipes';
import {
  capabilityChoiceKey,
  readCapabilityChoicesResult,
  readNativePreferencesResult,
} from './preferences';
import { PUBLISHED_READ_ONLY_PROGRAMS } from './skill-read-program';

const MAX_CACHED_CATALOG_BYTES = 1024 * 1024 + 1024;
const bundledCatalog = require('../../../skills/browserpaw/assets/marketplace/catalog.json') as {
  appVersion: string;
  plugins: MarketplaceCatalogEntry[];
};

// Only URL-bound values need validation here. Execution validates the selected recipe separately.
const packageName = {
  pattern: '^(@[a-z0-9][a-z0-9._-]{0,213}/)?[a-z0-9][a-z0-9._-]{0,213}$',
  maxLength: 214,
};
const xiaohongshuId = { pattern: '^[a-fA-F0-9]{24}$' };
const urlInputs: Record<string, RecipeInputSpec> = {
  noteId: xiaohongshuId,
  userId: xiaohongshuId,
  authorId: xiaohongshuId,
  owner: { pattern: '^[A-Za-z0-9][A-Za-z0-9-]{0,38}$' },
  repo: { pattern: '^[A-Za-z0-9._-]{1,100}$' },
  number: { type: 'integer', minimum: 1, maximum: 10000000 },
  left: packageName,
  right: packageName,
  videoId: { pattern: '^[A-Za-z0-9_-]{11}$' },
  bvid: { pattern: '^BV[0-9A-Za-z]{6,20}$' },
  username: { pattern: '^[A-Za-z0-9_]{1,15}$' },
  author: { pattern: '^[A-Za-z0-9_]{1,15}$' },
  subreddit: { pattern: '^[A-Za-z0-9_]{2,50}$' },
  topicId: { type: 'integer', minimum: 1, maximum: 100000000 },
  node: { pattern: '^[A-Za-z0-9_-]{1,64}$' },
  feed: { enum: ['top', 'new', 'best'] },
  profileHandle: { pattern: '^[A-Za-z0-9%._-]{2,120}$' },
  companySlug: { pattern: '^[A-Za-z0-9%._-]{1,120}$' },
  jobId: { pattern: '^[0-9]{4,20}$' },
  query: { minLength: 1, maxLength: 200 },
  keywords: { minLength: 1, maxLength: 200 },
};

function inputs(
  required: string[],
  optional: Record<string, OfficialDiscoveryInputSpec['defaultValue']> = {},
): OfficialDiscoveryInputSpec[] {
  return [
    ...required.map((name) => ({ name, required: true })),
    ...Object.entries(optional).map(([name, defaultValue]) => ({
      name,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    })),
  ];
}

// Reviewed inputSchema projections. No recipe files or execution steps are needed for discovery.
const officialInputs: Record<string, OfficialDiscoveryInputSpec[]> = {
  'arxiv-paper-search': inputs(['query'], { cursor: undefined, page: 1, limit: 30 }),
  'bilibili-popular-videos': inputs([], { cursor: undefined, limit: 30, page: 1 }),
  'bilibili-video-detail': inputs(['bvid']),
  'douban-subject-search': inputs(['query'], { cursor: undefined, limit: 30, category: 'all' }),
  'github-issue-thread': inputs(['owner', 'repo', 'number'], { limit: 30, cursor: undefined }),
  'github-releases': inputs(['owner', 'repo'], { cursor: undefined, page: 1, limit: 30 }),
  'github-repo-readme': inputs(['owner', 'repo'], { maxReadmeChars: 8000 }),
  'github-repo-search': inputs(['query'], { cursor: undefined, limit: 30, page: 1 }),
  'google-maps-place-search': inputs(['query'], { cursor: undefined, city: undefined, limit: 30 }),
  'google-maps-place-detail': inputs(['query'], { placeId: undefined }),
  'google-maps-place-reviews': inputs(['query'], {
    cursor: undefined,
    placeId: undefined,
    sort: 'relevant',
    limit: 30,
  }),
  'hackernews-top-stories': inputs([], { cursor: undefined, feed: 'top', limit: 30 }),
  'linkedin-company-read': inputs(['companySlug']),
  'linkedin-job-detail': inputs(['jobId']),
  'linkedin-job-search': inputs(['keywords'], {
    cursor: undefined,
    location: undefined,
    timeWindow: 'any',
    start: 0,
    limit: 30,
  }),
  'linkedin-profile-read': inputs(['profileHandle'], { authorized: false }),
  'mdn-search': inputs(['query'], {
    cursor: undefined,
    limit: 30,
    locale: 'en-US',
    section: 'all',
    dedupeTranslations: true,
    heading: undefined,
  }),
  'npm-compare': inputs(['left', 'right']),
  'reddit-post-read': inputs(['subreddit', 'postId'], {
    limit: 30,
    cursor: undefined,
    treeCursor: undefined,
    commentId: undefined,
    sort: 'confidence',
    depth: 4,
  }),
  'reddit-search': inputs(['query'], {
    cursor: undefined,
    subreddit: undefined,
    sort: 'relevance',
    t: 'all',
    after: undefined,
    limit: 30,
  }),
  'reddit-subreddit-posts': inputs(['subreddit'], {
    cursor: undefined,
    sort: 'hot',
    limit: 30,
    t: undefined,
    after: undefined,
  }),
  'v2ex-node-topics': inputs([], { cursor: undefined, node: 'hot', limit: 30 }),
  'v2ex-topic-read': inputs(['topicId'], { limit: 30, cursor: undefined }),
  'x-post-detail': inputs(['author', 'postId']),
  'x-profile-posts': inputs(['username'], { limit: 30, cursor: undefined }),
  'x-search-thread': inputs(['query'], { limit: 30, cursor: undefined }),
  'x-visible-thread': inputs(['author', 'postId'], { limit: 30, cursor: undefined }),
  'xiaohongshu-author-summary': inputs(['userId'], { limit: 30, cursor: undefined }),
  'xiaohongshu-dots-search': inputs(['query'], {
    cursor: undefined,
    maxSources: 30,
    maxWaitMs: 25000,
  }),
  'xiaohongshu-media-discovery': inputs(['noteId'], {
    cursor: undefined,
    maxItems: 30,
    authorId: undefined,
    fromQuery: undefined,
  }),
  'xiaohongshu-note-detail': inputs(['noteId'], {
    cursor: undefined,
    maxComments: 30,
    authorId: undefined,
    fromQuery: undefined,
  }),
  'xiaohongshu-visible-search': inputs(['query'], {
    limit: 30,
    cursor: undefined,
    match: 'related',
  }),
  'youtube-search-videos': inputs(['query'], { cursor: undefined, limit: 30 }),
  'youtube-video-read': inputs(['videoId'], {
    includeSubtitles: true,
    lang: 'zh-Hans,zh,en',
    maxSubtitleChars: 8000,
    subtitleOffset: 0,
    subtitleLimit: undefined,
    subtitleSegmentOffset: 0,
    subtitleSegmentLimit: 100,
    includeComments: false,
    commentLimit: 30,
    includeReplies: false,
    replyLimit: 5,
    cursor: undefined,
  }),
  'zhihu-public-search': inputs(['query'], { cursor: undefined, limit: 30 }),
};

function reviewedMetadata(entry: MarketplaceCatalogEntry): OfficialDiscoveryMetadata | undefined {
  const { id } = entry;
  if (
    !Object.prototype.hasOwnProperty.call(PUBLISHED_READ_ONLY_PROGRAMS, id) ||
    !officialInputs[id] ||
    !BUNDLED_RECIPE_ROUTES[id] ||
    entry.recipePath !== `skills/browserpaw/assets/recipes/${id}.json` ||
    !/^[a-f0-9]{64}$/.test(entry.sha256) ||
    (entry.discovery && entry.discovery.readOnly !== true)
  )
    return undefined;
  const urlPatterns = BUNDLED_RECIPE_ROUTES[id].flatMap(({ hosts, paths }) =>
    hosts.flatMap((host) => paths.map((route) => `https://${host}${route}`)),
  );
  if (!urlPatterns.length) return undefined;
  return {
    readOnly: true,
    urlPatterns,
    inputs: officialInputs[id].map((input) => ({
      ...input,
      fromUrl:
        urlPatterns.some((pattern) => pattern.includes(`{{${input.name}}}`)) ||
        (id === 'npm-compare' && input.name === 'left') ||
        (id === 'reddit-subreddit-posts' && input.name === 'sort'),
    })),
  };
}

const reviewed = bundledCatalog.plugins.flatMap((entry) => {
  const discovery = reviewedMetadata(entry);
  return discovery ? [{ ...entry, discovery }] : [];
});
const reviewedById = new Map(reviewed.map((entry) => [entry.id, entry]));

// A newer cache may withdraw entries, never authorize new code, routes or source identities.
function readCachedCatalog(homeDir: string) {
  const file = path.join(homeDir, 'marketplace-cache', 'catalog.json');
  try {
    assertNoLinks(path.dirname(file));
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > MAX_CACHED_CATALOG_BYTES) return;
    const text = fs.readFileSync(file, 'utf8');
    if (Buffer.byteLength(text) > MAX_CACHED_CATALOG_BYTES) return;
    const raw = JSON.parse(text);
    if (
      raw?.version !== 1 ||
      !Number.isFinite(raw.updatedAt) ||
      typeof raw.appVersion !== 'string' ||
      !Array.isArray(raw.plugins) ||
      !raw.plugins.length ||
      raw.plugins.length > 500
    )
      return;
    const sameAppVersion = raw.appVersion === bundledCatalog.appVersion;
    if (!sameAppVersion && !isNewerVersion(raw.appVersion, bundledCatalog.appVersion)) return;
    const ids = new Set<string>();
    for (const item of raw.plugins) {
      if (typeof item?.id !== 'string' || ids.has(item.id)) return;
      const known = reviewedById.get(item.id);
      if (!known) continue;
      if (
        (sameAppVersion &&
          typeof item.version === 'string' &&
          isNewerVersion(known.version, item.version)) ||
        item.recipePath !== known.recipePath ||
        item.sha256 !== known.sha256 ||
        JSON.stringify(item.domains) !== JSON.stringify(known.domains) ||
        (item.trustTier !== undefined && item.trustTier !== 'official') ||
        (item.discovery !== undefined && item.discovery?.readOnly !== true)
      )
        return;
      ids.add(item.id);
    }
    if (ids.size)
      return {
        entries: reviewed.filter(({ id }) => ids.has(id)),
        version: `${raw.appVersion}:${raw.updatedAt}`,
      };
  } catch {
    // Use only the packaged catalog when a cache is unavailable or malformed.
  }
}

function trustedCatalog(homeDir: string) {
  return readCachedCatalog(homeDir) ?? { entries: reviewed, version: bundledCatalog.appVersion };
}

export function loadTrustedOfficialCatalogEntries(homeDir: string): {
  entries: MarketplaceCatalogEntry[];
  version: string;
} {
  return structuredClone(trustedCatalog(homeDir));
}

export function isOfficialCatalogId(id: string, homeDir?: string): boolean {
  return (
    reviewedById.has(id) &&
    (!homeDir || trustedCatalog(homeDir).entries.some((entry) => entry.id === id))
  );
}

type DiscoveryBlock =
  | 'disabled_by_preference'
  | 'preferences_error'
  | 'choices_error'
  | 'user_disabled'
  | 'user_uninstalled'
  | 'not_official';

function discoveryPolicy(homeDir: string): (id: string) => DiscoveryBlock | undefined {
  const result = readNativePreferencesResult(homeDir);
  if (result.status === 'error') return () => 'preferences_error';
  if (result.preferences.autoDiscoverOfficialPlugins !== true)
    return () => 'disabled_by_preference';
  const choices = readCapabilityChoicesResult(homeDir);
  if (choices.status === 'error') return () => 'choices_error';
  return (id) => {
    const choice = choices.map.get(capabilityChoiceKey('official', id));
    if (choice) return choice.state === 'disabled' ? 'user_disabled' : 'user_uninstalled';
  };
}

export function isOfficialDiscoveryAllowed(
  homeDir: string,
  capabilityId: string,
): {
  allowed: boolean;
  reason?: DiscoveryBlock;
} {
  if (!isOfficialCatalogId(capabilityId, homeDir))
    return { allowed: false, reason: 'not_official' };
  const reason = discoveryPolicy(homeDir)(capabilityId);
  return reason ? { allowed: false, reason } : { allowed: true };
}

export function officialRouteInputSpecs(id: string): Record<string, RecipeInputSpec> {
  return Object.prototype.hasOwnProperty.call(officialInputs, id) ? routeProperties(id) : {};
}

function routeProperties(id: string) {
  const properties = Object.fromEntries(
    officialInputs[id].map(({ name }) => [name, urlInputs[name] ?? {}]),
  );
  if (id === 'x-post-detail') properties.postId = { pattern: '^[0-9]{1,24}$' };
  if (id === 'x-visible-thread') properties.postId = { pattern: '^[0-9]+$' };
  if (id === 'reddit-post-read') properties.postId = { pattern: '^[A-Za-z0-9]{1,16}$' };
  if (id === 'xiaohongshu-visible-search') properties.query = { maxLength: 100, pattern: '\\S' };
  if (id === 'xiaohongshu-dots-search') properties.query = { maxLength: 120, pattern: '\\S' };
  return properties;
}

export function discoverOfficialForUrl(
  homeDir: string,
  rawUrl: string,
  providedParams: Record<string, unknown> = {},
): Array<{
  entry: MarketplaceCatalogEntry;
  matchedPattern: string;
  extractedParams: Record<string, string>;
  missingRequiredInputs: string[];
}> {
  let actual: URL;
  let firstSegment: string;
  try {
    actual = new URL(rawUrl);
    if (!/^https?:$/.test(actual.protocol) || actual.username || actual.password || actual.port)
      return [];
    firstSegment = decodeURIComponent(actual.pathname.split('/')[1]).toLowerCase();
  } catch {
    return [];
  }
  const params =
    providedParams && typeof providedParams === 'object' && !Array.isArray(providedParams)
      ? providedParams
      : {};
  const blocked = discoveryPolicy(homeDir);
  return trustedCatalog(homeDir).entries.flatMap((entry) => {
    const { id, discovery } = entry;
    if (!discovery?.readOnly || blocked(id)) return [];
    for (const route of BUNDLED_RECIPE_ROUTES[id] ?? []) {
      if (
        !route.hosts.includes(actual.hostname) ||
        route.excludedFirstSegments?.includes(firstSegment)
      )
        continue;
      const properties = routeProperties(id);
      for (const routePath of route.paths) {
        const matchedPattern = `https://${actual.hostname}${routePath}`;
        const match = matchSkillUrl(
          { id, startUrl: matchedPattern, inputSchema: { properties } },
          actual,
        );
        if (!match) continue;
        try {
          coerceWorkflowInputs(match.inputs, properties);
        } catch {
          continue;
        }
        const missingRequiredInputs = (discovery.inputs ?? [])
          .filter(({ name, required, defaultValue }) => {
            if (!required || defaultValue !== undefined || match.inputs[name] !== undefined)
              return false;
            if (!Object.prototype.hasOwnProperty.call(params, name)) return true;
            const value = params[name];
            return value == null || (typeof value === 'string' && !value.trim());
          })
          .map(({ name }) => name);
        return [
          {
            entry: structuredClone(entry),
            matchedPattern,
            extractedParams: match.inputs,
            missingRequiredInputs,
          },
        ];
      }
    }
    return [];
  });
}
