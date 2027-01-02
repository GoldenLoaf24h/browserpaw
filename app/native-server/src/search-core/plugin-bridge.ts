import {
  checkLiveGrant,
  gatewayRequestPolicy,
  GatewayDenied,
  requireGatewayTarget,
} from '../gateway-policy';
import fs from 'node:fs';
import path from 'node:path';
import {
  SEARCH_CORE_MAX_QUERY_LENGTH,
  pluginMediaToolsFor,
  type CallToolResult,
  type CapabilityPreflightHint,
  type SearchCoreCitation,
  type SearchCoreCoverage,
  type SearchCoreEscalationPolicy,
  type SearchCoreIntent,
  type SearchCorePluginCapabilityRef,
  type SearchCoreProviderId,
  type SearchCoreResponse,
  type SearchCoreSelectedPath,
  type SearchCoreSourcePolicy,
} from 'chrome-mcp-shared';
import { handleBrowserCall } from '../browser-dispatch';
import { resolveBundledStartUrl } from '../bundled-recipe-context';
import { commandFailed } from '../command-result';
import { prepareSkillRun } from '../prepare-skill-run';
import { tryParseCallResult } from '../browser-tasks';
import { getSelectedChromeProfile } from '../chrome-profiles';
import { publicReaderUrl } from '../xiaohongshu/urls';
import {
  assertNoStoredCredentials,
  browserPawHome,
  candidateRecipeFilePath,
  domainMatchesHost,
  matchSkillUrl,
  resolveBundledRecipesDirectory,
  savedRecipeFilePath,
  skillsDirectory,
} from '../learned-recipes';
import { validator } from '../schema-validation';
import {
  DOM_EXTRACTION_PROGRAM_ALIAS,
  PREVIOUS_PUBLISHED_READ_ONLY_PROGRAMS,
  PUBLISHED_READ_ONLY_PROGRAMS,
  programHash,
} from '../skill-read-program';
import {
  runWebfetch,
  type WebfetchDeps,
  type WebfetchEscalation,
  type WebfetchFormat,
  type WebfetchOptions,
  type WebfetchResult,
  type WebfetchRunOptions,
} from '../webfetch';
import { WebfetchError, assertStaticSafeUrl } from '../webfetch/fetch';
import { runWebCrawl, type CrawlReport } from '../webfetch/crawl';
import { runSearchCore } from './aggregator';
import { PROVIDER_ENV_VARS, loadSearchCoreConfig } from './config';
import { redactSearchSecrets } from './credentials';
import { canonicalizeSearchUrl } from './dedupe';
import type { SearchCoreDeps } from './types';

const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const MAX_SKILL_RECORD_BYTES = 4 * 1024 * 1024;
const MAX_RECIPE_FILE_BYTES = 256 * 1024;
const VALID_COVERAGES = new Set<SearchCoreCoverage>([
  'public_http',
  'visible_only',
  'authenticated_page',
  'partial_due_to_loading',
  'plugin_structured',
]);

const READ_ONLY_SKILL_TOOLS = new Set([
  'chrome_javascript',
  'chrome_network_request',
  'chrome_read_dom',
  'chrome_get_markdown',
  'chrome_grep',
  'chrome_screenshot',
]);

const FORBIDDEN_DEFINITION_KEYS = new Set([
  'installer',
  'installcommand',
  'installercommand',
  'installscript',
  'shellcommand',
  'networkpolicy',
  'externalnetworkpolicy',
  'secretaccess',
  'secrets',
  'credentials',
  'bypassdomaincheck',
  'skipdomaincheck',
  'bypassuserintervention',
  'arbitraryheaders',
]);

const ALLOWED_NETWORK_HEADERS = new Set(['accept', 'accept-language', 'content-type']);

const LOGIN_REQUIRED_PLUGIN_IDS = new Set([
  'x-post-detail',
  'x-profile-posts',
  'x-search-thread',
  'x-visible-thread',
  'xiaohongshu-visible-search',
  'xiaohongshu-dots-search',
  'xiaohongshu-note-detail',
  'xiaohongshu-author-summary',
  'xiaohongshu-media-discovery',
]);

const SITE_QUERY_ALIASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:x\.com|twitter\.com|twitter)\b|推特|推文/i, 'x.com'],
  [/\b(?:xiaohongshu\.com|xiaohongshu|rednote)\b|小红书/i, 'www.xiaohongshu.com'],
  [/\b(?:github\.com|github)\b/i, 'github.com'],
  [/\b(?:bilibili\.com|bilibili)\b|(?:^|[^a-z0-9])b站|哔哩哔哩/i, 'www.bilibili.com'],
  [/\b(?:youtube\.com|youtube|youtu\.be)\b|油管/i, 'www.youtube.com'],
  [/\b(?:zhihu\.com|zhihu)\b|知乎/i, 'www.zhihu.com'],
  [/\b(?:reddit\.com|reddit)\b|红迪/i, 'www.reddit.com'],
  [/\b(?:v2ex\.com|v2ex)\b|(?:^|[^a-z0-9])v站/i, 'www.v2ex.com'],
  [/\b(?:douban\.com|douban)\b|豆瓣/i, 'www.douban.com'],
  [/\b(?:developer\.mozilla\.org|mdn)\b/i, 'developer.mozilla.org'],
  [/\b(?:arxiv\.org|arxiv)\b/i, 'arxiv.org'],
];

const DOMAIN_ROUTING_STRIP_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    'x.com',
    /^(?:(?:在|去|到|用)\s*)?(?:x\.com|twitter\.com|twitter|推特)(?:上|里|中)?(?:搜索|搜一下|搜|查看|看看|看)?[\s:：,，-]+|[\s,，-]+(?:在\s*)?(?:x\.com|twitter\.com|twitter|推特)(?:上|里)?$/gi,
  ],
  [
    'xiaohongshu.com',
    /^(?:(?:在|去|到|用)\s*)?(?:(?:www\.)?xiaohongshu\.com|xiaohongshu|rednote|小红书)(?:上|里|中)?(?:搜索|搜一下|搜|查看|看看|看)?[\s:：,，-]+|^(?:在|去|到)\s*小红书(?:上|里|中)?(?:搜索|搜一下|搜|查看|看看|看)\s*|[\s,，-]+(?:在\s*)?(?:xiaohongshu\.com|xiaohongshu|rednote|小红书)(?:上|里)?$/gi,
  ],
  [
    'bilibili.com',
    /^(?:(?:在|去|到|用)\s*)?(?:(?:www\.)?bilibili\.com|bilibili|哔哩哔哩|b站)(?:上|里|中)?(?:搜索|搜一下|搜|查看|看看|看)?[\s:：,，-]+|^(?:在|去|到)\s*(?:哔哩哔哩|b站)(?:上|里|中)?(?:搜索|搜一下|搜|查看|看看|看)\s*|[\s,，-]+(?:bilibili\.com|bilibili|哔哩哔哩|b站)$/gi,
  ],
  [
    'youtube.com',
    /^(?:(?:在|去|到|用)\s*)?(?:(?:www\.)?youtube\.com|youtu\.be|youtube|油管)(?:上|里|中)?(?:搜索|搜一下|搜|查看|看看|看)?[\s:：,，-]+|[\s,，-]+(?:youtube\.com|youtube|油管)$/gi,
  ],
  [
    'zhihu.com',
    /^(?:(?:在|去|到|用)\s*)?(?:(?:www\.)?zhihu\.com|zhihu|知乎)(?:上|里|中)?(?:搜索|搜一下|搜|查看|看看|看)?[\s:：,，-]+|^(?:在|去|到)\s*知乎(?:上|里|中)?(?:搜索|搜一下|搜|查看|看看|看)\s*|[\s,，-]+(?:zhihu\.com|zhihu|知乎)$/gi,
  ],
  [
    'reddit.com',
    /^(?:(?:在|去|到|用)\s*)?(?:(?:www\.)?reddit\.com|reddit|红迪)(?:上|里|中)?(?:搜索|搜一下|搜|查看|看看|看)?[\s:：,，-]+|[\s,，-]+(?:reddit\.com|reddit|红迪)$/gi,
  ],
  [
    'v2ex.com',
    /^(?:(?:在|去|到|用)\s*)?(?:(?:www\.)?v2ex\.com|v2ex|v站)(?:上|里|中)?(?:搜索|搜一下|搜|查看|看看|看)?[\s:：,，-]+|[\s,，-]+(?:v2ex\.com|v2ex|v站)$/gi,
  ],
  [
    'douban.com',
    /^(?:(?:在|去|到|用)\s*)?(?:(?:www\.)?douban\.com|douban|豆瓣)(?:上|里|中)?(?:搜索|搜一下|搜|查看|看看|看)?[\s:：,，-]+|[\s,，-]+(?:douban\.com|douban|豆瓣)$/gi,
  ],
  [
    'github.com',
    /^(?:(?:在|去|到|用)\s*)?github\.com(?:上|里|中)?(?:搜索|搜一下|搜|查看|看看|看)?[\s:：,，-]+|[\s,，-]+github\.com$/gi,
  ],
  [
    'developer.mozilla.org',
    /^(?:(?:在|去|到|用)\s*)?(?:developer\.mozilla\.org|mdn)(?:上|里|中)?(?:搜索|搜一下|搜|查看|看看|看)?[\s:：,，-]+|[\s,，-]+(?:developer\.mozilla\.org|mdn)$/gi,
  ],
  [
    'arxiv.org',
    /^(?:(?:在|去|到|用)\s*)?(?:arxiv\.org|arxiv)(?:上|里|中)?(?:搜索|搜一下|搜|查看|看看|看)?[\s:：,，-]+|[\s,，-]+(?:arxiv\.org|arxiv)$/gi,
  ],
];

function stripSiteRoutingPrefix(query: string, domains: readonly string[]): string {
  let stripped = query;
  for (const [rootDomain, pattern] of DOMAIN_ROUTING_STRIP_PATTERNS) {
    if (
      domains.some(
        (domain) => domainMatchesHost(domain, rootDomain) || domainMatchesHost(rootDomain, domain),
      )
    ) {
      const next = stripped.replace(pattern, ' ').replace(/\s+/g, ' ').trim();
      if (next.length > 0) stripped = next;
    }
  }
  return stripped || query;
}

export interface BridgeSkillDefinition {
  id: string;
  name: string;
  description: string;
  source?: { type?: string; urls?: string[] };
  domains: string[];
  keywords: string[];
  startUrl: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  steps: Array<{ tool: string; args?: Record<string, unknown>; resultPath?: string }>;
}

interface StoredSkillVersion {
  version: number;
  status?: string;
  verifiedAt?: string;
  userDisabled?: boolean;
  degraded?: boolean;
  lastError?: string;
  definition?: unknown;
}

interface StoredSkillRecord {
  id?: string;
  activeVersion?: number;
  userDisabled?: boolean;
  versions?: StoredSkillVersion[];
}

export interface WebfetchCapabilityRequest extends WebfetchOptions {
  crawl?: number;
  depth?: number;
  noCache?: boolean;
  url?: string;
  input?: string;
  intent?: SearchCoreIntent;
  site?: string;
  allowSearch?: boolean;
  allowPlugin?: boolean;
  pluginId?: string;
  pluginInputs?: Record<string, unknown>;
  limit?: number;
  cursor?: string;
  providers?: SearchCoreProviderId[];
  sourcePolicy?: SearchCoreSourcePolicy;
  browserEscalationPolicy?: SearchCoreEscalationPolicy;
}

export interface WebfetchPluginBridgeResult {
  pluginId: string;
  capability: string;
  domain: string;
  coverage: SearchCoreCoverage;
  data: Record<string, unknown>;
}

export interface WebfetchCapabilityResponse extends WebfetchResult, Partial<CrawlReport> {
  selectedPath: SearchCoreSelectedPath;
  intent: SearchCoreIntent;
  coverage: SearchCoreCoverage;
  citations: SearchCoreCitation[];
  pluginResult?: WebfetchPluginBridgeResult;
  searchResult?: SearchCoreResponse;
  preflight?: CapabilityPreflightHint;
  recoveryCommand?: string;
  code?: string;
  error?: string;
}

export type PluginBridgeSkillInvoker = (
  pluginId: string,
  inputs: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<CallToolResult>;

export interface WebfetchCapabilityDeps extends WebfetchDeps {
  runWebfetch?: (
    options: WebfetchRunOptions,
    signal: AbortSignal,
    deps?: WebfetchDeps,
  ) => Promise<WebfetchResult>;
  runSearchCore?: typeof runSearchCore;
  invokeSkill?: PluginBridgeSkillInvoker;
  searchDeps?: SearchCoreDeps;
  env?: NodeJS.ProcessEnv;
  bundledDir?: string;
}

export interface BridgePluginInspection {
  ok: boolean;
  pluginId: string;
  installed: boolean;
  active: boolean;
  verified: boolean;
  code?:
    | 'INVALID_PLUGIN_ID'
    | 'ARBITRARY_RECIPE_REJECTED'
    | 'PLUGIN_UNAVAILABLE'
    | 'PLUGIN_CONTRACT_VIOLATION'
    | 'PLUGIN_DOMAIN_MISMATCH';
  reason?: string;
  recoveryCommand?: string;
  definition?: BridgeSkillDefinition;
}

export interface SiteCapabilityPreflightResult {
  targetHost?: string;
  matchedPlugin?: BridgeSkillDefinition;
  derivedInputs?: Record<string, unknown>;
  rejection?: {
    code: string;
    reason: string;
    recoveryCommand?: string;
  };
  hint?: CapabilityPreflightHint;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeDomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/^\.+|\.+$/g, '');
}

function collectEnvSecrets(env?: NodeJS.ProcessEnv): string[] {
  const source = env ?? process.env;
  const out: string[] = [];
  for (const envName of Object.values(PROVIDER_ENV_VARS)) {
    const value = source[envName];
    if (typeof value === 'string' && value.trim()) out.push(value.trim());
  }
  return out;
}

function readRegularJson(filePath: string, maxBytes: number): unknown | undefined {
  try {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) {
      return undefined;
    }
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function fileExistsRegular(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    return Boolean(stat && !stat.isSymbolicLink() && stat.isFile());
  } catch {
    return false;
  }
}

function findForbiddenKey(value: unknown, depth = 0): string | undefined {
  if (depth > 8 || !value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenKey(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_DEFINITION_KEYS.has(key.toLowerCase())) {
      return key;
    }
    const found = findForbiddenKey(nested, depth + 1);
    if (found) return found;
  }
  return undefined;
}

function parseTemplateUrlHost(templateUrl: string): string | undefined {
  const substituted = templateUrl.replace(/\{\{[a-zA-Z0-9_-]+\}\}/g, 'placeholder');
  try {
    const parsed = new URL(substituted);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function validateBridgeSkillDefinition(
  raw: unknown,
): { ok: true; definition: BridgeSkillDefinition } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: 'Plugin definition must be a JSON object.' };
  }
  const forbidden = findForbiddenKey(raw);
  if (forbidden) {
    return {
      ok: false,
      reason: `Plugin definition contains forbidden field "${forbidden}".`,
    };
  }

  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!PLUGIN_ID_PATTERN.test(id)) {
    return { ok: false, reason: 'Plugin definition has an invalid id.' };
  }

  const rawDomains = Array.isArray(raw.domains) ? raw.domains : [];
  const domains = rawDomains
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => DOMAIN_PATTERN.test(entry));
  if (domains.length === 0 || domains.length !== rawDomains.length) {
    return { ok: false, reason: `Plugin ${id} must declare valid target domains.` };
  }

  const startUrl = typeof raw.startUrl === 'string' ? raw.startUrl.trim() : '';
  const startHost = parseTemplateUrlHost(startUrl);
  if (!startHost || !domains.some((domain) => domainMatchesHost(startHost, domain))) {
    return {
      ok: false,
      reason: `Plugin ${id} startUrl host must match its declared domains.`,
    };
  }

  if (!isPlainObject(raw.inputSchema)) {
    return { ok: false, reason: `Plugin ${id} is missing a valid inputSchema.` };
  }

  const steps = Array.isArray(raw.steps) ? raw.steps : [];
  if (steps.length < 1 || steps.length > 20) {
    return { ok: false, reason: `Plugin ${id} must contain 1 to 20 validated steps.` };
  }

  const sourceType = isPlainObject(raw.source) ? raw.source.type : undefined;
  for (const step of steps) {
    if (!isPlainObject(step) || typeof step.tool !== 'string') {
      return { ok: false, reason: `Plugin ${id} contains a malformed step.` };
    }
    if (!READ_ONLY_SKILL_TOOLS.has(step.tool)) {
      return {
        ok: false,
        reason: `Plugin ${id} uses disallowed tool "${step.tool}" outside the read-only allowlist.`,
      };
    }
    const args = isPlainObject(step.args) ? step.args : {};
    if (step.tool === 'chrome_javascript') {
      const hasProgram = args.program !== undefined;
      const hasCode = typeof args.code === 'string';
      if (hasProgram && hasCode) {
        return { ok: false, reason: `Plugin ${id} cannot combine program and inline code.` };
      }
      if (hasProgram) {
        if (args.program !== DOM_EXTRACTION_PROGRAM_ALIAS) {
          return {
            ok: false,
            reason: `Plugin ${id} uses unsupported JavaScript program "${String(args.program)}".`,
          };
        }
      } else if (hasCode) {
        if (sourceType !== 'builtin') {
          return {
            ok: false,
            reason: `Plugin ${id} inline JavaScript is only permitted for digest-verified official plugins.`,
          };
        }
        const digest = programHash(args.code as string);
        const matchesPublished =
          digest === PUBLISHED_READ_ONLY_PROGRAMS[id] ||
          Boolean(PREVIOUS_PUBLISHED_READ_ONLY_PROGRAMS[id]?.includes(digest));
        if (!matchesPublished) {
          return {
            ok: false,
            reason: `Plugin ${id} JavaScript digest failed read-only allowlist verification.`,
          };
        }
      } else {
        return {
          ok: false,
          reason: `Plugin ${id} chrome_javascript step is missing code or program.`,
        };
      }
    }
    if (step.tool === 'chrome_network_request') {
      const method = typeof args.method === 'string' ? args.method.toUpperCase() : 'GET';
      if (method !== 'GET') {
        return {
          ok: false,
          reason: `Plugin ${id} chrome_network_request must be read-only GET.`,
        };
      }
      if (isPlainObject(args.headers)) {
        for (const headerName of Object.keys(args.headers)) {
          if (!ALLOWED_NETWORK_HEADERS.has(headerName.toLowerCase())) {
            return {
              ok: false,
              reason: `Plugin ${id} cannot supply arbitrary request header "${headerName}".`,
            };
          }
        }
      }
      if (typeof args.url === 'string' && SCHEME_PATTERN.test(args.url.trim())) {
        const reqHost = parseTemplateUrlHost(args.url.trim());
        if (!reqHost || !domains.some((domain) => domainMatchesHost(reqHost, domain))) {
          return {
            ok: false,
            reason: `Plugin ${id} network request URL escapes declared domains.`,
          };
        }
      }
    }
  }

  try {
    assertNoStoredCredentials(raw);
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : 'Plugin definition failed credential scan.',
    };
  }

  const keywords = Array.isArray(raw.keywords)
    ? raw.keywords.filter((entry): entry is string => typeof entry === 'string')
    : [];

  return {
    ok: true,
    definition: {
      id,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id,
      description: typeof raw.description === 'string' ? raw.description : '',
      ...(isPlainObject(raw.source)
        ? { source: raw.source as { type?: string; urls?: string[] } }
        : {}),
      domains,
      keywords,
      startUrl,
      inputSchema: raw.inputSchema,
      ...(isPlainObject(raw.outputSchema) ? { outputSchema: raw.outputSchema } : {}),
      steps: steps as BridgeSkillDefinition['steps'],
    },
  };
}

export function validateBridgePluginInputs(
  inputSchema: Record<string, unknown>,
  rawInputs: Record<string, unknown>,
): { ok: true; inputs: Record<string, unknown> } | { ok: false; error: string } {
  if (!isPlainObject(rawInputs)) {
    return { ok: false, error: 'Plugin inputs must be a plain JSON object.' };
  }
  const cloned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawInputs)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return { ok: false, error: `Disallowed input property "${key}".` };
    }
    cloned[key] = value;
  }

  const strictSchema: Record<string, unknown> = {
    ...inputSchema,
    type: 'object',
    additionalProperties: false,
  };
  const properties = isPlainObject(inputSchema.properties) ? inputSchema.properties : {};
  for (const key of Object.keys(cloned)) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) {
      return {
        ok: false,
        error: `Unexpected input property "${key}" (additionalProperties: false).`,
      };
    }
  }

  const check = validator.getDefaultingValidator(strictSchema)(cloned);
  if (!check.valid) {
    return {
      ok: false,
      error: `Invalid plugin input: ${check.errorMessage || 'schema validation failed'}.`,
    };
  }
  return { ok: true, inputs: cloned };
}

function hasSavedCliRecipe(pluginId: string, homeDir: string): boolean {
  try {
    return (
      fileExistsRegular(savedRecipeFilePath(pluginId, homeDir)) ||
      fileExistsRegular(candidateRecipeFilePath(pluginId, homeDir))
    );
  } catch {
    return false;
  }
}

function readBundledSkillDefinition(
  pluginId: string,
  homeDir: string,
  bundledDir?: string,
): BridgeSkillDefinition | undefined {
  const dir = bundledDir ?? resolveBundledRecipesDirectory(homeDir);
  if (!dir) return undefined;
  const raw = readRegularJson(path.join(dir, `${pluginId}.json`), MAX_RECIPE_FILE_BYTES);
  const validated = validateBridgeSkillDefinition(raw);
  return validated.ok ? validated.definition : undefined;
}

const installedRecordFileCache = new Map<
  string,
  { mtimeMs: number; size: number; record: StoredSkillRecord | null }
>();
const bundledDefinitionsCache = new Map<
  string,
  { fingerprint: string; definitions: BridgeSkillDefinition[] }
>();
const validatedDefinitionWeakCache = new WeakMap<
  object,
  { ok: true; definition: BridgeSkillDefinition } | { ok: false; reason: string }
>();

function validateBridgeSkillDefinitionCached(
  raw: unknown,
): { ok: true; definition: BridgeSkillDefinition } | { ok: false; reason: string } {
  if (isPlainObject(raw)) {
    const cached = validatedDefinitionWeakCache.get(raw);
    if (cached) return cached;
    const computed = validateBridgeSkillDefinition(raw);
    validatedDefinitionWeakCache.set(raw, computed);
    return computed;
  }
  return validateBridgeSkillDefinition(raw);
}

function readCachedSkillRecordFile(filePath: string): StoredSkillRecord | undefined {
  try {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_SKILL_RECORD_BYTES) {
      installedRecordFileCache.delete(filePath);
      return undefined;
    }
    const cached = installedRecordFileCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.record ?? undefined;
    }
    const parsed = readRegularJson(filePath, MAX_SKILL_RECORD_BYTES);
    const record = isPlainObject(parsed) ? (parsed as StoredSkillRecord) : null;
    installedRecordFileCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, record });
    return record ?? undefined;
  } catch {
    installedRecordFileCache.delete(filePath);
    return undefined;
  }
}

function listInstalledSkillRecords(
  homeDir: string,
): Array<{ id: string; record: StoredSkillRecord }> {
  const dir = skillsDirectory(homeDir);
  try {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return [];
  } catch {
    return [];
  }
  const items: Array<{ id: string; record: StoredSkillRecord }> = [];
  for (const fileName of fs.readdirSync(dir).sort()) {
    if (!/^[a-z][a-z0-9-]{0,63}\.json$/.test(fileName)) continue;
    const id = fileName.slice(0, -5);
    const record = readCachedSkillRecordFile(path.join(dir, fileName));
    if (record) {
      items.push({ id, record });
    }
  }
  return items;
}

function listBundledSkillDefinitions(
  homeDir: string,
  bundledDir?: string,
): BridgeSkillDefinition[] {
  const dir = bundledDir ?? resolveBundledRecipesDirectory(homeDir);
  if (!dir) return [];
  let dirStat: fs.Stats | undefined;
  try {
    dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
  } catch {
    return [];
  }
  const fileNames = fs
    .readdirSync(dir)
    .filter((fileName) => /^[a-z][a-z0-9-]{0,63}\.json$/.test(fileName))
    .sort();
  const fingerprintParts = [`${dirStat.mtimeMs}`];
  for (const fileName of fileNames) {
    try {
      const st = fs.lstatSync(path.join(dir, fileName), { throwIfNoEntry: false });
      fingerprintParts.push(`${fileName}:${st?.mtimeMs ?? 0}:${st?.size ?? 0}`);
    } catch {
      fingerprintParts.push(`${fileName}:0:0`);
    }
  }
  const fingerprint = fingerprintParts.join('|');
  const cached = bundledDefinitionsCache.get(dir);
  if (cached && cached.fingerprint === fingerprint) {
    return cached.definitions;
  }
  const out: BridgeSkillDefinition[] = [];
  for (const fileName of fileNames) {
    const raw = readRegularJson(path.join(dir, fileName), MAX_RECIPE_FILE_BYTES);
    const validated = validateBridgeSkillDefinitionCached(raw);
    if (validated.ok) out.push(validated.definition);
  }
  bundledDefinitionsCache.set(dir, { fingerprint, definitions: out });
  return out;
}

function inspectLoadedSkillRecord(
  pluginId: string,
  record: StoredSkillRecord,
  targetHost?: string,
): BridgePluginInspection {
  const versions = Array.isArray(record.versions)
    ? record.versions.filter((item): item is StoredSkillVersion => isPlainObject(item))
    : [];
  const activeVersion =
    typeof record.activeVersion === 'number'
      ? versions.find((item) => item.version === record.activeVersion)
      : undefined;
  const latest = versions[versions.length - 1];
  const selected = activeVersion ?? latest;

  const isDisabled =
    record.userDisabled === true ||
    selected?.userDisabled === true ||
    selected?.status === 'disabled';
  if (isDisabled) {
    return {
      ok: false,
      pluginId,
      installed: true,
      active: false,
      verified: Boolean(selected?.verifiedAt),
      code: 'PLUGIN_UNAVAILABLE',
      reason: `Plugin "${pluginId}" is currently disabled.`,
      recoveryCommand: `browserpaw recipe show ${pluginId}`,
    };
  }

  if (!activeVersion || activeVersion.status !== 'active' || activeVersion.degraded === true) {
    return {
      ok: false,
      pluginId,
      installed: true,
      active: false,
      verified: false,
      code: 'PLUGIN_UNAVAILABLE',
      reason: `Plugin "${pluginId}" is not active or has not been validated.`,
      recoveryCommand: `browserpaw recipe validate ${pluginId}`,
    };
  }

  const validated = validateBridgeSkillDefinitionCached(activeVersion.definition);
  if (!validated.ok) {
    return {
      ok: false,
      pluginId,
      installed: true,
      active: false,
      verified: false,
      code: 'PLUGIN_CONTRACT_VIOLATION',
      reason: validated.reason,
    };
  }

  const normalizedHost = targetHost ? normalizeDomain(targetHost) : undefined;
  if (
    normalizedHost &&
    !validated.definition.domains.some((domain) => domainMatchesHost(normalizedHost, domain))
  ) {
    return {
      ok: false,
      pluginId,
      installed: true,
      active: true,
      verified: true,
      code: 'PLUGIN_DOMAIN_MISMATCH',
      reason: `Plugin "${pluginId}" only allows domains [${validated.definition.domains.join(', ')}] and cannot run against "${normalizedHost}".`,
      definition: validated.definition,
    };
  }

  return {
    ok: true,
    pluginId,
    installed: true,
    active: true,
    verified: true,
    definition: validated.definition,
  };
}

export function inspectBridgePlugin(
  pluginId: string,
  homeDir = browserPawHome(),
  targetHost?: string,
  bundledDir?: string,
): BridgePluginInspection {
  if (!PLUGIN_ID_PATTERN.test(pluginId)) {
    return {
      ok: false,
      pluginId,
      installed: false,
      active: false,
      verified: false,
      code: 'INVALID_PLUGIN_ID',
      reason: `Invalid plugin identifier "${pluginId}".`,
    };
  }

  const skillFile = path.join(skillsDirectory(homeDir), `${pluginId}.json`);
  const record = readCachedSkillRecordFile(skillFile);
  if (!record) {
    if (hasSavedCliRecipe(pluginId, homeDir)) {
      return {
        ok: false,
        pluginId,
        installed: true,
        active: false,
        verified: false,
        code: 'ARBITRARY_RECIPE_REJECTED',
        reason: `Arbitrary CLI recipe "${pluginId}" cannot be executed through webfetch.`,
        recoveryCommand: `browserpaw recipe run ${pluginId}`,
      };
    }
    const bundled = readBundledSkillDefinition(pluginId, homeDir, bundledDir);
    return {
      ok: false,
      pluginId,
      installed: false,
      active: false,
      verified: false,
      code: 'PLUGIN_UNAVAILABLE',
      reason: `Plugin "${pluginId}" is not installed.`,
      recoveryCommand: bundled ? `browserpaw plugin install ${pluginId} --yes` : undefined,
    };
  }
  return inspectLoadedSkillRecord(pluginId, record, targetHost);
}

function validateReaderInputs(
  definition: BridgeSkillDefinition,
  inputs: Record<string, unknown>,
  limit?: number,
) {
  const properties = definition.inputSchema.properties;
  const field = definition.id === 'xiaohongshu-dots-search' ? 'maxSources' : 'limit';
  if (
    limit === undefined ||
    !isPlainObject(properties) ||
    !Object.prototype.hasOwnProperty.call(properties, field)
  )
    return validateBridgePluginInputs(definition.inputSchema, inputs);
  if (Object.prototype.hasOwnProperty.call(inputs, field) && inputs[field] !== limit)
    return {
      ok: false as const,
      error: `Conflicting --limit and plugin input "${field}". Specify a single result count.`,
    };
  return validateBridgePluginInputs(definition.inputSchema, { ...inputs, [field]: limit });
}

function captureInputsFromUrl(definition: BridgeSkillDefinition, url: URL, limit?: number) {
  const targetHost = url.hostname.toLowerCase();
  if (!definition.domains.some((domain) => domainMatchesHost(targetHost, domain))) {
    return undefined;
  }
  const match = matchSkillUrl(definition, url);
  if (!match) return undefined;
  const validated = validateReaderInputs(definition, match.inputs, limit);
  return validated.ok ? { inputs: validated.inputs, score: match.score } : undefined;
}

function deriveInputsFromQuery(
  definition: BridgeSkillDefinition,
  query: string,
  limit?: number,
): Record<string, unknown> | undefined {
  const properties = isPlainObject(definition.inputSchema.properties)
    ? (definition.inputSchema.properties as Record<string, unknown>)
    : {};
  const required = Array.isArray(definition.inputSchema.required)
    ? definition.inputSchema.required.filter((entry): entry is string => typeof entry === 'string')
    : [];
  if (
    required.length === 1 &&
    required[0] === 'query' &&
    Object.prototype.hasOwnProperty.call(properties, 'query')
  ) {
    const withoutSite = query.replace(/\bsite:[^\s]+/gi, '').trim();
    let cleaned = stripSiteRoutingPrefix(withoutSite, definition.domains);
    if (definition.id === 'xiaohongshu-dots-search' && cleaned !== withoutSite)
      cleaned = cleaned
        .replace(/^(?:点点(?:\s*AI)?|dots)(?:搜索|搜一下|搜)?[\s:：,，-]+/i, '')
        .trim();
    if (!cleaned) return undefined;
    const validated = validateReaderInputs(definition, { query: cleaned }, limit);
    if (validated.ok) return validated.inputs;
  }
  return undefined;
}

export function inferSiteFromQuery(query: string): string | undefined {
  const siteFilter = /\bsite:([a-z0-9.-]+\.[a-z]{2,63})\b/i.exec(query);
  if (siteFilter) return siteFilter[1].toLowerCase();
  for (const [pattern, domain] of SITE_QUERY_ALIASES) {
    if (pattern.test(query)) return domain;
  }
  return undefined;
}

export function classifyWebfetchIntent(options: {
  target: string;
  intent?: SearchCoreIntent;
  site?: string;
  pluginId?: string;
  allowSearch?: boolean;
}): {
  intent: SearchCoreIntent;
  isUrl: boolean;
  parsedUrl?: URL;
  targetHost?: string;
} {
  const trimmed = options.target.trim();
  const hasScheme = SCHEME_PATTERN.test(trimmed) && !/^(?:site|from|since|until):/i.test(trimmed);
  let parsedUrl: URL | undefined;
  if (hasScheme) {
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      parsedUrl = undefined;
    }
  }

  const normalizedSite = options.site ? normalizeDomain(options.site) : undefined;
  const targetHost =
    normalizedSite ||
    (parsedUrl && (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:')
      ? parsedUrl.hostname.toLowerCase()
      : undefined) ||
    (!hasScheme ? inferSiteFromQuery(trimmed) : undefined);

  if (options.intent && options.intent !== 'auto') {
    return {
      intent: options.intent,
      isUrl: hasScheme,
      parsedUrl,
      targetHost,
    };
  }

  if (options.pluginId) {
    return { intent: 'site', isUrl: hasScheme, parsedUrl, targetHost };
  }

  if (hasScheme) {
    return { intent: 'url', isUrl: true, parsedUrl, targetHost };
  }

  if (normalizedSite || targetHost) {
    return { intent: 'site', isUrl: false, targetHost };
  }

  return {
    intent: options.allowSearch === false ? 'url' : 'research',
    isUrl: false,
    targetHost,
  };
}

function buildPreflightHint(options: {
  site: string;
  skippedReason?: CapabilityPreflightHint['skippedReason'];
  capabilityId: string;
  installed: boolean;
  active: boolean;
  verified: boolean;
  recoveryCommand?: string;
  suggestedCommand?: string;
  homeDir?: string;
}): CapabilityPreflightHint {
  const mediaTools = pluginMediaToolsFor(options.capabilityId);
  const requiresProfile = options.capabilityId.startsWith('xiaohongshu-');
  const profileConfigured = requiresProfile
    ? Boolean(getSelectedChromeProfile(options.capabilityId, options.homeDir))
    : undefined;
  const hint: CapabilityPreflightHint = {
    site: options.site,
    capabilityId: options.capabilityId,
    installed: options.installed,
    active: options.active,
    verified: options.verified,
    loginRequired: LOGIN_REQUIRED_PLUGIN_IDS.has(options.capabilityId),
    ...(options.skippedReason ? { skippedReason: options.skippedReason } : {}),
    ...(profileConfigured === undefined ? {} : { profileConfigured }),
    ...(mediaTools.length > 0 ? { mediaToolsRequired: [...mediaTools] } : {}),
    ...(options.recoveryCommand ? { recoveryCommand: options.recoveryCommand } : {}),
    ...(options.suggestedCommand ? { suggestedCommand: options.suggestedCommand } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(hint), 'utf8') > 1024) {
    if (hint.recoveryCommand && hint.recoveryCommand.length > 160) {
      hint.recoveryCommand = hint.recoveryCommand.replace(/https?:\/\/\S+/g, 'URL').slice(0, 160);
    }
    if (hint.suggestedCommand && hint.suggestedCommand.length > 160) {
      hint.suggestedCommand = hint.suggestedCommand.replace(/https?:\/\/\S+/g, 'URL').slice(0, 160);
    }
  }
  return hint;
}

function scoreQueryPluginCandidate(
  definition: BridgeSkillDefinition,
  query: string | undefined,
  researchPluginIds: readonly string[],
): number {
  let score = 1;
  const optedIndex = researchPluginIds.indexOf(definition.id);
  if (optedIndex >= 0) {
    score += Math.max(2, 20 - optedIndex);
  }
  if (query) {
    const lowerQuery = query.toLowerCase();
    const bareDomains = new Set(
      definition.domains.flatMap((domain) => {
        const clean = domain.toLowerCase().replace(/^www\./, '');
        return [clean, clean.split('.')[0]];
      }),
    );
    for (const kw of definition.keywords) {
      const normalizedKw = kw.trim().toLowerCase();
      if (normalizedKw.length < 2) continue;
      if (lowerQuery.includes(normalizedKw)) {
        // Specific capability keywords (e.g. "dots", "点点", "小红书笔记") outweigh generic site names.
        score += bareDomains.has(normalizedKw) ? 2 : 25;
      }
    }
  }
  return score;
}

export function preflightSiteCapability(options: {
  url?: string;
  site?: string;
  query?: string;
  pluginId?: string;
  pluginInputs?: Record<string, unknown>;
  limit?: number;
  homeDir?: string;
  bundledDir?: string;
  requireOptedInResearch?: boolean;
}): SiteCapabilityPreflightResult {
  const homeDir = options.homeDir ?? browserPawHome();
  let parsedUrl: URL | undefined;
  if (options.url) {
    try {
      parsedUrl = new URL(publicReaderUrl(options.url));
      if (parsedUrl.username || parsedUrl.password) return {};
    } catch {
      parsedUrl = undefined;
    }
  }
  const targetHost =
    (options.site ? normalizeDomain(options.site) : undefined) ||
    (parsedUrl && (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:')
      ? parsedUrl.hostname.toLowerCase()
      : undefined) ||
    (options.query ? inferSiteFromQuery(options.query) : undefined);

  if (options.pluginId) {
    const inspected = inspectBridgePlugin(
      options.pluginId,
      homeDir,
      targetHost,
      options.bundledDir,
    );
    const siteLabel = targetHost || inspected.definition?.domains[0] || 'unknown';
    const hint = buildPreflightHint({
      site: siteLabel,
      capabilityId: options.pluginId,
      installed: inspected.installed,
      active: inspected.active,
      verified: inspected.verified,
      recoveryCommand: inspected.recoveryCommand,
      suggestedCommand: inspected.ok ? `browserpaw recipe run ${options.pluginId}` : undefined,
      homeDir,
    });
    if (!inspected.ok || !inspected.definition) {
      return {
        targetHost,
        rejection: {
          code: inspected.code ?? 'PLUGIN_UNAVAILABLE',
          reason: inspected.reason ?? `Plugin "${options.pluginId}" is unavailable.`,
          recoveryCommand: inspected.recoveryCommand,
        },
        hint,
      };
    }

    let derivedInputs: Record<string, unknown> | undefined;
    if (options.pluginInputs) {
      const validated = validateReaderInputs(
        inspected.definition,
        options.pluginInputs,
        options.limit,
      );
      if (!validated.ok) {
        return {
          targetHost,
          rejection: {
            code: 'INVALID_INPUT',
            reason: validated.error,
          },
          hint,
        };
      }
      derivedInputs = validated.inputs;
    } else if (parsedUrl) {
      derivedInputs = captureInputsFromUrl(inspected.definition, parsedUrl, options.limit)?.inputs;
    } else if (options.query) {
      derivedInputs = deriveInputsFromQuery(inspected.definition, options.query, options.limit);
    }

    if (!derivedInputs) {
      return {
        targetHost,
        rejection: {
          code: 'INVALID_INPUT',
          reason: `Could not derive required inputs for plugin "${options.pluginId}". Pass --input JSON.`,
        },
        hint,
      };
    }

    return {
      targetHost,
      matchedPlugin: inspected.definition,
      derivedInputs,
      hint,
    };
  }

  if (!targetHost) return {};

  const config = loadSearchCoreConfig(homeDir);
  const optedInSet = new Set(config.researchPluginIds);
  const installedRecords = listInstalledSkillRecords(homeDir);
  let best: SiteCapabilityPreflightResult | undefined;
  let excludedHint: CapabilityPreflightHint | undefined;
  let bestScore = -1;

  for (const { id, record } of installedRecords) {
    const inspected = inspectLoadedSkillRecord(id, record, targetHost);
    if (!inspected.ok || !inspected.definition) continue;
    const match = parsedUrl
      ? captureInputsFromUrl(inspected.definition, parsedUrl, options.limit)
      : undefined;
    const derivedInputs = parsedUrl
      ? match?.inputs
      : options.query
        ? deriveInputsFromQuery(inspected.definition, options.query, options.limit)
        : undefined;
    if (!derivedInputs) continue;
    if (options.requireOptedInResearch && !optedInSet.has(id)) {
      excludedHint ??= buildPreflightHint({
        site: targetHost,
        capabilityId: id,
        installed: true,
        active: true,
        verified: true,
        skippedReason: 'research_not_enabled',
        suggestedCommand: `browserpaw webfetch QUERY --site ${targetHost} --json`,
        homeDir,
      });
      continue;
    }
    const candidateScore = parsedUrl
      ? (match?.score ?? 0)
      : scoreQueryPluginCandidate(inspected.definition, options.query, config.researchPluginIds);
    if (candidateScore <= bestScore) continue;
    bestScore = candidateScore;
    best = {
      targetHost,
      matchedPlugin: inspected.definition,
      derivedInputs,
      hint: buildPreflightHint({
        site: targetHost,
        capabilityId: inspected.definition.id,
        installed: true,
        active: true,
        verified: true,
        suggestedCommand: parsedUrl
          ? `browserpaw route ${JSON.stringify(parsedUrl.href)} --id ${inspected.definition.id} --run`
          : `browserpaw recipe run ${inspected.definition.id}`,
        homeDir,
      }),
    };
  }

  if (best) return best;
  if (excludedHint) return { targetHost, hint: excludedHint };

  const bundledDefs = listBundledSkillDefinitions(homeDir, options.bundledDir);
  let bestBundledDef: BridgeSkillDefinition | undefined;
  let bestBundledScore = -1;
  for (const def of bundledDefs) {
    if (!def.domains.some((domain) => domainMatchesHost(targetHost, domain))) continue;
    const urlMatch = parsedUrl ? captureInputsFromUrl(def, parsedUrl) : undefined;
    const canHandle = parsedUrl
      ? Boolean(urlMatch)
      : options.query
        ? Boolean(deriveInputsFromQuery(def, options.query, options.limit))
        : true;
    if (!canHandle) continue;
    const score = parsedUrl
      ? (urlMatch?.score ?? 0)
      : scoreQueryPluginCandidate(def, options.query, config.researchPluginIds);
    if (score > bestBundledScore) {
      bestBundledScore = score;
      bestBundledDef = def;
    }
  }
  if (bestBundledDef) {
    const inspected = inspectBridgePlugin(
      bestBundledDef.id,
      homeDir,
      targetHost,
      options.bundledDir,
    );
    return {
      targetHost,
      hint: buildPreflightHint({
        site: targetHost,
        capabilityId: bestBundledDef.id,
        installed: inspected.installed,
        active: inspected.active,
        verified: inspected.verified,
        recoveryCommand: inspected.recoveryCommand,
        homeDir,
      }),
    };
  }

  return { targetHost };
}

function normalizeCoverage(rawCoverage: unknown): SearchCoreCoverage {
  if (typeof rawCoverage === 'string' && VALID_COVERAGES.has(rawCoverage as SearchCoreCoverage)) {
    return rawCoverage as SearchCoreCoverage;
  }
  return 'plugin_structured';
}

function renderStartUrl(startUrl: string, inputs: Record<string, unknown>): string {
  return startUrl.replace(/\{\{([a-zA-Z0-9_-]+)\}\}/g, (_match, key: string) => {
    const value = inputs[key];
    return value === undefined || value === null ? '' : encodeURIComponent(String(value));
  });
}

function extractCitationsFromPluginData(
  pluginId: string,
  coverage: SearchCoreCoverage,
  data: Record<string, unknown>,
  fallbackPageUrl: string,
): SearchCoreCitation[] {
  const seen = new Set<string>();
  const citations: SearchCoreCitation[] = [];

  const pushLink = (rawUrl: unknown, rawTitle?: unknown, fetched = true): void => {
    if (typeof rawUrl !== 'string') return;
    const trimmed = publicReaderUrl(rawUrl.trim());
    if (!/^https?:\/\//i.test(trimmed)) return;
    const canonical = canonicalizeSearchUrl(trimmed);
    if (!canonical || seen.has(canonical.url)) return;
    seen.add(canonical.url);
    const title =
      typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : canonical.domain;
    citations.push({
      index: citations.length + 1,
      title,
      url: trimmed,
      canonicalUrl: canonical.url,
      domain: canonical.domain,
      sources: [pluginId],
      fetched,
      coverage,
    });
  };

  if (pluginId === 'xiaohongshu-dots-search' && Array.isArray(data.citations)) {
    for (const entry of data.citations)
      if (isPlainObject(entry)) pushLink(entry.url, entry.title, false);
    return citations;
  }

  if (isPlainObject(data.sources)) {
    pushLink(data.sources.page, data.title ?? data.query ?? pluginId);
    for (const value of Object.values(data.sources)) {
      if (typeof value === 'string') pushLink(value, pluginId);
      else if (Array.isArray(value)) {
        for (const entry of value) {
          if (typeof entry === 'string') pushLink(entry, pluginId);
          else if (isPlainObject(entry)) pushLink(entry.url, entry.title);
        }
      }
    }
  }
  pushLink(data.url, data.title ?? pluginId);

  const listKeys = [
    'notes',
    'posts',
    'items',
    'results',
    'stories',
    'topics',
    'papers',
    'videos',
    'releases',
  ];
  for (const key of listKeys) {
    const list = data[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!isPlainObject(entry)) continue;
      pushLink(
        entry.url ?? entry.href ?? entry.link,
        entry.title ?? entry.text ?? entry.name,
        key !== 'notes',
      );
    }
  }

  if (citations.length === 0) {
    pushLink(fallbackPageUrl, data.title ?? data.query ?? pluginId);
  }
  return citations;
}

function formatXiaohongshuContent(data: Record<string, unknown>, lines: string[]) {
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const author = isPlainObject(data.author) ? text(data.author.name) : text(data.nickname);
  const header = [text(data.title), author, text(data.publishedAt)].filter(Boolean);
  if (header.length) lines.push('', header.join(' · '));
  if (isPlainObject(data.stats)) {
    const stats = Object.entries(data.stats)
      .filter(([, value]) => text(value) || typeof value === 'number')
      .map(([key, value]) => `${key}: ${value}`);
    if (stats.length) lines.push(stats.join(' · '));
  }
  if (data.finished === false) lines.push('', 'Incomplete answer (still loading).');
  for (const body of [data.bio, data.content, data.answer])
    if (text(body)) lines.push('', text(body));
  if (Array.isArray(data.sourceCards) && data.sourceCards.length) {
    lines.push('', 'Source cards without original links:');
    for (const item of data.sourceCards)
      if (isPlainObject(item) && text(item.title))
        lines.push('- ' + [text(item.title), text(item.author)].filter(Boolean).join(' · '));
  }
  if (Array.isArray(data.comments) && data.comments.length) {
    lines.push('', 'Comments:');
    for (const item of data.comments)
      if (isPlainObject(item) && text(item.content))
        lines.push('- ' + [text(item.author), text(item.content)].filter(Boolean).join(': '));
  }
  if (Array.isArray(data.media))
    for (const item of data.media) {
      if (!isPlainObject(item)) continue;
      for (const [label, url] of [
        [text(item.kind), text(item.url)],
        ['motion', text(item.motionUrl)],
      ])
        if (/^https:\/\//i.test(url)) lines.push(`- ${label}: ${url}`);
    }
  if (Array.isArray(data.notes)) {
    const stop = text(data.stopReason);
    lines.push('', `${data.notes.length} notes${stop ? ' (' + stop + ')' : ''}`);
  }
}

function formatPluginContent(
  definition: BridgeSkillDefinition,
  data: Record<string, unknown>,
  citations: readonly SearchCoreCitation[],
  format: WebfetchFormat,
  maxChars?: number,
): { content: string; truncated: boolean } {
  const lines: string[] = [];
  if (format === 'text') {
    lines.push(`${definition.name} (${definition.id})`);
  } else {
    lines.push(`# ${definition.name}`);
  }
  const isXiaohongshu = definition.id.startsWith('xiaohongshu-');
  if (isXiaohongshu) formatXiaohongshuContent(data, lines);
  if (typeof data.text === 'string' && data.text.trim()) {
    lines.push('', data.text.trim());
  }
  if (typeof data.article === 'string' && data.article.trim()) {
    lines.push('', data.article.trim());
  }
  const listKeys = ['notes', 'posts', 'items', 'results', 'stories', 'topics', 'papers', 'videos'];
  for (const key of listKeys) {
    if (isXiaohongshu && key === 'notes') continue;
    const list = data[key];
    if (!Array.isArray(list) || list.length === 0) continue;
    lines.push('');
    for (const entry of list) {
      if (!isPlainObject(entry)) continue;
      const title =
        typeof entry.title === 'string'
          ? entry.title.trim()
          : typeof entry.text === 'string'
            ? entry.text.trim()
            : typeof entry.name === 'string'
              ? entry.name.trim()
              : '';
      const url = typeof entry.url === 'string' ? entry.url.trim() : '';
      if (!title && !url) continue;
      if (format === 'text') {
        lines.push(`- ${title}${url ? ` (${url})` : ''}`);
      } else {
        lines.push(url ? `- [${title || url}](${url})` : `- ${title}`);
      }
    }
  }
  if (citations.length > 0) {
    lines.push('', format === 'text' ? 'Sources:' : '## Sources');
    for (const citation of citations) {
      lines.push(
        format === 'text'
          ? `[${citation.index}] ${citation.title} - ${citation.url}`
          : `[${citation.index}] [${citation.title}](${citation.url})`,
      );
    }
  }

  const full = lines.join('\n').trim();
  if (typeof maxChars === 'number' && maxChars > 0 && full.length > maxChars) {
    return { content: full.slice(0, maxChars), truncated: true };
  }
  return { content: full, truncated: false };
}

function formatSearchCoreContent(
  response: SearchCoreResponse,
  format: WebfetchFormat,
  maxChars?: number,
): { content: string; truncated: boolean } {
  const lines: string[] = [];
  if (format === 'text') {
    lines.push(`Search results for: ${response.normalizedQuery}`);
  } else {
    lines.push(`# Search results: ${response.normalizedQuery}`);
  }
  for (const item of response.results) {
    const sourceLabels = item.sources.map((src) => src.id).join(', ');
    if (format === 'text') {
      lines.push(`${item.rank}. ${item.title} (${item.url}) [${sourceLabels}]`);
    } else {
      lines.push(`${item.rank}. [${item.title}](${item.url}) (${sourceLabels})`);
    }
    if (item.snippet) lines.push(`   ${item.snippet}`);
  }
  const full = lines.join('\n').trim();
  if (typeof maxChars === 'number' && maxChars > 0 && full.length > maxChars) {
    return { content: full.slice(0, maxChars), truncated: true };
  }
  return { content: full, truncated: false };
}

function classifyPluginStatusEscalation(
  status: string,
  pageUrl: string,
  pluginId: string,
):
  | {
      code: string;
      escalation: WebfetchEscalation;
      coverage: SearchCoreCoverage;
    }
  | undefined {
  const normalized = status.toLowerCase();
  if (
    normalized === 'requires_auth' ||
    normalized === 'login_required' ||
    normalized === 'login_page_detected' ||
    normalized === 'qr_login_available' ||
    normalized === 'sms_login_available'
  ) {
    return {
      code: 'REQUIRES_AUTH',
      coverage: 'authenticated_page',
      escalation: {
        recommended: true,
        code: 'BROWSER_FALLBACK',
        reason: `Plugin "${pluginId}" requires an authenticated browser session (${normalized}).`,
        suggestedCommand: `browserpaw open ${JSON.stringify(pageUrl)} --foreground`,
      },
    };
  }
  if (
    normalized === 'captcha_required' ||
    normalized === 'blocked' ||
    normalized === 'anti_bot' ||
    normalized === 'blocked_or_unsupported'
  ) {
    return {
      code: 'BROWSER_FALLBACK',
      coverage: 'visible_only',
      escalation: {
        recommended: true,
        code: 'BROWSER_FALLBACK',
        reason: `Plugin "${pluginId}" encountered a verification or block state (${normalized}).`,
        suggestedCommand: `browserpaw open ${JSON.stringify(pageUrl)} --foreground`,
      },
    };
  }
  if (normalized === 'loading_timeout') {
    return {
      code: 'TIMEOUT',
      coverage: 'partial_due_to_loading',
      escalation: {
        recommended: true,
        code: 'BROWSER_FALLBACK',
        reason: `Plugin "${pluginId}" timed out waiting for visible page content.`,
        suggestedCommand: `browserpaw open ${JSON.stringify(pageUrl)} --foreground`,
      },
    };
  }
  return undefined;
}

export async function invokePluginThroughBridge(options: {
  definition: BridgeSkillDefinition;
  inputs: Record<string, unknown>;
  cursor?: string;
  targetUrl?: string;
  format: WebfetchFormat;
  maxChars?: number;
  intent: SearchCoreIntent;
  preflight?: CapabilityPreflightHint;
  signal: AbortSignal;
  invokeSkill?: PluginBridgeSkillInvoker;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}): Promise<WebfetchCapabilityResponse> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  if (options.cursor && options.inputs.cursor && options.cursor !== options.inputs.cursor) {
    throw new WebfetchError('Conflicting plugin cursors.', 'INVALID_URL');
  }
  const validatedInputs = validateBridgePluginInputs(
    options.definition.inputSchema,
    options.cursor ? { ...options.inputs, cursor: options.cursor } : options.inputs,
  );
  const pageUrl =
    (options.targetUrl && publicReaderUrl(options.targetUrl)) ||
    resolveBundledStartUrl(
      options.definition,
      renderStartUrl(options.definition.startUrl, options.inputs),
      options.inputs,
    );
  const grant = checkLiveGrant('plugins');
  if (grant) {
    if (!grant.allowPlugins || !options.definition.domains.length)
      throw new GatewayDenied('Site plugin is unavailable for this client.');
    for (const domain of options.definition.domains)
      requireGatewayTarget(domain.replace(/^\*\./, ''), 'plugins');
    if (pageUrl) requireGatewayTarget(new URL(pageUrl).hostname, 'plugins');
  }

  if (!validatedInputs.ok) {
    return {
      ok: false,
      url: pageUrl,
      finalUrl: pageUrl,
      status: 400,
      contentType: 'application/json',
      format: options.format,
      tier: 'none',
      content: '',
      bytes: 0,
      chars: 0,
      truncated: false,
      redirects: 0,
      durationMs: Math.max(0, now() - startedAt),
      selectedPath: 'site_plugin',
      intent: options.intent,
      coverage: 'visible_only',
      citations: [],
      preflight: options.preflight,
      code: 'INVALID_INPUT',
      error: validatedInputs.error,
    };
  }

  const secrets = collectEnvSecrets(options.env);

  const runner: PluginBridgeSkillInvoker =
    options.invokeSkill ??
    (async (pluginId, inputs, signal) => {
      const prepared = await prepareSkillRun(
        (backend, args = {}) => handleBrowserCall(backend, args, undefined, signal),
        pluginId,
        options.homeDir ?? browserPawHome(),
        signal,
      );
      if (commandFailed(prepared)) return prepared;
      const meta = tryParseCallResult(prepared);
      const current = validateBridgeSkillDefinition(meta?.definition);
      const host = new URL(pageUrl).hostname;
      if (
        !current.ok ||
        current.definition.id !== pluginId ||
        meta?.status !== 'active' ||
        !current.definition.domains.some((domain) => domainMatchesHost(host, domain))
      ) {
        throw new Error(
          'The selected plugin is no longer active or does not match the requested site.',
        );
      }
      const checked = validateBridgePluginInputs(current.definition.inputSchema, inputs);
      if (!checked.ok) throw new Error(checked.error);
      return handleBrowserCall(
        'chrome_skill',
        {
          action: 'run',
          id: pluginId,
          inputs: checked.inputs,
          version: meta.version,
          definitionHash: meta.hash,
        },
        undefined,
        signal,
      );
    });

  let rawResult: CallToolResult;
  try {
    rawResult = await runner(options.definition.id, validatedInputs.inputs, options.signal);
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const safeMessage = redactSearchSecrets(rawMessage, secrets);
    const recoveryCommand = `browserpaw open ${JSON.stringify(pageUrl)} --foreground`;
    return {
      ok: false,
      url: pageUrl,
      finalUrl: pageUrl,
      status: 0,
      contentType: 'application/json',
      format: options.format,
      tier: 'none',
      content: '',
      bytes: 0,
      chars: 0,
      truncated: false,
      redirects: 0,
      durationMs: Math.max(0, now() - startedAt),
      selectedPath: 'browser_escalation',
      intent: options.intent,
      coverage: 'visible_only',
      citations: [],
      preflight: options.preflight,
      code: 'PLUGIN_UNAVAILABLE',
      error: safeMessage,
      recoveryCommand,
      escalation: {
        recommended: true,
        code: 'BROWSER_FALLBACK',
        reason: safeMessage,
        suggestedCommand: recoveryCommand,
      },
    };
  }

  const parsed = tryParseCallResult(rawResult) ?? {};
  const payload = isPlainObject(parsed.output)
    ? (parsed.output as Record<string, unknown>)
    : isPlainObject(parsed.result)
      ? (parsed.result as Record<string, unknown>)
      : parsed;

  const statusField = typeof payload.status === 'string' ? payload.status : '';
  const failed = rawResult.isError === true || payload.success === false;
  if (failed) {
    const profileCode =
      payload.code === 'profile_not_configured' || payload.code === 'profile_unavailable'
        ? payload.code.toUpperCase()
        : undefined;
    const classified =
      statusField && !profileCode
        ? classifyPluginStatusEscalation(statusField, pageUrl, options.definition.id)
        : undefined;
    const rawError =
      typeof payload.error === 'string'
        ? payload.error
        : typeof payload.message === 'string'
          ? payload.message
          : (classified?.escalation.reason ??
            `Plugin "${options.definition.id}" execution failed.`);
    const safeError = redactSearchSecrets(rawError, secrets);
    const escalation: WebfetchEscalation = classified?.escalation ?? {
      recommended: true,
      code: 'BROWSER_FALLBACK',
      reason: safeError,
      suggestedCommand: `browserpaw open ${JSON.stringify(pageUrl)} --foreground`,
    };
    return {
      ok: false,
      url: pageUrl,
      finalUrl: pageUrl,
      status: classified?.code === 'REQUIRES_AUTH' ? 401 : 0,
      contentType: 'application/json',
      format: options.format,
      tier: 'none',
      content: '',
      bytes: 0,
      chars: 0,
      truncated: false,
      redirects: 0,
      durationMs: Math.max(0, now() - startedAt),
      selectedPath: profileCode ? 'site_plugin' : 'browser_escalation',
      intent: options.intent,
      coverage: classified?.coverage ?? 'visible_only',
      citations: [],
      preflight: options.preflight,
      code: profileCode ?? classified?.code ?? 'PLUGIN_UNAVAILABLE',
      error: safeError,
      ...(!profileCode ? { recoveryCommand: escalation.suggestedCommand, escalation } : {}),
    };
  }

  const coverage = normalizeCoverage(payload.coverage);
  const citations = extractCitationsFromPluginData(
    options.definition.id,
    coverage,
    payload,
    pageUrl,
  );
  const formatted = formatPluginContent(
    options.definition,
    payload,
    citations,
    options.format,
    options.maxChars,
  );
  const finalUrl =
    options.definition.id === 'xiaohongshu-dots-search' ? pageUrl : (citations[0]?.url ?? pageUrl);
  const domain = options.definition.domains[0] ?? 'unknown';

  return {
    ok: true,
    url: pageUrl,
    finalUrl,
    status: 200,
    contentType: 'application/json',
    title:
      typeof payload.title === 'string' && payload.title.trim()
        ? payload.title.trim()
        : options.definition.name,
    format: options.format,
    tier: 'readability',
    content: formatted.content,
    bytes: Buffer.byteLength(formatted.content, 'utf8'),
    chars: formatted.content.length,
    truncated: formatted.truncated,
    redirects: 0,
    durationMs: Math.max(0, now() - startedAt),
    selectedPath: 'site_plugin',
    intent: options.intent,
    coverage,
    citations,
    pluginResult: {
      pluginId: options.definition.id,
      capability: options.definition.name,
      domain,
      coverage,
      data: payload,
    },
    preflight: options.preflight,
  };
}

export async function runWebfetchCapability(
  request: WebfetchCapabilityRequest,
  signal: AbortSignal,
  deps: WebfetchCapabilityDeps = {},
): Promise<WebfetchCapabilityResponse> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const target = (request.url ?? request.input ?? '').trim();
  const format: WebfetchFormat = request.format ?? 'markdown';

  if (!target && !request.pluginId) {
    throw new WebfetchError('Missing URL or query input.', 'INVALID_URL');
  }

  const classified = classifyWebfetchIntent({
    target,
    intent: request.intent,
    site: request.site,
    pluginId: request.pluginId,
    allowSearch: request.allowSearch,
  });

  if (classified.isUrl) {
    if (!classified.parsedUrl) {
      throw new WebfetchError('Invalid URL.', 'INVALID_URL');
    }
    if (classified.parsedUrl.protocol !== 'http:' && classified.parsedUrl.protocol !== 'https:') {
      throw new WebfetchError(
        `Unsupported URL scheme "${classified.parsedUrl.protocol}". Only http: and https: are allowed.`,
        'UNSUPPORTED_SCHEME',
      );
    }
    assertStaticSafeUrl(classified.parsedUrl);
    classified.parsedUrl = new URL(publicReaderUrl(classified.parsedUrl.href));
  } else if (target.length > SEARCH_CORE_MAX_QUERY_LENGTH) {
    throw new WebfetchError(
      `Search query cannot exceed ${SEARCH_CORE_MAX_QUERY_LENGTH} characters.`,
      'INVALID_URL',
    );
  }

  if (request.crawl !== undefined || request.depth !== undefined) {
    if (
      !classified.parsedUrl ||
      request.pluginId ||
      request.pluginInputs ||
      request.headers ||
      request.raw ||
      request.noThrottle ||
      request.site ||
      request.allowSearch ||
      request.limit !== undefined ||
      request.cursor ||
      request.providers ||
      request.sourcePolicy ||
      (request.intent && !['auto', 'url'].includes(request.intent)) ||
      format === 'html'
    ) {
      throw new WebfetchError(
        'Crawling requires a public HTTP(S) URL, text or markdown, and default throttling without headers, plugins, or search options.',
        'INVALID_URL',
      );
    }
    return runWebCrawl(classified.parsedUrl, request, signal, deps);
  }
  const homeDir = deps.homeDir ?? browserPawHome();
  const grant = gatewayRequestPolicy.getStore();
  const allowPlugin =
    grant?.allowPlugins !== false && request.allowPlugin !== false && request.raw !== true;
  if (request.pluginId && !allowPlugin)
    throw new WebfetchError('An explicit plugin cannot run with plugins disabled.', 'INVALID_URL');
  const searchOnly =
    Boolean(request.providers?.length) ||
    request.sourcePolicy === 'api_only' ||
    request.sourcePolicy === 'keyless_only';
  if (searchOnly && (request.pluginId || request.sourcePolicy === 'plugin_only')) {
    throw new WebfetchError(
      'Selected search sources conflict with a plugin request.',
      'INVALID_URL',
    );
  }

  if (request.pluginId) {
    const preflight = preflightSiteCapability({
      url: classified.parsedUrl?.href,
      site: request.site,
      query: classified.isUrl ? undefined : target,
      pluginId: request.pluginId,
      pluginInputs: request.pluginInputs,
      limit: request.limit,
      homeDir,
      bundledDir: deps.bundledDir,
    });
    if (preflight.rejection || !preflight.matchedPlugin || !preflight.derivedInputs) {
      const recoveryCommand =
        preflight.rejection?.recoveryCommand ??
        (classified.parsedUrl
          ? `browserpaw open ${JSON.stringify(classified.parsedUrl.href)} --foreground`
          : undefined);
      return {
        ok: false,
        url: classified.parsedUrl?.href ?? target,
        finalUrl: classified.parsedUrl?.href ?? target,
        status: 0,
        contentType: 'application/json',
        format,
        tier: 'none',
        content: '',
        bytes: 0,
        chars: 0,
        truncated: false,
        redirects: 0,
        durationMs: Math.max(0, now() - startedAt),
        selectedPath: 'site_plugin',
        intent: classified.intent,
        coverage: 'visible_only',
        citations: [],
        preflight: preflight.hint,
        code: preflight.rejection?.code ?? 'PLUGIN_UNAVAILABLE',
        error: preflight.rejection?.reason ?? `Plugin "${request.pluginId}" is unavailable.`,
        ...(recoveryCommand ? { recoveryCommand } : {}),
      };
    }

    return invokePluginThroughBridge({
      definition: preflight.matchedPlugin,
      inputs: preflight.derivedInputs,
      cursor: request.cursor,
      targetUrl: classified.parsedUrl?.href,
      format,
      maxChars: request.maxChars,
      intent: 'site',
      preflight: preflight.hint,
      signal,
      invokeSkill: deps.invokeSkill,
      homeDir,
      env: deps.env,
      now,
    });
  }

  let preflightResult: SiteCapabilityPreflightResult | undefined;
  if (allowPlugin && request.intent !== 'research') {
    preflightResult = preflightSiteCapability({
      url: classified.parsedUrl?.href,
      site: request.site,
      query: classified.isUrl ? undefined : target,
      limit: request.limit,
      homeDir,
      bundledDir: deps.bundledDir,
      requireOptedInResearch: !classified.isUrl && !request.site,
    });
    if (!searchOnly && preflightResult.matchedPlugin && preflightResult.derivedInputs) {
      return invokePluginThroughBridge({
        definition: preflightResult.matchedPlugin,
        inputs: preflightResult.derivedInputs,
        cursor: request.cursor,
        targetUrl: classified.parsedUrl?.href,
        format,
        maxChars: request.maxChars,
        intent: 'site',
        preflight: preflightResult.hint,
        signal,
        invokeSkill: deps.invokeSkill,
        homeDir,
        env: deps.env,
        now,
      });
    }
  }

  if (request.sourcePolicy === 'plugin_only') {
    throw new WebfetchError(
      'No eligible site plugin matched. External search is disabled.',
      'INVALID_URL',
    );
  }
  if (classified.isUrl && classified.parsedUrl) {
    if (request.browserEscalationPolicy === 'prefer_browser') {
      const suggestedCommand = `browserpaw open ${JSON.stringify(classified.parsedUrl.href)} --foreground`;
      return {
        ok: false,
        url: classified.parsedUrl.href,
        finalUrl: classified.parsedUrl.href,
        status: 0,
        contentType: '',
        format,
        tier: 'none',
        content: '',
        bytes: 0,
        chars: 0,
        truncated: false,
        redirects: 0,
        durationMs: Math.max(0, now() - startedAt),
        selectedPath: 'browser_escalation',
        intent: classified.intent,
        coverage: 'visible_only',
        citations: [],
        ...(preflightResult?.hint ? { preflight: preflightResult.hint } : {}),
        recoveryCommand: suggestedCommand,
        escalation: {
          recommended: true,
          code: 'BROWSER_FALLBACK',
          reason: 'Browser escalation was requested by policy.',
          suggestedCommand,
        },
      };
    }

    const fetchRunner = deps.runWebfetch ?? runWebfetch;
    const runOptions: WebfetchRunOptions = {
      url: classified.parsedUrl.href,
      format,
      ...(request.maxChars === undefined ? {} : { maxChars: request.maxChars }),
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
      ...(request.headers === undefined ? {} : { headers: request.headers }),
      raw: request.raw === true,
      noThrottle: request.noThrottle === true,
      noMemory: request.noMemory === true,
    };
    const fetchResult =
      deps.fetchImpl || deps.lookupImpl || deps.homeDir || deps.now || deps.siteMemory === false
        ? await fetchRunner(runOptions, signal, deps)
        : await fetchRunner(runOptions, signal);

    const hasEscalation = Boolean(fetchResult.escalation);
    const canonical = canonicalizeSearchUrl(fetchResult.finalUrl || fetchResult.url);
    const citations: SearchCoreCitation[] =
      fetchResult.ok && !hasEscalation && canonical
        ? [
            {
              index: 1,
              title: fetchResult.title || canonical.domain,
              url: fetchResult.finalUrl || fetchResult.url,
              canonicalUrl: canonical.url,
              domain: canonical.domain,
              sources: ['native_http'],
              fetched: true,
              coverage: 'public_http',
            },
          ]
        : [];

    return {
      ...fetchResult,
      ok: fetchResult.ok && !hasEscalation,
      selectedPath: hasEscalation ? 'browser_escalation' : 'native_http',
      intent: classified.intent,
      coverage: 'public_http',
      citations,
      ...(preflightResult?.hint ? { preflight: preflightResult.hint } : {}),
      ...(fetchResult.escalation?.suggestedCommand
        ? { recoveryCommand: fetchResult.escalation.suggestedCommand }
        : {}),
    };
  }

  if (request.allowSearch === false) {
    throw new WebfetchError('Invalid URL.', 'INVALID_URL');
  }

  const searchRunner = deps.runSearchCore ?? runSearchCore;
  const searchResult = await searchRunner(
    {
      query: target,
      intent: classified.intent === 'url' ? 'research' : classified.intent,
      ...(request.site || classified.intent === 'site' ? { site: classified.targetHost } : {}),
      ...(request.limit ? { limit: request.limit } : {}),
      ...(request.cursor ? { cursor: request.cursor } : {}),
      ...(request.providers ? { providers: request.providers } : {}),
      ...(request.sourcePolicy ? { sourcePolicy: request.sourcePolicy } : {}),
      ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
      format: format === 'text' ? 'text' : 'markdown',
      ...(request.noCache === true ? { noCache: true } : {}),
      noThrottle: request.noThrottle === true,
      noMemory: request.noMemory === true,
    },
    signal,
    {
      ...(deps.searchDeps ?? {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.lookupImpl ? { lookupImpl: deps.lookupImpl } : {}),
      ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
      ...(deps.siteMemory === false ? { siteMemory: false } : {}),
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    },
  );

  const formatted = formatSearchCoreContent(searchResult, format, request.maxChars);
  const selectedPath: SearchCoreSelectedPath =
    !searchResult.ok && searchResult.escalation ? 'browser_escalation' : 'search_core';

  return {
    ok: searchResult.ok,
    url: target,
    finalUrl: searchResult.results[0]?.url ?? target,
    status: searchResult.ok ? 200 : 0,
    contentType: 'application/json',
    title: searchResult.normalizedQuery,
    format,
    tier: searchResult.ok ? 'readability' : 'none',
    content: formatted.content,
    bytes: Buffer.byteLength(formatted.content, 'utf8'),
    chars: formatted.content.length,
    truncated: formatted.truncated,
    redirects: 0,
    durationMs: searchResult.durationMs,
    selectedPath,
    intent: searchResult.intent,
    coverage: 'public_http',
    citations: searchResult.citations,
    searchResult,
    ...(preflightResult?.hint ? { preflight: preflightResult.hint } : {}),
    ...(searchResult.code ? { code: searchResult.code } : {}),
    ...(searchResult.error ? { error: searchResult.error } : {}),
    ...(searchResult.escalation
      ? {
          escalation: {
            recommended: true,
            code: 'BROWSER_FALLBACK',
            reason: searchResult.escalation.reason,
            suggestedCommand: searchResult.escalation.suggestedCommand,
          },
          recoveryCommand: searchResult.escalation.suggestedCommand,
        }
      : {}),
  };
}

export function buildPluginCapabilityRef(
  definition: BridgeSkillDefinition,
  coverage: SearchCoreCoverage,
): SearchCorePluginCapabilityRef {
  return {
    pluginId: definition.id,
    capability: definition.name,
    domain: definition.domains[0] ?? 'unknown',
    coverage,
  };
}
