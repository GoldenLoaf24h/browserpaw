import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import {
  CURRENT_VERSION,
  NativeMessageType,
  TOOL_NAMES,
  type BackupImportResult,
  type BackupPreviewPayload,
  type BrowserPawBackupBundle,
  type CleanOutResultPayload,
  type DiagnosticsSummaryPayload,
  type ExtensionSettingsBackup,
  type MarketplaceCatalogEntry,
  type MarketplaceCategory,
  type MarketplaceMutationPayload,
  type MarketplacePluginView,
  type MarketplaceStatePayload,
  type ManagementRequestPayload,
  type ManagementResponseEnvelope,
  type MediaDependencyTool,
  type NativePreferences,
} from 'chrome-mcp-shared';
import type { Server } from './server';
import type { NativeMessagingHost } from './native-messaging-host';
import { ensureDirectory, atomicWrite } from './cli-files';
import {
  addLearningClick,
  clearLearning,
  configureLearning,
  getLearningStatus,
  runLearning,
} from './activity-learning';
import { BrowserSkillStore, type SkillDefinition } from './browser-skills';
import { readTaskLedger, taskLedgerFile } from './browser-task-ledger';
import { tryParseCallResult } from './browser-task-results';
import { computeInsights, readRecentEvents } from './event-log';
import { safeLookup } from './file-handler';
import {
  assertNoStoredCredentials,
  browserPawHome,
  loadLearnedWorkflows,
  recipesDirectory,
  removeSavedRecipe,
  resolveBundledRecipesDirectory,
  savedRecipeFilePath,
  serializeSavedRecipe,
  skillsDirectory,
  syncLearnedRouting,
  validateSavedRecipe,
  type SavedRecipe,
} from './learned-recipes';
import {
  readNativePreferences,
  validateCustomMirrorBase,
  writeNativePreferences,
} from './preferences';

const MAX_SKILL_BYTES = 256 * 1024;
const MAX_RECIPE_BYTES = 256 * 1024;
const MAX_BACKUP_BYTES = 2 * 1024 * 1024;
const MAX_CATALOG_BYTES = 1024 * 1024;
const MAX_MIRROR_BYTES = 256 * 1024;
const MIRROR_TIMEOUT_MS = 4000;
const MAX_LISTED_CUSTOM_ITEMS = 200;
const EXTENSION_PROBE_TTL_MS = 2000;
const SKILL_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const GITHUB_RAW_BASE = 'https://raw.githubusercontent.com/GoldenLoaf24h/browserpaw/main/';
const MIRROR_CHAIN = ['https://ghfast.top/', 'https://gh-proxy.com/', 'https://cdn.jsdelivr.net/'];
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

interface MarketplaceCatalog {
  version?: number;
  appVersion?: string;
  entries: MarketplaceCatalogEntry[];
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

function readCatalog(homeDir: string, override?: string): MarketplaceCatalog {
  for (const candidate of catalogCandidates(homeDir, override)) {
    const raw = readJsonRegular(candidate, MAX_CATALOG_BYTES);
    if (!isRecord(raw) || !Array.isArray(raw.plugins)) continue;
    const entries = raw.plugins.filter(isCatalogEntry);
    if (!entries.length) continue;
    return {
      ...(typeof raw.version === 'number' ? { version: raw.version } : {}),
      ...(typeof raw.appVersion === 'string' ? { appVersion: raw.appVersion } : {}),
      entries,
    };
  }
  return {
    version: bundledCatalog.version,
    appVersion: bundledCatalog.appVersion,
    entries: bundledCatalog.plugins.filter(isCatalogEntry),
  };
}

function catalogEntryFor(homeDir: string, id: string, catalogPath?: string) {
  return readCatalog(homeDir, catalogPath).entries.find((entry) => entry.id === id);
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
    ...(typeof definition?.name === 'string' ? { name: definition.name } : {}),
    sourceType: source?.type === 'builtin' ? 'builtin' : 'agent',
  };
}

function recipeState(homeDir: string, id: string): InstalledState {
  const raw = readJsonRegular(path.join(recipesDirectory(homeDir), `${id}.json`), MAX_RECIPE_BYTES);
  if (!isRecord(raw)) return { installed: false, active: false, disabled: false };
  const status = typeof raw.status === 'string' ? raw.status : 'active';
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

function pluginView(entry: MarketplaceCatalogEntry, state: InstalledState): MarketplacePluginView {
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
    sha256: entry.sha256,
    installed: state.installed,
    active: state.active,
    disabled: state.disabled,
    sourceType: state.sourceType ?? 'builtin',
  };
}

function customPluginView(
  homeDir: string,
  id: string,
  state: InstalledState,
): MarketplacePluginView {
  const record = readSkillRecord(homeDir, id);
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
      ? readJsonRegular(path.join(recipesDirectory(homeDir), `${id}.json`), MAX_RECIPE_BYTES)
      : undefined;
  const recipeDomains =
    isRecord(recipe) && Array.isArray(recipe.domains)
      ? recipe.domains.filter((item): item is string => typeof item === 'string')
      : [];
  const name =
    state.name ?? (isRecord(recipe) && typeof recipe.name === 'string' ? recipe.name : id);
  return {
    id,
    name,
    nameZh: name,
    description:
      (def && typeof def.description === 'string' ? def.description : undefined) ??
      (isRecord(recipe) && typeof recipe.description === 'string' ? recipe.description : ''),
    descriptionZh: '',
    category: 'custom',
    iconKey: 'cat-custom',
    domains: state.sourceType === 'recipe' ? recipeDomains : domains,
    version:
      (def && typeof def.version === 'string' ? def.version : undefined) ??
      (isRecord(recipe) && typeof recipe.version === 'string' ? recipe.version : undefined) ??
      'custom',
    installed: state.installed,
    active: state.active,
    disabled: state.disabled,
    sourceType: state.sourceType ?? 'agent',
  };
}

function marketplaceState(homeDir: string, catalogPath?: string): MarketplaceStatePayload {
  const catalog = readCatalog(homeDir, catalogPath);
  const plugins: MarketplacePluginView[] = catalog.entries.map((entry) =>
    pluginView(entry, installedState(homeDir, entry.id, 'catalog')),
  );
  const catalogIds = new Set(catalog.entries.map((entry) => entry.id));
  for (const id of jsonDirectoryIds(skillsDirectory(homeDir))) {
    if (catalogIds.has(id)) continue;
    const state = skillState(homeDir, id);
    if (!state.installed) continue;
    plugins.push(customPluginView(homeDir, id, state));
    if (plugins.length >= MAX_LISTED_CUSTOM_ITEMS) break;
  }
  for (const id of jsonDirectoryIds(recipesDirectory(homeDir))) {
    if (catalogIds.has(id) || plugins.some((plugin) => plugin.id === id)) continue;
    const state = recipeState(homeDir, id);
    if (!state.installed) continue;
    plugins.push(customPluginView(homeDir, id, state));
    if (plugins.length >= MAX_LISTED_CUSTOM_ITEMS) break;
  }
  return {
    preferences: readNativePreferences(homeDir),
    plugins,
    mirrorChain: [...MIRROR_CHAIN],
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
    const loaded = await store.loadBundledSkill(staging, id);
    if (!loaded)
      throw new ManagementError(`Skill ${id} could not be validated.`, 'invalid_definition');
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  activateStoredSkill(homeDir, id);
}

function activateStoredSkill(homeDir: string, id: string): void {
  const file = path.join(skillsDirectory(homeDir), `${id}.json`);
  const raw = readJsonRegular(file, 4 * 1024 * 1024);
  if (!isRecord(raw) || !Array.isArray(raw.versions) || !raw.versions.length)
    throw new ManagementError(`Skill ${id} record is missing or invalid.`, 'install_failed');
  const record = raw as Record<string, unknown> & SkillRecordLike;
  const latest = latestSkillVersion(record);
  if (!latest) throw new ManagementError(`Skill ${id} has no versions.`, 'install_failed');
  latest.status = 'active';
  latest.verifiedAt = new Date().toISOString();
  delete latest.userDisabled;
  delete latest.degraded;
  delete latest.lastError;
  delete latest.failureCount;
  record.activeVersion = latest.version;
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

function downloadHttps(url: string, maxBytes: number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    function settle(operation: () => void) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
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
        timeout: timeoutMs,
        headers: {
          accept: 'application/json',
          'user-agent': `BrowserPaw/${CURRENT_VERSION}`,
        },
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          fail(new Error(`Mirror responded with HTTP ${response.statusCode}`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        response.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            request.destroy(new Error('Mirror response exceeded the 256 KiB limit'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => settle(() => resolve(Buffer.concat(chunks))));
        response.on('error', fail);
      },
    );
    const deadline = setTimeout(
      () => request.destroy(new Error('Mirror request timed out')),
      timeoutMs,
    );
    request.on('timeout', () => request.destroy(new Error('Mirror request timed out')));
    request.on('error', fail);
    request.end();
  });
}

function joinedMirrorBase(base: string, relative: string): string {
  const normalized = base.endsWith('/') ? base : `${base}/`;
  return `${normalized}${relative.replace(/^\/+/, '')}`;
}

function mirrorCandidates(
  entry: MarketplaceCatalogEntry,
  customMirrorBase?: string,
): Array<{ url: string; source: 'mirror' | 'github' }> {
  const relative = entry.recipePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const raw = `${GITHUB_RAW_BASE}${relative}`;
  const candidates: Array<{ url: string; source: 'mirror' | 'github' }> = [];
  if (customMirrorBase)
    candidates.push({ url: joinedMirrorBase(customMirrorBase, relative), source: 'mirror' });
  candidates.push({ url: `https://ghfast.top/${raw}`, source: 'mirror' });
  candidates.push({ url: `https://gh-proxy.com/${raw}`, source: 'mirror' });
  candidates.push({
    url: `https://cdn.jsdelivr.net/gh/GoldenLoaf24h/browserpaw@main/${relative}`,
    source: 'mirror',
  });
  candidates.push({ url: raw, source: 'github' });
  return candidates;
}

async function installPlugin(
  homeDir: string,
  entry: MarketplaceCatalogEntry,
  options: {
    bundledDir?: string;
  },
): Promise<{ installSource: 'mirror' | 'github' | 'bundled'; warnings: string[] }> {
  const warnings: string[] = [];
  const preferences = readNativePreferences(homeDir);
  if (preferences.mirrorEnabled) {
    for (const candidate of mirrorCandidates(entry, preferences.customMirrorBase)) {
      try {
        const bytes = await downloadHttps(candidate.url, MAX_MIRROR_BYTES, MIRROR_TIMEOUT_MS);
        const digest = sha256(bytes);
        if (digest.toLowerCase() !== entry.sha256.toLowerCase()) {
          warnings.push(`Checksum mismatch from ${new URL(candidate.url).host}`);
          continue;
        }
        const definition = JSON.parse(bytes.toString('utf8')) as SkillDefinition;
        if (!definition || definition.id !== entry.id) {
          warnings.push(`Mirror returned a different plugin than ${entry.id}`);
          continue;
        }
        await validateAndStoreSkillDefinition(homeDir, definition);
        return { installSource: candidate.source, warnings };
      } catch (error) {
        warnings.push(`${new URL(candidate.url).host}: ${errorMessage(error)}`);
      }
    }
  }
  const bundled = readBundledDefinition(homeDir, entry.id, options.bundledDir);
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
  await validateAndStoreSkillDefinition(homeDir, definition);
  return { installSource: 'bundled', warnings };
}

function togglePlugin(homeDir: string, id: string, enabled: boolean): void {
  const skillFile = path.join(skillsDirectory(homeDir), `${id}.json`);
  const skillRaw = readJsonRegular(skillFile, 4 * 1024 * 1024);
  if (isRecord(skillRaw) && Array.isArray(skillRaw.versions)) {
    const record = skillRaw as Record<string, unknown> & SkillRecordLike;
    const latest = latestSkillVersion(record);
    if (!latest) throw new ManagementError(`Skill ${id} has no versions.`, 'state_failed');
    if (enabled) {
      latest.status = 'active';
      delete latest.userDisabled;
      delete latest.degraded;
      delete latest.lastError;
      delete latest.failureCount;
      record.activeVersion = latest.version;
      delete record.userDisabled;
    } else {
      latest.status = 'disabled';
      latest.userDisabled = true;
      record.userDisabled = true;
    }
    atomicWrite(skillFile, `${JSON.stringify(record, null, 2)}\n`);
    return;
  }
  const recipeFile = path.join(recipesDirectory(homeDir), `${id}.json`);
  const recipeRaw = readJsonRegular(recipeFile, MAX_RECIPE_BYTES);
  if (isRecord(recipeRaw) && Array.isArray(recipeRaw.steps)) {
    const recipe = validateSavedRecipe(recipeRaw);
    atomicWrite(
      recipeFile,
      serializeSavedRecipe({ ...recipe, status: enabled ? 'active' : 'candidate' }),
    );
    return;
  }
  throw new ManagementError(`Plugin ${id} is not installed.`, 'not_installed');
}

function uninstallPlugin(homeDir: string, id: string): void {
  const skillFile = path.join(skillsDirectory(homeDir), `${id}.json`);
  const fileStat = fs.lstatSync(skillFile, { throwIfNoEntry: false });
  if (fileStat) {
    if (fileStat.isSymbolicLink() || !fileStat.isFile())
      throw new ManagementError(`Skill ${id} record is not a regular file.`, 'unsafe_path');
    fs.rmSync(skillFile, { force: true });
    return;
  }
  const recipeFile = path.join(recipesDirectory(homeDir), `${id}.json`);
  if (readJsonRegular(recipeFile, MAX_RECIPE_BYTES) !== undefined) {
    removeSavedRecipe(id, homeDir);
    return;
  }
  throw new ManagementError(`Plugin ${id} is not installed.`, 'not_installed');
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

function safeNativePreferences(value: unknown): NativePreferences {
  const preferences: NativePreferences = {
    pureCore: isRecord(value) && value.pureCore === true,
    mirrorEnabled: isRecord(value) && value.mirrorEnabled === true,
  };
  if (isRecord(value)) {
    const customMirrorBase = validateCustomMirrorBase(value.customMirrorBase);
    if (customMirrorBase) preferences.customMirrorBase = customMirrorBase;
  }
  return preferences;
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
  const catalog = readCatalog(homeDir);
  const catalogIds = new Set(catalog.entries.map((entry) => entry.id));
  const installedSkillIds = catalog.entries
    .filter((entry) => installedState(homeDir, entry.id, 'catalog').installed)
    .map((entry) => entry.id);
  return {
    format: 'browserpaw-backup',
    schemaVersion: 1,
    appVersion: CURRENT_VERSION,
    exportedAt: new Date().toISOString(),
    extensionSettings: sanitizeExtensionSettings(params.extensionSettings),
    nativePreferences: readNativePreferences(homeDir),
    installedSkillIds,
    customSkills: collectCustomSkills(homeDir, catalogIds),
    customRecipes: collectCustomRecipes(homeDir, catalogIds),
  };
}

function validateBundle(value: unknown): BrowserPawBackupBundle {
  if (!isRecord(value))
    throw new ManagementError('Backup must be a JSON object.', 'invalid_backup');
  if (value.format !== 'browserpaw-backup')
    throw new ManagementError('Backup format must be browserpaw-backup.', 'invalid_backup');
  if (value.schemaVersion !== 1)
    throw new ManagementError('Unsupported backup schemaVersion.', 'unsupported_backup');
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
  return {
    format: 'browserpaw-backup',
    schemaVersion: 1,
    appVersion: value.appVersion,
    exportedAt: value.exportedAt,
    extensionSettings: sanitizeExtensionSettings(value.extensionSettings),
    nativePreferences: safeNativePreferences(value.nativePreferences),
    installedSkillIds,
    customSkills,
    customRecipes,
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

function countTree(directory: string, depth = 0): { files: number; bytes: number } {
  if (depth > 4) return { files: 0, bytes: 0 };
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return { files: 0, bytes: 0 };
  }
  let files = 0;
  let bytes = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(directory, entry.name);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isDirectory()) {
      const nested = countTree(full, depth + 1);
      files += nested.files;
      bytes += nested.bytes;
    } else if (stat.isFile()) {
      files += 1;
      bytes += stat.size;
    }
  }
  return { files, bytes };
}

async function activeTaskIds(homeDir: string): Promise<Set<string>> {
  const ids = new Set<string>();
  let loaded: Awaited<ReturnType<typeof readTaskLedger>>;
  try {
    loaded = await readTaskLedger(taskLedgerFile(homeDir));
  } catch (error) {
    // Only a missing ledger means there are no active tasks. Any other read,
    // parse or permission failure must fail closed so cache cleanup cannot
    // delete the outputs of tasks that are still running.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ids;
    throw error;
  }
  for (const task of Object.values(loaded.ledger.tasks)) {
    if (task.status === 'active' || (task.status as string) === 'paused') ids.add(task.id);
  }
  return ids;
}

async function scanOutCache(homeDir: string): Promise<DiagnosticsSummaryPayload['outCache']> {
  const directory = path.join(homeDir, 'out');
  const active = await activeTaskIds(homeDir);
  const result: DiagnosticsSummaryPayload['outCache'] = {
    directory,
    totalBytes: 0,
    bucketCount: 0,
    fileCount: 0,
    activeTaskBuckets: 0,
  };
  let entries: fs.Dirent[];
  try {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return result;
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      result.bucketCount += 1;
      const counted = countTree(full);
      result.fileCount += counted.files;
      result.totalBytes += counted.bytes;
      if (active.has(entry.name)) result.activeTaskBuckets += 1;
    } else if (stat.isFile()) {
      result.fileCount += 1;
      result.totalBytes += stat.size;
    }
  }
  return result;
}

async function cleanOutCache(homeDir: string): Promise<CleanOutResultPayload> {
  const directory = path.join(homeDir, 'out');
  const active = await activeTaskIds(homeDir);
  let removedBuckets = 0;
  let removedFiles = 0;
  let freedBytes = 0;
  let skippedActiveBuckets = 0;
  let entries: fs.Dirent[] = [];
  try {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory())
      return {
        removedBuckets: 0,
        removedFiles: 0,
        freedBytes: 0,
        skippedActiveBuckets: 0,
        outCache: await scanOutCache(homeDir),
      };
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return {
      removedBuckets: 0,
      removedFiles: 0,
      freedBytes: 0,
      skippedActiveBuckets: 0,
      outCache: await scanOutCache(homeDir),
    };
  }
  const root = path.resolve(directory) + path.sep;
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    const resolved = path.resolve(full);
    if (!resolved.startsWith(root)) continue;
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    if (active.has(entry.name)) {
      skippedActiveBuckets += 1;
      continue;
    }
    const counted = countTree(full);
    try {
      fs.rmSync(full, { recursive: true, force: true });
      removedBuckets += 1;
      removedFiles += counted.files;
      freedBytes += counted.bytes;
    } catch {
      continue;
    }
  }
  return {
    removedBuckets,
    removedFiles,
    freedBytes,
    skippedActiveBuckets,
    outCache: await scanOutCache(homeDir),
  };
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

async function diagnosticsSummary(
  homeDir: string,
  context: ManagementContext,
): Promise<DiagnosticsSummaryPayload> {
  const host = context.host;
  const extension = await probeExtension(host);
  return {
    cliVersion: CURRENT_VERSION,
    port: context.server?.port ?? 0,
    pid: process.pid,
    ...(context.server?.instanceId ? { instanceId: context.server.instanceId } : {}),
    hostRunning: context.server?.isRunning === true,
    extensionConnected: host?.isConnected === true,
    ...(typeof extension?.manifestVersion === 'string'
      ? { extensionVersion: extension.manifestVersion }
      : {}),
    ...(typeof extension?.buildId === 'string' ? { extensionBuildId: extension.buildId } : {}),
    events: readRecentEvents(homeDir, 60),
    outCache: await scanOutCache(homeDir),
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
  ensureDirectory(recipesDirectory(homeDir));
  atomicWrite(
    savedRecipeFilePath(recipe.id, homeDir),
    serializeSavedRecipe({ ...recipe, status: 'active' }),
  );
  return true;
}

export interface ManagementContext {
  host?: NativeMessagingHost | null;
  server?: Server | null;
  homeDir?: string;
  catalogPath?: string;
  bundledDir?: string;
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
const mediaInstallations = new Map<MediaDependencyTool, Promise<void>>();

const MEDIA_CAPABLE_PLUGINS: Record<string, readonly MediaDependencyTool[]> = {
  'youtube-video-read': ['yt-dlp', 'ffmpeg'],
  'youtube-search-videos': ['yt-dlp', 'ffmpeg'],
  'bilibili-video-detail': ['yt-dlp', 'ffmpeg'],
  'bilibili-popular-videos': ['yt-dlp', 'ffmpeg'],
  'x-post-detail': ['yt-dlp', 'gallery-dl'],
  'xiaohongshu-visible-search': ['gallery-dl', 'yt-dlp'],
};

const MEDIA_TOOL_COMMAND_HINT: Record<MediaDependencyTool, string> = {
  'yt-dlp': 'python -m yt_dlp --skip-download --write-subs "URL"',
  ffmpeg: 'ffmpeg -i "STREAM_URL" -c copy output.mp4',
  'gallery-dl': 'python -m gallery_dl "URL"',
};

function resolveMediaTool(
  id: string,
  requestedTool: unknown,
  homeDir: string,
  catalogPath?: string,
): MediaDependencyTool | null {
  const knownTools: readonly MediaDependencyTool[] = ['yt-dlp', 'ffmpeg', 'gallery-dl'];
  if (requestedTool !== undefined) {
    if (
      typeof requestedTool !== 'string' ||
      !knownTools.includes(requestedTool as MediaDependencyTool)
    ) {
      return null;
    }
  }
  const entry = catalogEntryFor(homeDir, id, catalogPath);
  const allowed =
    MEDIA_CAPABLE_PLUGINS[id] ??
    (entry?.category === 'video' ? (['yt-dlp', 'ffmpeg'] as const) : undefined);
  if (!allowed) return null;
  const tool = (requestedTool as MediaDependencyTool | undefined) ?? allowed[0];
  return allowed.includes(tool) ? tool : null;
}

async function installMediaTool(tool: MediaDependencyTool): Promise<void> {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const options = { windowsHide: true, timeout: 90000 };

  if (tool === 'ffmpeg') {
    try {
      await runPython('ffmpeg', ['-version'], { windowsHide: true, timeout: 10000 });
      return;
    } catch {
      try {
        await runPython(
          python,
          ['-P', '-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'],
          { windowsHide: true, timeout: 10000 },
        );
        return;
      } catch {
        if (process.platform === 'win32') {
          try {
            await runPython(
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
              options,
            );
            return;
          } catch {
            // Fall through to pip imageio-ffmpeg fallback
          }
        }
        try {
          await runPython(
            python,
            [
              '-I',
              '-m',
              'pip',
              '--isolated',
              'install',
              '--user',
              '--only-binary=:all:',
              '--disable-pip-version-check',
              '--no-input',
              'imageio-ffmpeg',
            ],
            options,
          );
          return;
        } catch {
          throw new ManagementError(
            process.platform === 'win32'
              ? 'Install FFmpeg with: winget install Gyan.FFmpeg (or Python imageio-ffmpeg).'
              : 'Install ffmpeg via your package manager (brew/apt) or pip install imageio-ffmpeg.',
            'media_install_failed',
          );
        }
      }
    }
  }

  const pyModule = tool === 'gallery-dl' ? 'gallery_dl' : 'yt_dlp';
  try {
    await runPython(python, ['-P', '-m', pyModule, '--version'], options);
    return;
  } catch {
    try {
      await runPython(
        python,
        [
          '-I',
          '-m',
          'pip',
          '--isolated',
          'install',
          '--user',
          '--only-binary=:all:',
          '--disable-pip-version-check',
          '--no-input',
          tool,
        ],
        options,
      );
      await runPython(python, ['-P', '-m', pyModule, '--version'], options);
    } catch {
      throw new ManagementError(
        `Check Python 3.11+ and pip, then run: ${python} -m pip install --user ${tool}`,
        'media_install_failed',
      );
    }
  }
}

const managementHandlers: Record<string, ManagementHandler> = {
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
      inflight = installMediaTool(tool).finally(() => {
        mediaInstallations.delete(tool);
      });
      mediaInstallations.set(tool, inflight);
    }
    await inflight;
    return { ok: true, data: { installed: true, tool, command: MEDIA_TOOL_COMMAND_HINT[tool] } };
  },
  'learning.status': (_params, homeDir) => ({ ok: true, data: getLearningStatus(homeDir) }),
  'learning.configure': (params, homeDir) => {
    configureLearning(params, homeDir);
    return { ok: true, data: getLearningStatus(homeDir) };
  },
  'learning.run': (_params, homeDir) => {
    runLearning({ homeDir });
    return { ok: true, data: getLearningStatus(homeDir) };
  },
  'learning.clear': (params, homeDir) => {
    if (params.confirm !== true) {
      throw new ManagementError(
        'Confirm before deleting local learning data.',
        'confirmation_required',
      );
    }
    clearLearning(homeDir);
    return { ok: true, data: getLearningStatus(homeDir) };
  },
  'learning.capture': (params, homeDir) => ({
    ok: true,
    data: { recorded: addLearningClick(params, homeDir) },
  }),
  'learning.tick': (_params, homeDir) => {
    runLearning({ homeDir, scheduled: true });
    return { ok: true };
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
    data: marketplaceState(homeDir, context.catalogPath),
  }),
  marketplace_install: async (params, homeDir, context) => {
    const id = requireId(params);
    const entry = catalogEntryFor(homeDir, id, context.catalogPath);
    if (!entry) throw new ManagementError(`Unknown marketplace plugin: ${id}`, 'unknown_plugin');
    const result = await installPlugin(homeDir, entry, {
      bundledDir: context.bundledDir,
    });
    syncLearnedRouting(homeDir);
    const state = marketplaceState(homeDir, context.catalogPath);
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
    togglePlugin(homeDir, id, params.enabled);
    syncLearnedRouting(homeDir);
    const state = marketplaceState(homeDir, context.catalogPath);
    const plugin = state.plugins.find((item) => item.id === id);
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
    uninstallPlugin(homeDir, id);
    syncLearnedRouting(homeDir);
    return {
      ok: true,
      data: {
        state: marketplaceState(homeDir, context.catalogPath),
      } satisfies MarketplaceMutationPayload,
    };
  },
  marketplace_import: async (params, homeDir, context) => {
    const rawText =
      typeof params.jsonText === 'string'
        ? params.jsonText
        : params.definition !== undefined
          ? JSON.stringify(params.definition)
          : undefined;
    if (!rawText)
      throw new ManagementError('jsonText or definition is required.', 'invalid_params');
    if (Buffer.byteLength(rawText, 'utf8') > MAX_SKILL_BYTES)
      throw new ManagementError(
        'Imported definition must not exceed 256 KiB.',
        'definition_too_large',
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new ManagementError('Imported definition is not valid JSON.', 'invalid_definition');
    }
    if (!isRecord(parsed))
      throw new ManagementError('Imported definition must be an object.', 'invalid_definition');
    let importedId: string;
    if (Array.isArray(parsed.steps) && isRecord(parsed.source)) {
      const definition = parsed as unknown as SkillDefinition;
      importedId = requireId({ id: definition.id });
      await validateAndStoreSkillDefinition(homeDir, definition);
    } else if (Array.isArray(parsed.steps)) {
      const recipe = validateSavedRecipe(parsed);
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
    syncLearnedRouting(homeDir);
    const state = marketplaceState(homeDir, context.catalogPath);
    const plugin = state.plugins.find((item) => item.id === importedId);
    return {
      ok: true,
      data: {
        ...(plugin ? { plugin } : {}),
        installSource: 'custom',
        state,
      } satisfies MarketplaceMutationPayload,
    };
  },
  preferences_get: (_params, homeDir) => ({
    ok: true,
    data: { preferences: readNativePreferences(homeDir) },
  }),
  preferences_set: (params, homeDir) => {
    const patch: Partial<NativePreferences> = {};
    if (params.pureCore !== undefined) patch.pureCore = params.pureCore as boolean;
    if (params.mirrorEnabled !== undefined) patch.mirrorEnabled = params.mirrorEnabled as boolean;
    if (Object.prototype.hasOwnProperty.call(params, 'customMirrorBase'))
      patch.customMirrorBase = params.customMirrorBase as string;
    const preferences = writeNativePreferences(homeDir, patch);
    syncLearnedRouting(homeDir);
    return { ok: true, data: { preferences } };
  },
  backup_export: (params, homeDir) => ({ ok: true, data: exportBackup(homeDir, params) }),
  backup_preview: (params) => {
    const bundle = parseBundleParams(params);
    const preview: BackupPreviewPayload = {
      valid: true,
      appVersion: bundle.appVersion,
      exportedAt: bundle.exportedAt,
      settingsCount: Object.keys(bundle.extensionSettings).length,
      builtinSkillIds: [...bundle.installedSkillIds],
      customSkillIds: bundle.customSkills.map((item) => item.id),
      customRecipeIds: bundle.customRecipes.map((item) => item.id),
      hasSitePolicy: Boolean(bundle.extensionSettings.agentSitePolicy),
      mirrorEnabled: bundle.nativePreferences.mirrorEnabled,
    };
    return { ok: true, data: preview };
  },
  backup_import: async (params, homeDir, context) => {
    const bundle = parseBundleParams(params);
    const warnings: string[] = [];
    const preferencesPatch: Partial<NativePreferences> = {
      pureCore: bundle.nativePreferences.pureCore,
      mirrorEnabled: bundle.nativePreferences.mirrorEnabled,
    };
    if (bundle.nativePreferences.customMirrorBase)
      preferencesPatch.customMirrorBase = bundle.nativePreferences.customMirrorBase;
    writeNativePreferences(homeDir, preferencesPatch);
    const restoredBuiltins: string[] = [];
    for (const id of bundle.installedSkillIds) {
      if (await installBundledForRestore(homeDir, id, context, warnings)) restoredBuiltins.push(id);
    }
    const restoredCustomSkills: string[] = [];
    for (const item of bundle.customSkills) {
      if (restoreCustomSkill(homeDir, item.id, item.record, warnings))
        restoredCustomSkills.push(item.id);
    }
    const restoredCustomRecipes: string[] = [];
    for (const item of bundle.customRecipes) {
      if (restoreCustomRecipe(homeDir, item.id, item.recipe, warnings))
        restoredCustomRecipes.push(item.id);
    }
    syncLearnedRouting(homeDir);
    const result: BackupImportResult = {
      appliedExtensionSettings: bundle.extensionSettings,
      restoredBuiltins,
      restoredCustomSkills,
      restoredCustomRecipes,
      warnings,
    };
    return { ok: true, data: result };
  },
  diagnostics_summary: async (_params, homeDir, context) => ({
    ok: true,
    data: await diagnosticsSummary(homeDir, context),
  }),
  diagnostics_clean_out: async (_params, homeDir) => ({
    ok: true,
    data: await cleanOutCache(homeDir),
  }),
  diagnostics_doctor: async (_params, homeDir, context) => {
    if (!context.host?.isConnected)
      throw new ManagementError('Browser extension is disconnected.', 'extension_disconnected');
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
    extensionProbeCache = { host: context.host, at: Date.now(), value: doctor };
    return {
      ok: true,
      data: { doctor, diagnostics: await diagnosticsSummary(homeDir, context) },
    };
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
    return await handler(params, homeDir, context);
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(error),
      code: errorCode(error, 'management_failed'),
    };
  }
}
