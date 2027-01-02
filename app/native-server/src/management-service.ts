import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify, stripVTControlCharacters } from 'node:util';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  CURRENT_VERSION,
  GITHUB_REPO_NAME,
  GITHUB_REPO_OWNER,
  NativeMessageType,
  TOOL_NAMES,
  isCustomSearchProviderId,
  isSearchCoreApiProvider,
  isSearchCoreApiProviderId,
  normalizeLearningHost,
  pluginMediaToolsFor,
  resolveMarketplaceSourceLabel,
  summarizeNegotiation,
  type BackupConflictItem,
  type BackupImportResult,
  type BackupPreviewPayload,
  type BrowserPawBackupBundle,
  type CacheCategoryClearOutcome,
  type CacheCategoryPreviewItem,
  type CapabilityChoiceRecord,
  type CapabilityStableSource,
  type CapabilityUserChoiceState,
  type CustomSearchApiAuthMode,
  type CustomSearchApiFieldMapping,
  type CustomSearchApiIcon,
  type CustomSearchApiTemplateId,
  type DiagnosticNodeProbe,
  type DiagnosticsCacheClearPayload,
  type DiagnosticsCachePreviewPayload,
  type DiagnosticsDoctorPayload,
  type DiagnosticsSummaryPayload,
  type DiagnosticsTaskFilesDeletePayload,
  type DiagnosticsTaskFilesPreviewPayload,
  type ExtensionSettingsBackup,
  type LearnedCapabilityView,
  type LearningStatus,
  type MarketplaceCatalogEntry,
  type MarketplaceCategory,
  type MarketplaceImportPreviewPayload,
  type MarketplaceMutationPayload,
  type MarketplacePluginView,
  type MarketplaceSourceLabel,
  type MarketplaceStatePayload,
  type MarketplaceTrustTier,
  type ManagementRequestPayload,
  type ManagementResponseEnvelope,
  type MediaDependencyTool,
  type MediaInstallProgress,
  type MediaToolStatusItem,
  type MediaToolsStatusPayload,
  type NativePreferences,
  type RebuildableCacheCategoryId,
  type RemovedCapabilitySummary,
  type SearchCoreRequest,
  type SiteIconFetchPayload,
  type TaskFilesDeleteItemOutcome,
  type TaskFilesPreviewItem,
  type XiaohongshuCapability,
} from 'chrome-mcp-shared';
import type { Server } from './server';
import type { NativeMessagingHost } from './native-messaging-host';
import { ensureDirectory, atomicWrite } from './cli-files';
import {
  discoverChromeProfiles,
  normalizeProfileSiteKey,
  readPluginProfileSelections,
  setSelectedChromeProfile,
  verifySelectedChromeProfile,
  type SelectedChromeProfileRecord,
} from './chrome-profiles';
import {
  addLearningClick,
  clearLearning,
  clearLearningForHosts,
  configureLearning,
  previewLearningEvidence,
  setLearningPermission,
  takeLearningNotice,
  getLearningStatus,
  runLearning,
} from './activity-learning';
import { BrowserSkillStore, type SkillDefinition } from './browser-skills';
import { taskLedgerFile } from './browser-task-ledger';
import { tryParseCallResult } from './browser-task-results';
import { computeInsights, readRecentEvents, telemetrySummaryPath } from './event-log';
import { safeLookup } from './file-handler';
import {
  activateRecipeCandidate,
  assertNoStoredCredentials,
  browserPawHome,
  candidateRecipeFilePath,
  inferDomainsFromSteps,
  isAgentCuratedRecipe,
  recipeActivationAllowed,
  loadLearnedWorkflows,
  recipesDirectory,
  removeSavedRecipe,
  resolveBundledRecipesDirectory,
  resolveWorkflowKind,
  rollbackSavedRecipe,
  savedRecipeFilePath,
  serializeSavedRecipe,
  skillsDirectory,
  syncLearnedRouting,
  validateSavedRecipe,
  type SavedRecipe,
} from './learned-recipes';
import {
  capabilityChoiceKey,
  readCapabilityChoices,
  readCapabilityChoicesResult,
  readNativePreferences,
  setCapabilityChoice,
  validateCustomMirrorBase,
  writeNativePreferences,
} from './preferences';
import { buildUnifiedCapabilitySummary } from './host-presentation';
import {
  buildGatewayStatusPayload,
  configureGatewayAccess,
  configureGatewayTailscale,
  createGatewayClientRecord,
  getGatewayTailscaleConfig,
  revokeGatewayClientRecord,
  updateGatewayClientRecord,
} from './gateway-clients';
import {
  buildGatewayTailscaleStatus,
  isGatewayTailscaleMode,
  probeTailscaleRuntime,
  type TailscaleProbeFn,
} from './gateway-tailscale';
import { buildOverviewCanvasSnapshot } from './overview-canvas';
import { canvasKey, canvasSiteCheck, profileHome } from './canvas-state';
import {
  cancelWorkflowRun,
  listWorkflowState,
  visibleWorkflowState,
  pinWorkflowRecord,
} from './workflow-store';
import { dispatchCommand } from './command-dispatch';
import { continueWorkflow, removeWorkflow } from './commands-workflow';
import { currentDefinitions } from './workflow-definitions';
import { parseSourceOptions } from './search-core/request-options';
import {
  LOCAL_MANAGEMENT_BOUNDARY,
  PROVIDER_ENV_VARS,
  addApiKeyProfile,
  buildEffectiveProviderEnv,
  computeProviderCredentialHash,
  defaultProviderSettings,
  deleteCustomSearchApi,
  getSearchCoreConfigView,
  invalidateLiveEnvCache,
  invalidateProviderVerification,
  isRegisteredSearchProvider,
  loadSearchCoreConfig,
  redactSearchSecrets,
  removeApiKeyProfile,
  removeProviderKeyProfiles,
  runSearchCore,
  runWebfetchCapability,
  selectOrderedApiKeyCandidates,
  toggleApiKeyProfile,
  toggleResearchPluginCandidate,
  updateProviderVerificationMetadata,
  updateSearchCoreSettings,
  updateSearchProviderSettings,
  upsertCustomSearchApi,
  type LiveEnvLookupFn,
  type OsCredentialVault,
  type SearchCoreDeps,
  type WebfetchCapabilityRequest,
} from './search-core';
import {
  defaultXiaohongshuHandoffStore,
  evaluateXiaohongshuExecutionGate,
  type XiaohongshuPageSignals,
  type XiaohongshuQrHandoffStore,
} from './xiaohongshu';

const MAX_SKILL_BYTES = 256 * 1024;
const MAX_RECIPE_BYTES = 256 * 1024;
const MAX_BACKUP_BYTES = 2 * 1024 * 1024;
const MAX_CATALOG_BYTES = 1024 * 1024;
const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_MIRROR_BYTES = 256 * 1024;
const MIRROR_TIMEOUT_MS = 4000;
const MIRROR_WINNER_TTL_MS = 60_000;
const MAX_ICON_HTML_BYTES = 192 * 1024;
const MAX_ICON_BYTES = 128 * 1024;
const ICON_FETCH_TIMEOUT_MS = 3500;
const MAX_LISTED_CUSTOM_ITEMS = 200;
const EXTENSION_PROBE_TTL_MS = 2000;
const SKILL_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const GITHUB_PROJECT = `${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}`;
const GITHUB_RAW_BASE = `https://raw.githubusercontent.com/${GITHUB_PROJECT}/main/`;
const MIRROR_CHAIN = ['https://ghfast.top/', 'https://gh-proxy.com/', 'https://cdn.jsdelivr.net/'];
const PYPI_MIRROR_CHAIN = [
  'https://pypi.tuna.tsinghua.edu.cn/simple',
  'https://mirrors.aliyun.com/pypi/simple',
];
const FEATURED_PLUGIN_IDS = new Set([
  'x-post-detail',
  'github-repo-overview',
  'bilibili-video-detail',
  'youtube-video-read',
  'zhihu-question-read',
  'xiaohongshu-visible-search',
]);
const LOGIN_REQUIRED_PREFIXES = ['xiaohongshu-', 'x-', 'zhihu-'];
const PROFILE_REQUIRED_PREFIXES = ['xiaohongshu-'];

function inferCategoryFromDomains(domains: readonly string[]): MarketplaceCategory {
  const normalized = domains
    .map((domain) => normalizeLearningHost(domain)?.replace(/^www\./, ''))
    .filter((domain): domain is string => Boolean(domain));
  for (const host of normalized) {
    if (
      host === 'x.com' ||
      host.endsWith('.x.com') ||
      host === 'twitter.com' ||
      host.endsWith('.twitter.com') ||
      host === 'xiaohongshu.com' ||
      host.endsWith('.xiaohongshu.com') ||
      host === 'xhslink.com' ||
      host === 'zhihu.com' ||
      host.endsWith('.zhihu.com')
    ) {
      return 'social';
    }
    if (
      host === 'github.com' ||
      host.endsWith('.github.com') ||
      host === 'npmjs.com' ||
      host === 'npmjs.org'
    ) {
      return 'code';
    }
    if (
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtu.be' ||
      host === 'bilibili.com' ||
      host.endsWith('.bilibili.com')
    ) {
      return 'video';
    }
    if (
      host === 'reddit.com' ||
      host.endsWith('.reddit.com') ||
      host === 'v2ex.com' ||
      host.endsWith('.v2ex.com') ||
      host === 'douban.com' ||
      host.endsWith('.douban.com') ||
      host === 'news.ycombinator.com'
    ) {
      return 'community';
    }
    if (host === 'arxiv.org' || host.endsWith('.arxiv.org') || host === 'developer.mozilla.org') {
      return 'research';
    }
  }
  return 'custom';
}

function pluginRequiresLogin(id: string): boolean {
  return LOGIN_REQUIRED_PREFIXES.some((prefix) => id.startsWith(prefix));
}

function pluginRequiresProfile(id: string): boolean {
  return PROFILE_REQUIRED_PREFIXES.some((prefix) => id.startsWith(prefix));
}
const CATALOG_CATEGORIES = new Set<MarketplaceCategory>([
  'social',
  'code',
  'video',
  'community',
  'research',
]);

const bundledCatalog = require('../../../skills/browserpaw/assets/marketplace/catalog.json') as {
  version: number;
  appVersion: string;
  plugins: unknown[];
};

const bundledCommunityCatalog =
  require('../../../skills/browserpaw/assets/marketplace/community-catalog.json') as {
    version: number;
    appVersion: string;
    plugins: unknown[];
  };

interface ExtendedCatalogEntry extends MarketplaceCatalogEntry {
  remote?: boolean;
  author?: string;
  sourceUrl?: string;
  featured?: boolean;
  trustTier?: MarketplaceTrustTier;
}

interface MarketplaceCatalog {
  updatedAt?: number;
  version?: number;
  appVersion?: string;
  entries: ExtendedCatalogEntry[];
}

interface SkillRecordLike {
  id?: unknown;
  activeVersion?: unknown;
  autoUpdatePolicy?: unknown;
  userDisabled?: unknown;
  versions?: unknown;
}

interface SkillVersionLike {
  version?: unknown;
  catalogVersion?: unknown;
  status?: unknown;
  verifiedAt?: unknown;
  userDisabled?: unknown;
  degraded?: unknown;
  lastError?: unknown;
  failureCount?: unknown;
  definition?: unknown;
}

interface InstalledState {
  installed: boolean;
  active: boolean;
  disabled: boolean;
  verified?: boolean;
  name?: string;
  sourceType?: MarketplacePluginView['sourceType'];
}

class ManagementError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'ManagementError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && code ? code : fallback;
}

function requireParams(request: ManagementRequestPayload): Record<string, unknown> {
  const params = request.params;
  if (params === undefined) return {};
  if (!isRecord(params))
    throw new ManagementError('Management params must be an object.', 'invalid_params');
  return params;
}

function requireId(params: Record<string, unknown>): string {
  const id = params.id;
  if (typeof id !== 'string' || !SKILL_ID_PATTERN.test(id))
    throw new ManagementError(
      'Plugin id must begin with a lowercase letter and contain only letters, digits, or hyphens.',
      'invalid_id',
    );
  return id;
}

function readJsonRegular(file: string, maxBytes: number): unknown | undefined {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return undefined;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function catalogCandidates(homeDir: string, override?: string): string[] {
  return [
    ...(override ? [override] : []),
    path.join(__dirname, 'marketplace', 'catalog.json'),
    path.join(homeDir, 'host', 'marketplace', 'catalog.json'),
  ];
}

function communityCatalogCandidates(homeDir: string, override?: string): string[] {
  return [
    ...(override ? [path.join(path.dirname(override), 'community-catalog.json')] : []),
    path.join(__dirname, 'marketplace', 'community-catalog.json'),
    path.join(homeDir, 'host', 'marketplace', 'community-catalog.json'),
  ];
}

function isCatalogEntry(value: unknown): value is MarketplaceCatalogEntry {
  if (!isRecord(value)) return false;
  if (typeof value.id !== 'string' || !SKILL_ID_PATTERN.test(value.id)) return false;
  if (typeof value.name !== 'string' || !value.name) return false;
  if (typeof value.nameZh !== 'string') return false;
  if (typeof value.description !== 'string' || typeof value.descriptionZh !== 'string')
    return false;
  if (
    typeof value.category !== 'string' ||
    !CATALOG_CATEGORIES.has(value.category as MarketplaceCategory)
  )
    return false;
  if (typeof value.iconKey !== 'string') return false;
  if (!Array.isArray(value.domains) || value.domains.some((item) => typeof item !== 'string'))
    return false;
  if (typeof value.version !== 'string') return false;
  if (typeof value.sha256 !== 'string' || !SHA256_PATTERN.test(value.sha256)) return false;
  if (typeof value.recipePath !== 'string' || !value.recipePath) return false;
  const normalized = path.posix.normalize(value.recipePath.replace(/\\/g, '/'));
  if (normalized.startsWith('../') || normalized.startsWith('/') || normalized.includes('..'))
    return false;
  return true;
}

function parseCommunityEntry(value: unknown): ExtendedCatalogEntry | undefined {
  if (!isCatalogEntry(value)) return undefined;
  const raw = value as unknown as Record<string, unknown>;
  return {
    ...value,
    ...(typeof raw.author === 'string' && raw.author.trim() ? { author: raw.author.trim() } : {}),
    ...(typeof raw.sourceUrl === 'string' && /^https:\/\//i.test(raw.sourceUrl.trim())
      ? { sourceUrl: raw.sourceUrl.trim() }
      : {}),
    ...(raw.featured === true ? { featured: true } : {}),
    trustTier: 'reviewed-third-party',
  };
}

type CatalogFile = 'catalog.json' | 'community-catalog.json';

function parseRemoteCatalog(raw: unknown, file: CatalogFile): ExtendedCatalogEntry[] {
  const community = file === 'community-catalog.json';
  if (
    !isRecord(raw) ||
    raw.version !== 1 ||
    !Array.isArray(raw.plugins) ||
    (!community && !raw.plugins.length) ||
    raw.plugins.length > 500
  ) {
    throw new Error('Invalid marketplace catalog format.');
  }
  const ids = new Set<string>();
  return raw.plugins.map((item) => {
    if (
      !isCatalogEntry(item) ||
      ids.has(item.id) ||
      !item.domains.length ||
      item.domains.some((host) => !sanitizeHost(host)) ||
      item.recipePath !==
        `skills/browserpaw/assets/${community ? 'community' : 'recipes'}/${item.id}.json`
    ) {
      throw new Error('Invalid marketplace catalog entry.');
    }
    ids.add(item.id);
    const entry: ExtendedCatalogEntry = item;
    if (
      community &&
      (typeof entry.author !== 'string' ||
        !entry.author.trim() ||
        typeof entry.sourceUrl !== 'string' ||
        !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(?:\/|$)/i.test(entry.sourceUrl))
    )
      throw new Error('Missing community plugin attribution.');
    return { ...entry, remote: true, trustTier: community ? 'reviewed-third-party' : 'official' };
  });
}

function isNewerAppVersion(candidate?: string, baseline?: string): boolean {
  if (!candidate || !baseline) return false;
  const parse = (value: string): [number, number, number] | undefined => {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
    if (!match) return undefined;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  };
  const left = parse(candidate);
  const right = parse(baseline);
  if (!left || !right) return false;
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return false;
}

function cachedCatalog(homeDir: string, file: CatalogFile): MarketplaceCatalog | undefined {
  const raw = readJsonRegular(
    path.join(homeDir, 'marketplace-cache', file),
    MAX_CATALOG_BYTES + 1024,
  );
  if (!isRecord(raw) || typeof raw.updatedAt !== 'number') return undefined;
  try {
    return {
      updatedAt: raw.updatedAt,
      ...(typeof raw.appVersion === 'string' ? { appVersion: raw.appVersion } : {}),
      entries: parseRemoteCatalog(raw, file),
    };
  } catch {
    return undefined;
  }
}

const catalogRequests = new Map<string, Promise<void>>();
const catalogRetryAt = new Map<string, number>();

async function refreshCatalog(homeDir: string, file: CatalogFile, force: boolean) {
  const directory = path.join(homeDir, 'marketplace-cache');
  const target = path.join(directory, file);
  const updatedAt = cachedCatalog(homeDir, file)?.updatedAt ?? 0;
  if (!force && Date.now() - updatedAt < CATALOG_TTL_MS) return;
  const pending = catalogRequests.get(target);
  if (pending) return pending;
  if (!force && Date.now() < (catalogRetryAt.get(target) ?? 0)) {
    throw new Error('Catalog refresh is in backoff.');
  }
  const refresh = downloadGitHubFile(
    `${GITHUB_RAW_BASE}skills/browserpaw/assets/marketplace/${file}`,
    MAX_CATALOG_BYTES,
  )
    .then(({ body }) => {
      const raw = JSON.parse(body.toString('utf8'));
      parseRemoteCatalog(raw, file);
      ensureDirectory(directory);
      atomicWrite(
        target,
        JSON.stringify({
          version: 1,
          ...(typeof raw.appVersion === 'string' && raw.appVersion.trim()
            ? { appVersion: raw.appVersion.trim() }
            : {}),
          updatedAt: Date.now(),
          plugins: raw.plugins,
        }),
      );
      catalogRetryAt.delete(target);
    })
    .catch((error) => {
      catalogRetryAt.set(target, Date.now() + 5 * 60_000);
      throw error;
    })
    .finally(() => catalogRequests.delete(target));
  catalogRequests.set(target, refresh);
  return refresh;
}

function readLocalCatalogSource(
  homeDir: string,
  override?: string,
): { catalog: MarketplaceCatalog; bundled: boolean } {
  const bundledPath = path.join(__dirname, 'marketplace', 'catalog.json');
  for (const candidate of catalogCandidates(homeDir, override)) {
    const raw = readJsonRegular(candidate, MAX_CATALOG_BYTES);
    if (!isRecord(raw) || !Array.isArray(raw.plugins)) continue;
    const entries = raw.plugins.filter(isCatalogEntry);
    if (!entries.length) continue;
    return {
      bundled: candidate === bundledPath,
      catalog: {
        ...(typeof raw.version === 'number' ? { version: raw.version } : {}),
        ...(typeof raw.appVersion === 'string' ? { appVersion: raw.appVersion } : {}),
        entries,
      },
    };
  }
  return {
    bundled: true,
    catalog: {
      version: bundledCatalog.version,
      appVersion: bundledCatalog.appVersion,
      entries: bundledCatalog.plugins.filter(isCatalogEntry),
    },
  };
}

function readCatalog(homeDir: string, override?: string, localOnly = false): MarketplaceCatalog {
  const { catalog: local, bundled } = readLocalCatalogSource(homeDir, override);
  const cached = !override && !localOnly && cachedCatalog(homeDir, 'catalog.json');
  if (!cached) return local;
  if (!bundled || isNewerAppVersion(cached.appVersion, local.appVersion)) return cached;
  const merged = new Map<string, ExtendedCatalogEntry>(
    local.entries.map((entry) => [entry.id, entry]),
  );
  for (const entry of cached.entries) {
    const existing = merged.get(entry.id);
    if (!existing || isNewerAppVersion(entry.version, existing.version)) {
      merged.set(entry.id, entry);
    }
  }
  return {
    ...(local.version !== undefined ? { version: local.version } : {}),
    ...(local.appVersion ? { appVersion: local.appVersion } : {}),
    ...(cached.updatedAt !== undefined ? { updatedAt: cached.updatedAt } : {}),
    entries: [...merged.values()],
  };
}

function readCommunityCatalog(homeDir: string, override?: string): MarketplaceCatalog {
  const cached = !override && cachedCatalog(homeDir, 'community-catalog.json');
  if (cached) return cached;
  for (const candidate of communityCatalogCandidates(homeDir, override)) {
    const raw = readJsonRegular(candidate, MAX_CATALOG_BYTES);
    if (!isRecord(raw) || !Array.isArray(raw.plugins)) continue;
    const entries = raw.plugins
      .map(parseCommunityEntry)
      .filter((entry): entry is ExtendedCatalogEntry => Boolean(entry));
    return {
      ...(typeof raw.version === 'number' ? { version: raw.version } : {}),
      ...(typeof raw.appVersion === 'string' ? { appVersion: raw.appVersion } : {}),
      entries,
    };
  }
  return {
    version: bundledCommunityCatalog.version,
    appVersion: bundledCommunityCatalog.appVersion,
    entries: bundledCommunityCatalog.plugins
      .map(parseCommunityEntry)
      .filter((entry): entry is ExtendedCatalogEntry => Boolean(entry)),
  };
}

function catalogEntryFor(homeDir: string, id: string, catalogPath?: string) {
  return (
    readCatalog(homeDir, catalogPath).entries.find((entry) => entry.id === id) ??
    readCommunityCatalog(homeDir, catalogPath).entries.find((entry) => entry.id === id)
  );
}

function bundledRecipesDir(homeDir: string, bundledDir?: string): string | undefined {
  if (bundledDir) return fs.existsSync(bundledDir) ? bundledDir : undefined;
  return resolveBundledRecipesDirectory(homeDir);
}

function readBundledDefinition(homeDir: string, id: string, bundledDir?: string): unknown {
  const directory = bundledRecipesDir(homeDir, bundledDir);
  if (!directory) return undefined;
  return readJsonRegular(path.join(directory, `${id}.json`), MAX_SKILL_BYTES);
}

function readVerifiedBundledCatalogDefinition(
  homeDir: string,
  entry: ExtendedCatalogEntry,
  bundledDir?: string,
): unknown {
  if (!entry.sha256 || !/^[0-9a-f]{64}$/i.test(entry.sha256)) return undefined;
  const directory = bundledRecipesDir(homeDir, bundledDir);
  if (!directory) return undefined;
  const filePath = path.join(directory, `${entry.id}.json`);
  try {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_SKILL_BYTES) {
      return undefined;
    }
    const bytes = fs.readFileSync(filePath);
    if (sha256(bytes) !== entry.sha256.toLowerCase()) return undefined;
    const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
    return isRecord(parsed) && parsed.id === entry.id ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function verifiedCachedRecipePath(homeDir: string, id: string): string {
  return path.join(homeDir, 'marketplace-cache', 'recipes', `${id}.json`);
}

function writeVerifiedCachedRecipe(homeDir: string, id: string, body: Buffer): void {
  const target = verifiedCachedRecipePath(homeDir, id);
  ensureDirectory(path.dirname(target));
  atomicWrite(target, body.toString('utf8'));
}

function readVerifiedCatalogDefinition(
  homeDir: string,
  entry: ExtendedCatalogEntry,
  bundledDir?: string,
): unknown {
  const bundled = readVerifiedBundledCatalogDefinition(homeDir, entry, bundledDir);
  if (isRecord(bundled)) return bundled;
  if (!entry.sha256 || !/^[0-9a-f]{64}$/i.test(entry.sha256)) return undefined;
  const cachedPath = verifiedCachedRecipePath(homeDir, entry.id);
  try {
    const stat = fs.lstatSync(cachedPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_SKILL_BYTES) {
      return undefined;
    }
    const bytes = fs.readFileSync(cachedPath);
    if (sha256(bytes) !== entry.sha256.toLowerCase()) return undefined;
    const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
    return isRecord(parsed) && parsed.id === entry.id ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isExactOfficialCatalogCandidate(
  homeDir: string,
  entry: ExtendedCatalogEntry,
  trustTier: MarketplaceTrustTier,
  state: InstalledState,
  bundledDir?: string,
): boolean {
  if (trustTier !== 'official' || !state.installed) return false;
  if (state.sourceType === 'recipe') return false;
  const record = readSkillRecord(homeDir, entry.id);
  if (!record || record.userDisabled === true) return false;
  const latestCandidate = pendingSkillCandidate(record);
  if (!latestCandidate || !isRecord(latestCandidate.definition)) return false;
  const bundled = readVerifiedCatalogDefinition(homeDir, entry, bundledDir);
  if (!isRecord(bundled)) return false;
  return JSON.stringify(latestCandidate.definition) === JSON.stringify(bundled);
}

function isExactOfficialCatalogActiveDefinition(
  homeDir: string,
  entry: ExtendedCatalogEntry,
  trustTier: MarketplaceTrustTier,
  state: InstalledState,
  bundledDir?: string,
): boolean {
  if (trustTier !== 'official' || !state.installed || state.sourceType === 'recipe') return false;
  const record = readSkillRecord(homeDir, entry.id);
  if (!record) return false;
  const activeVersion =
    typeof record.activeVersion === 'number'
      ? skillVersions(record).find((item) => item.version === record.activeVersion)
      : record.userDisabled === true
        ? latestSkillVersion(record)
        : undefined;
  if (!activeVersion || !isRecord(activeVersion.definition)) return false;
  const bundled = readVerifiedCatalogDefinition(homeDir, entry, bundledDir);
  if (!isRecord(bundled)) return false;
  return JSON.stringify(activeVersion.definition) === JSON.stringify(bundled);
}

function jsonDirectoryIds(directory: string): string[] {
  try {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return [];
    return fs
      .readdirSync(directory)
      .filter((name) => /^[a-z][a-z0-9-]{0,63}\.json$/.test(name))
      .map((name) => name.slice(0, -5))
      .sort();
  } catch {
    return [];
  }
}

function recipeDirectoryIds(directory: string): string[] {
  try {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return [];
    const ids = new Set<string>();
    for (const name of fs.readdirSync(directory)) {
      const match = /^([a-z][a-z0-9-]{0,63})(?:\.candidate)?\.json$/.exec(name);
      if (match) ids.add(match[1]);
    }
    return [...ids].sort();
  } catch {
    return [];
  }
}

function previousRecipePath(homeDir: string, id: string): string {
  return savedRecipeFilePath(id, homeDir).replace(/\.json$/, '.previous.json');
}

function hasValidIsoTimestamp(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0 && !Number.isNaN(Date.parse(value));
}

function isAgentSkillDefinition(definition: unknown): boolean {
  return isRecord(definition) && isRecord(definition.source) && definition.source.type === 'agent';
}

function isQueryResearchDefinition(definition: unknown, domains: readonly string[]): boolean {
  if (domains.length === 0) return false;
  if (!isRecord(definition)) return true;
  if (isRecord(definition.inputSchema)) {
    const properties = isRecord(definition.inputSchema.properties)
      ? definition.inputSchema.properties
      : {};
    const required = Array.isArray(definition.inputSchema.required)
      ? definition.inputSchema.required.filter((item): item is string => typeof item === 'string')
      : [];
    return (
      Object.prototype.hasOwnProperty.call(properties, 'query') &&
      required.length === 1 &&
      required[0] === 'query'
    );
  }
  if (isRecord(definition.inputs)) {
    if (!Object.prototype.hasOwnProperty.call(definition.inputs, 'query')) return false;
    const requiredKeys = Object.entries(definition.inputs)
      .filter(([, spec]) => !isRecord(spec) || spec.required !== false)
      .map(([key]) => key);
    return requiredKeys.length === 1 && requiredKeys[0] === 'query';
  }
  if (Array.isArray(definition.steps)) {
    const placeholders = new Set<string>();
    for (const step of definition.steps) {
      if (!Array.isArray(step)) continue;
      for (const token of step) {
        if (typeof token !== 'string') continue;
        for (const match of token.matchAll(/\{\{([a-zA-Z0-9_-]+)\}\}/g)) {
          placeholders.add(match[1]);
        }
      }
    }
    return placeholders.size === 1 && placeholders.has('query');
  }
  return false;
}

function readInstalledOrBundledDefinition(
  homeDir: string,
  id: string,
  bundledDir?: string,
): unknown {
  const record = readSkillRecord(homeDir, id);
  if (record) {
    const chosen =
      skillVersions(record).find((item) => item.version === record.activeVersion) ??
      latestSkillVersion(record);
    if (isRecord(chosen?.definition)) return chosen.definition;
  }
  const recipe =
    readJsonRegular(path.join(recipesDirectory(homeDir), `${id}.json`), MAX_RECIPE_BYTES) ??
    readJsonRegular(path.join(recipesDirectory(homeDir), `${id}.candidate.json`), MAX_RECIPE_BYTES);
  if (isRecord(recipe)) return recipe;
  return readBundledDefinition(homeDir, id, bundledDir);
}

function inspectCapabilityLifecycle(
  homeDir: string,
  id: string,
  sourceType: 'builtin' | 'agent' | 'recipe',
): {
  hasCandidate: boolean;
  candidateVerified: boolean;
  canRollback: boolean;
  activeVersionNumber?: number;
  candidateVersionNumber?: number;
  previousVersionNumber?: number;
} {
  if (sourceType !== 'recipe') {
    const record = readSkillRecord(homeDir, id);
    if (!record) {
      return { hasCandidate: false, candidateVerified: false, canRollback: false };
    }
    const versions = skillVersions(record);
    const activeVersionNumber =
      typeof record.activeVersion === 'number' ? record.activeVersion : undefined;
    const activeVersion =
      activeVersionNumber !== undefined
        ? versions.find((item) => item.version === activeVersionNumber && item.status === 'active')
        : undefined;
    const latestCandidate = pendingSkillCandidate(record);
    const previousVerified = versions
      .filter(
        (item) =>
          typeof item.version === 'number' &&
          item.version !== activeVersionNumber &&
          hasValidIsoTimestamp(item.verifiedAt) &&
          item.status !== 'disabled',
      )
      .sort((left, right) => Number(right.version) - Number(left.version));
    return {
      hasCandidate: Boolean(latestCandidate),
      candidateVerified: Boolean(
        latestCandidate && hasValidIsoTimestamp(latestCandidate.verifiedAt),
      ),
      canRollback: Boolean(activeVersion && previousVerified.length > 0),
      ...(activeVersionNumber !== undefined ? { activeVersionNumber } : {}),
      ...(typeof latestCandidate?.version === 'number'
        ? { candidateVersionNumber: latestCandidate.version }
        : {}),
      ...(typeof previousVerified[0]?.version === 'number'
        ? { previousVersionNumber: previousVerified[0].version }
        : {}),
    };
  }
  const activeRaw = readJsonRegular(
    path.join(recipesDirectory(homeDir), `${id}.json`),
    MAX_RECIPE_BYTES,
  );
  const candidateRaw = readJsonRegular(
    path.join(recipesDirectory(homeDir), `${id}.candidate.json`),
    MAX_RECIPE_BYTES,
  );
  const previousRaw = readJsonRegular(previousRecipePath(homeDir, id), MAX_RECIPE_BYTES);
  const hasCandidate =
    isRecord(candidateRaw) || (isRecord(activeRaw) && activeRaw.status === 'candidate');
  const candidateVerified = isRecord(candidateRaw)
    ? hasValidIsoTimestamp(candidateRaw.verifiedAt) && recipeActivationAllowed(candidateRaw)
    : isRecord(activeRaw) && activeRaw.status === 'candidate'
      ? hasValidIsoTimestamp(activeRaw.verifiedAt) && recipeActivationAllowed(activeRaw)
      : false;
  const canRollback =
    isRecord(activeRaw) &&
    activeRaw.status !== 'candidate' &&
    isRecord(previousRaw) &&
    previousRaw.status !== 'candidate' &&
    recipeActivationAllowed(previousRaw);
  return { hasCandidate, candidateVerified, canRollback };
}

function readSkillRecord(homeDir: string, id: string): SkillRecordLike | undefined {
  if (!SKILL_ID_PATTERN.test(id)) return undefined;
  const raw = readJsonRegular(path.join(skillsDirectory(homeDir), `${id}.json`), 4 * 1024 * 1024);
  if (!isRecord(raw) || !Array.isArray(raw.versions)) return undefined;
  return raw as SkillRecordLike;
}

function skillVersions(record: SkillRecordLike): SkillVersionLike[] {
  if (!Array.isArray(record.versions)) return [];
  return record.versions.filter((item): item is SkillVersionLike => isRecord(item));
}

function pendingSkillCandidate(record: SkillRecordLike): SkillVersionLike | undefined {
  const activeVersionNumber =
    typeof record.activeVersion === 'number' ? record.activeVersion : undefined;
  return skillVersions(record)
    .filter((item) => {
      if (
        typeof item.version !== 'number' ||
        item.status === 'disabled' ||
        item.userDisabled === true
      )
        return false;
      return activeVersionNumber !== undefined
        ? item.version > activeVersionNumber
        : item.status === 'candidate';
    })
    .sort((left, right) => Number(right.version) - Number(left.version))[0];
}

function latestSkillVersion(record: SkillRecordLike): SkillVersionLike | undefined {
  return skillVersions(record).reduce<SkillVersionLike | undefined>((latest, item) => {
    const version = typeof item.version === 'number' ? item.version : -1;
    const latestVersion = latest && typeof latest.version === 'number' ? latest.version : -1;
    return !latest || version > latestVersion ? item : latest;
  }, undefined);
}

function skillState(homeDir: string, id: string): InstalledState {
  const record = readSkillRecord(homeDir, id);
  if (!record) return { installed: false, active: false, disabled: false };
  const versions = skillVersions(record);
  const activeVersion =
    typeof record.activeVersion === 'number'
      ? versions.find((item) => item.version === record.activeVersion)
      : undefined;
  const chosen = activeVersion ?? latestSkillVersion(record);
  const definition = isRecord(chosen?.definition) ? chosen.definition : undefined;
  const source = definition && isRecord(definition.source) ? definition.source : undefined;
  const disabled =
    record.userDisabled === true || chosen?.userDisabled === true || chosen?.status === 'disabled';
  return {
    installed: true,
    active: Boolean(activeVersion && activeVersion.status === 'active' && !disabled),
    disabled: Boolean(disabled),
    verified: hasValidIsoTimestamp(chosen?.verifiedAt),
    ...(typeof definition?.name === 'string' ? { name: definition.name } : {}),
    sourceType: source?.type === 'builtin' ? 'builtin' : 'agent',
  };
}

function recipeState(homeDir: string, id: string): InstalledState {
  const raw = readJsonRegular(path.join(recipesDirectory(homeDir), `${id}.json`), MAX_RECIPE_BYTES);
  if (!isRecord(raw)) {
    const candidate = readJsonRegular(
      path.join(recipesDirectory(homeDir), `${id}.candidate.json`),
      MAX_RECIPE_BYTES,
    );
    if (!isRecord(candidate)) return { installed: false, active: false, disabled: false };
    return {
      installed: true,
      active: false,
      disabled: true,
      ...(typeof candidate.name === 'string' ? { name: candidate.name } : {}),
      sourceType: 'recipe',
    };
  }
  const status = !recipeActivationAllowed(raw)
    ? 'candidate'
    : typeof raw.status === 'string'
      ? raw.status
      : 'active';
  return {
    installed: true,
    active: status === 'active',
    disabled: status === 'candidate',
    ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
    sourceType: 'recipe',
  };
}

function installedState(homeDir: string, id: string, prefer: 'catalog' | 'custom'): InstalledState {
  const skill = skillState(homeDir, id);
  if (skill.installed) return skill;
  const recipe = recipeState(homeDir, id);
  if (recipe.installed) return recipe;
  return {
    installed: false,
    active: false,
    disabled: false,
    sourceType: prefer === 'catalog' ? 'builtin' : 'agent',
  };
}

function pluginView(
  entry: ExtendedCatalogEntry,
  state: InstalledState,
  defaultTrustTier: MarketplaceTrustTier = 'official',
  researchPluginIds: ReadonlySet<string> = new Set(),
  profileSelections: Readonly<Record<string, SelectedChromeProfileRecord>> = {},
  definition?: unknown,
  lifecycle?: ReturnType<typeof inspectCapabilityLifecycle>,
  officialCatalogMatch?: boolean,
  activeOfficialCatalogMatch?: boolean,
  installedVersion?: string,
): MarketplacePluginView {
  const trustTier = entry.trustTier ?? defaultTrustTier;
  const mediaTools = pluginMediaToolsFor(entry.id, entry.category);
  const sourceType = state.sourceType ?? 'builtin';
  const sourceLabel: MarketplaceSourceLabel = resolveMarketplaceSourceLabel({
    sourceType,
    trustTier,
    category: entry.category,
  });
  const researchCapable = isQueryResearchDefinition(definition, entry.domains);
  const profileRequired = pluginRequiresProfile(entry.id);
  const selectedProfileDirectory = profileRequired
    ? profileSelections[normalizeProfileSiteKey(entry.id)]?.profileDirectory
    : undefined;
  const resolvedInstalledVersion = activeOfficialCatalogMatch ? entry.version : installedVersion;
  const updateAvailable =
    trustTier === 'official' &&
    state.installed &&
    sourceType !== 'recipe' &&
    Boolean(officialCatalogMatch || !activeOfficialCatalogMatch);
  const verificationState: MarketplacePluginView['verificationState'] = state.installed
    ? state.active
      ? 'verified'
      : lifecycle?.hasCandidate
        ? lifecycle.candidateVerified
          ? 'verified'
          : 'candidate'
        : state.verified
          ? 'verified'
          : state.disabled
            ? 'candidate'
            : 'unverified'
    : trustTier === 'official'
      ? 'verified'
      : 'unverified';
  return {
    id: entry.id,
    name: entry.name,
    nameZh: entry.nameZh,
    description: entry.description,
    descriptionZh: entry.descriptionZh,
    category: entry.category,
    iconKey: entry.iconKey,
    domains: [...entry.domains],
    version: entry.version,
    ...(resolvedInstalledVersion ? { installedVersion: resolvedInstalledVersion } : {}),
    ...(updateAvailable ? { updateAvailable: true } : {}),
    sha256: entry.sha256,
    installed: state.installed,
    active: state.active,
    disabled: state.disabled,
    sourceType,
    trustTier,
    sourceLabel,
    author: entry.author ?? (trustTier === 'official' ? 'BrowserPaw' : undefined),
    ...(entry.sourceUrl ? { sourceUrl: entry.sourceUrl } : {}),
    featured: entry.featured === true || FEATURED_PLUGIN_IDS.has(entry.id),
    ...(mediaTools.length ? { mediaTools } : {}),
    researchCapable,
    researchEnabled: researchPluginIds.has(entry.id),
    loginRequired: pluginRequiresLogin(entry.id),
    profileRequired,
    ...(selectedProfileDirectory ? { selectedProfileDirectory } : {}),
    verificationState,
    ...(lifecycle?.hasCandidate ? { hasCandidate: true } : {}),
    ...(officialCatalogMatch ? { officialCatalogMatch: true } : {}),
    ...(activeOfficialCatalogMatch ? { activeOfficialCatalogMatch: true } : {}),
    ...(lifecycle?.canRollback ? { canRollback: true } : {}),
    ...(lifecycle?.activeVersionNumber !== undefined
      ? { activeVersionNumber: lifecycle.activeVersionNumber }
      : {}),
    ...(lifecycle?.candidateVersionNumber !== undefined
      ? { candidateVersionNumber: lifecycle.candidateVersionNumber }
      : {}),
    ...(lifecycle?.previousVersionNumber !== undefined
      ? { previousVersionNumber: lifecycle.previousVersionNumber }
      : {}),
  };
}

interface ImportProvenanceEntry {
  sha256: string;
  importedAt: string;
  sourceUrl?: string;
  author?: string;
}

function importProvenancePath(homeDir: string): string {
  return path.join(homeDir, 'import-provenance.json');
}

function readImportProvenanceMap(homeDir: string): Record<string, ImportProvenanceEntry> {
  const raw = readJsonRegular(importProvenancePath(homeDir), MAX_SKILL_BYTES);
  if (!isRecord(raw)) return {};
  const out: Record<string, ImportProvenanceEntry> = {};
  for (const [id, entry] of Object.entries(raw)) {
    if (!SKILL_ID_PATTERN.test(id) || !isRecord(entry) || typeof entry.sha256 !== 'string') {
      continue;
    }
    out[id] = {
      sha256: entry.sha256,
      importedAt: typeof entry.importedAt === 'string' ? entry.importedAt : '',
      ...(typeof entry.sourceUrl === 'string' && entry.sourceUrl.trim()
        ? { sourceUrl: entry.sourceUrl.trim() }
        : {}),
      ...(typeof entry.author === 'string' && entry.author.trim()
        ? { author: entry.author.trim() }
        : {}),
    };
  }
  return out;
}

function recordImportProvenance(homeDir: string, id: string, entry: ImportProvenanceEntry): void {
  const map = readImportProvenanceMap(homeDir);
  map[id] = entry;
  ensureDirectory(homeDir);
  atomicWrite(importProvenancePath(homeDir), `${JSON.stringify(map, null, 2)}\n`);
}

function removeImportProvenance(homeDir: string, id: string): boolean {
  const file = importProvenancePath(homeDir);
  const map = readImportProvenanceMap(homeDir);
  if (!Object.prototype.hasOwnProperty.call(map, id)) return false;
  delete map[id];
  atomicWrite(file, `${JSON.stringify(map, null, 2)}\n`);
  return true;
}

function customPluginView(
  homeDir: string,
  id: string,
  state: InstalledState,
  researchPluginIds: ReadonlySet<string> = new Set(),
  provenance?: ImportProvenanceEntry,
  profileSelections: Readonly<Record<string, SelectedChromeProfileRecord>> = {},
): MarketplacePluginView {
  const record = state.sourceType === 'recipe' ? undefined : readSkillRecord(homeDir, id);
  const chosen = record
    ? (skillVersions(record).find((item) => item.version === record.activeVersion) ??
      latestSkillVersion(record))
    : undefined;
  const def = isRecord(chosen?.definition) ? chosen.definition : undefined;
  const domains = Array.isArray(def?.domains)
    ? def.domains.filter((item): item is string => typeof item === 'string')
    : [];
  const recipe =
    state.sourceType === 'recipe'
      ? (readJsonRegular(path.join(recipesDirectory(homeDir), `${id}.json`), MAX_RECIPE_BYTES) ??
        readJsonRegular(
          path.join(recipesDirectory(homeDir), `${id}.candidate.json`),
          MAX_RECIPE_BYTES,
        ))
      : undefined;
  const recipeDomains =
    isRecord(recipe) && Array.isArray(recipe.domains) && recipe.domains.length
      ? recipe.domains.filter((item): item is string => typeof item === 'string')
      : isRecord(recipe) && Array.isArray(recipe.steps)
        ? inferDomainsFromSteps(recipe.steps.filter(Array.isArray))
        : [];
  const name =
    state.name ?? (isRecord(recipe) && typeof recipe.name === 'string' ? recipe.name : id);
  const author =
    provenance?.author ??
    (def && typeof def.author === 'string' ? def.author : undefined) ??
    (isRecord(recipe) && typeof recipe.author === 'string' ? recipe.author : undefined);
  const sourceUrl =
    provenance?.sourceUrl ??
    (def && typeof def.sourceUrl === 'string' ? def.sourceUrl : undefined) ??
    (isRecord(recipe) && typeof recipe.sourceUrl === 'string' ? recipe.sourceUrl : undefined);
  const mediaTools = pluginMediaToolsFor(id);
  const resolvedDomains = state.sourceType === 'recipe' ? recipeDomains : domains;
  const sourceType = state.sourceType ?? 'agent';
  const isImportedThirdParty = Boolean(provenance || sourceUrl);
  const isUncuratedLearnedRecipe =
    isRecord(recipe) && recipe.origin === 'learned' && !isAgentCuratedRecipe(recipe);
  const isLearned =
    !isImportedThirdParty && (isAgentSkillDefinition(def) || isAgentCuratedRecipe(recipe));
  const sourceLabel: MarketplaceSourceLabel = isImportedThirdParty
    ? 'imported-third-party'
    : isLearned
      ? 'learned'
      : 'custom';
  const trustTier: MarketplaceTrustTier | undefined = isImportedThirdParty
    ? 'imported-third-party'
    : undefined;
  const category = inferCategoryFromDomains(resolvedDomains);
  const lifecycle = inspectCapabilityLifecycle(homeDir, id, sourceType);
  const verificationState: MarketplacePluginView['verificationState'] = isUncuratedLearnedRecipe
    ? lifecycle.hasCandidate
      ? 'candidate'
      : 'unverified'
    : state.active
      ? 'verified'
      : lifecycle.hasCandidate
        ? lifecycle.candidateVerified
          ? 'verified'
          : 'candidate'
        : state.verified
          ? 'verified'
          : state.disabled
            ? 'candidate'
            : 'unverified';
  return {
    id,
    name,
    nameZh: name,
    description:
      (def && typeof def.description === 'string' ? def.description : undefined) ??
      (isRecord(recipe) && typeof recipe.description === 'string' ? recipe.description : ''),
    descriptionZh: '',
    category,
    iconKey: category === 'custom' ? 'cat-custom' : `cat-${category}`,
    domains: resolvedDomains,
    version:
      (def && typeof def.version === 'string' ? def.version : undefined) ??
      (isRecord(recipe) && typeof recipe.version === 'string' ? recipe.version : undefined) ??
      'custom',
    ...(provenance?.sha256 ? { sha256: provenance.sha256 } : {}),
    installed: state.installed,
    active: state.active,
    disabled: state.disabled,
    sourceType,
    ...(isImportedThirdParty ? {} : { installSource: 'custom' as const }),
    ...(trustTier ? { trustTier } : {}),
    sourceLabel,
    ...(author ? { author } : {}),
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(mediaTools.length ? { mediaTools } : {}),
    researchCapable:
      state.sourceType !== 'recipe' && isQueryResearchDefinition(def, resolvedDomains),
    researchEnabled: state.sourceType !== 'recipe' && researchPluginIds.has(id),
    loginRequired: pluginRequiresLogin(id),
    profileRequired: pluginRequiresProfile(id),
    ...(pluginRequiresProfile(id) &&
    profileSelections[normalizeProfileSiteKey(id)]?.profileDirectory
      ? {
          selectedProfileDirectory: profileSelections[normalizeProfileSiteKey(id)].profileDirectory,
        }
      : {}),
    verificationState,
    ...(isLearned ? { learnedId: id } : {}),
    ...(lifecycle.hasCandidate ? { hasCandidate: true } : {}),
    ...(lifecycle.canRollback ? { canRollback: true } : {}),
    ...(lifecycle.activeVersionNumber !== undefined
      ? { activeVersionNumber: lifecycle.activeVersionNumber }
      : {}),
    ...(lifecycle.candidateVersionNumber !== undefined
      ? { candidateVersionNumber: lifecycle.candidateVersionNumber }
      : {}),
    ...(lifecycle.previousVersionNumber !== undefined
      ? { previousVersionNumber: lifecycle.previousVersionNumber }
      : {}),
  };
}

function marketplaceState(
  homeDir: string,
  catalogPath?: string,
  host?: NativeMessagingHost | null,
  bundledDir?: string,
): MarketplaceStatePayload {
  const catalog = readCatalog(homeDir, catalogPath);
  const community = readCommunityCatalog(homeDir, catalogPath);
  const searchConfig = loadSearchCoreConfig(homeDir);
  const researchPluginIds = new Set(searchConfig.researchPluginIds);
  const provenanceMap = readImportProvenanceMap(homeDir);
  const profileSelections = readPluginProfileSelections(homeDir);
  const buildCatalogPluginView = (
    entry: ExtendedCatalogEntry,
    defaultTrustTier: MarketplaceTrustTier,
  ): MarketplacePluginView => {
    const state = installedState(homeDir, entry.id, 'catalog');
    const trustTier = entry.trustTier ?? defaultTrustTier;
    const lifecycle = state.installed
      ? inspectCapabilityLifecycle(homeDir, entry.id, state.sourceType ?? 'builtin')
      : undefined;
    const officialCatalogMatch = isExactOfficialCatalogCandidate(
      homeDir,
      entry,
      trustTier,
      state,
      bundledDir,
    );
    const activeOfficialCatalogMatch = isExactOfficialCatalogActiveDefinition(
      homeDir,
      entry,
      trustTier,
      state,
      bundledDir,
    );
    const installedRecord =
      state.installed && state.sourceType !== 'recipe'
        ? readSkillRecord(homeDir, entry.id)
        : undefined;
    const installedChosen = installedRecord
      ? (skillVersions(installedRecord).find(
          (item) => item.version === installedRecord.activeVersion,
        ) ?? latestSkillVersion(installedRecord))
      : undefined;
    const installedVersion =
      typeof installedChosen?.catalogVersion === 'string' && installedChosen.catalogVersion.trim()
        ? installedChosen.catalogVersion.trim()
        : undefined;
    return pluginView(
      entry,
      state,
      defaultTrustTier,
      researchPluginIds,
      profileSelections,
      readInstalledOrBundledDefinition(homeDir, entry.id, bundledDir),
      lifecycle,
      officialCatalogMatch,
      activeOfficialCatalogMatch,
      installedVersion,
    );
  };
  const plugins: MarketplacePluginView[] = catalog.entries.map((entry) =>
    buildCatalogPluginView(entry, 'official'),
  );
  const catalogIds = new Set(catalog.entries.map((entry) => entry.id));
  for (const entry of community.entries) {
    if (catalogIds.has(entry.id)) continue;
    catalogIds.add(entry.id);
    plugins.push(buildCatalogPluginView(entry, 'reviewed-third-party'));
  }
  for (const id of jsonDirectoryIds(skillsDirectory(homeDir))) {
    if (catalogIds.has(id)) continue;
    const state = skillState(homeDir, id);
    if (!state.installed) continue;
    plugins.push(
      customPluginView(homeDir, id, state, researchPluginIds, provenanceMap[id], profileSelections),
    );
    if (plugins.length >= MAX_LISTED_CUSTOM_ITEMS) break;
  }
  for (const id of recipeDirectoryIds(recipesDirectory(homeDir))) {
    if (catalogIds.has(id) || plugins.some((plugin) => plugin.id === id)) continue;
    const state = recipeState(homeDir, id);
    if (!state.installed) continue;
    plugins.push(
      customPluginView(homeDir, id, state, researchPluginIds, provenanceMap[id], profileSelections),
    );
    if (plugins.length >= MAX_LISTED_CUSTOM_ITEMS) break;
  }
  const nativeNegotiation =
    host && typeof host.getProtocolNegotiation === 'function'
      ? host.getProtocolNegotiation()
      : null;
  const capabilitySummary = buildUnifiedCapabilitySummary(homeDir, {
    nativeProtocol: nativeNegotiation ? summarizeNegotiation(nativeNegotiation) : null,
  });
  return {
    preferences: readNativePreferences(homeDir),
    catalogUpdatedAt: catalog.updatedAt,
    plugins,
    mirrorChain: [...MIRROR_CHAIN],
    capabilitySummary,
  };
}

function unusedSkillBrowser() {
  const reject = () => {
    throw new Error('Marketplace validation does not execute browser actions.');
  };
  return {
    start: async () => reject(),
    open: async () => reject(),
    call: async () => reject(),
    finish: async () => reject(),
  };
}

async function validateAndStoreSkillDefinition(
  homeDir: string,
  definition: SkillDefinition,
  catalogVersion?: string,
): Promise<void> {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition))
    throw new ManagementError('Skill definition must be an object.', 'invalid_definition');
  const id = definition.id;
  if (typeof id !== 'string' || !SKILL_ID_PATTERN.test(id))
    throw new ManagementError('Skill id is invalid.', 'invalid_definition');
  const serialized = JSON.stringify(definition);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SKILL_BYTES)
    throw new ManagementError('Skill definition must not exceed 256 KiB.', 'definition_too_large');
  ensureDirectory(skillsDirectory(homeDir));
  const staging = fs.mkdtempSync(path.join(homeDir, '.skill-staging-'));
  try {
    fs.writeFileSync(path.join(staging, `${id}.json`), serialized, { mode: 0o600 });
    const store = new BrowserSkillStore({
      root: skillsDirectory(homeDir),
      browser: unusedSkillBrowser(),
    });
    if (definition.source?.type === 'agent') {
      await store.propose(definition);
    } else if (!(await store.loadBundledSkill(staging, id))) {
      throw new ManagementError(`Skill ${id} could not be validated.`, 'invalid_definition');
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  activateStoredSkill(homeDir, id, serialized, catalogVersion);
}

function activateStoredSkill(
  homeDir: string,
  id: string,
  serializedDefinition: string,
  catalogVersion?: string,
): void {
  const file = path.join(skillsDirectory(homeDir), `${id}.json`);
  const raw = readJsonRegular(file, 4 * 1024 * 1024);
  if (!isRecord(raw) || !Array.isArray(raw.versions) || !raw.versions.length)
    throw new ManagementError(`Skill ${id} record is missing or invalid.`, 'install_failed');
  const record = raw as Record<string, unknown> & SkillRecordLike;
  const versions = skillVersions(record);
  const selected = [...versions]
    .reverse()
    .find((item) => JSON.stringify(item.definition) === serializedDefinition);
  if (!selected)
    throw new ManagementError(`Skill ${id} conflicts with a local version.`, 'install_failed');
  for (const version of versions) {
    if (version !== selected && version.status === 'active') version.status = 'verified';
  }
  selected.status = 'active';
  selected.verifiedAt = new Date().toISOString();
  if (catalogVersion) selected.catalogVersion = catalogVersion;
  delete selected.userDisabled;
  delete selected.degraded;
  delete selected.lastError;
  delete selected.failureCount;
  record.activeVersion = selected.version;
  delete record.userDisabled;
  delete record.autoUpdatePolicy;
  const serialized = JSON.stringify(record);
  if (Buffer.byteLength(serialized, 'utf8') > 4 * 1024 * 1024)
    throw new ManagementError('Skill record exceeds the readable limit.', 'install_failed');
  atomicWrite(file, `${JSON.stringify(record, null, 2)}\n`);
}

function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

interface HttpsDownloadResult {
  body: Buffer;
  contentType: string;
  finalUrl: string;
}

interface HttpsDownloadOptions {
  maxBytes: number;
  timeoutMs: number;
  accept?: string;
  signal?: AbortSignal;
  maxRedirects?: number;
  validateUrl?: (url: URL) => void;
}

function downloadHttps(
  url: string,
  options: HttpsDownloadOptions,
  redirectsRemaining = options.maxRedirects ?? 0,
): Promise<HttpsDownloadResult> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return Promise.reject(new Error('Invalid HTTPS URL'));
  }
  if (parsedUrl.protocol !== 'https:') {
    return Promise.reject(new Error('Only HTTPS URLs are permitted'));
  }
  try {
    options.validateUrl?.(parsedUrl);
  } catch (error) {
    return Promise.reject(error);
  }
  if (options.signal?.aborted) {
    return Promise.reject(new Error('Request aborted'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      request.destroy(new Error('Request aborted'));
    };
    function settle(operation: () => void) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      options.signal?.removeEventListener('abort', onAbort);
      operation();
    }
    function fail(error: Error) {
      settle(() => reject(error));
    }
    const request = https.request(
      url,
      {
        method: 'GET',
        lookup: safeLookup as never,
        timeout: options.timeoutMs,
        headers: {
          accept: options.accept ?? 'application/json',
          'user-agent': `BrowserPaw/${CURRENT_VERSION}`,
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const headers = response.headers ?? {};
        const location = typeof headers.location === 'string' ? headers.location : undefined;
        if (
          location &&
          redirectsRemaining > 0 &&
          (status === 301 || status === 302 || status === 303 || status === 307 || status === 308)
        ) {
          response.resume();
          let nextUrl: URL;
          try {
            nextUrl = new URL(location, parsedUrl);
          } catch {
            fail(new Error('Invalid redirect URL'));
            return;
          }
          if (nextUrl.protocol !== 'https:') {
            fail(new Error('Redirect to non-HTTPS URL refused'));
            return;
          }
          try {
            options.validateUrl?.(nextUrl);
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          settle(() => {
            downloadHttps(nextUrl.toString(), options, redirectsRemaining - 1).then(
              resolve,
              reject,
            );
          });
          return;
        }
        if (status !== 200) {
          response.resume();
          fail(new Error(`Remote responded with HTTP ${status}`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        response.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > options.maxBytes) {
            request.destroy(new Error(`Response exceeded ${options.maxBytes} byte limit`));
            return;
          }
          chunks.push(chunk);
        });
        const rawContentType = headers['content-type'];
        const contentType = Array.isArray(rawContentType)
          ? (rawContentType[0] ?? '')
          : (rawContentType ?? '');
        response.on('end', () =>
          settle(() =>
            resolve({
              body: Buffer.concat(chunks),
              contentType,
              finalUrl: url,
            }),
          ),
        );
        response.on('error', fail);
      },
    );
    const deadline = setTimeout(
      () => request.destroy(new Error('Request timed out')),
      options.timeoutMs,
    );
    options.signal?.addEventListener('abort', onAbort, { once: true });
    request.on('timeout', () => request.destroy(new Error('Request timed out')));
    request.on('error', fail);
    request.end();
  });
}

async function downloadGitHubFile(rawUrl: string, maxBytes: number, signal?: AbortSignal) {
  const options = { maxBytes, timeoutMs: MIRROR_TIMEOUT_MS, signal };
  try {
    return await downloadHttps(rawUrl, options);
  } catch (error) {
    if (signal?.aborted) throw error;
    const match = /^\/([\w.-]+)\/([\w.-]+)\/([^/]+)\/(.+)$/.exec(new URL(rawUrl).pathname);
    if (!match) throw error;
    const [, owner, repo, ref, file] = match;
    const api = new URL(`https://api.github.com/repos/${owner}/${repo}/contents/${file}`);
    api.searchParams.set('ref', decodeURIComponent(ref));
    return downloadHttps(api.href, {
      ...options,
      timeoutMs: 8000,
      accept: 'application/vnd.github.raw+json',
    });
  }
}

function joinedMirrorBase(base: string, relative: string): string {
  const normalized = base.endsWith('/') ? base : `${base}/`;
  return `${normalized}${relative.replace(/^\/+/, '')}`;
}

interface MirrorCandidate {
  url: string;
  source: 'mirror' | 'github';
  routeKey: string;
  custom?: boolean;
}

let recentMirrorWinner: { routeKey: string; at: number } | undefined;

function mirrorCandidates(
  entry: MarketplaceCatalogEntry,
  customMirrorBase?: string,
): MirrorCandidate[] {
  const relative = entry.recipePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const raw = `${GITHUB_RAW_BASE}${relative}`;
  const candidates: MirrorCandidate[] = [];
  if (customMirrorBase)
    candidates.push({
      url: joinedMirrorBase(customMirrorBase, relative),
      source: 'mirror',
      routeKey: `custom:${customMirrorBase}`,
      custom: true,
    });
  candidates.push({
    url: `https://ghfast.top/${raw}`,
    source: 'mirror',
    routeKey: 'https://ghfast.top/',
  });
  candidates.push({
    url: `https://gh-proxy.com/${raw}`,
    source: 'mirror',
    routeKey: 'https://gh-proxy.com/',
  });
  candidates.push({
    url: `https://cdn.jsdelivr.net/gh/GoldenLoaf24h/browserpaw@main/${relative}`,
    source: 'mirror',
    routeKey: 'https://cdn.jsdelivr.net/',
  });
  candidates.push({
    url: raw,
    source: 'github',
    routeKey: 'https://raw.githubusercontent.com/',
  });
  return candidates;
}

async function fetchVerifiedCandidate(
  candidate: MirrorCandidate,
  entry: MarketplaceCatalogEntry,
  signal?: AbortSignal,
): Promise<{ definition: SkillDefinition; candidate: MirrorCandidate; rawBody: Buffer }> {
  const { body } =
    candidate.source === 'github'
      ? await downloadGitHubFile(candidate.url, MAX_MIRROR_BYTES, signal)
      : await downloadHttps(candidate.url, {
          maxBytes: MAX_MIRROR_BYTES,
          timeoutMs: MIRROR_TIMEOUT_MS,
          signal,
        });
  const digest = sha256(body);
  if (digest.toLowerCase() !== entry.sha256.toLowerCase()) {
    throw new Error(`Checksum mismatch from ${new URL(candidate.url).host}`);
  }
  const definition = JSON.parse(body.toString('utf8')) as SkillDefinition;
  if (!definition || definition.id !== entry.id) {
    throw new Error(`Mirror returned a different plugin than ${entry.id}`);
  }
  return { definition, candidate, rawBody: body };
}

async function raceMirrorCandidates(
  candidates: MirrorCandidate[],
  entry: MarketplaceCatalogEntry,
  warnings: string[],
): Promise<
  { definition: SkillDefinition; candidate: MirrorCandidate; rawBody: Buffer } | undefined
> {
  if (!candidates.length) return undefined;
  const controllers = candidates.map(() => new AbortController());
  return new Promise((resolve) => {
    let settled = false;
    let remaining = candidates.length;
    candidates.forEach((candidate, index) => {
      fetchVerifiedCandidate(candidate, entry, controllers[index].signal).then(
        (result) => {
          if (settled) return;
          settled = true;
          controllers.forEach((controller, idx) => {
            if (idx !== index) controller.abort();
          });
          resolve(result);
        },
        (error) => {
          if (!settled) {
            const msg = errorMessage(error);
            warnings.push(
              msg.startsWith('Checksum mismatch') || msg.startsWith('Mirror returned')
                ? msg
                : `${new URL(candidate.url).host}: ${msg}`,
            );
          }
          remaining -= 1;
          if (remaining === 0 && !settled) {
            settled = true;
            resolve(undefined);
          }
        },
      );
    });
  });
}

async function installPlugin(
  homeDir: string,
  entry: ExtendedCatalogEntry,
  options: {
    bundledDir?: string;
  },
): Promise<{ installSource: 'mirror' | 'github' | 'bundled'; warnings: string[] }> {
  const warnings: string[] = [];
  const preferences = readNativePreferences(homeDir);
  if (preferences.mirrorEnabled) {
    const candidates = mirrorCandidates(entry, preferences.customMirrorBase);
    const customCandidate = candidates.find((item) => item.custom);
    const builtinCandidates = candidates.filter((item) => !item.custom);

    if (customCandidate) {
      try {
        const winner = await fetchVerifiedCandidate(customCandidate, entry);
        await validateAndStoreSkillDefinition(homeDir, winner.definition, entry.version);
        writeVerifiedCachedRecipe(homeDir, entry.id, winner.rawBody);
        return { installSource: winner.candidate.source, warnings };
      } catch (error) {
        const msg = errorMessage(error);
        warnings.push(
          msg.startsWith('Checksum mismatch') || msg.startsWith('Mirror returned')
            ? msg
            : `${new URL(customCandidate.url).host}: ${msg}`,
        );
      }
    }

    let toRace = builtinCandidates;
    if (recentMirrorWinner && Date.now() - recentMirrorWinner.at < MIRROR_WINNER_TTL_MS) {
      const preferred = builtinCandidates.find(
        (item) => item.routeKey === recentMirrorWinner?.routeKey,
      );
      if (preferred) {
        try {
          const winner = await fetchVerifiedCandidate(preferred, entry);
          recentMirrorWinner = { routeKey: preferred.routeKey, at: Date.now() };
          await validateAndStoreSkillDefinition(homeDir, winner.definition, entry.version);
          writeVerifiedCachedRecipe(homeDir, entry.id, winner.rawBody);
          return { installSource: winner.candidate.source, warnings };
        } catch (error) {
          recentMirrorWinner = undefined;
          const msg = errorMessage(error);
          warnings.push(
            msg.startsWith('Checksum mismatch') || msg.startsWith('Mirror returned')
              ? msg
              : `${new URL(preferred.url).host}: ${msg}`,
          );
          toRace = builtinCandidates.filter((item) => item.routeKey !== preferred.routeKey);
        }
      }
    }

    const raced = await raceMirrorCandidates(toRace, entry, warnings);
    if (raced) {
      recentMirrorWinner = { routeKey: raced.candidate.routeKey, at: Date.now() };
      await validateAndStoreSkillDefinition(homeDir, raced.definition, entry.version);
      writeVerifiedCachedRecipe(homeDir, entry.id, raced.rawBody);
      return { installSource: raced.candidate.source, warnings };
    }
  }
  const bundled = readBundledDefinition(homeDir, entry.id, options.bundledDir);
  const bundledDir = bundledRecipesDir(homeDir, options.bundledDir);
  const needsDownload = entry.remote || entry.trustTier === 'reviewed-third-party';
  if (
    needsDownload &&
    (!bundled ||
      !bundledDir ||
      sha256(fs.readFileSync(path.join(bundledDir, `${entry.id}.json`))) !==
        entry.sha256.toLowerCase())
  ) {
    if (preferences.mirrorEnabled) {
      throw new ManagementError(
        'No verified copy is available. Refresh the catalog or retry.',
        'plugin_unavailable',
      );
    }
    const { definition, rawBody } = await fetchVerifiedCandidate(
      {
        url: `${GITHUB_RAW_BASE}${entry.recipePath}`,
        source: 'github',
        routeKey: GITHUB_RAW_BASE,
      },
      entry,
    );
    await validateAndStoreSkillDefinition(homeDir, definition, entry.version);
    writeVerifiedCachedRecipe(homeDir, entry.id, rawBody);
    return { installSource: 'github', warnings };
  }
  if (!isRecord(bundled)) {
    throw new ManagementError(
      `Plugin ${entry.id} is unavailable offline and no bundled recipe was found.`,
      'plugin_unavailable',
    );
  }
  const definition = bundled as unknown as SkillDefinition;
  if (!definition || definition.id !== entry.id)
    throw new ManagementError(
      `Bundled recipe for ${entry.id} is missing or invalid.`,
      'plugin_unavailable',
    );
  await validateAndStoreSkillDefinition(homeDir, definition, entry.version);
  return { installSource: 'bundled', warnings };
}

function verificationCommand(homeDir: string, id: string, kind: 'skill' | 'recipe'): string {
  const conflict = kind === 'skill' ? recipeState(homeDir, id) : skillState(homeDir, id);
  return `browserpaw recipe validate ${id}${conflict.installed ? ' --kind ' + kind : ''}`;
}

function togglePlugin(
  homeDir: string,
  id: string,
  enabled: boolean,
  kind: 'skill' | 'recipe',
): void {
  const skillFile = path.join(skillsDirectory(homeDir), `${id}.json`);
  const skillRaw = kind === 'skill' ? readJsonRegular(skillFile, 4 * 1024 * 1024) : undefined;
  if (isRecord(skillRaw) && Array.isArray(skillRaw.versions)) {
    const record = skillRaw as Record<string, unknown> & SkillRecordLike;
    const selected =
      skillVersions(record).find((item) => item.version === record.activeVersion) ??
      latestSkillVersion(record);
    if (!selected) throw new ManagementError(`Skill ${id} has no versions.`, 'state_failed');
    if (enabled) {
      if (
        !hasValidIsoTimestamp(selected.verifiedAt) &&
        (selected.status === 'candidate' || isAgentSkillDefinition(selected.definition))
      ) {
        throw new ManagementError(
          `Candidate ${id} requires independent verification before activation. Run: ${verificationCommand(homeDir, id, 'skill')}`,
          'verification_required',
        );
      }
      for (const version of skillVersions(record)) {
        if (version !== selected && version.status === 'active') version.status = 'verified';
      }
      selected.status = 'active';
      delete selected.userDisabled;
      delete selected.degraded;
      delete selected.lastError;
      delete selected.failureCount;
      record.activeVersion = selected.version;
      delete record.userDisabled;
    } else {
      selected.status = 'disabled';
      selected.userDisabled = true;
      record.userDisabled = true;
    }
    atomicWrite(skillFile, `${JSON.stringify(record, null, 2)}\n`);
    return;
  }
  const recipeFile = path.join(recipesDirectory(homeDir), `${id}.json`);
  const recipeRaw = kind === 'recipe' ? readJsonRegular(recipeFile, MAX_RECIPE_BYTES) : undefined;
  if (isRecord(recipeRaw) && Array.isArray(recipeRaw.steps)) {
    const recipe = validateSavedRecipe(recipeRaw);
    if (enabled && recipe.origin === 'learned' && !isAgentCuratedRecipe(recipe)) {
      throw new ManagementError(
        `Learned capability ${id} requires Agent analysis and curation before activation.`,
        'agent_curation_required',
      );
    }
    if (enabled && recipe.origin === 'learned' && !hasValidIsoTimestamp(recipe.verifiedAt)) {
      throw new ManagementError(
        `Candidate ${id} requires independent verification before activation. Run: ${verificationCommand(homeDir, id, 'recipe')}`,
        'verification_required',
      );
    }
    atomicWrite(
      recipeFile,
      serializeSavedRecipe({ ...recipe, status: enabled ? 'active' : 'candidate' }),
    );
    return;
  }
  throw new ManagementError(`Plugin ${id} is not installed.`, 'not_installed');
}

function listLearnedCapabilities(homeDir: string): LearnedCapabilityView[] {
  const provenanceMap = readImportProvenanceMap(homeDir);
  const capabilities: LearnedCapabilityView[] = [];

  for (const id of jsonDirectoryIds(skillsDirectory(homeDir))) {
    const state = skillState(homeDir, id);
    if (!state.installed) continue;
    const view = customPluginView(homeDir, id, state, new Set(), provenanceMap[id], {});
    const lifecycle = inspectCapabilityLifecycle(homeDir, id, state.sourceType ?? 'agent');
    if (view.sourceLabel !== 'learned') {
      continue;
    }
    capabilities.push({
      id,
      kind: 'skill',
      name: view.name,
      domains: view.domains,
      sourceLabel: view.sourceLabel ?? 'learned',
      status: state.active ? 'active' : lifecycle.hasCandidate ? 'candidate' : 'disabled',
      verificationState: view.verificationState ?? 'unverified',
      hasCandidate: lifecycle.hasCandidate,
      candidateVerified: lifecycle.candidateVerified,
      canRollback: lifecycle.canRollback,
      ...(lifecycle.activeVersionNumber !== undefined
        ? { activeVersion: lifecycle.activeVersionNumber }
        : {}),
      ...(lifecycle.candidateVersionNumber !== undefined
        ? { candidateVersion: lifecycle.candidateVersionNumber }
        : {}),
      ...(lifecycle.previousVersionNumber !== undefined
        ? { previousVersion: lifecycle.previousVersionNumber }
        : {}),
      ...(lifecycle.hasCandidate && !lifecycle.candidateVerified
        ? { verifyCommand: verificationCommand(homeDir, id, 'skill') }
        : {}),
    });
  }

  for (const id of recipeDirectoryIds(recipesDirectory(homeDir))) {
    const state = recipeState(homeDir, id);
    if (!state.installed) continue;
    const recipeRaw =
      readJsonRegular(savedRecipeFilePath(id, homeDir), MAX_RECIPE_BYTES) ??
      readJsonRegular(candidateRecipeFilePath(id, homeDir), MAX_RECIPE_BYTES);
    if (!isAgentCuratedRecipe(recipeRaw)) {
      continue;
    }
    const view = customPluginView(homeDir, id, state, new Set(), provenanceMap[id], {});
    const lifecycle = inspectCapabilityLifecycle(homeDir, id, 'recipe');
    if (view.sourceLabel !== 'learned') {
      continue;
    }
    capabilities.push({
      id,
      kind: 'recipe',
      name: view.name,
      domains: view.domains,
      sourceLabel: view.sourceLabel ?? 'custom',
      status: state.active ? 'active' : lifecycle.hasCandidate ? 'candidate' : 'disabled',
      verificationState: view.verificationState ?? 'unverified',
      hasCandidate: lifecycle.hasCandidate,
      candidateVerified: lifecycle.candidateVerified,
      canRollback: lifecycle.canRollback,
      ...(lifecycle.hasCandidate && !lifecycle.candidateVerified
        ? { verifyCommand: verificationCommand(homeDir, id, 'recipe') }
        : {}),
    });
  }

  return capabilities;
}

function workflowDependencies(homeDir: string, context: ManagementContext) {
  const profile = context.host?.getCanvasIdentity?.()?.profileScope;
  const dir = profile ? profileHome(homeDir, profile) : homeDir;
  return [...currentDefinitions(dir), ...listWorkflowState(dir).workflows];
}

function workflowsReferencingCapability(
  homeDir: string,
  id: string,
  kind?: 'skill' | 'recipe',
  workflows: ReturnType<typeof workflowDependencies> = listWorkflowState(homeDir).workflows,
): Array<{ id: string; title: string }> {
  return Array.from(
    new Map(
      workflows
        .filter((workflow) =>
          workflow.steps.some(
            (step) => step.pluginId === id && (!kind || !step.kind || step.kind === kind),
          ),
        )
        .map((workflow) => [workflow.id, { id: workflow.id, title: workflow.name }]),
    ).values(),
  );
}

function buildLearningStatus(homeDir: string, context: ManagementContext): LearningStatus {
  const workflows = workflowDependencies(homeDir, context);
  const capabilities = listLearnedCapabilities(homeDir).map((capability) => {
    const affectedWorkflows = workflowsReferencingCapability(
      homeDir,
      capability.id,
      capability.kind,
      workflows,
    );
    return affectedWorkflows.length ? { ...capability, affectedWorkflows } : capability;
  });
  return {
    ...getLearningStatus(homeDir),
    capabilities,
  };
}

function activateLearnedCapability(
  homeDir: string,
  id: string,
  requestedVersion?: number,
  requestedKind?: 'skill' | 'recipe',
): { id: string; kind: 'skill' | 'recipe'; version?: number } {
  const skillFile = path.join(skillsDirectory(homeDir), `${id}.json`);
  const skillRaw = readJsonRegular(skillFile, 4 * 1024 * 1024);
  if (requestedKind !== 'recipe' && isRecord(skillRaw) && Array.isArray(skillRaw.versions)) {
    const record = skillRaw as Record<string, unknown> & SkillRecordLike;
    const versions = skillVersions(record);
    const activeVersionNumber =
      typeof record.activeVersion === 'number' ? record.activeVersion : undefined;
    const target =
      requestedVersion !== undefined
        ? versions
            .filter(
              (item) =>
                typeof item.version === 'number' &&
                item.version === requestedVersion &&
                item.version !== activeVersionNumber &&
                item.status !== 'disabled' &&
                item.userDisabled !== true,
            )
            .sort((left, right) => Number(right.version) - Number(left.version))[0]
        : pendingSkillCandidate(record);
    if (!target || typeof target.version !== 'number') {
      throw new ManagementError(`No candidate version found for ${id}.`, 'candidate_not_found');
    }
    if (!hasValidIsoTimestamp(target.verifiedAt)) {
      throw new ManagementError(
        `Candidate ${id} requires independent verification before activation. Run: ${verificationCommand(homeDir, id, 'skill')}`,
        'verification_required',
      );
    }
    for (const version of versions) {
      if (version.status === 'active') version.status = 'verified';
    }
    target.status = 'active';
    delete target.userDisabled;
    delete target.degraded;
    delete target.lastError;
    delete target.failureCount;
    record.activeVersion = target.version;
    delete record.userDisabled;
    atomicWrite(skillFile, `${JSON.stringify(record, null, 2)}\n`);
    return { id, kind: 'skill', version: target.version };
  }
  if (requestedKind === 'skill') {
    throw new ManagementError(`No candidate version found for ${id}.`, 'candidate_not_found');
  }

  const candidateFile = candidateRecipeFilePath(id, homeDir);
  const candidateRaw = readJsonRegular(candidateFile, MAX_RECIPE_BYTES);
  const activeFile = savedRecipeFilePath(id, homeDir);
  const activeRaw = readJsonRegular(activeFile, MAX_RECIPE_BYTES);
  const targetRaw = isRecord(candidateRaw)
    ? candidateRaw
    : isRecord(activeRaw) && activeRaw.status === 'candidate'
      ? activeRaw
      : undefined;
  if (!targetRaw) {
    throw new ManagementError(`No candidate revision found for ${id}.`, 'candidate_not_found');
  }
  let definition: SavedRecipe;
  try {
    definition = validateSavedRecipe(targetRaw);
  } catch (error) {
    throw new ManagementError(
      error instanceof Error ? error.message : String(error),
      'invalid_definition',
    );
  }
  if (definition.origin === 'learned' && !isAgentCuratedRecipe(definition)) {
    throw new ManagementError(
      `Learned capability ${id} requires Agent analysis and curation before activation.`,
      'agent_curation_required',
    );
  }
  if (!hasValidIsoTimestamp(definition.verifiedAt)) {
    throw new ManagementError(
      `Candidate ${id} requires independent verification before activation. Run: ${verificationCommand(homeDir, id, 'recipe')}`,
      'verification_required',
    );
  }
  if (isRecord(candidateRaw)) {
    const activated = activateRecipeCandidate(definition, homeDir);
    if (!activated) {
      throw new ManagementError(
        `Candidate ${id} changed during activation. Review and verify it again.`,
        'candidate_changed',
      );
    }
  } else {
    atomicWrite(activeFile, serializeSavedRecipe({ ...definition, status: 'active' }));
  }
  return { id, kind: 'recipe' };
}

function rollbackLearnedCapability(
  homeDir: string,
  id: string,
  requestedVersion?: number,
  requestedKind?: 'skill' | 'recipe',
): { id: string; kind: 'skill' | 'recipe'; version?: number } {
  const skillFile = path.join(skillsDirectory(homeDir), `${id}.json`);
  const skillRaw = readJsonRegular(skillFile, 4 * 1024 * 1024);
  if (requestedKind !== 'recipe' && isRecord(skillRaw) && Array.isArray(skillRaw.versions)) {
    const record = skillRaw as Record<string, unknown> & SkillRecordLike;
    const versions = skillVersions(record);
    const activeVersionNumber =
      typeof record.activeVersion === 'number' ? record.activeVersion : undefined;
    const eligible = versions
      .filter(
        (item) =>
          typeof item.version === 'number' &&
          item.version !== activeVersionNumber &&
          hasValidIsoTimestamp(item.verifiedAt) &&
          item.status !== 'disabled' &&
          (requestedVersion === undefined || item.version === requestedVersion),
      )
      .sort((left, right) => Number(right.version) - Number(left.version));
    const target = eligible[0];
    if (!target || typeof target.version !== 'number') {
      throw new ManagementError(
        `Capability ${id} has no previous independently verified revision.`,
        'revision_not_found',
      );
    }
    for (const version of versions) {
      if (version.status === 'active') version.status = 'verified';
    }
    target.status = 'active';
    delete target.userDisabled;
    record.activeVersion = target.version;
    record.autoUpdatePolicy = 'pinned';
    delete record.userDisabled;
    atomicWrite(skillFile, `${JSON.stringify(record, null, 2)}\n`);
    return { id, kind: 'skill', version: target.version };
  }
  if (requestedKind === 'skill') {
    throw new ManagementError(
      `Capability ${id} has no previous independently verified revision.`,
      'revision_not_found',
    );
  }

  const activeFile = savedRecipeFilePath(id, homeDir);
  if (readJsonRegular(activeFile, MAX_RECIPE_BYTES) !== undefined) {
    try {
      rollbackSavedRecipe(id, homeDir);
      return { id, kind: 'recipe' };
    } catch (error) {
      throw new ManagementError(
        error instanceof Error ? error.message : String(error),
        'revision_not_found',
      );
    }
  }
  throw new ManagementError(
    `Capability ${id} has no previous independently verified revision.`,
    'revision_not_found',
  );
}

function uninstallPlugin(
  homeDir: string,
  id: string,
  targetKind: 'skill' | 'recipe',
): {
  skillRemoved: boolean;
  recipeFilesRemoved: Array<'active' | 'candidate' | 'previous'>;
} {
  let skillRemoved = false;
  const recipeFilesRemoved: Array<'active' | 'candidate' | 'previous'> = [];
  if (targetKind !== 'recipe') {
    const skillFile = path.join(skillsDirectory(homeDir), `${id}.json`);
    const fileStat = fs.lstatSync(skillFile, { throwIfNoEntry: false });
    if (fileStat) {
      if (fileStat.isSymbolicLink() || !fileStat.isFile())
        throw new ManagementError(`Skill ${id} record is not a regular file.`, 'unsafe_path');
      fs.rmSync(skillFile, { force: true });
      skillRemoved = true;
    }
  }
  if (targetKind !== 'skill') {
    const activeFile = savedRecipeFilePath(id, homeDir);
    const candidateFile = candidateRecipeFilePath(id, homeDir);
    const previousFile = previousRecipePath(homeDir, id);
    if (fs.lstatSync(activeFile, { throwIfNoEntry: false })) recipeFilesRemoved.push('active');
    if (fs.lstatSync(candidateFile, { throwIfNoEntry: false }))
      recipeFilesRemoved.push('candidate');
    if (fs.lstatSync(previousFile, { throwIfNoEntry: false })) recipeFilesRemoved.push('previous');
    if (recipeFilesRemoved.length > 0) {
      removeSavedRecipe(id, homeDir);
    }
  }
  if (!skillRemoved && recipeFilesRemoved.length === 0) {
    throw new ManagementError(`Plugin ${id} is not installed.`, 'not_installed');
  }
  return { skillRemoved, recipeFilesRemoved };
}

function sanitizeHost(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const host = value.trim().toLowerCase();
  if (!host || host.length > 253) return undefined;
  if (host.includes('://') || host.includes('@') || host.includes('/') || /\s/.test(host))
    return undefined;
  if (
    !/^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(host)
  )
    return undefined;
  return host;
}

function sanitizeExtensionSettings(input: unknown): ExtensionSettingsBackup {
  const settings: ExtensionSettingsBackup = {};
  if (!isRecord(input)) return settings;
  if (input.uiLanguage === 'auto' || input.uiLanguage === 'zh-CN' || input.uiLanguage === 'en')
    settings.uiLanguage = input.uiLanguage;
  if (
    input.themePreference === 'auto' ||
    input.themePreference === 'light' ||
    input.themePreference === 'dark'
  )
    settings.themePreference = input.themePreference;
  if (
    input.agentCursorMode === 'off' ||
    input.agentCursorMode === 'auto' ||
    input.agentCursorMode === 'always'
  )
    settings.agentCursorMode = input.agentCursorMode;
  if (input.agentWindowMode === 'tab' || input.agentWindowMode === 'window')
    settings.agentWindowMode = input.agentWindowMode;
  if (typeof input.agentPausePersistent === 'boolean')
    settings.agentPausePersistent = input.agentPausePersistent;
  const policy = input.agentSitePolicy;
  if (isRecord(policy) && (policy.mode === 'blocklist' || policy.mode === 'allowlist')) {
    const hosts: string[] = [];
    if (Array.isArray(policy.hosts)) {
      for (const item of policy.hosts) {
        const host = sanitizeHost(item);
        if (host && !hosts.includes(host)) hosts.push(host);
        if (hosts.length >= 500) break;
      }
    }
    settings.agentSitePolicy = { mode: policy.mode, hosts };
  }
  return settings;
}

const CAPABILITY_CHOICE_SOURCES = new Set<CapabilityStableSource>([
  'official',
  'reviewed-third-party',
  'imported-third-party',
  'learned',
  'custom',
]);
const CAPABILITY_CHOICE_STATES = new Set<CapabilityUserChoiceState>(['disabled', 'uninstalled']);

function safeNativePreferences(value: unknown): NativePreferences {
  const record = isRecord(value) ? value : {};
  const autoDiscoverOfficialPlugins =
    typeof record.autoDiscoverOfficialPlugins === 'boolean'
      ? record.autoDiscoverOfficialPlugins
      : typeof record.pureCore === 'boolean'
        ? !record.pureCore
        : true;
  const preferences: NativePreferences = {
    autoDiscoverOfficialPlugins,
    pureCore: !autoDiscoverOfficialPlugins,
    mirrorEnabled: record.mirrorEnabled === true,
  };
  const customMirrorBase = validateCustomMirrorBase(record.customMirrorBase);
  if (customMirrorBase) preferences.customMirrorBase = customMirrorBase;
  return preferences;
}

function sanitizeUserChoices(value: unknown): CapabilityChoiceRecord[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const sanitized: CapabilityChoiceRecord[] = [];
  for (const item of value) {
    if (sanitized.length >= 200) break;
    if (!isRecord(item)) continue;
    const source = item.source;
    const capabilityId = item.capabilityId;
    const state = item.state;
    const updatedAt = item.updatedAt;
    if (
      typeof source !== 'string' ||
      !CAPABILITY_CHOICE_SOURCES.has(source as CapabilityStableSource)
    ) {
      continue;
    }
    if (typeof capabilityId !== 'string' || !SKILL_ID_PATTERN.test(capabilityId)) continue;
    if (
      typeof state !== 'string' ||
      !CAPABILITY_CHOICE_STATES.has(state as CapabilityUserChoiceState)
    ) {
      continue;
    }
    const key = capabilityChoiceKey(source as CapabilityStableSource, capabilityId);
    if (seen.has(key)) continue;
    seen.add(key);
    sanitized.push({
      source: source as CapabilityStableSource,
      capabilityId,
      state: state as CapabilityUserChoiceState,
      updatedAt: hasValidIsoTimestamp(updatedAt) ? (updatedAt as string) : new Date().toISOString(),
    });
  }
  return sanitized;
}

function planBackupRestore(
  bundle: BrowserPawBackupBundle,
  homeDir: string,
): {
  conflicts: BackupConflictItem[];
  willRestoreBuiltins: string[];
  willRestoreCustomSkills: string[];
  willRestoreCustomRecipes: string[];
  choicesToApply: CapabilityChoiceRecord[];
} {
  const choicesResult = readCapabilityChoicesResult(homeDir);
  const localByKey = new Map<string, CapabilityChoiceRecord>();
  if (choicesResult.status !== 'error') {
    for (const record of choicesResult.choices) {
      localByKey.set(capabilityChoiceKey(record.source, record.capabilityId), record);
    }
  }
  const conflicts: BackupConflictItem[] = [];
  const willRestoreBuiltins: string[] = [];
  const willRestoreCustomSkills: string[] = [];
  const willRestoreCustomRecipes: string[] = [];
  const choicesToApply: CapabilityChoiceRecord[] = [];

  for (const id of bundle.installedSkillIds) {
    const local = localByKey.get(capabilityChoiceKey('official', id));
    if (choicesResult.status === 'error') {
      conflicts.push({
        source: 'official',
        capabilityId: id,
        localChoice: 'disabled',
        backupAction: 'install',
        reason: 'Local capability choices file is unreadable; skipping automatic restore.',
      });
      continue;
    }
    if (local && (local.state === 'disabled' || local.state === 'uninstalled')) {
      conflicts.push({
        source: 'official',
        capabilityId: id,
        localChoice: local.state,
        backupAction: 'install',
        reason: `Local choice marks this capability as ${local.state}.`,
      });
      continue;
    }
    willRestoreBuiltins.push(id);
  }

  for (const item of bundle.customSkills) {
    const local = localByKey.get(capabilityChoiceKey('custom', item.id));
    if (choicesResult.status === 'error') {
      conflicts.push({
        source: 'custom',
        capabilityId: item.id,
        localChoice: 'disabled',
        backupAction: 'restore_custom',
        reason: 'Local capability choices file is unreadable; skipping automatic restore.',
      });
      continue;
    }
    if (local && (local.state === 'disabled' || local.state === 'uninstalled')) {
      conflicts.push({
        source: 'custom',
        capabilityId: item.id,
        localChoice: local.state,
        backupAction: 'restore_custom',
        reason: `Local choice marks this custom skill as ${local.state}.`,
      });
      continue;
    }
    willRestoreCustomSkills.push(item.id);
  }

  for (const item of bundle.customRecipes) {
    const local = localByKey.get(capabilityChoiceKey('custom', item.id));
    if (choicesResult.status === 'error') {
      conflicts.push({
        source: 'custom',
        capabilityId: item.id,
        localChoice: 'disabled',
        backupAction: 'restore_custom',
        reason: 'Local capability choices file is unreadable; skipping automatic restore.',
      });
      continue;
    }
    if (local && (local.state === 'disabled' || local.state === 'uninstalled')) {
      conflicts.push({
        source: 'custom',
        capabilityId: item.id,
        localChoice: local.state,
        backupAction: 'restore_custom',
        reason: `Local choice marks this custom recipe as ${local.state}.`,
      });
      continue;
    }
    willRestoreCustomRecipes.push(item.id);
  }

  for (const choice of bundle.userChoices ?? []) {
    if (choicesResult.status === 'error') {
      conflicts.push({
        source: choice.source,
        capabilityId: choice.capabilityId,
        localChoice: 'disabled',
        backupAction: 'apply_choice',
        reason: 'Local capability choices file is unreadable; skipping automatic choice import.',
      });
      continue;
    }
    const local = localByKey.get(capabilityChoiceKey(choice.source, choice.capabilityId));
    if (local && local.state !== choice.state) {
      conflicts.push({
        source: choice.source,
        capabilityId: choice.capabilityId,
        localChoice: local.state,
        backupAction: 'apply_choice',
        reason: `Local choice (${local.state}) differs from backup choice (${choice.state}).`,
      });
      continue;
    }
    choicesToApply.push(choice);
  }

  return {
    conflicts,
    willRestoreBuiltins,
    willRestoreCustomSkills,
    willRestoreCustomRecipes,
    choicesToApply,
  };
}

function collectCustomSkills(
  homeDir: string,
  catalogIds: Set<string>,
): BrowserPawBackupBundle['customSkills'] {
  const custom: BrowserPawBackupBundle['customSkills'] = [];
  for (const id of jsonDirectoryIds(skillsDirectory(homeDir))) {
    if (catalogIds.has(id) || custom.length >= 50) continue;
    const record = readJsonRegular(
      path.join(skillsDirectory(homeDir), `${id}.json`),
      4 * 1024 * 1024,
    );
    if (!isRecord(record) || !Array.isArray(record.versions) || !record.versions.length) continue;
    try {
      assertNoStoredCredentials(record);
    } catch {
      continue;
    }
    custom.push({ id, record });
  }
  return custom;
}

function collectCustomRecipes(
  homeDir: string,
  catalogIds: Set<string>,
): BrowserPawBackupBundle['customRecipes'] {
  const custom: BrowserPawBackupBundle['customRecipes'] = [];
  for (const id of jsonDirectoryIds(recipesDirectory(homeDir))) {
    if (catalogIds.has(id) || custom.length >= 50) continue;
    const recipe = readJsonRegular(
      path.join(recipesDirectory(homeDir), `${id}.json`),
      MAX_RECIPE_BYTES,
    );
    if (!isRecord(recipe)) continue;
    try {
      const validated = validateSavedRecipe(recipe);
      custom.push({ id, recipe: validated });
    } catch {
      continue;
    }
  }
  return custom;
}

function exportBackup(homeDir: string, params: Record<string, unknown>): BrowserPawBackupBundle {
  const catalog = readCatalog(homeDir, undefined, true);
  const catalogIds = new Set(catalog.entries.map((entry) => entry.id));
  const installedSkillIds = catalog.entries
    .filter((entry) => installedState(homeDir, entry.id, 'catalog').installed)
    .map((entry) => entry.id);
  const userChoices = readCapabilityChoices(homeDir);
  return {
    format: 'browserpaw-backup',
    schemaVersion: 2,
    appVersion: CURRENT_VERSION,
    exportedAt: new Date().toISOString(),
    extensionSettings: sanitizeExtensionSettings(params.extensionSettings),
    nativePreferences: readNativePreferences(homeDir),
    installedSkillIds,
    customSkills: collectCustomSkills(homeDir, catalogIds),
    customRecipes: collectCustomRecipes(homeDir, catalogIds),
    ...(userChoices.length ? { userChoices } : {}),
  };
}

function validateBundle(value: unknown): BrowserPawBackupBundle {
  if (!isRecord(value))
    throw new ManagementError('Backup must be a JSON object.', 'invalid_backup');
  if (value.format !== 'browserpaw-backup')
    throw new ManagementError('Backup format must be browserpaw-backup.', 'invalid_backup');
  if (value.schemaVersion !== 1 && value.schemaVersion !== 2)
    throw new ManagementError('Unsupported backup schemaVersion.', 'unsupported_backup');
  const schemaVersion = value.schemaVersion as 1 | 2;
  if (typeof value.appVersion !== 'string' || typeof value.exportedAt !== 'string')
    throw new ManagementError('Backup metadata is incomplete.', 'invalid_backup');
  if (!Array.isArray(value.installedSkillIds))
    throw new ManagementError('Backup installedSkillIds must be an array.', 'invalid_backup');
  const installedSkillIds = value.installedSkillIds
    .filter((id): id is string => typeof id === 'string' && SKILL_ID_PATTERN.test(id))
    .slice(0, 100);
  if (!Array.isArray(value.customSkills))
    throw new ManagementError('Backup customSkills must be an array.', 'invalid_backup');
  const customSkills = value.customSkills.slice(0, 50).flatMap((item) => {
    if (!isRecord(item) || typeof item.id !== 'string' || !SKILL_ID_PATTERN.test(item.id))
      return [];
    if (!isRecord(item.record) || !Array.isArray(item.record.versions)) return [];
    return [{ id: item.id, record: item.record }];
  });
  if (!Array.isArray(value.customRecipes))
    throw new ManagementError('Backup customRecipes must be an array.', 'invalid_backup');
  const customRecipes = value.customRecipes.slice(0, 50).flatMap((item) => {
    if (!isRecord(item) || typeof item.id !== 'string' || !SKILL_ID_PATTERN.test(item.id))
      return [];
    if (!isRecord(item.recipe)) return [];
    return [{ id: item.id, recipe: item.recipe }];
  });
  const userChoices = schemaVersion === 2 ? sanitizeUserChoices(value.userChoices) : undefined;
  return {
    format: 'browserpaw-backup',
    schemaVersion,
    appVersion: value.appVersion,
    exportedAt: value.exportedAt,
    extensionSettings: sanitizeExtensionSettings(value.extensionSettings),
    nativePreferences: safeNativePreferences(value.nativePreferences),
    installedSkillIds,
    customSkills,
    customRecipes,
    ...(userChoices && userChoices.length ? { userChoices } : {}),
  };
}

function parseBundleParams(params: Record<string, unknown>): BrowserPawBackupBundle {
  let raw: unknown;
  if (typeof params.jsonText === 'string') {
    if (Buffer.byteLength(params.jsonText, 'utf8') > MAX_BACKUP_BYTES)
      throw new ManagementError('Backup exceeds 2 MiB.', 'backup_too_large');
    try {
      raw = JSON.parse(params.jsonText);
    } catch {
      throw new ManagementError('Backup is not valid JSON.', 'invalid_backup');
    }
  } else if (params.bundle !== undefined) {
    raw = params.bundle;
    if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > MAX_BACKUP_BYTES)
      throw new ManagementError('Backup exceeds 2 MiB.', 'backup_too_large');
  } else {
    throw new ManagementError('Backup payload is required.', 'invalid_backup');
  }
  return validateBundle(raw);
}

let extensionProbeCache:
  { host: NativeMessagingHost; at: number; value?: Record<string, unknown> } | undefined;

async function probeExtension(
  host: NativeMessagingHost | null | undefined,
  timeoutMs = 2500,
): Promise<Record<string, unknown> | undefined> {
  if (!host?.isConnected) return undefined;
  if (
    extensionProbeCache?.host === host &&
    Date.now() - extensionProbeCache.at < EXTENSION_PROBE_TTL_MS
  )
    return extensionProbeCache.value;
  try {
    const response = await host.sendRequestToExtensionAndWait(
      { name: TOOL_NAMES.BROWSER.DOCTOR, args: { verbose: true } },
      NativeMessageType.CALL_TOOL,
      timeoutMs,
    );
    const value =
      response?.status === 'success' && response.data
        ? (tryParseCallResult(response.data) ?? undefined)
        : undefined;
    extensionProbeCache = { host, at: Date.now(), value };
    return value;
  } catch {
    return undefined;
  }
}

const CHROME_WEB_STORE_ID = 'pdkdbmpebopmbnbbkcbnfkcnhkkdfndh';
const EDGE_ADDONS_ID = 'fndpknjllkmgklnlnhhkhcghhhkjhlnb';

function compareExpectedExtensionBuild(
  homeDir: string,
  extension: Record<string, unknown> | undefined,
): {
  expectedBuildId?: string;
  buildComparison?: 'match' | 'mismatch' | 'store' | 'unavailable';
  buildMismatch?: boolean;
} {
  if (!extension) return {};
  const actualBuildId =
    typeof extension.buildId === 'string' && extension.buildId.trim()
      ? extension.buildId.trim()
      : undefined;
  const extensionId =
    typeof extension.extensionId === 'string' ? extension.extensionId.trim() : undefined;
  const envDir = process.env.BROWSERPAW_EXTENSION_SYNC_DIR?.trim();
  if (!envDir && (extensionId === CHROME_WEB_STORE_ID || extensionId === EDGE_ADDONS_ID)) {
    return { buildComparison: 'store', buildMismatch: false };
  }
  const candidateDir = envDir || path.join(homeDir, 'extension');
  try {
    const provenancePath = path.join(candidateDir, 'browserpaw-build.json');
    if (!fs.existsSync(provenancePath)) {
      return { buildComparison: 'unavailable' };
    }
    const parsed = JSON.parse(fs.readFileSync(provenancePath, 'utf8')) as Record<string, unknown>;
    const expectedBuildId =
      typeof parsed.buildId === 'string' && parsed.buildId.trim()
        ? parsed.buildId.trim()
        : undefined;
    if (!expectedBuildId || !actualBuildId) {
      return {
        ...(expectedBuildId ? { expectedBuildId } : {}),
        buildComparison: 'unavailable',
      };
    }
    const buildMismatch = expectedBuildId !== actualBuildId;
    return {
      expectedBuildId,
      buildComparison: buildMismatch ? 'mismatch' : 'match',
      buildMismatch,
    };
  } catch {
    return { buildComparison: 'unavailable' };
  }
}

const ALLOWLISTED_CATALOG_CACHE_FILES = ['catalog.json', 'community-catalog.json'] as const;
const ALLOWED_TASK_LEDGER_STATUSES = new Set(['active', 'paused', 'finished', 'cancelled']);
const TASK_FILES_PREVIEW_TTL_MS = 15 * 60_000;
const MAX_TASK_FILES_PREVIEWS = 32;

interface FileSnapshot {
  relativePath: string;
  size: number;
  ino: number;
  dev: number;
  mtimeMs: number;
}

interface StoredTaskFilesPreviewItem {
  opaqueId: string;
  taskId: string;
  status: string;
  bucketPath: string;
  bytes: number;
  files: FileSnapshot[];
}

interface StoredTaskFilesPreview {
  previewId: string;
  homeDir: string;
  profileScope: string;
  createdAtMs: number;
  itemsByOpaqueId: Map<string, StoredTaskFilesPreviewItem>;
}

const taskFilesPreviewStore = new Map<string, StoredTaskFilesPreview>();

function currentProfileScope(context: ManagementContext): string {
  const scope = context.host?.getCanvasIdentity?.()?.profileScope;
  return typeof scope === 'string' && scope.trim() ? scope.trim() : '';
}

function buildDiagnosticNodes(options: {
  checkedAt: string;
  extensionConnected: boolean;
  hostRunning: boolean;
  buildMismatch?: boolean;
  doctorMeasured: boolean;
  serverStatusMeasured?: boolean;
  serverStatus?: DiagnosticsDoctorPayload['serverStatus'];
}): DiagnosticNodeProbe[] {
  const hostMeasured = options.serverStatusMeasured ?? options.doctorMeasured;
  const extensionStatus: DiagnosticNodeProbe['status'] = !options.extensionConnected
    ? 'failed'
    : options.buildMismatch
      ? 'degraded'
      : 'ok';
  const extensionNode: DiagnosticNodeProbe = {
    id: 'extension',
    status: extensionStatus,
    evidenceSource: options.doctorMeasured || options.extensionConnected ? 'measured' : 'fallback',
    checkedAt: options.checkedAt,
    ...(options.buildMismatch ? { code: 'build_mismatch' } : {}),
  };
  const nativeHostStatus: DiagnosticNodeProbe['status'] = hostMeasured
    ? options.hostRunning && options.serverStatus === 'connected'
      ? 'ok'
      : 'failed'
    : options.hostRunning
      ? 'ok'
      : 'failed';
  const nativeHostNode: DiagnosticNodeProbe = {
    id: 'nativeHost',
    status: nativeHostStatus,
    evidenceSource: hostMeasured ? 'measured' : 'fallback',
    checkedAt: options.checkedAt,
    ...(hostMeasured && options.serverStatus && options.serverStatus !== 'connected'
      ? { code: options.serverStatus }
      : {}),
  };
  const cliNode: DiagnosticNodeProbe = {
    id: 'cli',
    status: 'unchecked',
    evidenceSource: 'unchecked',
  };
  return [extensionNode, nativeHostNode, cliNode];
}

async function diagnosticsSummary(
  homeDir: string,
  context: ManagementContext,
): Promise<DiagnosticsSummaryPayload> {
  const host = context.host;
  const extension = await probeExtension(host);
  const buildInfo = compareExpectedExtensionBuild(homeDir, extension);
  const hostFingerprint = context.server?.getBuildFingerprint?.();
  const protocolSummary =
    isRecord(extension?.protocol) && typeof extension.protocol.negotiated === 'number'
      ? `v${extension.protocol.negotiated}`
      : typeof extension?.protocol === 'string'
        ? extension.protocol
        : undefined;
  const checkedAt = new Date().toISOString();
  const extensionConnected = host?.isConnected === true;
  const hostRunning = context.server?.isRunning === true;
  return {
    cliVersion: CURRENT_VERSION,
    port: context.server?.port ?? 0,
    pid: process.pid,
    ...(context.server?.instanceId ? { instanceId: context.server.instanceId } : {}),
    hostRunning,
    extensionConnected,
    serverStatusMeasured: false,
    checkedAt,
    nodes: buildDiagnosticNodes({
      checkedAt,
      extensionConnected,
      hostRunning,
      buildMismatch: buildInfo.buildMismatch,
      doctorMeasured: false,
    }),
    ...(typeof extension?.manifestVersion === 'string'
      ? { extensionVersion: extension.manifestVersion }
      : {}),
    ...(typeof extension?.buildId === 'string' ? { extensionBuildId: extension.buildId } : {}),
    ...buildInfo,
    ...(hostFingerprint ? { hostFingerprint } : {}),
    ...(protocolSummary ? { protocol: protocolSummary } : {}),
    ...(typeof extension?.healthy === 'boolean' ? { doctorHealthy: extension.healthy } : {}),
    events: readRecentEvents(homeDir, 60),
  };
}

function inspectSiteIconDiskOnly(filePath: string): {
  exists: boolean;
  isLink: boolean;
  entryCount: number;
  diskBytes: number;
} {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false, isLink: false, entryCount: 0, diskBytes: 0 };
    }
    return { exists: true, isLink: true, entryCount: 0, diskBytes: 0 };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { exists: true, isLink: true, entryCount: 0, diskBytes: 0 };
  }
  let entryCount = 0;
  try {
    const raw = readJsonRegular(filePath, MAX_ICON_CACHE_BYTES + 256 * 1024);
    if (isRecord(raw) && raw.version === 1 && isRecord(raw.entries)) {
      const now = Date.now();
      for (const value of Object.values(raw.entries)) {
        if (!isRecord(value) || typeof value.at !== 'number' || !isRecord(value.payload)) continue;
        const payload = value.payload as unknown as SiteIconFetchPayload;
        if (typeof payload.domain !== 'string' || typeof payload.source !== 'string') continue;
        const entry: SiteIconDiskEntry = { at: value.at, payload };
        if (now - entry.at < siteIconEntryTtl(entry)) entryCount += 1;
      }
    }
  } catch {
    entryCount = 0;
  }
  return { exists: true, isLink: false, entryCount, diskBytes: stat.size };
}

function isSiteIconCacheBusy(filePath: string): boolean {
  const prefix = `${filePath}::`;
  for (const key of siteIconInFlight.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function isMarketplaceCatalogCacheBusy(cacheDir: string): boolean {
  for (const file of ALLOWLISTED_CATALOG_CACHE_FILES) {
    if (catalogRequests.has(path.join(cacheDir, file))) return true;
  }
  return false;
}

function previewRebuildableCaches(
  homeDir: string,
  profileScope: string,
): DiagnosticsCachePreviewPayload {
  const iconFile = siteIconCacheFilePath(homeDir, profileScope || undefined);
  const iconDisk = inspectSiteIconDiskOnly(iconFile);
  const iconBusy = isSiteIconCacheBusy(iconFile);
  const cacheDir = path.join(homeDir, 'marketplace-cache');
  const catalogBusy = isMarketplaceCatalogCacheBusy(cacheDir);
  let catalogFiles = 0;
  let catalogBytes = 0;
  let catalogHasLink = false;
  for (const name of ALLOWLISTED_CATALOG_CACHE_FILES) {
    const filePath = path.join(cacheDir, name);
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        catalogHasLink = true;
        continue;
      }
      catalogFiles += 1;
      catalogBytes += stat.size;
    } catch {
      // Missing file is simply absent from cache totals.
    }
  }
  const siteIconsCategory: CacheCategoryPreviewItem = {
    id: 'site_icons',
    scope: 'profile',
    countUnit: 'entries',
    count: iconDisk.entryCount,
    diskBytes: iconDisk.diskBytes,
    clearable: !iconBusy && !iconDisk.isLink,
    ...(iconBusy
      ? { reason: 'Site icon cache write is in progress.' }
      : iconDisk.isLink
        ? { reason: 'Site icon cache path is a link and will not be modified.' }
        : {}),
  };
  const catalogCategory: CacheCategoryPreviewItem = {
    id: 'marketplace_catalog',
    scope: 'global',
    countUnit: 'files',
    count: catalogFiles,
    diskBytes: catalogBytes,
    clearable: !catalogBusy && !(catalogHasLink && catalogFiles === 0),
    ...(catalogBusy
      ? { reason: 'Marketplace catalog refresh is in progress.' }
      : catalogHasLink && catalogFiles === 0
        ? { reason: 'Catalog cache entries are links and will not be modified.' }
        : {}),
  };
  const memoryEntries = siteIconMemoryCache.get(iconFile)?.size ?? 0;
  return {
    profileScope: profileScope || 'default',
    generatedAt: new Date().toISOString(),
    totalDiskBytes: siteIconsCategory.diskBytes + catalogCategory.diskBytes,
    categories: [siteIconsCategory, catalogCategory],
    memoryCache: {
      entries: memoryEntries,
      excludedFromDisk: true,
    },
  };
}

function clearRebuildableCaches(
  homeDir: string,
  profileScope: string,
  categories: RebuildableCacheCategoryId[],
): DiagnosticsCacheClearPayload {
  const iconFile = siteIconCacheFilePath(homeDir, profileScope || undefined);
  const cacheDir = path.join(homeDir, 'marketplace-cache');
  const outcomes: CacheCategoryClearOutcome[] = [];
  let totalFreed = 0;
  let totalRemoved = 0;

  for (const category of categories) {
    if (category === 'site_icons') {
      if (isSiteIconCacheBusy(iconFile)) {
        outcomes.push({
          id: 'site_icons',
          freedBytes: 0,
          removedFiles: 0,
          skippedReason: 'Site icon cache write is in progress.',
        });
        continue;
      }
      const disk = inspectSiteIconDiskOnly(iconFile);
      if (disk.isLink) {
        outcomes.push({
          id: 'site_icons',
          freedBytes: 0,
          removedFiles: 0,
          skippedReason: 'Site icon cache path is a link and was skipped.',
        });
        continue;
      }
      let freedBytes = 0;
      let removedFiles = 0;
      let errorText: string | undefined;
      if (disk.exists) {
        try {
          fs.unlinkSync(iconFile);
          freedBytes = disk.diskBytes;
          removedFiles = 1;
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            errorText = `Failed to remove site-icons.json: ${errorMessage(error)}`;
          }
        }
      }
      if (!errorText) {
        const memEntries = siteIconMemoryCache.get(iconFile)?.size ?? 0;
        siteIconMemoryCache.delete(iconFile);
        totalFreed += freedBytes;
        totalRemoved += removedFiles;
        outcomes.push({
          id: 'site_icons',
          freedBytes,
          removedFiles,
          clearedEntries: Math.max(disk.entryCount, memEntries),
        });
      } else {
        outcomes.push({
          id: 'site_icons',
          freedBytes: 0,
          removedFiles: 0,
          error: errorText,
        });
      }
      continue;
    }

    if (category === 'marketplace_catalog') {
      if (isMarketplaceCatalogCacheBusy(cacheDir)) {
        outcomes.push({
          id: 'marketplace_catalog',
          freedBytes: 0,
          removedFiles: 0,
          skippedReason: 'Marketplace catalog refresh is in progress.',
        });
        continue;
      }
      let freedBytes = 0;
      let removedFiles = 0;
      const errors: string[] = [];
      let skippedLink = false;
      for (const name of ALLOWLISTED_CATALOG_CACHE_FILES) {
        const filePath = path.join(cacheDir, name);
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(filePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            errors.push(`Failed to inspect ${name}: ${errorMessage(error)}`);
          }
          continue;
        }
        if (stat.isSymbolicLink() || !stat.isFile()) {
          skippedLink = true;
          continue;
        }
        try {
          fs.unlinkSync(filePath);
          freedBytes += stat.size;
          removedFiles += 1;
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            errors.push(`Failed to remove ${name}: ${errorMessage(error)}`);
          }
        }
      }
      totalFreed += freedBytes;
      totalRemoved += removedFiles;
      outcomes.push({
        id: 'marketplace_catalog',
        freedBytes,
        removedFiles,
        ...(skippedLink && removedFiles === 0 && !errors.length
          ? { skippedReason: 'Marketplace catalog cache link was skipped.' }
          : {}),
        ...(errors.length ? { error: errors.join('; ') } : {}),
      });
    }
  }

  return {
    freedBytes: totalFreed,
    removedFiles: totalRemoved,
    categories: outcomes,
    preview: previewRebuildableCaches(homeDir, profileScope),
  };
}

function pruneExpiredTaskFilesPreviews(now = Date.now()): void {
  for (const [id, entry] of taskFilesPreviewStore.entries()) {
    if (now - entry.createdAtMs > TASK_FILES_PREVIEW_TTL_MS) {
      taskFilesPreviewStore.delete(id);
    }
  }
  while (taskFilesPreviewStore.size > MAX_TASK_FILES_PREVIEWS) {
    const oldest = taskFilesPreviewStore.keys().next().value;
    if (oldest === undefined) break;
    taskFilesPreviewStore.delete(oldest);
  }
}

type StrictTaskLedgerResult =
  | { ok: true; tasks: Map<string, { status: string; createdAt?: string; updatedAt?: string }> }
  | { ok: false };

function readTaskLedgerStrict(homeDir: string): StrictTaskLedgerResult {
  const filePath = taskLedgerFile(homeDir);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return { ok: false };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return { ok: false };
  }
  if (!isRecord(parsed) || !isRecord(parsed.tasks)) return { ok: false };
  const tasks = new Map<string, { status: string; createdAt?: string; updatedAt?: string }>();
  for (const [id, rawTask] of Object.entries(parsed.tasks)) {
    if (!isRecord(rawTask) || typeof rawTask.status !== 'string') return { ok: false };
    if (!ALLOWED_TASK_LEDGER_STATUSES.has(rawTask.status)) return { ok: false };
    const createdAt =
      typeof rawTask.createdAt === 'number'
        ? new Date(rawTask.createdAt).toISOString()
        : typeof rawTask.createdAt === 'string'
          ? rawTask.createdAt
          : undefined;
    const updatedAt =
      typeof rawTask.updatedAt === 'number'
        ? new Date(rawTask.updatedAt).toISOString()
        : typeof rawTask.updatedAt === 'string'
          ? rawTask.updatedAt
          : undefined;
    tasks.set(id, {
      status: rawTask.status,
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    });
  }
  return { ok: true, tasks };
}

function normalizePathForCompare(raw: string): string {
  const resolved = path.resolve(raw);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

type StrictWorkflowRefsResult =
  { ok: true; taskIds: Set<string>; outputPaths: Set<string> } | { ok: false };

function collectWorkflowReferencesStrict(homeDir: string): StrictWorkflowRefsResult {
  const workflowFiles: string[] = [path.join(homeDir, 'workflows.json')];
  const profilesDir = path.join(homeDir, 'profiles');
  try {
    const profilesStat = fs.lstatSync(profilesDir);
    if (profilesStat.isSymbolicLink()) return { ok: false };
    if (profilesStat.isDirectory()) {
      for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        workflowFiles.push(path.join(profilesDir, entry.name, 'workflows.json'));
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return { ok: false };
  }

  const taskIds = new Set<string>();
  const outputPaths = new Set<string>();

  for (const filePath of workflowFiles) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      return { ok: false };
    }
    if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false };
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      return { ok: false };
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.workflows)) return { ok: false };
    for (const wf of parsed.workflows) {
      if (!isRecord(wf)) continue;
      if (typeof wf.taskId === 'string' && wf.taskId) taskIds.add(wf.taskId);
      if (Array.isArray(wf.outputs)) {
        for (const out of wf.outputs) {
          if (typeof out === 'string' && out.trim()) outputPaths.add(normalizePathForCompare(out));
        }
      }
      if (Array.isArray(wf.steps)) {
        for (const step of wf.steps) {
          if (!isRecord(step)) continue;
          if (isRecord(step.receipt) && typeof step.receipt.taskId === 'string') {
            taskIds.add(step.receipt.taskId);
          }
          if (isRecord(step.receipt) && Array.isArray(step.receipt.outputs)) {
            for (const out of step.receipt.outputs) {
              if (typeof out === 'string' && out.trim()) {
                outputPaths.add(normalizePathForCompare(out));
              }
            }
          }
          if (Array.isArray(step.outputs)) {
            for (const out of step.outputs) {
              if (typeof out === 'string' && out.trim()) {
                outputPaths.add(normalizePathForCompare(out));
              }
            }
          }
        }
      }
    }
  }

  return { ok: true, taskIds, outputPaths };
}

interface BucketScanResult {
  bytes: number;
  files: FileSnapshot[];
  dirs: string[];
  fileTypes: string[];
  hasLink: boolean;
  incomplete: boolean;
}

function scanTaskBucketStrict(bucketPath: string): BucketScanResult {
  const files: FileSnapshot[] = [];
  const dirs: string[] = [];
  const types = new Set<string>();
  let bytes = 0;
  let hasLink = false;
  let incomplete = false;

  const visit = (currentDir: string) => {
    let dirStat: fs.Stats;
    try {
      dirStat = fs.lstatSync(currentDir);
    } catch {
      incomplete = true;
      return;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      hasLink = true;
      return;
    }
    dirs.push(currentDir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      incomplete = true;
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(fullPath);
      } catch {
        incomplete = true;
        continue;
      }
      if (stat.isSymbolicLink()) {
        hasLink = true;
        continue;
      }
      if (stat.isDirectory()) {
        visit(fullPath);
      } else if (stat.isFile()) {
        const relativePath = path.relative(bucketPath, fullPath);
        files.push({
          relativePath,
          size: stat.size,
          ino: stat.ino,
          dev: stat.dev,
          mtimeMs: stat.mtimeMs,
        });
        bytes += stat.size;
        const ext = path.extname(entry.name).toLowerCase().replace(/^\./, '');
        if (ext) types.add(ext);
      } else {
        hasLink = true;
      }
    }
  };

  visit(bucketPath);
  return {
    bytes,
    files,
    dirs,
    fileTypes: [...types].sort(),
    hasLink,
    incomplete,
  };
}

function buildTaskFilesPreview(
  homeDir: string,
  profileScope: string,
): DiagnosticsTaskFilesPreviewPayload {
  pruneExpiredTaskFilesPreviews();
  const outDir = path.join(homeDir, 'out');
  const ledger = readTaskLedgerStrict(homeDir);
  const workflowRefs = collectWorkflowReferencesStrict(homeDir);
  const ledgerUnavailable = !ledger.ok;
  let scanIncomplete = !workflowRefs.ok;

  const items: TaskFilesPreviewItem[] = [];
  const storedItems = new Map<string, StoredTaskFilesPreviewItem>();
  let deletableBytes = 0;
  let protectedBytes = 0;

  let outEntries: fs.Dirent[] = [];
  try {
    const outStat = fs.lstatSync(outDir);
    if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
      scanIncomplete = true;
    } else {
      outEntries = fs.readdirSync(outDir, { withFileTypes: true });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      scanIncomplete = true;
    }
  }

  for (const entry of outEntries.sort((a, b) => a.name.localeCompare(b.name))) {
    const entryPath = path.join(outDir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(entryPath);
    } catch {
      scanIncomplete = true;
      continue;
    }
    const opaqueId = randomUUID();
    if (stat.isSymbolicLink()) {
      const item: TaskFilesPreviewItem = {
        opaqueId,
        status: 'unowned',
        fileTypes: [],
        fileCount: 0,
        bytes: 0,
        deletable: false,
        protectedReason: ledgerUnavailable ? 'ledger_unavailable' : 'symlink',
      };
      items.push(item);
      continue;
    }
    if (!stat.isDirectory()) {
      const ext = path.extname(entry.name).toLowerCase().replace(/^\./, '');
      const bytes = stat.isFile() ? stat.size : 0;
      protectedBytes += bytes;
      items.push({
        opaqueId,
        status: 'unowned',
        fileTypes: ext ? [ext] : [],
        fileCount: stat.isFile() ? 1 : 0,
        bytes,
        deletable: false,
        protectedReason: ledgerUnavailable ? 'ledger_unavailable' : 'loose_file',
      });
      continue;
    }

    const scan = scanTaskBucketStrict(entryPath);
    if (scan.incomplete) scanIncomplete = true;
    const task = ledger.ok ? ledger.tasks.get(entry.name) : undefined;
    const referencedByWorkflow =
      workflowRefs.ok &&
      (workflowRefs.taskIds.has(entry.name) ||
        scan.files.some((f) =>
          workflowRefs.outputPaths.has(
            normalizePathForCompare(path.join(entryPath, f.relativePath)),
          ),
        ));

    let protectedReason: string | undefined;
    if (ledgerUnavailable) protectedReason = 'ledger_unavailable';
    else if (scan.hasLink) protectedReason = 'contains_link';
    else if (scan.incomplete) protectedReason = 'scan_incomplete';
    else if (!workflowRefs.ok) protectedReason = 'workflow_store_unavailable';
    else if (!task) protectedReason = 'unowned';
    else if (task.status === 'active') protectedReason = 'task_active';
    else if (task.status === 'paused') protectedReason = 'task_paused';
    else if (referencedByWorkflow) protectedReason = 'referenced_by_workflow';

    const deletable = !protectedReason;
    if (deletable) {
      deletableBytes += scan.bytes;
      storedItems.set(opaqueId, {
        opaqueId,
        taskId: entry.name,
        status: task!.status,
        bucketPath: entryPath,
        bytes: scan.bytes,
        files: scan.files,
      });
    } else {
      protectedBytes += scan.bytes;
    }

    items.push({
      opaqueId,
      ...(task ? { taskId: entry.name } : {}),
      status: task?.status ?? 'unowned',
      ...(task?.createdAt ? { createdAt: task.createdAt } : {}),
      ...(task?.updatedAt ? { updatedAt: task.updatedAt } : {}),
      fileTypes: scan.fileTypes,
      fileCount: scan.files.length,
      bytes: scan.bytes,
      deletable,
      ...(protectedReason ? { protectedReason } : {}),
    });
  }

  const previewId = randomUUID();
  taskFilesPreviewStore.set(previewId, {
    previewId,
    homeDir,
    profileScope,
    createdAtMs: Date.now(),
    itemsByOpaqueId: storedItems,
  });

  return {
    previewId,
    profileScope: profileScope || 'default',
    generatedAt: new Date().toISOString(),
    totalDiskBytes: deletableBytes + protectedBytes,
    deletableBytes,
    protectedBytes,
    items,
    ...(ledgerUnavailable ? { ledgerUnavailable: true } : {}),
    ...(scanIncomplete ? { scanIncomplete: true } : {}),
  };
}

function snapshotsMatch(expected: FileSnapshot[], actual: FileSnapshot[]): boolean {
  if (expected.length !== actual.length) return false;
  const byRel = new Map(actual.map((item) => [item.relativePath, item]));
  for (const exp of expected) {
    const cur = byRel.get(exp.relativePath);
    if (
      !cur ||
      cur.size !== exp.size ||
      cur.ino !== exp.ino ||
      cur.dev !== exp.dev ||
      cur.mtimeMs !== exp.mtimeMs
    ) {
      return false;
    }
  }
  return true;
}

function deleteSelectedTaskFiles(
  homeDir: string,
  profileScope: string,
  params: Record<string, unknown>,
): DiagnosticsTaskFilesDeletePayload {
  const allowedKeys = new Set(['previewId', 'opaqueIds', 'confirmed']);
  for (const key of Object.keys(params)) {
    if (!allowedKeys.has(key)) {
      throw new ManagementError(`Unexpected parameter: ${key}`, 'invalid_params');
    }
  }
  if (params.confirmed !== true) {
    throw new ManagementError('Explicit confirmation is required.', 'invalid_params');
  }
  if (typeof params.previewId !== 'string' || !params.previewId.trim()) {
    throw new ManagementError('previewId is required.', 'invalid_params');
  }
  if (
    !Array.isArray(params.opaqueIds) ||
    params.opaqueIds.length === 0 ||
    !params.opaqueIds.every((id) => typeof id === 'string' && id.trim().length > 0)
  ) {
    throw new ManagementError('opaqueIds must be a non-empty array of strings.', 'invalid_params');
  }

  pruneExpiredTaskFilesPreviews();
  const preview = taskFilesPreviewStore.get(params.previewId);
  if (!preview) {
    throw new ManagementError('Preview not found or expired. Preview again.', 'invalid_preview');
  }
  if (preview.homeDir !== homeDir || preview.profileScope !== profileScope) {
    throw new ManagementError('Preview does not match this home or profile.', 'invalid_preview');
  }
  if (Date.now() - preview.createdAtMs > TASK_FILES_PREVIEW_TTL_MS) {
    taskFilesPreviewStore.delete(params.previewId);
    throw new ManagementError('Preview expired. Preview again.', 'preview_expired');
  }

  const requestedIds = [...new Set(params.opaqueIds as string[])];
  for (const id of requestedIds) {
    if (!preview.itemsByOpaqueId.has(id)) {
      throw new ManagementError(
        'Selection contains an invalid or protected item.',
        'invalid_selection',
      );
    }
  }

  // Single-use token: consume once validation passes.
  taskFilesPreviewStore.delete(params.previewId);

  const deleted: TaskFilesDeleteItemOutcome[] = [];
  const skipped: TaskFilesDeleteItemOutcome[] = [];
  const failed: TaskFilesDeleteItemOutcome[] = [];
  let totalFreed = 0;
  let totalRemoved = 0;

  for (const opaqueId of requestedIds) {
    const target = preview.itemsByOpaqueId.get(opaqueId)!;
    const ledger = readTaskLedgerStrict(homeDir);
    if (!ledger.ok) {
      skipped.push({
        opaqueId,
        taskId: target.taskId,
        freedBytes: 0,
        removedFiles: 0,
        reason: 'ledger_unavailable',
      });
      continue;
    }
    const task = ledger.tasks.get(target.taskId);
    if (
      !task ||
      task.status !== target.status ||
      (task.status !== 'finished' && task.status !== 'cancelled')
    ) {
      skipped.push({
        opaqueId,
        taskId: target.taskId,
        freedBytes: 0,
        removedFiles: 0,
        reason: 'task_status_changed',
      });
      continue;
    }
    const workflowRefs = collectWorkflowReferencesStrict(homeDir);
    if (!workflowRefs.ok) {
      skipped.push({
        opaqueId,
        taskId: target.taskId,
        freedBytes: 0,
        removedFiles: 0,
        reason: 'workflow_store_unavailable',
      });
      continue;
    }
    if (
      workflowRefs.taskIds.has(target.taskId) ||
      target.files.some((f) =>
        workflowRefs.outputPaths.has(
          normalizePathForCompare(path.join(target.bucketPath, f.relativePath)),
        ),
      )
    ) {
      skipped.push({
        opaqueId,
        taskId: target.taskId,
        freedBytes: 0,
        removedFiles: 0,
        reason: 'referenced_by_workflow',
      });
      continue;
    }
    let rootStat: fs.Stats;
    try {
      rootStat = fs.lstatSync(target.bucketPath);
    } catch {
      skipped.push({
        opaqueId,
        taskId: target.taskId,
        freedBytes: 0,
        removedFiles: 0,
        reason: 'missing',
      });
      continue;
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      skipped.push({
        opaqueId,
        taskId: target.taskId,
        freedBytes: 0,
        removedFiles: 0,
        reason: 'contains_link',
      });
      continue;
    }
    const currentScan = scanTaskBucketStrict(target.bucketPath);
    if (currentScan.hasLink || currentScan.incomplete) {
      skipped.push({
        opaqueId,
        taskId: target.taskId,
        freedBytes: 0,
        removedFiles: 0,
        reason: currentScan.hasLink ? 'contains_link' : 'scan_incomplete',
      });
      continue;
    }
    if (!snapshotsMatch(target.files, currentScan.files)) {
      skipped.push({
        opaqueId,
        taskId: target.taskId,
        freedBytes: 0,
        removedFiles: 0,
        reason: 'files_changed',
      });
      continue;
    }

    let freedBytes = 0;
    let removedFiles = 0;
    const errors: string[] = [];
    for (const file of currentScan.files) {
      const fullPath = path.join(target.bucketPath, file.relativePath);
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          errors.push(`Skipped non-regular file ${file.relativePath}`);
          continue;
        }
        fs.unlinkSync(fullPath);
        freedBytes += file.size;
        removedFiles += 1;
      } catch (error) {
        errors.push(`Failed to remove ${file.relativePath}: ${errorMessage(error)}`);
      }
    }
    if (!errors.length) {
      for (const dir of [...currentScan.dirs].sort((a, b) => b.length - a.length)) {
        try {
          fs.rmdirSync(dir);
        } catch (error) {
          errors.push(`Failed to remove directory: ${errorMessage(error)}`);
        }
      }
    }
    totalFreed += freedBytes;
    totalRemoved += removedFiles;
    if (errors.length) {
      failed.push({
        opaqueId,
        taskId: target.taskId,
        freedBytes,
        removedFiles,
        error: errors.join('; '),
      });
    } else {
      deleted.push({
        opaqueId,
        taskId: target.taskId,
        freedBytes,
        removedFiles,
      });
    }
  }

  return {
    freedBytes: totalFreed,
    removedFiles: totalRemoved,
    deleted,
    skipped,
    failed,
    preview: buildTaskFilesPreview(homeDir, profileScope),
  };
}

function restoreCustomSkill(
  homeDir: string,
  id: string,
  rawRecord: unknown,
  warnings: string[],
): boolean {
  if (!isRecord(rawRecord) || !Array.isArray(rawRecord.versions) || !rawRecord.versions.length) {
    warnings.push(`Skipped custom skill ${id}: record is invalid.`);
    return false;
  }
  const record: Record<string, unknown> = { ...rawRecord, id };
  const versions = Array.isArray(record.versions) ? record.versions : [];
  if (versions.length > 50) {
    warnings.push(`Skipped custom skill ${id}: too many versions.`);
    return false;
  }
  for (const version of versions) {
    if (!isRecord(version) || !isRecord(version.definition)) {
      warnings.push(`Skipped custom skill ${id}: a version is invalid.`);
      return false;
    }
    const definition = version.definition as Record<string, unknown>;
    if (definition.id !== id) {
      warnings.push(`Skipped custom skill ${id}: definition id does not match.`);
      return false;
    }
    const expected = sha256(JSON.stringify(definition));
    if (typeof version.hash !== 'string' || version.hash !== expected) {
      warnings.push(`Skipped custom skill ${id}: definition hash does not match.`);
      return false;
    }
    if (
      isAgentSkillDefinition(definition) &&
      !hasValidIsoTimestamp(version.verifiedAt) &&
      (version.status === 'active' || record.activeVersion === version.version)
    ) {
      warnings.push(
        `Skipped custom skill ${id}: unverified learned version cannot be restored as active.`,
      );
      return false;
    }
  }
  try {
    assertNoStoredCredentials(record);
  } catch {
    warnings.push(`Skipped custom skill ${id}: credentials are not allowed in backups.`);
    return false;
  }
  const serialized = JSON.stringify(record);
  if (Buffer.byteLength(serialized, 'utf8') > 4 * 1024 * 1024) {
    warnings.push(`Skipped custom skill ${id}: record exceeds the readable limit.`);
    return false;
  }
  ensureDirectory(skillsDirectory(homeDir));
  atomicWrite(
    path.join(skillsDirectory(homeDir), `${id}.json`),
    `${JSON.stringify(record, null, 2)}\n`,
  );
  return true;
}

function restoreCustomRecipe(
  homeDir: string,
  itemId: string,
  rawRecipe: unknown,
  warnings: string[],
): boolean {
  let recipe: SavedRecipe;
  try {
    recipe = validateSavedRecipe(rawRecipe);
  } catch (error) {
    warnings.push(`Skipped custom recipe ${itemId}: ${errorMessage(error)}`);
    return false;
  }
  if (recipe.id !== itemId) {
    warnings.push(`Skipped custom recipe ${itemId}: recipe id does not match.`);
    return false;
  }
  const status =
    recipe.origin === 'learned' &&
    (!isAgentCuratedRecipe(recipe) || !hasValidIsoTimestamp(recipe.verifiedAt))
      ? 'candidate'
      : 'active';
  ensureDirectory(recipesDirectory(homeDir));
  atomicWrite(savedRecipeFilePath(recipe.id, homeDir), serializeSavedRecipe({ ...recipe, status }));
  return true;
}

export interface ManagementContext {
  host?: NativeMessagingHost | null;
  nativeOptions?: boolean;
  onMediaProgress?: (progress: MediaInstallProgress) => void;
  server?: Server | null;
  homeDir?: string;
  catalogPath?: string;
  bundledDir?: string;
  vault?: OsCredentialVault;
  envLookup?: LiveEnvLookupFn;
  searchFetchImpl?: typeof fetch;
  searchLookupImpl?: SearchCoreDeps['lookupImpl'];
  tailscaleProbe?: TailscaleProbeFn;
  chromeUserDataDir?: string;
  xhsHandoffStore?: XiaohongshuQrHandoffStore;
}

function offlineTailscaleStatus(homeDir: string, context: ManagementContext) {
  const config = getGatewayTailscaleConfig(homeDir);
  return buildGatewayTailscaleStatus({
    config,
    port: 0,
    running: false,
    probe: (context.tailscaleProbe ?? probeTailscaleRuntime)(0, config.servePort),
  });
}

async function installBundledForRestore(
  homeDir: string,
  id: string,
  context: ManagementContext,
  warnings: string[],
): Promise<boolean> {
  const bundled = readBundledDefinition(homeDir, id, context.bundledDir);
  if (!isRecord(bundled) || bundled.id !== id) {
    warnings.push(`Skipped builtin ${id}: no bundled recipe was found offline.`);
    return false;
  }
  try {
    await validateAndStoreSkillDefinition(homeDir, bundled as unknown as SkillDefinition);
    return true;
  } catch (error) {
    warnings.push(`Skipped builtin ${id}: ${errorMessage(error)}`);
    return false;
  }
}

type ManagementHandler = (
  params: Record<string, unknown>,
  homeDir: string,
  context: ManagementContext,
) => Promise<ManagementResponseEnvelope> | ManagementResponseEnvelope;

const runPython = promisify(execFile);
const mediaInstallations = new Map<MediaDependencyTool, Promise<MediaToolStatusItem>>();
const mediaUninstallations = new Map<MediaDependencyTool, Promise<MediaToolStatusItem>>();
const activeSearches = new Map<string, AbortController>();

function managementSearchKey(homeDir: string, id: unknown): string {
  if (typeof id !== 'string' || !/^[a-z0-9_-]{1,80}$/i.test(id)) {
    throw new ManagementError('Invalid search identifier.', 'invalid_params');
  }
  return JSON.stringify([path.resolve(homeDir), id]);
}

async function runManagedSearch(
  homeDir: string,
  id: unknown,
  run: (signal: AbortSignal) => Promise<unknown>,
): Promise<ManagementResponseEnvelope> {
  const key = managementSearchKey(homeDir, id ?? randomUUID());
  if (activeSearches.has(key))
    throw new ManagementError('Search is already running.', 'invalid_params');
  const controller = new AbortController();
  activeSearches.set(key, controller);
  try {
    return { ok: true, data: await run(controller.signal) };
  } finally {
    activeSearches.delete(key);
  }
}
const ALL_MEDIA_TOOLS: readonly MediaDependencyTool[] = ['yt-dlp', 'ffmpeg', 'gallery-dl'];

export function getActiveManagementOperationCount(): number {
  return (
    mediaInstallations.size + mediaUninstallations.size + catalogRequests.size + activeSearches.size
  );
}

function resolveMediaTool(
  id: string,
  requestedTool: unknown,
  homeDir: string,
  catalogPath?: string,
): MediaDependencyTool | null {
  if (requestedTool !== undefined) {
    if (
      typeof requestedTool !== 'string' ||
      !ALL_MEDIA_TOOLS.includes(requestedTool as MediaDependencyTool)
    ) {
      return null;
    }
  }
  const entry = catalogEntryFor(homeDir, id, catalogPath);
  const allowed = pluginMediaToolsFor(id, entry?.category);
  if (!allowed.length) return null;
  const tool = (requestedTool as MediaDependencyTool | undefined) ?? allowed[0];
  return allowed.includes(tool) ? tool : null;
}

function firstLine(value: string): string | undefined {
  const line = value
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find(Boolean);
  return line ? line.slice(0, 120) : undefined;
}

function findWindowsWingetFfmpeg(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return undefined;
  const directLink = path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe');
  if (fs.existsSync(directLink)) return directLink;
  const packagesRoot = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
  try {
    if (!fs.existsSync(packagesRoot)) return undefined;
    for (const pkg of fs.readdirSync(packagesRoot)) {
      if (!/^gyan\.ffmpeg/i.test(pkg)) continue;
      const pkgDir = path.join(packagesRoot, pkg);
      const directBin = path.join(pkgDir, 'bin', 'ffmpeg.exe');
      if (fs.existsSync(directBin)) return directBin;
      for (const child of fs.readdirSync(pkgDir)) {
        const nestedBin = path.join(pkgDir, child, 'bin', 'ffmpeg.exe');
        if (fs.existsSync(nestedBin)) return nestedBin;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function findUserLocalBinExe(binaryName: string): string | undefined {
  const fileName = process.platform === 'win32' ? `${binaryName}.exe` : binaryName;
  const candidate = path.join(os.homedir(), '.local', 'bin', fileName);
  try {
    if (fs.existsSync(candidate)) return candidate;
  } catch {
    return undefined;
  }
  return undefined;
}

async function probeMediaTool(tool: MediaDependencyTool): Promise<MediaToolStatusItem> {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const probeOpts = { windowsHide: true, timeout: 8000 };

  if (tool === 'ffmpeg') {
    try {
      const { stdout } = await runPython('ffmpeg', ['-version'], probeOpts);
      return {
        tool,
        installed: true,
        version: firstLine(String(stdout ?? '')),
        executable: 'ffmpeg',
        source: 'system',
      };
    } catch {
      const wingetExe = findWindowsWingetFfmpeg();
      if (wingetExe) {
        try {
          const { stdout } = await runPython(wingetExe, ['-version'], probeOpts);
          return {
            tool,
            installed: true,
            version: firstLine(String(stdout ?? '')),
            executable: wingetExe,
            source: 'winget',
          };
        } catch {
          // Continue to Python imageio-ffmpeg probe.
        }
      }
      try {
        const { stdout } = await runPython(
          python,
          ['-P', '-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'],
          probeOpts,
        );
        const exe = firstLine(String(stdout ?? ''));
        if (exe && fs.existsSync(exe)) {
          return {
            tool,
            installed: true,
            executable: exe,
            source: 'python',
          };
        }
      } catch {
        // Not installed.
      }
      return { tool, installed: false, source: 'missing' };
    }
  }

  const pyModule = tool === 'gallery-dl' ? 'gallery_dl' : 'yt_dlp';
  try {
    const { stdout } = await runPython(python, ['-P', '-m', pyModule, '--version'], probeOpts);
    return {
      tool,
      installed: true,
      version: firstLine(String(stdout ?? '')),
      executable: `${python} -m ${pyModule}`,
      source: 'python',
    };
  } catch {
    try {
      const { stdout } = await runPython(tool, ['--version'], probeOpts);
      return {
        tool,
        installed: true,
        version: firstLine(String(stdout ?? '')),
        executable: tool,
        source: 'system',
      };
    } catch {
      const localExe = findUserLocalBinExe(tool);
      if (localExe) {
        try {
          const { stdout } = await runPython(localExe, ['--version'], probeOpts);
          return {
            tool,
            installed: true,
            version: firstLine(String(stdout ?? '')),
            executable: localExe,
            source: 'system',
          };
        } catch {
          // Fall through to missing.
        }
      }
      return { tool, installed: false, source: 'missing' };
    }
  }
}

async function probeAllMediaTools(): Promise<MediaToolsStatusPayload> {
  const tools = await Promise.all(ALL_MEDIA_TOOLS.map((tool) => probeMediaTool(tool)));
  return { tools };
}

function mediaUninstallCommand(tool: MediaDependencyTool, status?: MediaToolStatusItem): string {
  if (tool === 'ffmpeg' && status?.source === 'winget')
    return 'winget uninstall --id Gyan.FFmpeg -e';
  if (tool === 'ffmpeg' && status?.source === 'python')
    return 'python -m pip uninstall -y imageio-ffmpeg';
  if (tool === 'ffmpeg') return 'Remove FFmpeg with the package manager that installed it.';
  const moduleName = tool === 'gallery-dl' ? 'gallery_dl' : 'yt_dlp';
  return `python -m pip uninstall -y ${moduleName}`;
}

async function uninstallMediaTool(
  tool: MediaDependencyTool,
  status: MediaToolStatusItem,
): Promise<MediaToolStatusItem> {
  const options = { windowsHide: true, timeout: 90_000 };
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const run = (binary: string, args: string[]) => runPython(binary, args, options);

  if (tool === 'ffmpeg') {
    if (status.source === 'winget') {
      await run('winget', ['uninstall', '--id', 'Gyan.FFmpeg', '-e', '--silent']);
    } else if (status.source === 'python') {
      await run(python, ['-m', 'pip', 'uninstall', '-y', 'imageio-ffmpeg']);
    } else {
      throw new ManagementError(
        `FFmpeg is system-managed. ${mediaUninstallCommand(tool, status)}`,
        'media_uninstall_manual',
      );
    }
  } else if (status.source === 'python') {
    const moduleName = tool === 'gallery-dl' ? 'gallery_dl' : 'yt_dlp';
    try {
      await run(python, ['-m', 'pip', 'uninstall', '-y', moduleName]);
    } catch (pipError) {
      try {
        await run('uv', ['tool', 'uninstall', tool]);
      } catch {
        const localUv = findUserLocalBinExe('uv');
        if (!localUv) throw pipError;
        await run(localUv, ['tool', 'uninstall', tool]);
      }
    }
  } else if (process.platform === 'win32' && tool === 'yt-dlp') {
    await run('winget', ['uninstall', '--id', 'yt-dlp.yt-dlp', '-e', '--silent']);
  } else {
    throw new ManagementError(
      `${tool} is system-managed. ${mediaUninstallCommand(tool, status)}`,
      'media_uninstall_manual',
    );
  }

  const next = await probeMediaTool(tool);
  if (next.installed) {
    throw new ManagementError(
      `${tool} is still available after uninstall. ${mediaUninstallCommand(tool, status)}`,
      'media_uninstall_failed',
    );
  }
  return next;
}

function isExternallyManagedPipError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { message?: unknown; stderr?: unknown; stdout?: unknown };
  const combined = `${String(err.message ?? '')}\n${String(err.stderr ?? '')}\n${String(err.stdout ?? '')}`;
  return /externally-managed-environment|PEP\s*668/i.test(combined);
}

type InstallerProgress = Omit<MediaInstallProgress, 'tool'>;
type InstallRunner = (
  binary: string,
  args: string[],
  installer: NonNullable<InstallerProgress['installer']>,
) => Promise<void>;

function measuredTransfer(current: number, total: number): InstallerProgress | undefined {
  if (!Number.isFinite(total) || !(total > 0 && current >= 0 && current <= total)) return;
  return { stage: 'downloading', percent: Math.floor((100 * current) / total) };
}

export function parseInstallerProgress(output: string): InstallerProgress | undefined {
  const line = stripVTControlCharacters(output);
  const raw = /\bProgress (\d+) of (\d+)/i.exec(line);
  if (raw) return measuredTransfer(Number(raw[1]), Number(raw[2]));
  const transfer = /([\d.]+)\s*([KMGT]?)i?B\s*\/\s*([\d.]+)\s*([KMGT]?)i?B/i.exec(line);
  if (transfer) {
    const bytes = (amount: string, unit: string) =>
      Number(amount) * 1024 ** ' KMGT'.indexOf(unit.toUpperCase());
    return measuredTransfer(bytes(transfer[1], transfer[2]), bytes(transfer[3], transfer[4]));
  }
  if (/\b(?:installing|installed|prepared|starting package install)\b/i.test(line))
    return { stage: 'installing' };
  if (/\b(?:downloading|fetching)\b/i.test(line)) return { stage: 'downloading' };
  if (/\b(?:collecting|resolved|resolving)\b/i.test(line)) return { stage: 'resolving' };
  return undefined;
}

function createInstallRunner(report: (state: InstallerProgress) => void): InstallRunner {
  return async (binary, args, installer) => {
    report({ installer, stage: 'resolving' });
    const operation = runPython(binary, args, { windowsHide: true, timeout: 90_000 });
    for (const input of [operation.child.stdout, operation.child.stderr]) {
      if (!input) continue;
      createInterface({ input, terminal: false }).on('line', (line) => {
        const progress = parseInstallerProgress(line);
        if (progress) report({ installer, ...progress });
      });
    }
    await operation;
  };
}

async function uvToolInstallWithMirrors(
  packageName: string,
  mirrorEnabled: boolean,
  install: InstallRunner,
): Promise<void> {
  const uvCandidates = ['uv'];
  const localUv = findUserLocalBinExe('uv');
  if (localUv) uvCandidates.push(localUv);
  let uvBin: string | undefined;
  for (const candidate of uvCandidates) {
    try {
      await runPython(candidate, ['--version'], { windowsHide: true, timeout: 5000 });
      uvBin = candidate;
      break;
    } catch {
      // Try next uv candidate.
    }
  }
  if (!uvBin) {
    throw new Error('uv is not installed');
  }
  const indexUrls: Array<string | undefined> = mirrorEnabled
    ? [...PYPI_MIRROR_CHAIN, undefined]
    : [undefined];
  let lastError: unknown;
  for (const indexUrl of indexUrls) {
    const args = indexUrl
      ? ['tool', 'install', '--default-index', indexUrl, packageName]
      : ['tool', 'install', packageName];
    try {
      await install(uvBin, args, 'uv');
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error(`uv tool install ${packageName} failed`);
}

async function pipInstallWithMirrors(
  python: string,
  packageName: string,
  mirrorEnabled: boolean,
  install: InstallRunner,
): Promise<void> {
  const pip = async (args: string[]) => {
    try {
      await install(python, [...args, '--progress-bar', 'raw'], 'pip');
    } catch (error) {
      if (!/invalid choice.*raw|no such option: --progress-bar/i.test(errorMessage(error)))
        throw error;
      await install(python, args, 'pip');
    }
  };
  const baseArgs = [
    '-I',
    '-m',
    'pip',
    '--isolated',
    'install',
    '--user',
    '--only-binary=:all:',
    '--disable-pip-version-check',
    '--no-input',
  ];
  const indexUrls: Array<string | undefined> = mirrorEnabled
    ? [...PYPI_MIRROR_CHAIN, undefined]
    : [undefined];
  let lastError: unknown;
  for (const indexUrl of indexUrls) {
    const args = indexUrl ? [...baseArgs, '-i', indexUrl, packageName] : [...baseArgs, packageName];
    try {
      await pip(args);
      return;
    } catch (error) {
      if (isExternallyManagedPipError(error)) {
        const overrideArgs = indexUrl
          ? [...baseArgs, '--break-system-packages', '-i', indexUrl, packageName]
          : [...baseArgs, '--break-system-packages', packageName];
        try {
          await pip(overrideArgs);
          return;
        } catch (retryError) {
          lastError = retryError;
          continue;
        }
      }
      lastError = error;
    }
  }
  throw lastError ?? new Error(`pip install ${packageName} failed`);
}

async function installMediaTool(
  tool: MediaDependencyTool,
  homeDir: string,
  onProgress: ManagementContext['onMediaProgress'],
): Promise<MediaToolStatusItem> {
  let previous: InstallerProgress | undefined;
  const report = (progress: InstallerProgress) => {
    if (
      previous?.stage === progress.stage &&
      previous.installer === progress.installer &&
      previous.percent === progress.percent
    )
      return;
    previous = progress;
    onProgress?.({ tool, ...progress });
  };
  const install = createInstallRunner(report);
  const verify = () => {
    report({ stage: 'verifying' });
    return probeMediaTool(tool);
  };
  report({ stage: 'checking' });
  const existing = await probeMediaTool(tool);
  if (existing.installed) return existing;

  const python = process.platform === 'win32' ? 'python' : 'python3';
  const { mirrorEnabled } = readNativePreferences(homeDir);

  if (tool === 'ffmpeg') {
    if (process.platform === 'win32') {
      try {
        await install(
          'winget',
          [
            'install',
            '--id',
            'Gyan.FFmpeg',
            '-e',
            '--accept-package-agreements',
            '--accept-source-agreements',
            '--silent',
          ],
          'winget',
        );
        const verified = await verify();
        if (verified.installed) return verified;
      } catch {
        // Fall through to pip imageio-ffmpeg fallback
      }
    }
    try {
      await pipInstallWithMirrors(python, 'imageio-ffmpeg', mirrorEnabled, install);
      const verified = await verify();
      if (verified.installed) return verified;
    } catch {
      // Throw structured message below.
    }
    throw new ManagementError(
      process.platform === 'win32'
        ? 'Install FFmpeg with: winget install Gyan.FFmpeg (or Python imageio-ffmpeg).'
        : 'Install ffmpeg via your package manager (brew/apt) or pip install imageio-ffmpeg.',
      'media_install_failed',
    );
  }

  try {
    await uvToolInstallWithMirrors(tool, mirrorEnabled, install);
    const verified = await verify();
    if (verified.installed) return verified;
  } catch {
    // Fall through to pip install.
  }

  try {
    await pipInstallWithMirrors(python, tool, mirrorEnabled, install);
    const verified = await verify();
    if (verified.installed) return verified;
  } catch {
    // Throw structured message below.
  }

  if (tool === 'yt-dlp' && process.platform === 'win32') {
    try {
      await install(
        'winget',
        [
          'install',
          '--id',
          'yt-dlp.yt-dlp',
          '-e',
          '--accept-package-agreements',
          '--accept-source-agreements',
          '--silent',
        ],
        'winget',
      );
      const verified = await verify();
      if (verified.installed) return verified;
    } catch {
      // Throw structured message below.
    }
  }

  throw new ManagementError(
    `Install ${tool} with: uv tool install ${tool} (or ${python} -m pip install --user --break-system-packages ${tool})`,
    'media_install_failed',
  );
}

function resolveGitHubImportUrl(rawUrl: string): { fetchUrl: string; displayUrl: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ManagementError('GitHub URL is not a valid URL.', 'invalid_source_url');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    throw new ManagementError(
      'Use an HTTPS GitHub URL without credentials or a custom port.',
      'invalid_source_url',
    );
  }
  parsed.search = '';
  parsed.hash = '';
  const host = parsed.hostname.toLowerCase();
  if (host === 'raw.githubusercontent.com') {
    if (!/\.json$/i.test(parsed.pathname) || parsed.pathname.includes('..')) {
      throw new ManagementError(
        'GitHub import URL must point to a .json file.',
        'invalid_source_url',
      );
    }
    return { fetchUrl: parsed.toString(), displayUrl: parsed.toString() };
  }
  if (host === 'github.com') {
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/blob\/([^/]+)\/(.+\.json)$/i.exec(
      parsed.pathname,
    );
    if (!match || match[4].includes('..')) {
      throw new ManagementError(
        'GitHub URL must be a raw.githubusercontent.com or github.com/<owner>/<repo>/blob/<ref>/<path>.json file.',
        'invalid_source_url',
      );
    }
    const [, owner, repo, ref, filePath] = match;
    return {
      fetchUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`,
      displayUrl: parsed.toString(),
    };
  }
  throw new ManagementError(
    'Only github.com and raw.githubusercontent.com JSON URLs are allowed.',
    'invalid_source_url',
  );
}

async function resolveImportPayload(params: Record<string, unknown>): Promise<{
  rawText: string;
  parsed: Record<string, unknown>;
  sha256: string;
  sourceUrl?: string;
}> {
  let rawText: string | undefined;
  let sourceUrl: string | undefined;
  if (typeof params.githubUrl === 'string' && params.githubUrl.trim()) {
    const resolved = resolveGitHubImportUrl(params.githubUrl);
    sourceUrl = resolved.displayUrl;
    const downloaded = await downloadGitHubFile(resolved.fetchUrl, MAX_SKILL_BYTES);
    rawText = downloaded.body.toString('utf8');
  } else if (typeof params.jsonText === 'string') {
    rawText = params.jsonText;
  } else if (params.definition !== undefined) {
    rawText = JSON.stringify(params.definition);
  }
  if (!rawText) {
    throw new ManagementError('jsonText, definition, or githubUrl is required.', 'invalid_params');
  }
  if (Buffer.byteLength(rawText, 'utf8') > MAX_SKILL_BYTES) {
    throw new ManagementError(
      'Imported definition must not exceed 256 KiB.',
      'definition_too_large',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ManagementError('Imported definition is not valid JSON.', 'invalid_definition');
  }
  if (!isRecord(parsed)) {
    throw new ManagementError('Imported definition must be an object.', 'invalid_definition');
  }
  return { rawText, parsed, sha256: sha256(rawText), sourceUrl };
}

function assertCustomPluginId(
  parsed: Record<string, unknown>,
  homeDir: string,
  catalogPath?: string,
) {
  const id = requireId(parsed);
  const kind = resolveWorkflowKind(id, homeDir);
  if (kind && kind !== (isRecord(parsed.source) ? 'skill' : 'recipe')) {
    throw new ManagementError(
      'Choose a unique ID. A different capability already uses this ID.',
      'recipe_id_conflict',
    );
  }
  if (
    catalogEntryFor(homeDir, id, catalogPath) ||
    bundledCatalog.plugins.some((item) => isRecord(item) && item.id === id)
  ) {
    throw new ManagementError(
      'Choose a unique ID. This ID belongs to a marketplace plugin.',
      'reserved_plugin_id',
    );
  }
}

function buildImportPreview(
  homeDir: string,
  parsed: Record<string, unknown>,
  digest: string,
  sourceUrl?: string,
): MarketplaceImportPreviewPayload {
  const warnings: string[] = [];
  let id: string;
  let name: string;
  let description = '';
  let version = 'custom';
  let domains: string[] = [];
  let kind: 'skill' | 'recipe';
  let stepCount = 0;
  let author: string | undefined;

  if (Array.isArray(parsed.steps) && isRecord(parsed.source)) {
    const def = parsed as unknown as SkillDefinition & Record<string, unknown>;
    id = requireId({ id: def.id });
    name = typeof def.name === 'string' && def.name.trim() ? def.name.trim() : id;
    description = typeof def.description === 'string' ? def.description.trim() : '';
    version = typeof def.version === 'string' && def.version.trim() ? def.version.trim() : 'custom';
    domains = Array.isArray(def.domains)
      ? def.domains.filter((item): item is string => typeof item === 'string')
      : [];
    author = typeof def.author === 'string' && def.author.trim() ? def.author.trim() : undefined;
    kind = 'skill';
    stepCount = parsed.steps.length;
  } else if (Array.isArray(parsed.steps)) {
    const recipe = validateSavedRecipe(parsed);
    assertNoStoredCredentials(parsed);
    id = recipe.id;
    name = recipe.name || recipe.id;
    description = typeof recipe.description === 'string' ? recipe.description : '';
    version = typeof parsed.version === 'string' ? String(parsed.version) : 'custom';
    domains = recipe.domains?.length ? recipe.domains : inferDomainsFromSteps(recipe.steps);
    author =
      typeof parsed.author === 'string' && parsed.author.trim() ? parsed.author.trim() : undefined;
    kind = 'recipe';
    stepCount = recipe.steps.length;
  } else {
    throw new ManagementError('Unsupported import payload.', 'invalid_definition');
  }

  if (!domains.length) {
    warnings.push('This definition does not declare any target domains.');
  }
  const existing = installedState(homeDir, id, 'custom');
  const existingPlugin = existing.installed
    ? customPluginView(homeDir, id, existing, new Set(), readImportProvenanceMap(homeDir)[id])
    : undefined;
  if (existing.installed) {
    warnings.push(`Plugin ${id} is already installed and will be updated.`);
  }
  return {
    valid: true,
    id,
    name,
    description,
    version,
    ...(author ? { author } : {}),
    domains,
    kind,
    stepCount,
    mediaTools: pluginMediaToolsFor(id),
    trustTier: 'imported-third-party',
    sha256: digest,
    ...(sourceUrl ? { sourceUrl } : {}),
    existingInstalled: existing.installed,
    ...(existingPlugin?.version ? { existingVersion: existingPlugin.version } : {}),
    warnings,
  };
}

const ICON_HIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ICON_MISS_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_ICON_CACHE_ENTRIES = 128;
const MAX_ICON_CACHE_BYTES = 4 * 1024 * 1024;

interface SiteIconDiskEntry {
  at: number;
  payload: SiteIconFetchPayload;
}

interface SiteIconDiskFile {
  version: 1;
  entries: Record<string, SiteIconDiskEntry>;
}

const siteIconMemoryCache = new Map<string, Map<string, SiteIconDiskEntry>>();
const siteIconInFlight = new Map<string, Promise<SiteIconFetchPayload>>();

function isPublicIconHostname(host: string): boolean {
  if (!host || !host.includes('.')) return false;
  if (net.isIP(host) !== 0) return false;
  if (/\.(?:invalid|local|localhost|internal|test|home\.arpa)$/i.test(host)) return false;
  return true;
}

function siteIconCacheFilePath(homeDir: string, profileScope?: string): string {
  return profileScope
    ? path.join(profileHome(homeDir, profileScope), 'site-icons.json')
    : path.join(homeDir, 'site-icons.json');
}

function siteIconEntryTtl(entry: SiteIconDiskEntry): number {
  return entry.payload.source === 'none' || !entry.payload.dataUrl
    ? ICON_MISS_TTL_MS
    : ICON_HIT_TTL_MS;
}

function loadSiteIconCacheMap(filePath: string): Map<string, SiteIconDiskEntry> {
  const existing = siteIconMemoryCache.get(filePath);
  if (existing) return existing;
  const map = new Map<string, SiteIconDiskEntry>();
  try {
    const raw = readJsonRegular(filePath, MAX_ICON_CACHE_BYTES + 256 * 1024);
    if (isRecord(raw) && raw.version === 1 && isRecord(raw.entries)) {
      const now = Date.now();
      for (const [domain, value] of Object.entries(raw.entries)) {
        if (!isRecord(value) || typeof value.at !== 'number' || !isRecord(value.payload)) continue;
        const payload = value.payload as unknown as SiteIconFetchPayload;
        if (typeof payload.domain !== 'string' || typeof payload.source !== 'string') continue;
        const entry: SiteIconDiskEntry = { at: value.at, payload };
        if (now - entry.at < siteIconEntryTtl(entry)) {
          map.set(domain, entry);
        }
      }
    }
  } catch {
    // Start with an empty icon cache when missing or unreadable.
  }
  siteIconMemoryCache.set(filePath, map);
  return map;
}

function persistSiteIconCacheMap(filePath: string, map: Map<string, SiteIconDiskEntry>): void {
  const now = Date.now();
  const valid = [...map.entries()]
    .filter(([, entry]) => now - entry.at < siteIconEntryTtl(entry))
    .sort((left, right) => right[1].at - left[1].at)
    .slice(0, MAX_ICON_CACHE_ENTRIES);
  const entries: Record<string, SiteIconDiskEntry> = {};
  for (const [domain, entry] of valid) entries[domain] = entry;
  let serialized = JSON.stringify({ version: 1, entries } satisfies SiteIconDiskFile);
  const orderedKeys = valid.map(([domain]) => domain);
  while (Buffer.byteLength(serialized, 'utf8') > MAX_ICON_CACHE_BYTES && orderedKeys.length > 0) {
    const drop = orderedKeys.pop()!;
    delete entries[drop];
    map.delete(drop);
    serialized = JSON.stringify({ version: 1, entries } satisfies SiteIconDiskFile);
  }
  try {
    ensureDirectory(path.dirname(filePath));
    atomicWrite(filePath, serialized);
  } catch {
    // Best-effort profile icon cache persistence.
  }
}

export function inspectSiteIconCache(
  homeDir: string,
  profileScope?: string,
): { entryCount: number; hitCount: number; missCount: number; bytes: number } {
  const filePath = siteIconCacheFilePath(homeDir, profileScope);
  const map = loadSiteIconCacheMap(filePath);
  const now = Date.now();
  let hitCount = 0;
  let missCount = 0;
  for (const entry of map.values()) {
    if (now - entry.at >= siteIconEntryTtl(entry)) continue;
    if (entry.payload.dataUrl && entry.payload.source !== 'none') hitCount += 1;
    else missCount += 1;
  }
  let bytes = 0;
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isFile()) bytes = stat.size;
  } catch {
    bytes = 0;
  }
  return { entryCount: hitCount + missCount, hitCount, missCount, bytes };
}

export function clearSiteIconCache(
  homeDir: string,
  profileScope?: string,
): { removedEntries: number; freedBytes: number } {
  const info = inspectSiteIconCache(homeDir, profileScope);
  const filePath = siteIconCacheFilePath(homeDir, profileScope);
  siteIconMemoryCache.delete(filePath);
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Ignore missing cache file.
  }
  return { removedEntries: info.entryCount, freedBytes: info.bytes };
}

function detectSafeImageMime(body: Buffer, headerContentType: string): string | undefined {
  if (!body.length) return undefined;
  if (
    body.length >= 8 &&
    body[0] === 0x89 &&
    body[1] === 0x50 &&
    body[2] === 0x4e &&
    body[3] === 0x47
  ) {
    return 'image/png';
  }
  if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    body.length >= 6 &&
    (body.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      body.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    return 'image/gif';
  }
  if (
    body.length >= 12 &&
    body.subarray(0, 4).toString('ascii') === 'RIFF' &&
    body.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (
    body.length >= 4 &&
    body[0] === 0x00 &&
    body[1] === 0x00 &&
    (body[2] === 0x01 || body[2] === 0x02) &&
    body[3] === 0x00
  ) {
    return 'image/x-icon';
  }
  const headText = body.subarray(0, Math.min(body.length, 512)).toString('utf8').trimStart();
  if (
    /svg/i.test(headerContentType) ||
    headText.startsWith('<svg') ||
    (headText.startsWith('<?xml') && /<svg\b/i.test(headText))
  ) {
    const fullSvg = body.toString('utf8');
    if (
      /<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|\son[a-z]+\s*=|javascript:/i.test(
        fullSvg,
      )
    ) {
      return undefined;
    }
    return 'image/svg+xml';
  }
  return undefined;
}

function extractIconCandidatesFromHtml(html: string, baseUrl: string): string[] {
  const links: Array<{ url: string; score: number }> = [];
  const tagPattern = /<link\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(html)) !== null) {
    const tag = match[0];
    const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const rel = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? '').toLowerCase();
    if (!/\bicon\b|apple-touch-icon|shortcut/.test(rel)) continue;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const href = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '').trim();
    if (!href || href.startsWith('data:') || href.startsWith('javascript:')) continue;
    let resolved: URL;
    try {
      resolved = new URL(href, baseUrl);
    } catch {
      continue;
    }
    if (resolved.protocol !== 'https:') continue;
    let score = 10;
    if (/apple-touch-icon/.test(rel)) score += 30;
    if (/\.png(\?|$)/i.test(resolved.pathname)) score += 20;
    if (/\.svg(\?|$)/i.test(resolved.pathname)) score += 15;
    const sizesMatch = /\bsizes\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const sizes = sizesMatch?.[1] ?? sizesMatch?.[2] ?? '';
    const sizeNum = Number.parseInt(sizes.split('x')[0] ?? '', 10);
    if (Number.isFinite(sizeNum) && sizeNum >= 64) score += Math.min(sizeNum, 256) / 8;
    links.push({ url: resolved.toString(), score });
  }
  links.sort((left, right) => right.score - left.score);
  const deduped: string[] = [];
  for (const item of links) {
    if (!deduped.includes(item.url)) deduped.push(item.url);
    if (deduped.length >= 4) break;
  }
  return deduped;
}

async function fetchVerifiedSiteIcon(
  domain: string,
  homeDir: string,
  options?: { profileScope?: string; sitePolicy?: unknown },
): Promise<SiteIconFetchPayload> {
  const normalized = normalizeLearningHost(domain.replace(/^\*\./, ''));
  if (!normalized || !isPublicIconHostname(normalized)) {
    throw new ManagementError('Invalid site domain.', 'invalid_domain');
  }
  const canVisit = canvasSiteCheck(options?.sitePolicy);
  if (!canVisit(`https://${normalized}/`)) {
    throw new ManagementError(
      `Domain ${normalized} is not permitted by the current site policy.`,
      'domain_not_allowed',
    );
  }
  const cacheFile = siteIconCacheFilePath(homeDir, options?.profileScope);
  const cacheMap = loadSiteIconCacheMap(cacheFile);
  const cached = cacheMap.get(normalized);
  if (cached && Date.now() - cached.at < siteIconEntryTtl(cached)) {
    return cached.payload;
  }

  const inFlightKey = `${cacheFile}::${normalized}`;
  const pending = siteIconInFlight.get(inFlightKey);
  if (pending) return pending;

  const validateUrl = (url: URL) => {
    if (!isPublicIconHostname(url.hostname) || !canVisit(url.href)) {
      throw new ManagementError(
        `Redirect target ${url.hostname} is not permitted by the current site policy.`,
        'domain_not_allowed',
      );
    }
  };

  const run = (async (): Promise<SiteIconFetchPayload> => {
    const save = (payload: SiteIconFetchPayload): SiteIconFetchPayload => {
      cacheMap.set(normalized, { at: Date.now(), payload });
      persistSiteIconCacheMap(cacheFile, cacheMap);
      return payload;
    };
    const tryFetchImage = async (
      url: string,
      source: 'homepage' | 'favicon',
    ): Promise<SiteIconFetchPayload | undefined> => {
      try {
        const downloaded = await downloadHttps(url, {
          maxBytes: MAX_ICON_BYTES,
          timeoutMs: ICON_FETCH_TIMEOUT_MS,
          accept: 'image/png,image/svg+xml,image/webp,image/x-icon,image/*;q=0.8',
          maxRedirects: 3,
          validateUrl,
        });
        const mimeType = detectSafeImageMime(downloaded.body, downloaded.contentType);
        if (!mimeType) return undefined;
        return {
          domain: normalized,
          dataUrl: `data:${mimeType};base64,${downloaded.body.toString('base64')}`,
          mimeType,
          source,
        };
      } catch (error) {
        if (error instanceof ManagementError && error.code === 'domain_not_allowed') {
          throw error;
        }
        return undefined;
      }
    };

    const homepageUrl = `https://${normalized}/`;
    try {
      const page = await downloadHttps(homepageUrl, {
        maxBytes: MAX_ICON_HTML_BYTES,
        timeoutMs: ICON_FETCH_TIMEOUT_MS,
        accept: 'text/html,application/xhtml+xml',
        maxRedirects: 3,
        validateUrl,
      });
      const candidates = extractIconCandidatesFromHtml(page.body.toString('utf8'), page.finalUrl);
      for (const candidateUrl of candidates) {
        const found = await tryFetchImage(candidateUrl, 'homepage');
        if (found) return save(found);
      }
    } catch (error) {
      if (error instanceof ManagementError && error.code === 'domain_not_allowed') {
        throw error;
      }
      // Fall through to /favicon.ico.
    }

    const fallback = await tryFetchImage(`https://${normalized}/favicon.ico`, 'favicon');
    if (fallback) return save(fallback);

    return save({ domain: normalized, source: 'none' });
  })();

  siteIconInFlight.set(inFlightKey, run);
  try {
    return await run;
  } finally {
    if (siteIconInFlight.get(inFlightKey) === run) siteIconInFlight.delete(inFlightKey);
  }
}

function requireInstalledKind(homeDir: string, id: string, kind: unknown): 'skill' | 'recipe' {
  const resolved = resolveWorkflowKind(id, homeDir, kind);
  if (!resolved) throw new ManagementError(`Plugin ${id} is not installed.`, 'not_installed');
  return resolved;
}

function removeCapability(
  homeDir: string,
  context: ManagementContext,
  id: string,
  kind: 'skill' | 'recipe',
  learnedOnly: boolean,
  clearRecords: boolean,
) {
  const state = kind === 'skill' ? skillState(homeDir, id) : recipeState(homeDir, id);
  const view = customPluginView(
    homeDir,
    id,
    state,
    new Set(),
    readImportProvenanceMap(homeDir)[id],
  );
  if (learnedOnly && !state.installed) {
    throw new ManagementError(`Plugin ${id} is not installed.`, 'not_installed');
  }
  if (learnedOnly && view.sourceLabel !== 'learned') {
    throw new ManagementError(`Capability ${id} is not a learned capability.`, 'not_learned');
  }
  const domains =
    view.domains.length || kind === 'recipe'
      ? view.domains
      : (catalogEntryFor(homeDir, id, context.catalogPath)?.domains ?? []);
  const { skillRemoved, recipeFilesRemoved } = uninstallPlugin(homeDir, id, kind);
  const remainingSkill = skillState(homeDir, id).installed;
  const provenanceRemoved =
    !remainingSkill && !recipeState(homeDir, id).installed && removeImportProvenance(homeDir, id);
  const researchCandidateRemoved =
    !remainingSkill && loadSearchCoreConfig(homeDir).researchPluginIds.includes(id);
  if (researchCandidateRemoved) toggleResearchPluginCandidate(id, false, homeDir);
  const affectedWorkflowIds = workflowsReferencingCapability(
    homeDir,
    id,
    kind,
    workflowDependencies(homeDir, context),
  ).map((workflow) => workflow.id);
  syncLearnedRouting(homeDir);
  const remainingState = marketplaceState(
    homeDir,
    context.catalogPath,
    context.host,
    context.bundledDir,
  );
  const remainingHosts = new Set(
    remainingState.plugins
      .filter((plugin) => plugin.installed)
      .flatMap((plugin) =>
        plugin.domains.map((domain) => domain.toLowerCase().replace(/^www\./, '')),
      ),
  );
  const clearable = clearRecords
    ? domains.filter((domain) => !remainingHosts.has(domain.toLowerCase().replace(/^www\./, '')))
    : [];
  const cleared = clearLearningForHosts(clearable, homeDir);
  const removed: RemovedCapabilitySummary = {
    id,
    skillRemoved,
    recipeFilesRemoved,
    provenanceRemoved,
    researchCandidateRemoved,
    ...(affectedWorkflowIds.length ? { affectedWorkflowIds } : {}),
    clearedLearningSites: cleared.clearedSites,
    clearedLearningTraces: cleared.clearedTraces,
    clearedLearningSuggestions: cleared.clearedSuggestions,
  };
  return { removed, state: remainingState } satisfies MarketplaceMutationPayload;
}

function buildProfileStatuses(
  selectedProfiles: Record<string, SelectedChromeProfileRecord>,
  homeDir: string,
  context: ManagementContext,
): Record<
  string,
  { ok: boolean; code?: 'profile_not_configured' | 'profile_unavailable'; message?: string }
> {
  const profileScope = context.host?.getCanvasIdentity?.()?.profileScope;
  const statuses: Record<
    string,
    { ok: boolean; code?: 'profile_not_configured' | 'profile_unavailable'; message?: string }
  > = {};
  for (const site of Object.keys(selectedProfiles)) {
    const verified = verifySelectedChromeProfile(site, {
      homeDir,
      userDataDir: context.chromeUserDataDir,
      profileScope,
    });
    statuses[site] = verified.ok
      ? { ok: true }
      : { ok: false, code: verified.code, message: verified.message };
  }
  return statuses;
}

const managementHandlers: Record<string, ManagementHandler> = {
  marketplace_media_status: async () => ({
    ok: true,
    data: await probeAllMediaTools(),
  }),
  marketplace_install_media: async (params, homeDir, context) => {
    const id = requireId(params);
    const tool =
      params.confirm === true
        ? resolveMediaTool(id, params.tool, homeDir, context.catalogPath)
        : null;
    if (!tool) {
      throw new ManagementError('Confirm the optional media tool installation.', 'invalid_params');
    }
    let inflight = mediaInstallations.get(tool);
    if (!inflight) {
      inflight = installMediaTool(tool, homeDir, context.onMediaProgress).finally(() => {
        mediaInstallations.delete(tool);
      });
      mediaInstallations.set(tool, inflight);
    }
    const status = await inflight;
    return {
      ok: true,
      data: {
        installed: true,
        tool,
        status,
      },
    };
  },
  marketplace_uninstall_media: async (params, homeDir, context) => {
    const id = requireId(params);
    const tool =
      params.confirm === true
        ? resolveMediaTool(id, params.tool, homeDir, context.catalogPath)
        : null;
    if (!tool) {
      throw new ManagementError(
        'Confirm the optional media tool uninstall and provide a valid plugin.',
        'invalid_params',
      );
    }
    const current = await probeMediaTool(tool);
    if (!current.installed) {
      return { ok: true, data: { installed: false, tool, status: current } };
    }
    let inflight = mediaUninstallations.get(tool);
    if (!inflight) {
      inflight = uninstallMediaTool(tool, current).finally(() => {
        mediaUninstallations.delete(tool);
      });
      mediaUninstallations.set(tool, inflight);
    }
    const status = await inflight;
    return {
      ok: true,
      data: {
        installed: false,
        tool,
        status,
      },
    };
  },
  'learning.status': (params, homeDir, context) =>
    params.noticeOnly === true
      ? {
          ok: true,
          data: { pendingReview: context.nativeOptions === true && takeLearningNotice(homeDir) },
        }
      : { ok: true, data: buildLearningStatus(homeDir, context) },
  'learning.preview': (params, homeDir) => ({
    ok: true,
    data: previewLearningEvidence(typeof params.id === 'string' ? params.id : '', homeDir),
  }),
  'learning.authorize': (params, homeDir, context) => {
    setLearningPermission(
      { id: params.id, agentId: params.agentId, auto: params.auto, revision: params.revision },
      homeDir,
    );
    return { ok: true, data: buildLearningStatus(homeDir, context) };
  },
  'learning.revoke': (params, homeDir, context) => {
    setLearningPermission({ id: params.id, auto: params.auto, revoke: true }, homeDir);
    return { ok: true, data: buildLearningStatus(homeDir, context) };
  },
  'learning.configure': (params, homeDir, context) => {
    configureLearning(params, homeDir);
    return { ok: true, data: buildLearningStatus(homeDir, context) };
  },
  'learning.run': (_params, homeDir, context) => {
    runLearning({ homeDir });
    return { ok: true, data: buildLearningStatus(homeDir, context) };
  },
  'learning.clear': (params, homeDir, context) => {
    if (params.confirm !== true) {
      throw new ManagementError(
        'Confirm before deleting local learning data.',
        'confirmation_required',
      );
    }
    clearLearning(homeDir);
    return { ok: true, data: buildLearningStatus(homeDir, context) };
  },
  'learning.capture': (params, homeDir) => ({
    ok: true,
    data: { recorded: addLearningClick(params, homeDir) },
  }),
  'learning.tick': (_params, homeDir) => {
    runLearning({ homeDir, scheduled: true });
    return { ok: true };
  },
  'learning.activate': (params, homeDir, context) => {
    const id = requireId(params);
    const version =
      typeof params.version === 'number' && Number.isInteger(params.version)
        ? params.version
        : undefined;
    const kind = resolveWorkflowKind(id, homeDir, params.kind);
    const activated = activateLearnedCapability(homeDir, id, version, kind);
    syncLearnedRouting(homeDir);
    return {
      ok: true,
      data: {
        ...activated,
        status: buildLearningStatus(homeDir, context),
        state: marketplaceState(homeDir, context.catalogPath, context.host, context.bundledDir),
      },
    };
  },
  'learning.rollback': (params, homeDir, context) => {
    const id = requireId(params);
    const version =
      typeof params.version === 'number' && Number.isInteger(params.version)
        ? params.version
        : undefined;
    const kind = resolveWorkflowKind(id, homeDir, params.kind);
    const rolledBack = rollbackLearnedCapability(homeDir, id, version, kind);
    syncLearnedRouting(homeDir);
    return {
      ok: true,
      data: {
        ...rolledBack,
        status: buildLearningStatus(homeDir, context),
        state: marketplaceState(homeDir, context.catalogPath, context.host, context.bundledDir),
      },
    };
  },
  'learning.delete': (params, homeDir, context) => {
    const id = requireId(params);
    const kind = requireInstalledKind(homeDir, id, params.kind);
    const data = removeCapability(
      homeDir,
      context,
      id,
      kind,
      true,
      params.clearLearnedRecords === true,
    );
    return { ok: true, data: { ...data, status: buildLearningStatus(homeDir, context) } };
  },
  get_insights: (_params, homeDir) => {
    const active = loadLearnedWorkflows(homeDir, {
      includeCandidates: false,
      includeBundled: false,
    }).filter((workflow) => workflow.status === 'active').length;
    return { ok: true, data: computeInsights(homeDir, active) };
  },
  marketplace_list: (_params, homeDir, context) => ({
    ok: true,
    data: marketplaceState(homeDir, context.catalogPath, context.host, context.bundledDir),
  }),
  marketplace_refresh: async (params, homeDir, context) => {
    const results = await Promise.allSettled([
      refreshCatalog(homeDir, 'catalog.json', params.force === true),
      refreshCatalog(homeDir, 'community-catalog.json', params.force === true),
    ]);
    const staleFeeds = (['official', 'community'] as const).filter(
      (_, index) => results[index].status === 'rejected',
    );
    return {
      ok: true,
      data: {
        state: marketplaceState(homeDir, context.catalogPath, context.host, context.bundledDir),
        stale: staleFeeds.length > 0,
        staleFeeds,
      },
    };
  },
  marketplace_install: async (params, homeDir, context) => {
    const id = requireId(params);
    const entry = catalogEntryFor(homeDir, id, context.catalogPath);
    if (!entry) throw new ManagementError(`Unknown marketplace plugin: ${id}`, 'unknown_plugin');
    if (params.sha256 !== undefined && params.sha256 !== entry.sha256)
      throw new ManagementError(
        'The catalog changed. Review this plugin again.',
        'checksum_mismatch',
      );
    const result = await installPlugin(homeDir, entry, {
      bundledDir: context.bundledDir,
    });
    const searchConfig = loadSearchCoreConfig(homeDir);
    const installedDef = readInstalledOrBundledDefinition(homeDir, id, context.bundledDir);
    if (
      searchConfig.autoAddResearchPlugins === true &&
      isQueryResearchDefinition(installedDef, entry.domains)
    ) {
      toggleResearchPluginCandidate(id, true, homeDir);
    }
    syncLearnedRouting(homeDir);
    const state = marketplaceState(homeDir, context.catalogPath, context.host, context.bundledDir);
    const plugin = state.plugins.find((item) => item.id === id);
    const payload: MarketplaceMutationPayload = {
      ...(plugin ? { plugin } : {}),
      installSource: result.installSource,
      ...(result.warnings.length ? { warnings: result.warnings } : {}),
      state,
    };
    return { ok: true, data: payload };
  },
  marketplace_toggle: (params, homeDir, context) => {
    const id = requireId(params);
    if (typeof params.enabled !== 'boolean')
      throw new ManagementError('enabled must be a boolean.', 'invalid_params');
    const kind = requireInstalledKind(homeDir, id, params.kind);
    togglePlugin(homeDir, id, params.enabled, kind);
    syncLearnedRouting(homeDir);
    const state = marketplaceState(homeDir, context.catalogPath, context.host, context.bundledDir);
    const plugin = state.plugins.find(
      (item) => item.id === id && (item.sourceType === 'recipe' ? 'recipe' : 'skill') === kind,
    );
    return {
      ok: true,
      data: {
        ...(plugin ? { plugin } : {}),
        state,
      } satisfies MarketplaceMutationPayload,
    };
  },
  marketplace_uninstall: (params, homeDir, context) => {
    const id = requireId(params);
    const kind = requireInstalledKind(homeDir, id, params.kind);
    const data = removeCapability(
      homeDir,
      context,
      id,
      kind,
      false,
      params.clearLearnedRecords !== false,
    );
    return { ok: true, data };
  },
  marketplace_preview_import: async (params, homeDir, context) => {
    const payload = await resolveImportPayload(params);
    assertCustomPluginId(payload.parsed, homeDir, context.catalogPath);
    return {
      ok: true,
      data: buildImportPreview(homeDir, payload.parsed, payload.sha256, payload.sourceUrl),
    };
  },
  marketplace_import: async (params, homeDir, context) => {
    const payload = await resolveImportPayload(params);
    if (
      typeof params.expectedSha256 === 'string' &&
      params.expectedSha256.trim() &&
      params.expectedSha256.trim().toLowerCase() !== payload.sha256.toLowerCase()
    ) {
      throw new ManagementError(
        'Imported definition changed after preview. Preview again before confirming.',
        'checksum_mismatch',
      );
    }
    const parsed = payload.parsed;
    assertCustomPluginId(parsed, homeDir, context.catalogPath);
    let importedId: string;
    if (Array.isArray(parsed.steps) && isRecord(parsed.source)) {
      const definition = { ...parsed } as unknown as SkillDefinition;
      delete definition.curation;
      importedId = requireId({ id: definition.id });
      await validateAndStoreSkillDefinition(homeDir, definition);
    } else if (Array.isArray(parsed.steps)) {
      const sanitized = { ...parsed };
      delete sanitized.verifiedAt;
      delete sanitized.origin;
      delete sanitized.curation;
      const recipe = validateSavedRecipe(sanitized);
      assertNoStoredCredentials(parsed);
      ensureDirectory(recipesDirectory(homeDir));
      atomicWrite(
        savedRecipeFilePath(recipe.id, homeDir),
        serializeSavedRecipe({ ...recipe, status: 'active' }),
      );
      importedId = recipe.id;
    } else {
      throw new ManagementError('Unsupported import payload.', 'invalid_definition');
    }
    recordImportProvenance(homeDir, importedId, {
      sha256: payload.sha256,
      importedAt: new Date().toISOString(),
      ...(payload.sourceUrl
        ? { sourceUrl: payload.sourceUrl }
        : typeof parsed.sourceUrl === 'string' && parsed.sourceUrl.trim()
          ? { sourceUrl: parsed.sourceUrl.trim() }
          : {}),
      ...(typeof parsed.author === 'string' && parsed.author.trim()
        ? { author: parsed.author.trim() }
        : {}),
    });
    syncLearnedRouting(homeDir);
    let state = marketplaceState(homeDir, context.catalogPath, context.host, context.bundledDir);
    let plugin = state.plugins.find((item) => item.id === importedId);
    const searchConfig = loadSearchCoreConfig(homeDir);
    if (
      searchConfig.autoAddResearchPlugins === true &&
      plugin?.active &&
      plugin.researchCapable === true
    ) {
      toggleResearchPluginCandidate(importedId, true, homeDir);
      state = marketplaceState(homeDir, context.catalogPath, context.host, context.bundledDir);
      plugin = state.plugins.find((item) => item.id === importedId);
    }
    return {
      ok: true,
      data: {
        ...(plugin ? { plugin } : {}),
        installSource: 'custom',
        state,
      } satisfies MarketplaceMutationPayload,
    };
  },
  site_icon_fetch: async (params, homeDir, context) => {
    if (typeof params.domain !== 'string' || !params.domain.trim()) {
      throw new ManagementError('domain is required.', 'invalid_params');
    }
    const profileScope = context.host?.getCanvasIdentity?.()?.profileScope;
    return {
      ok: true,
      data: await fetchVerifiedSiteIcon(params.domain, homeDir, {
        profileScope,
        sitePolicy: params.sitePolicy,
      }),
    };
  },
  preferences_get: (_params, homeDir) => ({
    ok: true,
    data: { preferences: readNativePreferences(homeDir) },
  }),
  preferences_set: (params, homeDir) => {
    const patch: Partial<NativePreferences> = {};
    if (params.autoDiscoverOfficialPlugins !== undefined) {
      patch.autoDiscoverOfficialPlugins = params.autoDiscoverOfficialPlugins as boolean;
    }
    if (params.pureCore !== undefined) patch.pureCore = params.pureCore as boolean;
    if (params.mirrorEnabled !== undefined) patch.mirrorEnabled = params.mirrorEnabled as boolean;
    if (Object.prototype.hasOwnProperty.call(params, 'customMirrorBase'))
      patch.customMirrorBase = params.customMirrorBase as string;
    const preferences = writeNativePreferences(homeDir, patch);
    syncLearnedRouting(homeDir);
    return { ok: true, data: { preferences } };
  },
  backup_export: (params, homeDir) => ({ ok: true, data: exportBackup(homeDir, params) }),
  backup_preview: (params, homeDir) => {
    const bundle = parseBundleParams(params);
    const plan = planBackupRestore(bundle, homeDir);
    const preview: BackupPreviewPayload = {
      valid: true,
      schemaVersion: bundle.schemaVersion,
      appVersion: bundle.appVersion,
      exportedAt: bundle.exportedAt,
      settingsCount: Object.keys(bundle.extensionSettings).length,
      builtinSkillIds: [...bundle.installedSkillIds],
      customSkillIds: bundle.customSkills.map((item) => item.id),
      customRecipeIds: bundle.customRecipes.map((item) => item.id),
      hasSitePolicy: Boolean(bundle.extensionSettings.agentSitePolicy),
      mirrorEnabled: bundle.nativePreferences.mirrorEnabled,
      userChoicesCount: bundle.userChoices?.length ?? 0,
      conflicts: plan.conflicts,
      willRestoreBuiltins: plan.willRestoreBuiltins,
      willRestoreCustomSkills: plan.willRestoreCustomSkills,
      willRestoreCustomRecipes: plan.willRestoreCustomRecipes,
    };
    return { ok: true, data: preview };
  },
  backup_import: async (params, homeDir, context) => {
    const bundle = parseBundleParams(params);
    const plan = planBackupRestore(bundle, homeDir);
    const warnings: string[] = [];
    const preferencesPatch: Partial<NativePreferences> = {
      autoDiscoverOfficialPlugins: bundle.nativePreferences.autoDiscoverOfficialPlugins,
      pureCore: bundle.nativePreferences.pureCore,
      mirrorEnabled: bundle.nativePreferences.mirrorEnabled,
    };
    if (bundle.nativePreferences.customMirrorBase)
      preferencesPatch.customMirrorBase = bundle.nativePreferences.customMirrorBase;
    writeNativePreferences(homeDir, preferencesPatch);
    const restoredBuiltins: string[] = [];
    for (const id of plan.willRestoreBuiltins) {
      if (await installBundledForRestore(homeDir, id, context, warnings)) restoredBuiltins.push(id);
    }
    const willRestoreSkills = new Set(plan.willRestoreCustomSkills);
    const restoredCustomSkills: string[] = [];
    for (const item of bundle.customSkills) {
      if (!willRestoreSkills.has(item.id)) continue;
      if (restoreCustomSkill(homeDir, item.id, item.record, warnings))
        restoredCustomSkills.push(item.id);
    }
    const willRestoreRecipes = new Set(plan.willRestoreCustomRecipes);
    const restoredCustomRecipes: string[] = [];
    for (const item of bundle.customRecipes) {
      if (!willRestoreRecipes.has(item.id)) continue;
      if (restoreCustomRecipe(homeDir, item.id, item.recipe, warnings))
        restoredCustomRecipes.push(item.id);
    }
    let appliedChoices = 0;
    for (const choice of plan.choicesToApply) {
      try {
        setCapabilityChoice(
          homeDir,
          choice.source,
          choice.capabilityId,
          choice.state,
          choice.updatedAt,
        );
        appliedChoices += 1;
      } catch (error) {
        warnings.push(`Skipped capability choice ${choice.capabilityId}: ${errorMessage(error)}`);
      }
    }
    syncLearnedRouting(homeDir);
    const result: BackupImportResult = {
      appliedExtensionSettings: bundle.extensionSettings,
      restoredBuiltins,
      restoredCustomSkills,
      restoredCustomRecipes,
      warnings,
      ...(plan.conflicts.length ? { skippedConflicts: plan.conflicts } : {}),
      appliedChoices,
    };
    return { ok: true, data: result };
  },
  diagnostics_summary: async (_params, homeDir, context) => ({
    ok: true,
    data: await diagnosticsSummary(homeDir, context),
  }),
  diagnostics_cache_preview: (_params, homeDir, context) => ({
    ok: true,
    data: previewRebuildableCaches(homeDir, currentProfileScope(context)),
  }),
  diagnostics_cache_clear: (params, homeDir, context) => {
    const allowedKeys = new Set(['categories']);
    for (const key of Object.keys(params)) {
      if (!allowedKeys.has(key)) {
        throw new ManagementError(`Unexpected parameter: ${key}`, 'invalid_params');
      }
    }
    if (!Array.isArray(params.categories) || params.categories.length === 0) {
      throw new ManagementError('categories must be a non-empty array.', 'invalid_params');
    }
    const validCategories = new Set<RebuildableCacheCategoryId>([
      'site_icons',
      'marketplace_catalog',
    ]);
    const categories: RebuildableCacheCategoryId[] = [];
    for (const raw of params.categories) {
      if (typeof raw !== 'string' || !validCategories.has(raw as RebuildableCacheCategoryId)) {
        throw new ManagementError(`Invalid cache category: ${String(raw)}`, 'invalid_params');
      }
      if (!categories.includes(raw as RebuildableCacheCategoryId)) {
        categories.push(raw as RebuildableCacheCategoryId);
      }
    }
    return {
      ok: true,
      data: clearRebuildableCaches(homeDir, currentProfileScope(context), categories),
    };
  },
  diagnostics_task_files_preview: (_params, homeDir, context) => ({
    ok: true,
    data: buildTaskFilesPreview(homeDir, currentProfileScope(context)),
  }),
  diagnostics_task_files_delete: (params, homeDir, context) => ({
    ok: true,
    data: deleteSelectedTaskFiles(homeDir, currentProfileScope(context), params),
  }),
  diagnostics_clean_out: () => ({
    ok: false,
    code: 'legacy_clean_out_disabled',
    error: 'Legacy clean-out is disabled. Update to split cache and task-file cleanup.',
  }),
  diagnostics_doctor: async (_params, homeDir, context) => {
    if (!context.host?.isConnected)
      throw new ManagementError('Browser extension is disconnected.', 'extension_disconnected');
    const startedAt = Date.now();
    let doctor: Record<string, unknown> | null = null;
    try {
      const response = await context.host.sendRequestToExtensionAndWait(
        { name: TOOL_NAMES.BROWSER.DOCTOR, args: { verbose: true } },
        NativeMessageType.CALL_TOOL,
        8000,
      );
      doctor =
        response?.status === 'success' && response.data ? tryParseCallResult(response.data) : null;
    } catch (error) {
      throw new ManagementError(`Doctor failed: ${errorMessage(error)}`, 'doctor_failed');
    }
    if (!doctor) throw new ManagementError('Doctor returned no diagnostics.', 'doctor_failed');
    const latencyMs = Math.max(1, Date.now() - startedAt);
    extensionProbeCache = { host: context.host, at: Date.now(), value: doctor };
    const diagnostics = await diagnosticsSummary(homeDir, context);
    const reportedServerStatus =
      doctor.serverStatus === 'connected' ||
      doctor.serverStatus === 'unreachable' ||
      doctor.serverStatus === 'offline' ||
      doctor.serverStatus === 'unknown'
        ? doctor.serverStatus
        : undefined;
    const serverStatus: DiagnosticsDoctorPayload['serverStatus'] =
      reportedServerStatus ?? (diagnostics.hostRunning ? 'connected' : 'offline');
    const rawChecks = Array.isArray(doctor.checks) ? doctor.checks : [];
    const failedChecks = rawChecks
      .filter(
        (item): item is { name: string; status: string } =>
          isRecord(item) && item.status === 'fail' && typeof item.name === 'string',
      )
      .map((item) => item.name);
    const buildMismatch = diagnostics.buildMismatch === true;
    if (buildMismatch && !failedChecks.includes('Extension Build ID')) {
      failedChecks.push('Extension Build ID');
    }
    const portReachable = serverStatus === 'connected';
    const connectionOk = diagnostics.extensionConnected && diagnostics.hostRunning && portReachable;
    const doctorExplicitFalse = doctor.healthy === false || doctor.ok === false;
    const checksPassed = !doctorExplicitFalse && failedChecks.length === 0 && !buildMismatch;
    const healthy = connectionOk && checksPassed;
    const serverStatusMeasured = reportedServerStatus !== undefined;
    const checkedAt = new Date().toISOString();
    const nodes = buildDiagnosticNodes({
      checkedAt,
      extensionConnected: diagnostics.extensionConnected,
      hostRunning: diagnostics.hostRunning,
      buildMismatch,
      doctorMeasured: true,
      serverStatusMeasured,
      serverStatus,
    });
    return {
      ok: true,
      data: {
        doctor,
        diagnostics: {
          ...diagnostics,
          serverStatusMeasured,
          checkedAt,
          nodes,
        },
        connectionOk,
        healthy,
        checksPassed,
        failedChecks,
        ...(diagnostics.buildComparison ? { buildComparison: diagnostics.buildComparison } : {}),
        ...(diagnostics.expectedBuildId ? { expectedBuildId: diagnostics.expectedBuildId } : {}),
        ...(typeof diagnostics.buildMismatch === 'boolean'
          ? { buildMismatch: diagnostics.buildMismatch }
          : {}),
        latencyMs,
        serverStatus,
        serverStatusMeasured,
        checkedAt,
        nodes,
      } satisfies DiagnosticsDoctorPayload,
    };
  },
  search_config_get: (_params, homeDir, context) => ({
    ok: true,
    data: getSearchCoreConfigView({
      homeDir,
      vault: context.vault,
      envLookup: context.envLookup,
      freshEnv: true,
    }),
  }),
  search_config_set: (params, homeDir, context) => {
    if (
      typeof params.togglePluginId === 'string' &&
      typeof params.togglePluginEnabled === 'boolean'
    ) {
      const pluginId = params.togglePluginId.trim();
      if (!pluginId) throw new ManagementError('togglePluginId is required.', 'invalid_params');
      toggleResearchPluginCandidate(pluginId, params.togglePluginEnabled, homeDir);
      return {
        ok: true,
        data: getSearchCoreConfigView({
          homeDir,
          vault: context.vault,
          envLookup: context.envLookup,
          freshEnv: true,
        }),
      };
    }
    const patch: Parameters<typeof updateSearchCoreSettings>[0] = {};
    if (typeof params.autoAddResearchPlugins === 'boolean') {
      patch.autoAddResearchPlugins = params.autoAddResearchPlugins;
    }
    if (Array.isArray(params.researchPluginIds)) {
      patch.researchPluginIds = params.researchPluginIds.filter(
        (item): item is string => typeof item === 'string',
      );
    }
    if (typeof params.maxConcurrentSources === 'number') {
      patch.maxConcurrentSources = params.maxConcurrentSources;
    }
    if (typeof params.defaultTimeoutMs === 'number') {
      patch.defaultTimeoutMs = params.defaultTimeoutMs;
    }
    if (typeof params.defaultLimit === 'number') {
      patch.defaultLimit = params.defaultLimit;
    }
    if (typeof params.domainDiversityCap === 'number') {
      patch.domainDiversityCap = params.domainDiversityCap;
    }
    updateSearchCoreSettings(patch, homeDir);
    return {
      ok: true,
      data: getSearchCoreConfigView({
        homeDir,
        vault: context.vault,
        envLookup: context.envLookup,
        freshEnv: true,
      }),
    };
  },
  search_provider_set: (params, homeDir, context) => {
    const stored = loadSearchCoreConfig(homeDir);
    if (!isRegisteredSearchProvider(params.provider, stored)) {
      throw new ManagementError('Valid search provider is required.', 'invalid_params');
    }
    if (isSearchCoreApiProviderId(params.provider) && params.enabled === true) {
      const view = getSearchCoreConfigView({
        homeDir,
        vault: context.vault,
        envLookup: context.envLookup,
        freshEnv: true,
      });
      const current = view.providers.find((item) => item.provider === params.provider);
      if (!current?.canEnable) {
        throw new ManagementError(
          'Verify connection with a real search that parses at least one valid result before enabling this API provider.',
          'verification_required',
        );
      }
    }
    const patch: Parameters<typeof updateSearchProviderSettings>[1] = {};
    if (typeof params.enabled === 'boolean') patch.enabled = params.enabled;
    if (typeof params.weight === 'number') patch.weight = params.weight;
    if (typeof params.timeoutMs === 'number') patch.timeoutMs = params.timeoutMs;
    updateSearchProviderSettings(params.provider, patch, homeDir);
    return {
      ok: true,
      data: getSearchCoreConfigView({
        homeDir,
        vault: context.vault,
        envLookup: context.envLookup,
        freshEnv: true,
      }),
    };
  },
  search_key_add: (params, homeDir, context) => {
    const stored = loadSearchCoreConfig(homeDir);
    if (
      !isSearchCoreApiProviderId(params.provider) ||
      !isRegisteredSearchProvider(params.provider, stored)
    ) {
      throw new ManagementError('Valid API search provider is required.', 'invalid_params');
    }
    if (typeof params.secret !== 'string' || params.secret.trim().length < 4) {
      throw new ManagementError('API key must be at least 4 characters long.', 'invalid_params');
    }
    const label = typeof params.label === 'string' ? params.label : `${params.provider} key`;
    const key = addApiKeyProfile({
      provider: params.provider,
      label,
      secret: params.secret,
      homeDir,
      vault: context.vault,
    });
    invalidateProviderVerification(params.provider, homeDir);
    invalidateLiveEnvCache();
    return {
      ok: true,
      data: {
        key,
        config: getSearchCoreConfigView({
          homeDir,
          vault: context.vault,
          envLookup: context.envLookup,
          freshEnv: true,
        }),
      },
    };
  },
  search_key_toggle: (params, homeDir, context) => {
    const keyId =
      typeof params.id === 'string'
        ? params.id.trim()
        : typeof params.keyId === 'string'
          ? params.keyId.trim()
          : '';
    if (!keyId || typeof params.enabled !== 'boolean') {
      throw new ManagementError('Key id and enabled boolean are required.', 'invalid_params');
    }
    let updatedProvider: Parameters<typeof invalidateProviderVerification>[0] | undefined;
    try {
      const updated = toggleApiKeyProfile({ keyId, enabled: params.enabled, homeDir });
      updatedProvider = updated.provider;
    } catch (error) {
      throw new ManagementError(errorMessage(error), 'key_not_found');
    }
    if (updatedProvider) invalidateProviderVerification(updatedProvider, homeDir);
    invalidateLiveEnvCache();
    return {
      ok: true,
      data: {
        config: getSearchCoreConfigView({
          homeDir,
          vault: context.vault,
          envLookup: context.envLookup,
          freshEnv: true,
        }),
      },
    };
  },
  search_key_remove: (params, homeDir, context) => {
    const keyId =
      typeof params.id === 'string'
        ? params.id.trim()
        : typeof params.keyId === 'string'
          ? params.keyId.trim()
          : '';
    if (!keyId) {
      throw new ManagementError('Key id is required.', 'invalid_params');
    }
    const before = loadSearchCoreConfig(homeDir);
    const targetProvider = before.keys.find((item) => item.id === keyId)?.provider;
    const removed = removeApiKeyProfile({ keyId, homeDir, vault: context.vault });
    if (removed && targetProvider) invalidateProviderVerification(targetProvider, homeDir);
    invalidateLiveEnvCache();
    return {
      ok: true,
      data: {
        removed,
        config: getSearchCoreConfigView({
          homeDir,
          vault: context.vault,
          envLookup: context.envLookup,
          freshEnv: true,
        }),
      },
    };
  },
  search_provider_verify: async (params, homeDir, context) => {
    const configSnapshot = loadSearchCoreConfig(homeDir);
    if (!isRegisteredSearchProvider(params.provider, configSnapshot)) {
      throw new ManagementError('Valid search provider is required.', 'invalid_params');
    }
    const provider = params.provider;
    invalidateLiveEnvCache();
    const resolvedEnv = buildEffectiveProviderEnv(undefined, {
      fresh: true,
      lookup: context.envLookup,
    });
    const isBuiltInApi = isSearchCoreApiProvider(provider);
    const isCustomApi = isCustomSearchProviderId(provider);
    const customDef = isCustomApi
      ? configSnapshot.customApis.find((item) => item.id === provider)
      : undefined;
    const isApi = isBuiltInApi || isCustomApi;
    const requiresKey = isBuiltInApi || (isCustomApi && customDef?.authMode !== 'none');
    const envValue = isBuiltInApi ? resolvedEnv.env[PROVIDER_ENV_VARS[provider]] : undefined;
    const hasSavedKey =
      isApi && configSnapshot.keys.some((item) => item.provider === provider && item.enabled);
    const envPresent = isBuiltInApi && resolvedEnv.statuses[provider] === 'present';
    if (requiresKey && !hasSavedKey && !envPresent) {
      const status =
        isBuiltInApi && resolvedEnv.statuses[provider] === 'unknown' ? 'unknown' : 'unconfigured';
      const message =
        status === 'unknown'
          ? 'Unable to inspect environment variable state for this provider.'
          : 'No API key configured for this provider.';
      return {
        ok: true,
        data: {
          verified: false,
          status,
          error: message,
          config: getSearchCoreConfigView({
            homeDir,
            vault: context.vault,
            envLookup: context.envLookup,
            freshEnv: true,
          }),
        },
      };
    }
    const credentialHash = computeProviderCredentialHash(provider, configSnapshot, envValue);
    const result = await runSearchCore(
      {
        query: 'OpenAI documentation',
        provider,
        limit: 3,
        fetchCount: 0,
        noCache: true,
        noThrottle: true,
        timeoutMs: 10_000,
      },
      new AbortController().signal,
      {
        homeDir,
        env: resolvedEnv.env,
        envLookup: context.envLookup,
        credentialVault: context.vault,
        fetchImpl: context.searchFetchImpl,
        lookupImpl: context.searchLookupImpl,
        disableCache: true,
        disableCircuitBreaker: true,
        ignoreCooldown: true,
        verificationTarget: provider,
      },
    );
    const attempt = result.attemptedSources[0];
    const verified = result.ok === true && result.results.length > 0;
    const rawError =
      attempt?.code === 'NO_RESULTS' || (result.ok && result.results.length === 0)
        ? 'Real search returned 0 parseable results; verify endpoint and response field mapping.'
        : result.error || attempt?.reason || 'Verification failed.';
    const secretsToRedact: string[] = [];
    if (envValue) secretsToRedact.push(envValue);
    if (isApi && requiresKey) {
      const selected = selectOrderedApiKeyCandidates({
        provider: provider as Parameters<typeof selectOrderedApiKeyCandidates>[0]['provider'],
        homeDir,
        env: resolvedEnv.env,
        vault: context.vault,
        ignoreCooldown: true,
      });
      secretsToRedact.push(...selected.allSecrets);
    }
    const safeError = verified
      ? undefined
      : redactSearchSecrets(rawError, secretsToRedact).slice(0, 240);
    const failureStatus =
      attempt?.code === 'AUTH_FAILED'
        ? 'auth_failed'
        : attempt?.code === 'RATE_LIMITED' || attempt?.code === 'KEY_COOLDOWN'
          ? 'rate_limited'
          : attempt?.code === 'TIMEOUT'
            ? 'timeout'
            : attempt?.code === 'NETWORK_ERROR'
              ? 'network_error'
              : attempt?.code === 'PARSE_ERROR'
                ? 'parse_error'
                : attempt?.code === 'NO_RESULTS' || (result.ok && result.results.length === 0)
                  ? 'no_results'
                  : 'failed';
    updateProviderVerificationMetadata({
      provider,
      status: verified ? 'verified' : 'failed',
      error: safeError,
      credentialHash,
      homeDir,
    });
    return {
      ok: true,
      data: {
        verified,
        status: verified ? 'verified' : failureStatus,
        resultCount: result.results.length,
        ...(safeError ? { error: safeError } : {}),
        config: getSearchCoreConfigView({
          homeDir,
          vault: context.vault,
          envLookup: context.envLookup,
          freshEnv: true,
        }),
      },
    };
  },
  search_provider_reset: (params, homeDir, context) => {
    const stored = loadSearchCoreConfig(homeDir);
    if (
      !isSearchCoreApiProviderId(params.provider) ||
      !isRegisteredSearchProvider(params.provider, stored)
    ) {
      throw new ManagementError('Valid API search provider is required.', 'invalid_params');
    }
    if (params.confirm !== true) {
      throw new ManagementError(
        'Explicit confirmation is required before removing provider keys.',
        'confirmation_required',
      );
    }
    const removedKeys = removeProviderKeyProfiles({
      provider: params.provider,
      homeDir,
      vault: context.vault,
    });
    updateSearchProviderSettings(
      params.provider,
      defaultProviderSettings(params.provider),
      homeDir,
    );
    invalidateProviderVerification(params.provider, homeDir);
    invalidateLiveEnvCache();
    return {
      ok: true,
      data: {
        removedKeys,
        config: getSearchCoreConfigView({
          homeDir,
          vault: context.vault,
          envLookup: context.envLookup,
          freshEnv: true,
        }),
      },
    };
  },
  search_custom_api_save: (params, homeDir, context) => {
    const rawMapping =
      params.mapping && typeof params.mapping === 'object'
        ? (params.mapping as Record<string, unknown>)
        : {};
    const mapping: CustomSearchApiFieldMapping = {
      resultsPath: typeof rawMapping.resultsPath === 'string' ? rawMapping.resultsPath : '',
      titlePath: typeof rawMapping.titlePath === 'string' ? rawMapping.titlePath : '',
      urlPath: typeof rawMapping.urlPath === 'string' ? rawMapping.urlPath : '',
      ...(typeof rawMapping.snippetPath === 'string'
        ? { snippetPath: rawMapping.snippetPath }
        : {}),
      ...(typeof rawMapping.publishedAtPath === 'string'
        ? { publishedAtPath: rawMapping.publishedAtPath }
        : {}),
    };
    let saved;
    try {
      saved = upsertCustomSearchApi(
        {
          ...(typeof params.id === 'string' && params.id.trim() ? { id: params.id.trim() } : {}),
          name: typeof params.name === 'string' ? params.name : '',
          ...(typeof params.templateId === 'string'
            ? { templateId: params.templateId as CustomSearchApiTemplateId }
            : {}),
          ...(params.icon && typeof params.icon === 'object'
            ? { icon: params.icon as CustomSearchApiIcon }
            : {}),
          endpointUrl: typeof params.endpointUrl === 'string' ? params.endpointUrl : '',
          method: params.method === 'POST' ? 'POST' : 'GET',
          authMode: (typeof params.authMode === 'string'
            ? params.authMode
            : 'none') as CustomSearchApiAuthMode,
          ...(typeof params.authHeaderName === 'string'
            ? { authHeaderName: params.authHeaderName }
            : {}),
          ...(typeof params.authQueryParam === 'string'
            ? { authQueryParam: params.authQueryParam }
            : {}),
          ...(typeof params.authBodyField === 'string'
            ? { authBodyField: params.authBodyField }
            : {}),
          ...(typeof params.authPrefix === 'string' ? { authPrefix: params.authPrefix } : {}),
          ...(typeof params.queryParamName === 'string'
            ? { queryParamName: params.queryParamName }
            : {}),
          ...(typeof params.limitParamName === 'string'
            ? { limitParamName: params.limitParamName }
            : {}),
          ...(typeof params.pageParamName === 'string'
            ? { pageParamName: params.pageParamName }
            : {}),
          ...(params.staticQueryParams && typeof params.staticQueryParams === 'object'
            ? { staticQueryParams: params.staticQueryParams as Record<string, string> }
            : {}),
          ...(params.headers && typeof params.headers === 'object'
            ? { headers: params.headers as Record<string, string> }
            : {}),
          ...(typeof params.bodyTemplate === 'string' ? { bodyTemplate: params.bodyTemplate } : {}),
          mapping,
        },
        homeDir,
      );
    } catch (error) {
      throw new ManagementError(errorMessage(error), 'invalid_params');
    }
    if (typeof params.secret === 'string' && params.secret.trim().length > 0) {
      if (params.secret.trim().length < 4) {
        throw new ManagementError('API key must be at least 4 characters long.', 'invalid_params');
      }
      const keyLabel =
        typeof params.keyLabel === 'string' && params.keyLabel.trim()
          ? params.keyLabel.trim()
          : `${saved.definition.name} key`;
      addApiKeyProfile({
        provider: saved.definition.id,
        label: keyLabel,
        secret: params.secret,
        homeDir,
        vault: context.vault,
      });
      invalidateProviderVerification(saved.definition.id, homeDir);
    }
    invalidateLiveEnvCache();
    return {
      ok: true,
      data: {
        provider: saved.definition,
        config: getSearchCoreConfigView({
          homeDir,
          vault: context.vault,
          envLookup: context.envLookup,
          freshEnv: true,
        }),
      },
    };
  },
  search_custom_api_delete: (params, homeDir, context) => {
    const id =
      typeof params.provider === 'string'
        ? params.provider.trim()
        : typeof params.id === 'string'
          ? params.id.trim()
          : '';
    if (!isCustomSearchProviderId(id)) {
      throw new ManagementError('Valid custom API provider id is required.', 'invalid_params');
    }
    removeProviderKeyProfiles({ provider: id, homeDir, vault: context.vault });
    const { deleted } = deleteCustomSearchApi(id, homeDir);
    invalidateLiveEnvCache();
    return {
      ok: true,
      data: {
        deleted,
        config: getSearchCoreConfigView({
          homeDir,
          vault: context.vault,
          envLookup: context.envLookup,
          freshEnv: true,
        }),
      },
    };
  },
  search_cancel: (params, homeDir) => {
    const controller = activeSearches.get(managementSearchKey(homeDir, params.searchId));
    controller?.abort();
    return { ok: true, data: { cancelled: Boolean(controller) } };
  },
  search_execute: async (params, homeDir, context) => {
    const query = typeof params.query === 'string' ? params.query.trim() : '';
    if (!query) throw new ManagementError('Search query is required.', 'invalid_params');
    if (
      params.time !== undefined &&
      (typeof params.time !== 'string' || !['day', 'week', 'month', 'year'].includes(params.time))
    )
      throw new ManagementError('Unsupported search time range.', 'invalid_params');
    const request: SearchCoreRequest = {
      query,
      ...parseSourceOptions(params, (message) => new ManagementError(message, 'invalid_params')),
      ...(params.noCache === true ? { noCache: true } : {}),
      ...(params.time === 'day' ||
      params.time === 'week' ||
      params.time === 'month' ||
      params.time === 'year'
        ? { time: params.time }
        : {}),
      ...(typeof params.lang === 'string' && params.lang.trim()
        ? { lang: params.lang.trim() }
        : {}),
      ...(typeof params.site === 'string' && params.site.trim()
        ? { site: params.site.trim() }
        : {}),
      ...(params.intent === 'auto' ||
      params.intent === 'research' ||
      params.intent === 'site' ||
      params.intent === 'url' ||
      params.intent === 'download'
        ? { intent: params.intent }
        : {}),
      ...(typeof params.limit === 'number' && Number.isFinite(params.limit)
        ? { limit: params.limit }
        : {}),
      ...(typeof params.timeoutMs === 'number' ? { timeoutMs: params.timeoutMs } : {}),
      ...(typeof params.fetchCount === 'number' ? { fetchCount: params.fetchCount } : {}),
      ...(typeof params.fetchChars === 'number' ? { fetchChars: params.fetchChars } : {}),
    };
    return runManagedSearch(homeDir, params.searchId, (signal) =>
      runSearchCore(request, signal, {
        homeDir,
        credentialVault: context.vault,
      }),
    );
  },
  webfetch_execute: async (params, homeDir, context) => {
    const url = typeof params.url === 'string' ? params.url.trim() : '';
    const input = typeof params.input === 'string' ? params.input.trim() : '';
    const pluginId = typeof params.pluginId === 'string' ? params.pluginId.trim() : '';
    if (!url && !input && !pluginId) {
      throw new ManagementError('Webfetch url, input, or pluginId is required.', 'invalid_params');
    }
    if (
      (params.crawl !== undefined || params.depth !== undefined) &&
      (!Number.isInteger(params.crawl) ||
        (params.depth !== undefined && !Number.isInteger(params.depth)) ||
        params.headers ||
        params.raw ||
        params.noThrottle ||
        params.format === 'html')
    ) {
      throw new ManagementError(
        'Crawling requires integer bounds and default public access.',
        'invalid_params',
      );
    }
    if (params.pluginInputs !== undefined && (!pluginId || !isRecord(params.pluginInputs))) {
      throw new ManagementError('Specify pluginId and a pluginInputs object.', 'invalid_params');
    }
    const request: WebfetchCapabilityRequest = {
      ...parseSourceOptions(params, (message) => new ManagementError(message, 'invalid_params')),
      ...(isRecord(params.pluginInputs) ? { pluginInputs: params.pluginInputs } : {}),
      ...(typeof params.crawl === 'number' ? { crawl: params.crawl } : {}),
      ...(typeof params.depth === 'number' ? { depth: params.depth } : {}),
      ...(typeof params.timeoutMs === 'number' ? { timeoutMs: params.timeoutMs } : {}),
      ...(typeof params.maxChars === 'number' ? { maxChars: params.maxChars } : {}),
      ...(params.noCache === true ? { noCache: true } : {}),
      ...(url ? { url } : {}),
      ...(input ? { input } : {}),
      ...(pluginId ? { pluginId } : {}),
      ...(typeof params.site === 'string' && params.site.trim()
        ? { site: params.site.trim() }
        : {}),
      ...(params.intent === 'auto' ||
      params.intent === 'research' ||
      params.intent === 'site' ||
      params.intent === 'url' ||
      params.intent === 'download'
        ? { intent: params.intent }
        : {}),
      ...(typeof params.allowSearch === 'boolean' ? { allowSearch: params.allowSearch } : {}),
      ...(typeof params.allowPlugin === 'boolean' ? { allowPlugin: params.allowPlugin } : {}),
      ...(typeof params.limit === 'number' && Number.isFinite(params.limit)
        ? { limit: params.limit }
        : {}),
    };
    return runManagedSearch(homeDir, params.searchId, (signal) =>
      runWebfetchCapability(request, signal, {
        homeDir,
        bundledDir: context.bundledDir,
        searchDeps: { homeDir, credentialVault: context.vault },
      }),
    );
  },
  local_management_status: (_params, homeDir, context) => {
    let port = context.server?.port ?? 0;
    if (!port) {
      const hostInfo = readJsonRegular(path.join(homeDir, 'host.json'), 16 * 1024);
      if (isRecord(hostInfo) && typeof hostInfo.port === 'number' && hostInfo.port > 0) {
        port = hostInfo.port;
      }
    }
    return {
      ok: true,
      data: {
        ...LOCAL_MANAGEMENT_BOUNDARY,
        port: port || null,
        manageUrl: port ? `http://${LOCAL_MANAGEMENT_BOUNDARY.listenHost}:${port}/manage` : null,
        tokenRequired: true,
      },
    };
  },
  profiles_list: (_params, homeDir, context) => {
    const profiles = discoverChromeProfiles({ userDataDir: context.chromeUserDataDir });
    const selectedProfiles = readPluginProfileSelections(homeDir);
    const profileStatuses = buildProfileStatuses(selectedProfiles, homeDir, context);
    return {
      ok: true,
      data: {
        profiles,
        selectedProfiles,
        profileStatuses,
      },
    };
  },
  plugin_profile_set: (params, homeDir, context) => {
    const site =
      typeof params.site === 'string' && params.site.trim() ? params.site.trim() : 'xiaohongshu';
    const rawDir = params.profileDirectory;
    if (rawDir !== null && rawDir !== undefined && typeof rawDir !== 'string') {
      throw new ManagementError('profileDirectory must be a string or null.', 'invalid_profile');
    }
    try {
      const result = setSelectedChromeProfile({
        siteOrPluginId: site,
        profileDirectory: rawDir ?? null,
        homeDir,
        userDataDir: context.chromeUserDataDir,
        profileScope: context.host?.getCanvasIdentity?.()?.profileScope,
      });
      const selectedProfiles = readPluginProfileSelections(homeDir);
      return {
        ok: true,
        data: {
          site: result.site,
          selection: result.selection,
          selectedProfiles,
          profileStatuses: buildProfileStatuses(selectedProfiles, homeDir, context),
          state: marketplaceState(homeDir, context.catalogPath, context.host, context.bundledDir),
        },
      };
    } catch (error) {
      throw new ManagementError(errorMessage(error), 'invalid_profile');
    }
  },
  xhs_login_status: (params, homeDir, context) => {
    const rawCap = typeof params.capability === 'string' ? params.capability.trim() : 'search';
    const capability: XiaohongshuCapability =
      rawCap === 'dots_search' ||
      rawCap === 'note_detail' ||
      rawCap === 'author_summary' ||
      rawCap === 'media_discovery'
        ? rawCap
        : 'search';
    const store = context.xhsHandoffStore ?? defaultXiaohongshuHandoffStore;
    const profileScope = context.host?.getCanvasIdentity?.()?.profileScope;
    const profileVerification = verifySelectedChromeProfile('xiaohongshu', {
      homeDir,
      userDataDir: context.chromeUserDataDir,
      profileScope,
    });
    const signals = isRecord(params.signals)
      ? (params.signals as XiaohongshuPageSignals)
      : undefined;
    const qrImageDataUrl =
      typeof params.qrImageDataUrl === 'string' ? params.qrImageDataUrl : undefined;
    const rawBounds = isRecord(params.qrBounds) ? params.qrBounds : undefined;
    const qrBounds =
      rawBounds &&
      typeof rawBounds.x === 'number' &&
      typeof rawBounds.y === 'number' &&
      typeof rawBounds.width === 'number' &&
      typeof rawBounds.height === 'number'
        ? {
            x: rawBounds.x,
            y: rawBounds.y,
            width: rawBounds.width,
            height: rawBounds.height,
          }
        : undefined;
    const outcome = evaluateXiaohongshuExecutionGate({
      capability,
      signals,
      profileScope,
      qrImageDataUrl,
      qrBounds,
      homeDir,
      userDataDir: context.chromeUserDataDir,
      handoffStore: store,
    });
    return {
      ok: true,
      data: {
        profileVerification,
        outcome,
        handoff: outcome.handoff ?? store.getAgentView(),
      },
    };
  },
  xhs_qr_handoff_get: (params, _homeDir, context) => {
    const store = context.xhsHandoffStore ?? defaultXiaohongshuHandoffStore;
    const handoffId =
      typeof params.handoffId === 'string' && params.handoffId.trim()
        ? params.handoffId.trim()
        : undefined;
    return {
      ok: true,
      data: {
        handoff: store.getUserSurface(handoffId),
      },
    };
  },
  xhs_qr_handoff_dismiss: (params, _homeDir, context) => {
    const store = context.xhsHandoffStore ?? defaultXiaohongshuHandoffStore;
    const handoffId =
      typeof params.handoffId === 'string' && params.handoffId.trim()
        ? params.handoffId.trim()
        : undefined;
    const dismissed = store.dismiss(handoffId);
    return {
      ok: true,
      data: {
        dismissed,
        remaining: store.size(),
      },
    };
  },
  overview_canvas_snapshot: async (params, homeDir, context) => {
    const connected = context.host?.isConnected === true;
    const identity =
      context.nativeOptions && connected ? context.host?.getCanvasIdentity?.() : undefined;
    const protectedTaskIds =
      identity && Array.isArray(params.protectedTaskIds)
        ? params.protectedTaskIds
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim())
            .slice(0, 12)
        : undefined;
    const snapshot = await buildOverviewCanvasSnapshot(homeDir, {
      connected,
      ...identity,
      protectedTaskIds,
      groupLocalHistory: !!identity && params.groupLocalHistory === true,
      groupSiteTasks: !!identity && params.groupSiteTasks === true,
      liveDocuments: identity ? params.liveDocuments : undefined,
      sitePolicy: identity ? params.sitePolicy : undefined,
      restrictions: identity ? params.restrictions : undefined,
      liveRequests: identity ? context.server?.getActiveRequestSummaries?.() : undefined,
    });
    if (identity && params.groupLocalHistory === true) {
      try {
        const entry = fs.lstatSync(telemetrySummaryPath(homeDir), { throwIfNoEntry: false });
        snapshot.insightsRevision = entry?.isFile() ? entry.mtimeMs : 0;
      } catch {
        snapshot.insightsRevision = undefined;
      }
    }
    return { ok: true, data: snapshot };
  },
  workflow_list: (params, homeDir) => ({
    ok: true,
    data: visibleWorkflowState(homeDir, canvasSiteCheck(params.sitePolicy)),
  }),
  workflow_pin: (params, homeDir) => {
    const id =
      params.id === null
        ? null
        : typeof params.id === 'string' && params.id.trim()
          ? params.id.trim()
          : undefined;
    if (id === undefined) {
      throw new ManagementError('Workflow id (or null) is required.', 'invalid_params');
    }
    try {
      pinWorkflowRecord(homeDir, id);
      return { ok: true, data: visibleWorkflowState(homeDir, canvasSiteCheck(params.sitePolicy)) };
    } catch (error) {
      throw new ManagementError(errorMessage(error), 'workflow_not_found');
    }
  },
  workflow_resume: async (params, homeDir, context) => {
    const id = typeof params.id === 'string' ? params.id.trim() : '';
    const scope = context.host?.getCanvasIdentity?.()?.profileScope;
    if (!id || !scope)
      throw new ManagementError('Workflow and profile are required.', 'invalid_params');
    const canRead = canvasSiteCheck(params.sitePolicy);
    await continueWorkflow(
      {
        dir: homeDir,
        homeDir: context.homeDir,
        signal: AbortSignal.timeout(300000),
        canRead,
        current: () =>
          Boolean(
            context.host?.isConnected && context.host.getCanvasIdentity?.()?.profileScope === scope,
          ),
        dispatch: dispatchCommand,
      },
      id,
    );
    return { ok: true, data: visibleWorkflowState(homeDir, canRead) };
  },
  workflow_cancel: (params, homeDir) => {
    const id = typeof params.id === 'string' ? params.id.trim() : '';
    const canRead = canvasSiteCheck(params.sitePolicy);
    const running = visibleWorkflowState(homeDir, canRead).workflows.find((item) => item.id === id);
    if (!running) throw new ManagementError('Workflow not found.', 'workflow_not_found');
    if (!running.cancelledAt && running.status !== 'completed') cancelWorkflowRun(homeDir, id);
    return { ok: true, data: visibleWorkflowState(homeDir, canRead) };
  },
  workflow_delete: (params, homeDir) => {
    const id = typeof params.id === 'string' ? params.id.trim() : '';
    if (!id) throw new ManagementError('Workflow id is required.', 'invalid_params');
    try {
      removeWorkflow(homeDir, id);
      return { ok: true, data: visibleWorkflowState(homeDir, canvasSiteCheck(params.sitePolicy)) };
    } catch (error) {
      throw new ManagementError(errorMessage(error), 'workflow_not_found');
    }
  },
  gateway_status: (_params, homeDir, context) => {
    const port = context.server?.port ?? 0;
    const scope = context.host?.getCanvasIdentity?.()?.profileScope;
    const tailscale = context.server
      ? context.server.getTailscaleStatus(homeDir, {
          fresh: true,
          probeImpl: context.tailscaleProbe,
        })
      : offlineTailscaleStatus(homeDir, context);
    return {
      ok: true,
      data: {
        ...buildGatewayStatusPayload(homeDir, port, port > 0, { tailscale }),
        ...(scope ? { currentProfileScope: canvasKey(scope) } : {}),
      },
    };
  },
  gateway_configure: async (params, homeDir, context) => {
    if (typeof params.enabled !== 'boolean')
      throw new ManagementError('Set enabled to true or false.', 'invalid_params');
    const port = context.server?.port ?? 0;
    configureGatewayAccess(homeDir, params.enabled);
    if (!params.enabled) context.server?.abortGatewayClientRequests?.();
    const tailscale = context.server
      ? await context.server.syncTailscaleListener(homeDir, {
          probeImpl: context.tailscaleProbe,
        })
      : offlineTailscaleStatus(homeDir, context);
    return { ok: true, data: buildGatewayStatusPayload(homeDir, port, port > 0, { tailscale }) };
  },
  gateway_tailscale_configure: async (params, homeDir, context) => {
    const mode = params.mode;
    if (!isGatewayTailscaleMode(mode)) {
      throw new ManagementError(
        'Tailscale mode must be disabled, tailnet_ip, or serve.',
        'invalid_params',
      );
    }
    let servePort: number | undefined;
    if (params.servePort !== undefined && params.servePort !== null && params.servePort !== '') {
      const parsed =
        typeof params.servePort === 'number'
          ? params.servePort
          : typeof params.servePort === 'string' && /^\d+$/.test(params.servePort)
            ? Number(params.servePort)
            : NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new ManagementError(
          'Tailscale serve port must be an integer between 1 and 65535.',
          'invalid_params',
        );
      }
      servePort = parsed;
    }
    try {
      configureGatewayTailscale(homeDir, { mode, servePort });
    } catch (error) {
      throw new ManagementError(errorMessage(error), 'invalid_params');
    }
    const port = context.server?.port ?? 0;
    const tailscale = context.server
      ? await context.server.syncTailscaleListener(homeDir, {
          probeImpl: context.tailscaleProbe,
        })
      : offlineTailscaleStatus(homeDir, context);
    if (mode === 'disabled') {
      context.server?.abortGatewayClientRequests?.();
    }
    const scope = context.host?.getCanvasIdentity?.()?.profileScope;
    return {
      ok: true,
      data: {
        ...buildGatewayStatusPayload(homeDir, port, port > 0, { tailscale }),
        ...(scope ? { currentProfileScope: canvasKey(scope) } : {}),
      },
    };
  },
  gateway_client_create: (params, homeDir, context) => {
    const name = typeof params.name === 'string' ? params.name.trim() : '';
    if (!name) throw new ManagementError('Client name is required.', 'invalid_params');
    const port = context.server?.port ?? 0;
    const running = port > 0;
    try {
      return {
        ok: true,
        data: createGatewayClientRecord(
          homeDir,
          {
            name,
            scopes: params.scopes,
            mcpEnabled: params.mcpEnabled === true,
            ...(params.allowedDomains !== undefined
              ? { allowedDomains: params.allowedDomains }
              : {}),
            ...(params.allowedProfileScopes !== undefined
              ? { allowedProfileScopes: params.allowedProfileScopes }
              : {}),
            ...(params.allowedTaskIds !== undefined
              ? { allowedTaskIds: params.allowedTaskIds }
              : {}),
            ...(params.allowedWorkflowIds !== undefined
              ? { allowedWorkflowIds: params.allowedWorkflowIds }
              : {}),
          },
          port,
          running,
        ),
      };
    } catch (error) {
      throw new ManagementError(errorMessage(error), 'invalid_params');
    }
  },
  gateway_client_update: (params, homeDir, context) => {
    const id = typeof params.id === 'string' ? params.id.trim() : '';
    if (!id) throw new ManagementError('Client id is required.', 'invalid_params');
    const port = context.server?.port ?? 0;
    const running = port > 0;
    try {
      const updatedResult = updateGatewayClientRecord(
        homeDir,
        id,
        {
          scopes: params.scopes,
          name: params.name,
          ...(typeof params.mcpEnabled === 'boolean' ? { mcpEnabled: params.mcpEnabled } : {}),
          ...(params.allowedDomains !== undefined ? { allowedDomains: params.allowedDomains } : {}),
          ...(params.allowedProfileScopes !== undefined
            ? { allowedProfileScopes: params.allowedProfileScopes }
            : {}),
          ...(params.allowedTaskIds !== undefined ? { allowedTaskIds: params.allowedTaskIds } : {}),
          ...(params.allowedWorkflowIds !== undefined
            ? { allowedWorkflowIds: params.allowedWorkflowIds }
            : {}),
        },
        port,
        running,
      );
      context.server?.abortGatewayClientRequests?.(id);
      return { ok: true, data: updatedResult };
    } catch (error) {
      throw new ManagementError(
        errorMessage(error),
        errorMessage(error).includes('not found') ? 'client_not_found' : 'invalid_params',
      );
    }
  },
  gateway_client_revoke: (params, homeDir, context) => {
    const id = typeof params.id === 'string' ? params.id.trim() : '';
    if (!id) throw new ManagementError('Client id is required.', 'invalid_params');
    const livePort = context.server?.port ?? 0;
    const running = livePort > 0;
    let port = livePort;
    if (!port) {
      const hostInfo = readJsonRegular(path.join(homeDir, 'host.json'), 16 * 1024);
      if (isRecord(hostInfo) && typeof hostInfo.port === 'number' && hostInfo.port > 0) {
        port = hostInfo.port;
      }
    }
    try {
      const revoked = revokeGatewayClientRecord(homeDir, id, port, running);
      context.server?.abortGatewayClientRequests?.(id);
      return { ok: true, data: revoked };
    } catch (error) {
      throw new ManagementError(errorMessage(error), 'client_not_found');
    }
  },
};

export async function handleManagementOperation(
  request: ManagementRequestPayload,
  context: ManagementContext = {},
): Promise<ManagementResponseEnvelope> {
  const homeDir = context.homeDir ?? browserPawHome();
  try {
    if (!isRecord(request) || typeof request.action !== 'string')
      throw new ManagementError('Management action is required.', 'invalid_request');
    const params = requireParams(request);
    const handler = Object.prototype.hasOwnProperty.call(managementHandlers, request.action)
      ? managementHandlers[request.action]
      : undefined;
    if (!handler) {
      throw new ManagementError(
        `Unsupported management action: ${String(request.action)}`,
        'unsupported_action',
      );
    }
    if (
      ['learning.preview', 'learning.authorize', 'learning.revoke'].includes(request.action) &&
      !context.nativeOptions
    )
      throw new ManagementError(
        'Use the extension settings to review or authorize learning evidence.',
        'forbidden',
      );
    if (
      request.action.startsWith('gateway_') &&
      request.action !== 'gateway_status' &&
      !context.nativeOptions
    ) {
      throw new ManagementError(
        'Use the extension settings to manage external clients.',
        'forbidden',
      );
    }
    if (request.action.startsWith('workflow_')) {
      const identity =
        context.nativeOptions && context.host?.isConnected
          ? context.host.getCanvasIdentity?.()
          : undefined;
      if (!identity)
        throw new ManagementError(
          'Reconnect the browser profile to manage workflows.',
          'profile_required',
        );
      const dir = profileHome(homeDir, identity.profileScope);
      if (
        typeof params.id === 'string' &&
        !visibleWorkflowState(dir, canvasSiteCheck(params.sitePolicy)).workflows.some(
          (item) => item.id === params.id,
        )
      ) {
        throw new ManagementError('Workflow is unavailable in this profile.', 'workflow_not_found');
      }
      return await handler(params, dir, context);
    }
    return await handler(params, homeDir, context);
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(error),
      code: errorCode(error, 'management_failed'),
    };
  }
}
