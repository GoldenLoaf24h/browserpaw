import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COMMANDS,
  commandContext,
  normalizeLearningHost,
  parseCommand,
  pluginMediaToolsFor,
  searchCommands,
  type CapabilityPreflightHint,
  type CommandSpec,
} from 'chrome-mcp-shared';
import { BUNDLED_RECIPE_ROUTES } from './bundled-recipe-routes';
import { assertBatchStep, CommandError } from './command-utils';
import {
  DOM_EXTRACTION_PROGRAM_ALIAS,
  PREVIOUS_PUBLISHED_READ_ONLY_PROGRAMS,
  PUBLISHED_READ_ONLY_PROGRAMS,
  programHash,
} from './skill-read-program';
import { syncInstalledSkillRouting } from './skill-install';
import {
  discoverOfficialForUrl,
  isOfficialCatalogId,
  isOfficialDiscoveryAllowed,
  loadTrustedOfficialCatalogEntries,
  officialRouteInputSpecs,
} from './official-discovery';
import {
  capabilityChoiceKey,
  readCapabilityChoicesResult,
  readNativePreferencesResult,
} from './preferences';
import { assertNoPersistedSecrets } from './secret-scan';
import { acquireLock, assertNoLinks, atomicWrite, ensureDirectory, readJson } from './cli-files';
import { buildCapabilitySummaryFromState } from './result-presentation';
import { resolveActiveHostSlot } from './host-updater';
import { parseAgentCuration, type AgentCuration } from './learning-curation';

export type RecipeInputType = 'string' | 'integer' | 'number' | 'boolean' | 'object' | 'array';

export interface RecipeInputSpec {
  type?: RecipeInputType;
  required?: boolean;
  default?: unknown;
  description?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  enum?: unknown[];
}

export type RecipeCuration = AgentCuration;

export interface SavedRecipe {
  id: string;
  status?: 'active' | 'candidate';
  origin?: 'learned' | 'custom';
  curation?: RecipeCuration;
  name?: string;
  description?: string;
  domains?: string[];
  keywords?: string[];
  inputs?: Record<string, RecipeInputSpec>;
  notes?: string;
  sourceUrls?: string[];
  steps: string[][];
  verifiedAt?: string;
  updatedAt?: string;
}

export interface WorkflowRoute {
  host: string;
  pathname: string;
  queryKeys: string[];
  queryValues?: Record<string, string>;
  queryTemplates?: Record<string, string>;
  excludedFirstSegments?: readonly string[];
}

export interface LearnedWorkflowSummary {
  id: string;
  kind: 'skill' | 'recipe';
  status: 'active' | 'bundled' | 'candidate';
  name: string;
  description: string;
  domains: string[];
  keywords: string[];
  routes: WorkflowRoute[];
  inputs: Record<string, RecipeInputSpec>;
  notes?: string;
  command: string;
  sourcePath: string;
}

export interface MatchedWorkflow extends LearnedWorkflowSummary {
  score: number;
  urlMatch?: { specificity: 'host' | 'path' | 'query'; matchedQueryKeys: string[] };
  confidence?: number;
}

export interface RoutingSyncResult {
  indexPath: string;
  workflowCount: number;
  syncedSkillPaths: string[];
}

const RECIPE_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const PLACEHOLDER_PATTERN = /\{\{([a-zA-Z0-9_-]+)\}\}/g;
const PLACEHOLDER_TOKEN = '__bp_placeholder__';
const STANDALONE_PLACEHOLDER_PATTERN = /^\{\{[a-zA-Z0-9_-]+\}\}$/;
const ANY_PLACEHOLDER_PATTERN = /\{\{[a-zA-Z0-9_-]+\}\}/;
const MAX_INPUT_PATTERN_LENGTH = 256;
const INPUT_TYPES = new Set<RecipeInputType>([
  'string',
  'integer',
  'number',
  'boolean',
  'object',
  'array',
]);
const READ_ONLY_SKILL_TOOLS = new Set([
  'chrome_javascript',
  'chrome_network_request',
  'chrome_read_dom',
  'chrome_get_markdown',
  'chrome_grep',
  'chrome_screenshot',
]);

function isTrustedBundledReadOnlySkill(raw: unknown, active = false, explicit = false): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const def = raw as {
    id?: unknown;
    source?: { type?: unknown };
    steps?: Array<{ tool?: unknown; args?: Record<string, unknown> }>;
  };
  const personal = explicit && active && def.source?.type === 'agent';
  if (typeof def.id !== 'string' || (!personal && def.source?.type !== 'builtin')) return false;
  if (!Array.isArray(def.steps) || def.steps.length < 1 || def.steps.length > 20) return false;
  for (const step of def.steps) {
    if (!step || typeof step !== 'object' || typeof step.tool !== 'string') return false;
    if (!READ_ONLY_SKILL_TOOLS.has(step.tool)) return false;
    if (step.tool === 'chrome_javascript') {
      const args = step.args;
      if (!args || typeof args !== 'object') return false;
      const hasProgram = args.program !== undefined;
      const hasCode = typeof args.code === 'string';
      if (hasProgram && hasCode) return false;
      if (hasProgram) {
        if (args.program !== DOM_EXTRACTION_PROGRAM_ALIAS) return false;
        continue;
      }
      if (!hasCode || personal) return false;
      const digest = programHash(args.code as string);
      if (
        digest !== PUBLISHED_READ_ONLY_PROGRAMS[def.id] &&
        !(active && PREVIOUS_PUBLISHED_READ_ONLY_PROGRAMS[def.id]?.includes(digest))
      )
        return false;
    }
  }
  return true;
}
const TARGET_ARGUMENTS = new Map<string, readonly number[]>([
  ['text', [0]],
  ['screenshot', [0]],
  ['wait', [0]],
  ['click', [0]],
  ['hover', [0]],
  ['fill', [0]],
  ['select', [0]],
  ['press', [1]],
  ['scroll', [0]],
  ['drag', [0, 1]],
  ['upload', [0]],
  ['download', [0]],
]);

const QUERY_ALIASES: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/推特|推文/i, ['twitter', 'x']],
  [
    /(?:\bx\b|twitter|推特)\s*(?:帖子|推文|post\b|tweet\b)/i,
    ['tweet detail', '推特帖子', '推文详情', 'x-post-detail'],
  ],
  [/小红书/i, ['xiaohongshu']],
  [/知乎/i, ['zhihu']],
  [/豆瓣/i, ['douban']],
  [/搜索|查找|搜一下|搜一搜|检索|热搜/i, ['search', 'find', 'query']],
  [/帖子|动态|话题|讨论串?|串/i, ['post', 'posts', 'thread', 'discussion', 'topic']],
  [/版本|发布|发行版|更新日志/i, ['releases', 'release', 'version']],
  [/文档|手册|参考/i, ['docs', 'documentation', 'reference']],
  [/对比|比较/i, ['compare', 'comparison']],
  [/依赖|软件包/i, ['package', 'dependencies']],
  [/下载/i, ['download']],
  [/仓库|代码库|开源/i, ['repo', 'repository', 'repositories']],
  [/项目说明|简介/i, ['readme', 'overview']],
  [/议题|工单|\b(?:pr|prs|pull\s*requests?)\b/i, ['issue', 'issues', 'pr', 'comments']],
  [/v站/i, ['v2ex']],
  [/b站|哔哩哔哩/i, ['bilibili']],
  [/bv号/i, ['bvid']],
  [/油管|\bytb\b/i, ['youtube']],
  [/字幕|台词|文稿/i, ['subtitles', 'captions', 'transcript', 'subtitle']],
  [/视频/i, ['video', 'videos']],
  [/详情/i, ['detail', 'details']],
  [/热门|热榜|热帖|趋势|流行/i, ['popular', 'hot', 'trending']],
  [/红迪/i, ['reddit']],
  [/板块/i, ['subreddit']],
  [/评论|回复/i, ['comments', 'replies']],
  [/主页|资料|用户/i, ['profile', 'user', 'tweets']],
  [/节点/i, ['node', 'topics']],
];

export function browserPawHome(override?: string): string {
  return path.resolve(
    override || process.env.BROWSERPAW_HOME || path.join(os.homedir(), '.browserpaw'),
  );
}

export function recipesDirectory(homeDir = browserPawHome()): string {
  return path.join(homeDir, 'recipes');
}

export function skillsDirectory(homeDir = browserPawHome()): string {
  return path.join(homeDir, 'skills');
}

function recipeFilePath(id: unknown, homeDir: string, suffix: string): string {
  if (typeof id !== 'string' || !RECIPE_ID_PATTERN.test(id)) {
    throw new Error(
      'Recipe ID must begin with a lowercase letter and contain only letters, digits, or hyphens.',
    );
  }
  return path.join(recipesDirectory(homeDir), `${id}${suffix}`);
}

export function savedRecipeFilePath(id: unknown, homeDir = browserPawHome()): string {
  return recipeFilePath(id, homeDir, '.json');
}

export function candidateRecipeFilePath(id: unknown, homeDir = browserPawHome()): string {
  return recipeFilePath(id, homeDir, '.candidate.json');
}

export function resolveWorkflowKind(
  id: string,
  homeDir: string,
  requested?: unknown,
): LearnedWorkflowSummary['kind'] | undefined {
  const activePath = savedRecipeFilePath(id, homeDir);
  if (requested === 'recipe' || requested === 'skill') return requested;
  if (requested !== undefined) {
    throw new CommandError('Choose kind skill or recipe.', 'invalid_params');
  }
  const skill = fs.lstatSync(path.join(skillsDirectory(homeDir), `${id}.json`), {
    throwIfNoEntry: false,
  });
  const recipe = [
    activePath,
    candidateRecipeFilePath(id, homeDir),
    previousRecipeFilePath(id, homeDir),
  ].some((file) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined);
  if (skill && recipe) {
    throw new CommandError(
      `Both a site reader and a workflow use ${id}. Specify --kind skill or --kind recipe.`,
      'ambiguous_capability',
    );
  }
  return skill ? 'skill' : recipe ? 'recipe' : undefined;
}

export const RECIPE_MAX_BYTES = 256 * 1024;

export function withRecipeLock<T>(id: string, homeDir: string, run: () => T): T {
  const activePath = savedRecipeFilePath(id, homeDir);
  ensureDirectory(recipesDirectory(homeDir));
  const release = acquireLock(`${activePath}.lock`, { verifyProcessIdentity: true });
  try {
    return run();
  } finally {
    release();
  }
}

function previousRecipeFilePath(id: string, homeDir: string): string {
  return savedRecipeFilePath(id, homeDir).replace(/\.json$/, '.previous.json');
}

export function readRecipeDefinition(file: string): unknown {
  assertNoLinks(file);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > RECIPE_MAX_BYTES) {
    throw new Error('Recipe definition must be a regular file no larger than 256 KiB.');
  }
  return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
}

export function isAgentCuratedRecipe(
  input: unknown,
): input is SavedRecipe & { origin: 'learned'; curation: RecipeCuration } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const raw = input as Record<string, unknown>;
  if (raw.origin !== 'learned') return false;
  if (!raw.curation || typeof raw.curation !== 'object' || Array.isArray(raw.curation)) {
    return false;
  }
  const curation = raw.curation as Record<string, unknown>;
  return (
    curation.by === 'agent' &&
    typeof curation.summary === 'string' &&
    curation.summary.trim().length > 0 &&
    curation.summary.trim().length <= 500
  );
}

export function recipeActivationAllowed(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const raw = input as Record<string, unknown>;
  if (raw.origin !== 'learned') return true;
  return (
    isAgentCuratedRecipe(input) &&
    typeof input.verifiedAt === 'string' &&
    Number.isFinite(Date.parse(input.verifiedAt))
  );
}

export function saveRecipeCandidate(
  input: unknown,
  homeDir = browserPawHome(),
  { createOnly = false } = {},
) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Expected a recipe object with id and steps.');
  }
  const recipe = validateSavedRecipe({ ...input, status: 'candidate', verifiedAt: undefined });
  if (recipe.origin === 'learned' && !isAgentCuratedRecipe(recipe)) {
    throw new CommandError(
      'Learned capabilities must be analyzed and curated by an Agent before saving. Include curation: { by: "agent", summary }.',
      'agent_curation_required',
    );
  }
  const file = candidateRecipeFilePath(recipe.id, homeDir);
  const serialized = serializeSavedRecipe(recipe);
  return withRecipeLock(recipe.id, homeDir, () => {
    if (
      createOnly &&
      [
        file,
        savedRecipeFilePath(recipe.id, homeDir),
        previousRecipeFilePath(recipe.id, homeDir),
      ].some((target) => fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined)
    ) {
      throw new CommandError(`Recipe ID ${recipe.id} already exists.`, 'recipe_id_conflict');
    }
    const skillCollision =
      fs.existsSync(path.join(skillsDirectory(homeDir), `${recipe.id}.json`)) ||
      loadLearnedWorkflows(homeDir, { includeCandidates: true }).some(
        (workflow) => workflow.id === recipe.id && workflow.kind === 'skill',
      );
    if (skillCollision) {
      throw new CommandError(
        `Recipe ID ${recipe.id} is already used by a built-in or active Skill. Choose a distinct ID such as ${recipe.id}-recipe and save again.`,
        'recipe_id_conflict',
      );
    }
    atomicWrite(file, serialized);
    return { recipe, file };
  });
}

function sameRecipe(left: SavedRecipe | undefined, right: SavedRecipe): boolean {
  const comparable = (recipe: SavedRecipe | undefined) =>
    JSON.stringify({ ...recipe, updatedAt: undefined, status: undefined, verifiedAt: undefined });
  return comparable(left) === comparable(right);
}

export function activateRecipeCandidate(definition: SavedRecipe, homeDir: string): boolean {
  if (!recipeActivationAllowed(definition)) return false;
  return withRecipeLock(definition.id, homeDir, () => {
    const candidateFile = candidateRecipeFilePath(definition.id, homeDir);
    const candidate = readJsonSafe(candidateFile, RECIPE_MAX_BYTES);
    if (!candidate || !sameRecipe(validateSavedRecipe(candidate), definition)) return false;

    const activeFile = savedRecipeFilePath(definition.id, homeDir);
    const replacement = serializeSavedRecipe({ ...definition, status: 'active' });
    assertNoLinks(candidateFile);
    assertNoLinks(activeFile);
    if (fs.existsSync(activeFile)) {
      const previous = validateSavedRecipe(readRecipeDefinition(activeFile));
      if (previous.id !== definition.id || previous.status === 'candidate') {
        throw new Error('Active recipe file does not contain the expected active revision.');
      }
      if (!sameRecipe(previous, definition)) {
        atomicWrite(previousRecipeFilePath(definition.id, homeDir), serializeSavedRecipe(previous));
      }
    }
    atomicWrite(activeFile, replacement);
    fs.rmSync(candidateFile, { force: true });
    return true;
  });
}

export function rollbackSavedRecipe(id: string, homeDir = browserPawHome()) {
  return withRecipeLock(id, homeDir, () => {
    const activeFile = savedRecipeFilePath(id, homeDir);
    const previousFile = previousRecipeFilePath(id, homeDir);
    if (!fs.existsSync(activeFile) || !fs.existsSync(previousFile)) {
      throw new CommandError(
        `Recipe ${id} has no previous active revision.`,
        'recipe_revision_not_found',
      );
    }
    const previous = validateSavedRecipe(readRecipeDefinition(previousFile));
    if (
      previous.id !== id ||
      previous.status === 'candidate' ||
      !recipeActivationAllowed(previous)
    ) {
      throw new Error('Previous recipe file does not contain the expected active revision.');
    }
    atomicWrite(activeFile, serializeSavedRecipe({ ...previous, status: 'active' }));
    return activeFile;
  });
}

export function removeSavedRecipe(id: string, homeDir: string, candidateOnly = false): void {
  withRecipeLock(id, homeDir, () => {
    const files = [candidateRecipeFilePath(id, homeDir)];
    if (!candidateOnly)
      files.push(savedRecipeFilePath(id, homeDir), previousRecipeFilePath(id, homeDir));
    for (const file of files) assertNoLinks(file);
    for (const file of files) fs.rmSync(file, { force: true });
  });
}

export function serializeSavedRecipe(recipe: SavedRecipe): string {
  const serialized = `${JSON.stringify(recipe, null, 2)}\n`;
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > RECIPE_MAX_BYTES) {
    throw new Error(
      `Recipe ${recipe.id} serializes to ${bytes} bytes, above the ${RECIPE_MAX_BYTES}-byte readable limit (256 KiB). Reduce steps, notes, or inline data before saving.`,
    );
  }
  return serialized;
}

export function domainMatchesHost(hostname: string, domain: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const normalized = domain.toLowerCase().replace(/\.$/, '');
  if (!host || !normalized) return false;
  return host === normalized || host.endsWith(`.${normalized}`);
}

export function assertNoStoredCredentials(value: unknown): void {
  assertNoPersistedSecrets(value, 'recipe');
}

export function isVerifiedSkillPayload(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const candidate = input as Record<string, unknown>;
  return (
    typeof candidate.startUrl === 'string' &&
    typeof candidate.inputSchema === 'object' &&
    typeof candidate.outputSchema === 'object' &&
    Array.isArray(candidate.tests)
  );
}

function extractPlaceholders(steps: string[][]): string[] {
  const keys = new Set<string>();
  for (const step of steps) {
    for (const part of step) {
      for (const match of part.matchAll(PLACEHOLDER_PATTERN)) {
        keys.add(match[1]);
      }
    }
  }
  return [...keys];
}

type TemplatePartRole = 'command' | 'operand' | 'option' | 'option-value' | 'option-inline';

function templatePartRoles(
  parsed: ReturnType<typeof parseCommand>,
  args: string[],
): TemplatePartRole[] {
  const roles: TemplatePartRole[] = args.map(() => 'command');
  const spec = Object.prototype.hasOwnProperty.call(COMMANDS, parsed.name)
    ? (COMMANDS[parsed.name] as CommandSpec)
    : undefined;
  const valueOptions = new Set<string>();
  for (const option of spec?.options ?? []) {
    if (option.takesValue) valueOptions.add(option.name);
  }
  const context = spec ? commandContext(parsed.name) : {};
  if (context.task) valueOptions.add('task');
  if (context.tab) valueOptions.add('tab');
  if (context.frame) valueOptions.add('frame');

  let index = parsed.name.split(' ').length;
  let afterTerminator = false;
  while (index < args.length) {
    const token = args[index];
    if (token === '--') {
      afterTerminator = true;
      roles[index] = 'operand';
      index++;
      continue;
    }
    if (!afterTerminator && token.startsWith('--')) {
      const separator = token.indexOf('=');
      const key = token.slice(2, separator === -1 ? undefined : separator);
      if (separator !== -1) {
        roles[index] = 'option-inline';
      } else if (valueOptions.has(key) && index + 1 < args.length) {
        roles[index] = 'option';
        roles[index + 1] = 'option-value';
        index += 2;
        continue;
      } else {
        roles[index] = 'option';
      }
      index++;
      continue;
    }
    roles[index] = 'operand';
    index++;
  }
  return roles;
}

function splitTopLevelAlternatives(source: string): string[] {
  const alternatives: string[] = [];
  let start = 0;
  let depth = 0;
  let inClass = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === '\\') {
      index++;
      continue;
    }
    if (inClass) {
      if (char === ']') inClass = false;
      continue;
    }
    if (char === '[') {
      inClass = true;
      continue;
    }
    if (char === '(') {
      depth++;
      continue;
    }
    if (char === ')') {
      if (depth > 0) depth--;
      continue;
    }
    if (char === '|' && depth === 0) {
      alternatives.push(source.slice(start, index));
      start = index + 1;
    }
  }
  alternatives.push(source.slice(start));
  return alternatives;
}

function findGroupEnd(source: string, start: number): number {
  let depth = 0;
  let inClass = false;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (char === '\\') {
      index++;
      continue;
    }
    if (inClass) {
      if (char === ']') inClass = false;
      continue;
    }
    if (char === '[') {
      inClass = true;
      continue;
    }
    if (char === '(') {
      depth++;
      continue;
    }
    if (char === ')' && --depth === 0) return index;
  }
  return -1;
}

function readQuantifier(source: string, index: number): { text: string; end: number } | undefined {
  const char = source[index];
  if (char === '*' || char === '+' || char === '?') {
    return { text: char, end: index + 1 };
  }
  if (char !== '{') return undefined;
  const match = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(index));
  if (!match) return undefined;
  return { text: match[0], end: index + match[0].length };
}

function quantifierRepeats(text: string): boolean {
  if (text === '*' || text === '+') return true;
  if (text === '?') return false;
  const match = /^\{(\d+)(?:,(\d*))?\}$/.exec(text);
  if (!match) return false;
  if (match[2] === undefined) return Number(match[1]) > 1;
  if (match[2] === '') return Number(match[1]) >= 1;
  return Number(match[2]) > 1;
}

function hasBackreference(source: string): boolean {
  for (let index = 0; index < source.length; index++) {
    if (source[index] === '\\') {
      const next = source[index + 1];
      if (next && (/[1-9]/.test(next) || next === 'k')) return true;
      index++;
    }
  }
  return false;
}

type CharRange = [number, number];
interface CharSet {
  negated: boolean;
  ranges: CharRange[];
}

const DIGIT_RANGES: CharRange[] = [[48, 57]];
const WORD_RANGES: CharRange[] = [
  [48, 57],
  [65, 90],
  [95, 95],
  [97, 122],
];
const SPACE_RANGES: CharRange[] = [
  [9, 13],
  [32, 32],
  [160, 160],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
];

function rangesIntersect(left: CharRange[], right: CharRange[]): boolean {
  return left.some(([leftStart, leftEnd]) =>
    right.some(([rightStart, rightEnd]) => leftStart <= rightEnd && rightStart <= leftEnd),
  );
}

function rangesContained(inner: CharRange[], outer: CharRange[]): boolean {
  return inner.every(([start, end]) =>
    outer.some(([outerStart, outerEnd]) => outerStart <= start && end <= outerEnd),
  );
}

function rangesCoverAll(ranges: CharRange[]): boolean {
  const sorted = [...ranges].sort((left, right) => left[0] - right[0]);
  let cursor = 0;
  for (const [start, end] of sorted) {
    if (start > cursor) return false;
    cursor = Math.max(cursor, end + 1);
  }
  return cursor > 0x10ffff;
}

function setsOverlap(left: CharSet, right: CharSet): boolean {
  if (!left.negated && !right.negated) return rangesIntersect(left.ranges, right.ranges);
  if (left.negated && right.negated) return !rangesCoverAll([...left.ranges, ...right.ranges]);
  if (left.negated) return !rangesContained(right.ranges, left.ranges);
  return !rangesContained(left.ranges, right.ranges);
}

function escapeCharRanges(escape: string): CharSet | undefined {
  if (escape === '\\d') return { negated: false, ranges: DIGIT_RANGES };
  if (escape === '\\D') return { negated: true, ranges: DIGIT_RANGES };
  if (escape === '\\w') return { negated: false, ranges: WORD_RANGES };
  if (escape === '\\W') return { negated: true, ranges: WORD_RANGES };
  if (escape === '\\s') return { negated: false, ranges: SPACE_RANGES };
  if (escape === '\\S') return { negated: true, ranges: SPACE_RANGES };
  if (escape === 'any') return { negated: true, ranges: [] };
  return undefined;
}

function parseClassSet(signature: string): CharSet | undefined {
  if (!signature.startsWith('class:[') || !signature.endsWith(']')) return undefined;
  const body = signature.slice('class:['.length, -1);
  const negated = body.startsWith('^');
  const ranges: CharRange[] = [];
  let index = negated ? 1 : 0;
  while (index < body.length) {
    let start = body.charCodeAt(index);
    let next = index + 1;
    if (body[index] === '\\') {
      const escaped = body[index + 1];
      if (!escaped) return undefined;
      const set = escapeCharRanges(`\\${escaped}`);
      if (set) {
        if (set.negated || set.ranges.length === 0) return undefined;
        ranges.push(...set.ranges);
        index += 2;
        continue;
      }
      start =
        escaped === 't'
          ? 9
          : escaped === 'n'
            ? 10
            : escaped === 'v'
              ? 11
              : escaped === 'f'
                ? 12
                : escaped === 'r'
                  ? 13
                  : escaped.charCodeAt(0);
      next = index + 2;
    }
    let end = start;
    if (body[next] === '-' && next + 1 < body.length) {
      let rangeEnd = body.charCodeAt(next + 1);
      let rangeNext = next + 2;
      if (body[next + 1] === '\\') {
        const escaped = body[next + 2];
        if (!escaped) return undefined;
        const set = escapeCharRanges(`\\${escaped}`);
        if (set) {
          if (set.negated || set.ranges.length !== 1) return undefined;
          rangeEnd = set.ranges[0][1];
          rangeNext = next + 3;
        } else {
          rangeEnd = escaped.charCodeAt(0);
          rangeNext = next + 3;
        }
      }
      end = rangeEnd;
      next = rangeNext;
    }
    ranges.push([Math.min(start, end), Math.max(start, end)]);
    index = next;
  }
  return { negated, ranges };
}

function signatureSet(signature: string): CharSet | undefined {
  if (signature.startsWith('class:')) return parseClassSet(signature);
  if (signature.startsWith('lit:') && signature.length >= 5) {
    const code = signature.charCodeAt(4);
    return { negated: false, ranges: [[code, code]] };
  }
  return escapeCharRanges(signature);
}

function firstAtom(source: string): {
  signature: string;
  quantified: boolean;
  canBeEmpty: boolean;
} {
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '^' || char === '$') {
      index++;
      continue;
    }
    if (char === '\\') {
      const next = source[index + 1];
      if (!next) return { signature: 'escape', quantified: false, canBeEmpty: true };
      if (next === 'b' || next === 'B') {
        index += 2;
        continue;
      }
      const signature =
        next === 'w' || next === 'W' || next === 'd' || next === 'D' || next === 's' || next === 'S'
          ? `\\${next}`
          : next === '1' || (next >= '1' && next <= '9') || next === 'k'
            ? 'backreference'
            : `lit:${next}`;
      const quantifier = readQuantifier(source, index + 2);
      return {
        signature,
        quantified: Boolean(quantifier && quantifierRepeats(quantifier.text)),
        canBeEmpty: Boolean(
          quantifier &&
          (quantifier.text === '*' ||
            quantifier.text === '?' ||
            /^\{0(?:,|$)/.test(quantifier.text)),
        ),
      };
    }
    if (char === '[') {
      let end = index + 1;
      while (end < source.length) {
        if (source[end] === '\\') {
          end += 2;
          continue;
        }
        if (source[end] === ']') break;
        end++;
      }
      const quantifier = readQuantifier(source, end + 1);
      return {
        signature: `class:${source.slice(index, Math.min(end + 1, source.length))}`,
        quantified: Boolean(quantifier && quantifierRepeats(quantifier.text)),
        canBeEmpty: Boolean(
          quantifier &&
          (quantifier.text === '*' ||
            quantifier.text === '?' ||
            /^\{0(?:,|$)/.test(quantifier.text)),
        ),
      };
    }
    if (char === '(') {
      const end = findGroupEnd(source, index);
      if (end === -1) return { signature: 'group', quantified: false, canBeEmpty: true };
      let contentStart = index + 1;
      if (source.startsWith('?:', contentStart)) contentStart += 2;
      else if (source.startsWith('?=', contentStart) || source.startsWith('?!', contentStart))
        contentStart += 2;
      else if (source.startsWith('?<=', contentStart) || source.startsWith('?<!', contentStart))
        contentStart += 3;
      else if (source[contentStart] === '?') {
        const named = /^\?<[^>]+>/.exec(source.slice(contentStart));
        if (named) contentStart += named[0].length;
      }
      const inner = source.slice(contentStart, end);
      const innerAlternatives = splitTopLevelAlternatives(inner);
      const innerFirst = innerAlternatives.map(firstAtom);
      const quantifier = readQuantifier(source, end + 1);
      return {
        signature: 'group',
        quantified:
          Boolean(quantifier && quantifierRepeats(quantifier.text)) ||
          innerFirst.some((atom) => atom.quantified),
        canBeEmpty:
          innerAlternatives.some((alternative) => alternative.length === 0) ||
          innerFirst.every((atom) => atom.canBeEmpty),
      };
    }
    const quantifier = readQuantifier(source, index + 1);
    return {
      signature: char === '.' ? 'any' : `lit:${char}`,
      quantified: Boolean(quantifier && quantifierRepeats(quantifier.text)),
      canBeEmpty: Boolean(
        quantifier &&
        (quantifier.text === '*' || quantifier.text === '?' || /^\{0(?:,|$)/.test(quantifier.text)),
      ),
    };
  }
  return { signature: 'empty', quantified: false, canBeEmpty: true };
}

function alternativePrefix(source: string): string {
  let prefix = '';
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (
      char === '\\' ||
      char === '[' ||
      char === '(' ||
      char === '.' ||
      char === '^' ||
      char === '$'
    )
      break;
    if ('*+?{'.includes(char)) break;
    prefix += char;
  }
  return prefix;
}

function alternativesOverlap(left: string, right: string): boolean {
  const leftPrefix = alternativePrefix(left);
  const rightPrefix = alternativePrefix(right);
  const leftAtom = firstAtom(left);
  const rightAtom = firstAtom(right);
  if (leftAtom.quantified || rightAtom.quantified) return true;
  if (leftPrefix && rightPrefix) {
    return leftPrefix.startsWith(rightPrefix) || rightPrefix.startsWith(leftPrefix);
  }
  const leftSet = signatureSet(leftAtom.signature);
  const rightSet = signatureSet(rightAtom.signature);
  if (leftSet && rightSet) return setsOverlap(leftSet, rightSet);
  return true;
}

function quantifiedGroupRisk(content: string): string | undefined {
  if (hasBackreference(content)) return 'backreference inside a quantified group';
  const alternatives = splitTopLevelAlternatives(content);
  const atoms = alternatives.map(firstAtom);
  if (atoms.some((atom) => atom.canBeEmpty)) return 'empty alternative inside a quantified group';
  if (atoms.some((atom) => atom.quantified)) return 'nested quantifier inside a quantified group';
  for (let left = 0; left < alternatives.length; left++) {
    for (let right = left + 1; right < alternatives.length; right++) {
      if (alternativesOverlap(alternatives[left], alternatives[right]))
        return 'ambiguous repeated alternation';
    }
  }
  return undefined;
}

export function assertSafeRegexPattern(pattern: string): void {
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '\\') {
      index++;
      continue;
    }
    if (char === '[') {
      while (++index < pattern.length) {
        if (pattern[index] === '\\') {
          index++;
          continue;
        }
        if (pattern[index] === ']') break;
      }
      continue;
    }
    if (char !== '(') continue;
    const end = findGroupEnd(pattern, index);
    if (end === -1) continue;
    let contentStart = index + 1;
    if (pattern.startsWith('?:', contentStart)) contentStart += 2;
    else if (pattern.startsWith('?=', contentStart) || pattern.startsWith('?!', contentStart))
      contentStart += 2;
    else if (pattern.startsWith('?<=', contentStart) || pattern.startsWith('?<!', contentStart))
      contentStart += 3;
    else if (pattern[contentStart] === '?') {
      const named = /^\?<[^>]+>/.exec(pattern.slice(contentStart));
      if (named) contentStart += named[0].length;
    }
    const content = pattern.slice(contentStart, end);
    const quantifier = readQuantifier(pattern, end + 1);
    if (quantifier && quantifierRepeats(quantifier.text)) {
      const risk = quantifiedGroupRisk(content);
      if (risk) throw new Error(`Unsafe regular expression pattern: ${risk}.`);
    }
    assertSafeRegexPattern(content);
    index = end;
  }
  for (let index = 0; index < pattern.length; index++) {
    if (pattern[index] === '\\') {
      const next = pattern[index + 1];
      if (next && /[1-9]/.test(next)) {
        const quantifier = readQuantifier(pattern, index + 2);
        if (quantifier && quantifierRepeats(quantifier.text))
          throw new Error('Unsafe regular expression pattern: quantified backreference.');
      }
      if (next === 'k') {
        const named = /^\\k<[^>]+>/.exec(pattern.slice(index));
        if (named) {
          const quantifier = readQuantifier(pattern, index + named[0].length);
          if (quantifier && quantifierRepeats(quantifier.text))
            throw new Error('Unsafe regular expression pattern: quantified backreference.');
        }
      }
      index++;
    }
  }
}

export function inferDomainsFromSteps(steps: string[][]): string[] {
  const domains = new Set<string>();
  for (const step of steps) {
    for (const part of step) {
      if (!/^https?:\/\//i.test(part)) continue;
      try {
        const sanitized = part.replace(PLACEHOLDER_PATTERN, 'placeholder');
        const host = new URL(sanitized).hostname.toLowerCase();
        if (host && host !== 'localhost' && host !== '127.0.0.1' && DOMAIN_PATTERN.test(host)) {
          domains.add(host);
        }
      } catch {
        continue;
      }
    }
  }
  return [...domains];
}

export function validateSavedRecipe(input: unknown): SavedRecipe {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Expected a recipe object with id and steps.');
  }
  const raw = input as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !RECIPE_ID_PATTERN.test(raw.id)) {
    throw new Error(
      'Recipe ID must begin with a lowercase letter and contain only letters, digits, or hyphens.',
    );
  }
  if (!Array.isArray(raw.steps) || raw.steps.length === 0 || raw.steps.length > 100) {
    throw new Error('Expected an array of 1–100 command argument arrays.');
  }
  const steps = raw.steps.map((args) => {
    if (
      !Array.isArray(args) ||
      args.length === 0 ||
      args.some((part) => typeof part !== 'string')
    ) {
      throw new Error('Each batch step must be an array of arguments.');
    }
    const separator = args.indexOf('--');
    for (const token of args.slice(0, separator < 0 ? args.length : separator)) {
      const volatile = /^--(tab|task|session|recipe)(?:=|$)/.exec(token);
      if (volatile)
        throw new Error(
          `Recipe steps cannot persist volatile targeting option --${volatile[1]}. Choose that context when running the recipe.`,
        );
    }
    const parsed = parseCommand(args);
    assertBatchStep(parsed);
    for (const index of TARGET_ARGUMENTS.get(parsed.name) ?? []) {
      const target = parsed.operands[index] ?? '';
      if (/^\d+$/.test(target))
        throw new Error(
          `Recipe step ${parsed.name} ${target} uses a volatile observed ref. Use a durable css:, text:, role:, or label: selector.`,
        );
    }
    return args as string[];
  });

  assertNoStoredCredentials(raw);

  const recipe: SavedRecipe = { id: raw.id, steps };
  if (raw.status !== undefined) {
    if (raw.status !== 'active' && raw.status !== 'candidate') {
      throw new Error('Recipe status must be active or candidate.');
    }
    recipe.status = raw.status;
  }
  if (raw.origin !== undefined) {
    if (raw.origin !== 'learned' && raw.origin !== 'custom') {
      throw new Error('Recipe origin must be learned or custom.');
    }
    recipe.origin = raw.origin;
  }
  if (raw.curation !== undefined) recipe.curation = parseAgentCuration(raw.curation);
  if (raw.verifiedAt !== undefined) {
    if (typeof raw.verifiedAt !== 'string' || Number.isNaN(Date.parse(raw.verifiedAt))) {
      throw new Error('Recipe verifiedAt must be a valid ISO timestamp.');
    }
    recipe.verifiedAt = raw.verifiedAt;
  }
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 120) {
      throw new Error('Recipe name must be a non-empty string up to 120 characters.');
    }
    recipe.name = raw.name.trim();
  }
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string' || raw.description.length > 500) {
      throw new Error('Recipe description must be a string up to 500 characters.');
    }
    recipe.description = raw.description.trim();
  }
  if (raw.notes !== undefined) {
    if (typeof raw.notes !== 'string' || raw.notes.length > 2000) {
      throw new Error('Recipe notes must be a string up to 2000 characters.');
    }
    recipe.notes = raw.notes.trim();
  }
  if (raw.domains !== undefined) {
    if (!Array.isArray(raw.domains) || raw.domains.length > 20) {
      throw new Error('Recipe domains must be an array of up to 20 hostnames.');
    }
    recipe.domains = raw.domains.map((entry) => {
      if (typeof entry !== 'string') throw new Error('Each recipe domain must be a hostname.');
      const normalized = entry
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/\/.*$/, '');
      if (!DOMAIN_PATTERN.test(normalized)) throw new Error(`Invalid recipe domain: ${entry}`);
      return normalized;
    });
  }
  if (raw.keywords !== undefined) {
    if (
      !Array.isArray(raw.keywords) ||
      raw.keywords.length > 40 ||
      raw.keywords.some((item) => typeof item !== 'string' || !item.trim())
    ) {
      throw new Error('Recipe keywords must be an array of up to 40 non-empty strings.');
    }
    recipe.keywords = raw.keywords.map((item) => item.trim());
  }
  if (raw.sourceUrls !== undefined) {
    if (
      !Array.isArray(raw.sourceUrls) ||
      raw.sourceUrls.length > 10 ||
      raw.sourceUrls.some((item) => typeof item !== 'string' || !/^https?:\/\//.test(item))
    ) {
      throw new Error('Recipe sourceUrls must be HTTP(S) URLs.');
    }
    recipe.sourceUrls = raw.sourceUrls;
  }
  if (raw.inputs !== undefined) {
    if (!raw.inputs || typeof raw.inputs !== 'object' || Array.isArray(raw.inputs)) {
      throw new Error('Recipe inputs must be an object mapping input names to specs.');
    }
    const validatedInputs: Record<string, RecipeInputSpec> = Object.create(null);
    for (const [key, specRaw] of Object.entries(raw.inputs)) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key)) throw new Error(`Invalid recipe input name: ${key}`);
      if (!specRaw || typeof specRaw !== 'object' || Array.isArray(specRaw)) {
        throw new Error(`Invalid recipe input spec for ${key}.`);
      }
      const spec = specRaw as Record<string, unknown>;
      const out: RecipeInputSpec = {};
      if (spec.type !== undefined) {
        if (typeof spec.type !== 'string' || !INPUT_TYPES.has(spec.type as RecipeInputType)) {
          throw new Error(`Unsupported input type for ${key}: ${String(spec.type)}`);
        }
        out.type = spec.type as RecipeInputType;
      }
      if (spec.required !== undefined) out.required = Boolean(spec.required);
      if (spec.default !== undefined) out.default = spec.default;
      if (typeof spec.description === 'string') out.description = spec.description.trim();
      if (typeof spec.minimum === 'number' && Number.isFinite(spec.minimum)) {
        out.minimum = spec.minimum;
      }
      if (typeof spec.maximum === 'number' && Number.isFinite(spec.maximum)) {
        out.maximum = spec.maximum;
      }
      if (typeof spec.minLength === 'number' && Number.isFinite(spec.minLength)) {
        out.minLength = spec.minLength;
      }
      if (typeof spec.maxLength === 'number' && Number.isFinite(spec.maxLength)) {
        out.maxLength = spec.maxLength;
      }
      if (typeof spec.pattern === 'string') {
        if (spec.pattern.length > MAX_INPUT_PATTERN_LENGTH) {
          throw new Error(
            `Recipe input ${key} pattern must be at most ${MAX_INPUT_PATTERN_LENGTH} characters.`,
          );
        }
        assertSafeRegexPattern(spec.pattern);
        out.pattern = spec.pattern;
      }
      if (Array.isArray(spec.enum) && spec.enum.length > 0) out.enum = [...spec.enum];
      validatedInputs[key] = out;
    }
    recipe.inputs = validatedInputs;
  }
  recipe.updatedAt = new Date().toISOString();
  return recipe;
}

export function schemaToInputSpecs(schema: unknown): Record<string, RecipeInputSpec> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return {};
  const record = schema as Record<string, unknown>;
  const properties =
    record.properties && typeof record.properties === 'object' && !Array.isArray(record.properties)
      ? (record.properties as Record<string, Record<string, unknown>>)
      : {};
  const required = new Set(
    Array.isArray(record.required)
      ? record.required.filter((item): item is string => typeof item === 'string')
      : [],
  );
  const specs: Record<string, RecipeInputSpec> = {};
  for (const [key, prop] of Object.entries(properties)) {
    if (!prop || typeof prop !== 'object') continue;
    specs[key] = {
      ...(typeof prop.type === 'string' && INPUT_TYPES.has(prop.type as RecipeInputType)
        ? { type: prop.type as RecipeInputType }
        : {}),
      required: required.has(key),
      ...(prop.default !== undefined ? { default: prop.default } : {}),
      ...(typeof prop.description === 'string' ? { description: prop.description } : {}),
      ...(typeof prop.minimum === 'number' && Number.isFinite(prop.minimum)
        ? { minimum: prop.minimum }
        : {}),
      ...(typeof prop.maximum === 'number' && Number.isFinite(prop.maximum)
        ? { maximum: prop.maximum }
        : {}),
      ...(typeof prop.minLength === 'number' && Number.isFinite(prop.minLength)
        ? { minLength: prop.minLength }
        : {}),
      ...(typeof prop.maxLength === 'number' && Number.isFinite(prop.maxLength)
        ? { maxLength: prop.maxLength }
        : {}),
      ...(typeof prop.pattern === 'string' ? { pattern: prop.pattern } : {}),
      ...(Array.isArray(prop.enum) && prop.enum.length > 0 ? { enum: [...prop.enum] } : {}),
    };
  }
  return specs;
}

export function savedRecipeInputs(recipe: SavedRecipe): Record<string, RecipeInputSpec> {
  const merged: Record<string, RecipeInputSpec> = { ...(recipe.inputs ?? {}) };
  for (const key of extractPlaceholders(recipe.steps)) {
    if (!merged[key]) {
      merged[key] = { type: 'string', required: true };
    }
  }
  return merged;
}

export function formatRunCommand(id: string, inputs: Record<string, RecipeInputSpec>): string {
  const args = Object.entries(inputs)
    .filter(([, spec]) => spec.required !== false && spec.default === undefined)
    .map(([key]) => `${key}=<${key}>`);
  return ['browserpaw recipe run', id, ...args].join(' ');
}

export function resolveBundledRecipesDirectory(homeDir = browserPawHome()): string | undefined {
  const activeSlot = resolveActiveHostSlot(homeDir);
  const candidates = [
    ...(activeSlot ? [path.join(activeSlot.slotDir, 'recipes')] : []),
    path.join(__dirname, 'recipes'),
    path.join(homeDir, 'host', 'recipes'),
    path.resolve(__dirname, '..', '..', '..', 'skills', 'browserpaw', 'assets', 'recipes'),
    path.join(__dirname, '..', 'dist', 'v5', 'recipes'),
    path.join(__dirname, '..', 'dist', 'recipes'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

const MAX_JSON_FILE_CACHE_ENTRIES = 512;
const MAX_WORKFLOWS_CACHE_ENTRIES = 64;
const parsedJsonFileCache = new Map<string, { signature: string; parsed: unknown }>();
const learnedWorkflowsCache = new Map<
  string,
  { signature: string; workflows: LearnedWorkflowSummary[] }
>();

function setBoundedCache<T>(cache: Map<string, T>, key: string, value: T, maxEntries: number) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  if (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function directoryStamp(directory: string | undefined, pattern: RegExp): string {
  if (!directory) return 'none';
  const dirStat = fs.lstatSync(directory, { throwIfNoEntry: false, bigint: true });
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 'missing';
  const names = fs
    .readdirSync(directory)
    .filter((name) => pattern.test(name))
    .sort();
  const parts: string[] = [directory];
  for (const file of names) {
    const fullPath = path.join(directory, file);
    const stat = fs.lstatSync(fullPath, { throwIfNoEntry: false, bigint: true });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      parts.push(`${file}:skip`);
      continue;
    }
    parts.push(`${file}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`);
  }
  return parts.join('|');
}

function fileStamp(filePath: string): string {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false, bigint: true });
  if (!stat) return 'missing';
  if (stat.isSymbolicLink() || !stat.isFile()) return `invalid:${stat.ino}`;
  return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`;
}

function readJsonSafe(filePath: string, maxBytes = 4 * 1024 * 1024): unknown | undefined {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false, bigint: true });
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > BigInt(maxBytes))
    return undefined;
  const signature = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}:${maxBytes}`;
  const cached = parsedJsonFileCache.get(filePath);
  if (cached && cached.signature === signature) return cached.parsed;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    setBoundedCache(
      parsedJsonFileCache,
      filePath,
      { signature, parsed },
      MAX_JSON_FILE_CACHE_ENTRIES,
    );
    return parsed;
  } catch {
    setBoundedCache(
      parsedJsonFileCache,
      filePath,
      { signature, parsed: undefined },
      MAX_JSON_FILE_CACHE_ENTRIES,
    );
    return undefined;
  }
}

function normalizeRoutePath(pathname: string): string {
  if (pathname.length <= 1) return pathname || '/';
  return pathname.replace(/\/+$/, '') || '/';
}

function routeFromUrlTemplate(value: string, declared = false): WorkflowRoute | undefined {
  if (!/^https?:\/\//i.test(value)) return undefined;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!host || !DOMAIN_PATTERN.test(host)) return undefined;
    const queryValues = declared
      ? Object.fromEntries(
          [...url.searchParams].filter(
            ([, parameter]) => !/\{\{[a-zA-Z0-9_-]+\}\}/.test(parameter),
          ),
        )
      : undefined;
    const queryTemplates = Object.fromEntries(
      [...url.searchParams].filter(([, parameter]) => ANY_PLACEHOLDER_PATTERN.test(parameter)),
    );
    return {
      host,
      pathname: normalizeRoutePath(url.pathname).replace(
        /%7B%7B([a-zA-Z0-9_-]+)%7D%7D/gi,
        '{{$1}}',
      ),
      queryKeys: [...new Set(url.searchParams.keys())],
      ...(Object.keys(queryTemplates).length ? { queryTemplates } : {}),
      ...(queryValues && Object.keys(queryValues).length ? { queryValues } : {}),
    };
  } catch {
    return undefined;
  }
}

function uniqueRoutes(routes: Array<WorkflowRoute | undefined>): WorkflowRoute[] {
  const seen = new Set<string>();
  const out: WorkflowRoute[] = [];
  for (const route of routes) {
    if (!route) continue;
    const key = JSON.stringify([
      route.host,
      route.pathname,
      route.queryKeys,
      route.queryValues,
      route.queryTemplates,
      route.excludedFirstSegments,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(route);
  }
  return out;
}

function inferRoutesFromSteps(steps: string[][]): WorkflowRoute[] {
  return uniqueRoutes(
    steps.map((step) => {
      const [command, target] = step;
      if (typeof target !== 'string') return undefined;
      if (command === 'open' || command === 'nav' || command === 'fetch') {
        if (['reload', 'back', 'forward'].includes(target)) return undefined;
        return routeFromUrlTemplate(target);
      }
      return undefined;
    }),
  );
}

function recipeRoutes(recipe: SavedRecipe): WorkflowRoute[] {
  const fromSteps = inferRoutesFromSteps(recipe.steps);
  if (fromSteps.length) return fromSteps;
  return uniqueRoutes((recipe.sourceUrls ?? []).map((source) => routeFromUrlTemplate(source)));
}

function declaredSkillRoutes(id: string): WorkflowRoute[] {
  const declared = BUNDLED_RECIPE_ROUTES[id];
  if (!Array.isArray(declared)) return [];
  return uniqueRoutes(
    declared.flatMap(({ hosts, paths, excludedFirstSegments }) =>
      hosts.flatMap((host: string) =>
        paths.map((pathname: string) => {
          const route = routeFromUrlTemplate(`https://${host}${pathname}`, true);
          return route && { ...route, ...(excludedFirstSegments ? { excludedFirstSegments } : {}) };
        }),
      ),
    ),
  );
}

function skillRoutes(
  definition: {
    id?: string;
    startUrl?: string;
    source?: { type?: string; urls?: string[] };
  },
  active = false,
): WorkflowRoute[] {
  if (
    definition.id &&
    BUNDLED_RECIPE_ROUTES[definition.id] &&
    isTrustedBundledReadOnlySkill(definition, active)
  ) {
    const routes = declaredSkillRoutes(definition.id);
    const start = definition.startUrl && routeFromUrlTemplate(definition.startUrl, true);
    if (
      start &&
      !routes.some((route) => route.host === start.host && route.pathname === start.pathname)
    ) {
      routes.push(start);
    }
    return routes;
  }
  return uniqueRoutes([
    ...(typeof definition.startUrl === 'string'
      ? [routeFromUrlTemplate(definition.startUrl, true)]
      : []),
    ...(Array.isArray(definition.source?.urls)
      ? definition.source.urls
          .filter((source) => typeof source === 'string')
          .map((source) => routeFromUrlTemplate(source))
      : []),
  ]);
}

const isXiaohongshuHost = (host: string) =>
  host === 'xiaohongshu.com' || host === 'www.xiaohongshu.com';

function routePathSpecificity(route: WorkflowRoute, pathname: string): number | undefined {
  const target = normalizeRoutePath(pathname).slice(1).split('/');
  const template = route.pathname.slice(1).split('/');
  const hasTail = template[template.length - 1] === '**';
  if (hasTail) template.pop();
  if (target.length < template.length || (!hasTail && target.length !== template.length)) {
    return undefined;
  }
  if (route.excludedFirstSegments) {
    try {
      if (route.excludedFirstSegments.includes(decodeURIComponent(target[0]).toLowerCase()))
        return undefined;
    } catch {
      return undefined;
    }
  }
  let literalSegments = 0;
  for (const [index, segment] of template.entries()) {
    const parts = segment.split(/\{\{[a-zA-Z0-9_-]+\}\}/);
    if (parts.length === 2) {
      if (
        isXiaohongshuHost(route.host) &&
        /^\{\{(?:noteId|userId|authorId)\}\}$/.test(segment) &&
        !/^[\da-f]{24}$/i.test(target[index])
      )
        return undefined;
      const [prefix, suffix] = parts;
      if (
        !target[index].startsWith(prefix) ||
        !target[index].endsWith(suffix) ||
        target[index].length <= prefix.length + suffix.length
      ) {
        return undefined;
      }
    } else {
      if (target[index] !== segment) return undefined;
      literalSegments++;
    }
  }
  return literalSegments * 4 + template.length + (hasTail ? 0 : 1);
}

type RankedRoute = Pick<MatchedWorkflow, 'score' | 'urlMatch' | 'confidence'>;

function selectRouteWithInputs(
  entry: Pick<LearnedWorkflowSummary, 'id' | 'kind' | 'routes' | 'inputs'>,
  actual: URL,
): { route: WorkflowRoute; inputs: Record<string, string> | undefined } | undefined {
  const best = bestUrlRoute(entry, actual);
  if (!best) return undefined;
  if (entry.kind !== 'skill') return { route: best.route, inputs: undefined };
  let primaryInputs: Record<string, string> | undefined;
  try {
    primaryInputs = captureRouteInputs(best.route, actual, entry);
  } catch {
    primaryInputs = undefined;
  }
  if (
    primaryInputs &&
    (missingRouteInputs(entry.inputs, primaryInputs).length === 0 || entry.routes.length === 1)
  ) {
    return { route: best.route, inputs: primaryInputs };
  }
  for (const candidate of entry.routes) {
    if (candidate === best.route) continue;
    const scored = bestUrlRoute({ routes: [candidate] }, actual);
    if (!scored) continue;
    try {
      const captured = captureRouteInputs(candidate, actual, entry);
      if (captured && missingRouteInputs(entry.inputs, captured).length === 0) {
        return { route: candidate, inputs: captured };
      }
    } catch {
      continue;
    }
  }
  return primaryInputs ? { route: best.route, inputs: primaryInputs } : undefined;
}

function bestUrlRoute(entry: Pick<LearnedWorkflowSummary, 'routes'>, actual: URL) {
  let best: { rank: RankedRoute; route: WorkflowRoute } | undefined;
  const targetHost = actual.hostname.toLowerCase().replace(/\.$/, '');
  for (const route of entry.routes) {
    if (!domainMatchesHost(targetHost, route.host)) continue;
    const pathScore = routePathSpecificity(route, actual.pathname);
    if (pathScore === undefined) continue;
    if (isXiaohongshuHost(route.host)) {
      if (!isXiaohongshuHost(targetHost)) continue;
      const keyword =
        route.pathname === '/search_result'
          ? 'keyword'
          : route.pathname === '/ai_chat_tab'
            ? 'searchKeyWord'
            : undefined;
      if (keyword) {
        const values = actual.searchParams.getAll(keyword);
        if (values.length > 1 || !!values[0]?.trim() !== route.queryKeys.includes(keyword))
          continue;
      }
    }
    if (route.queryKeys.some((key) => !actual.searchParams.get(key))) continue;
    if (
      Object.entries(route.queryValues ?? {}).some(
        ([key, value]) =>
          actual.searchParams.getAll(key).length !== 1 || actual.searchParams.get(key) !== value,
      )
    ) {
      continue;
    }
    const hasQuery = route.queryKeys.length > 0;
    const score = 60 + pathScore + route.queryKeys.length * 4 + (route.host === targetHost ? 1 : 0);
    if (!best || score > best.rank.score) {
      best = {
        route,
        rank: {
          score,
          urlMatch: { specificity: hasQuery ? 'query' : 'path', matchedQueryKeys: route.queryKeys },
          confidence: hasQuery ? 0.9 : 0.75,
        },
      };
    }
  }
  return best;
}

function scoreUrlRoute(entry: LearnedWorkflowSummary, actual: URL): RankedRoute | undefined {
  return bestUrlRoute(entry, actual)?.rank;
}

function readOfficialDiscoveryState(homeDir: string) {
  const prefs = readNativePreferencesResult(homeDir);
  const choices = readCapabilityChoicesResult(homeDir);
  const failed = prefs.status === 'error' || choices.status === 'error';
  const autoDiscover = !failed && prefs.preferences.autoDiscoverOfficialPlugins === true;
  const hasOfficialChoiceBlock = (id: string) =>
    choices.status === 'error' || choices.map.has(capabilityChoiceKey('official', id));
  const isOfficialAllowed = (id: string) =>
    !failed && autoDiscover && !hasOfficialChoiceBlock(id) && isOfficialCatalogId(id, homeDir);
  return { prefs, choices, failed, autoDiscover, hasOfficialChoiceBlock, isOfficialAllowed };
}

function isBuiltinSkillDefinition(definition: { source?: { type?: string } } | undefined): boolean {
  return !definition?.source?.type || definition.source.type === 'builtin';
}

function inspectLocalSkillMeta(
  homeDir: string,
  id: string,
): {
  exists: boolean;
  hasActive: boolean;
  activeIsUserOwned: boolean;
  suppressesBundled: boolean;
} {
  if (!RECIPE_ID_PATTERN.test(id)) {
    return { exists: false, hasActive: false, activeIsUserOwned: false, suppressesBundled: false };
  }
  const parsed = readJsonSafe(path.join(skillsDirectory(homeDir), `${id}.json`));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: false, hasActive: false, activeIsUserOwned: false, suppressesBundled: false };
  }
  const record = parsed as {
    activeVersion?: unknown;
    autoUpdatePolicy?: unknown;
    userDisabled?: unknown;
    versions?: unknown[];
  };
  if (!Array.isArray(record.versions)) {
    return { exists: true, hasActive: false, activeIsUserOwned: false, suppressesBundled: false };
  }
  const versions = record.versions.filter(
    (
      item,
    ): item is {
      version?: unknown;
      status?: unknown;
      userDisabled?: unknown;
      degraded?: unknown;
      lastError?: unknown;
      definition?: { source?: { type?: string } };
    } => Boolean(item) && typeof item === 'object' && !Array.isArray(item),
  );
  const active =
    typeof record.activeVersion === 'number'
      ? versions.find((item) => item.version === record.activeVersion && item.status === 'active')
      : undefined;
  const hasUserOwnedVersion = versions.some(
    (item) => item.definition?.source?.type && item.definition.source.type !== 'builtin',
  );
  const isDisabledByUser =
    record.userDisabled === true ||
    active?.userDisabled === true ||
    record.autoUpdatePolicy === 'disabled' ||
    (!active &&
      versions.some(
        (item) =>
          item.status === 'disabled' &&
          (item.userDisabled === true || (item.degraded !== true && !item.lastError)),
      ));
  const activeIsUserOwned = Boolean(active && !isBuiltinSkillDefinition(active.definition));
  return {
    exists: true,
    hasActive: Boolean(active && active.userDisabled !== true && record.userDisabled !== true),
    activeIsUserOwned,
    suppressesBundled: hasUserOwnedVersion || isDisabledByUser,
  };
}

function loadSuppressedOfficialSkillIds(homeDir: string): Set<string> {
  const suppressed = new Set<string>();
  const skillsDir = skillsDirectory(homeDir);
  if (!fs.existsSync(skillsDir) || fs.lstatSync(skillsDir).isSymbolicLink()) return suppressed;
  for (const { parsed } of readJsonDirectory(skillsDir, SKILL_FILE_PATTERN)) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const record = parsed as { id?: unknown };
    if (typeof record.id !== 'string' || !RECIPE_ID_PATTERN.test(record.id)) continue;
    if (inspectLocalSkillMeta(homeDir, record.id).suppressesBundled) {
      suppressed.add(record.id);
    }
  }
  return suppressed;
}

function officialSummaryFromCatalogEntry(
  entry: ReturnType<typeof loadTrustedOfficialCatalogEntries>['entries'][number],
): LearnedWorkflowSummary | undefined {
  if (!entry.discovery?.readOnly) return undefined;
  const inputs: Record<string, RecipeInputSpec> = Object.create(null);
  const inputRules = officialRouteInputSpecs(entry.id);
  for (const spec of entry.discovery.inputs ?? []) {
    inputs[spec.name] = {
      ...(inputRules[spec.name] ?? {}),
      required: spec.required === true,
      ...(spec.defaultValue !== undefined ? { default: spec.defaultValue } : {}),
    };
  }
  return {
    id: entry.id,
    kind: 'skill',
    status: 'bundled',
    name: entry.name || entry.id,
    description: entry.description || '',
    domains: [...entry.domains],
    keywords: [],
    routes: declaredSkillRoutes(entry.id),
    inputs,
    command: routeCommand(entry.id),
    sourcePath: '',
  };
}

function sortLearnedWorkflows(workflows: LearnedWorkflowSummary[]): LearnedWorkflowSummary[] {
  const statusRank = (status: LearnedWorkflowSummary['status']) =>
    status === 'active' ? 0 : status === 'bundled' ? 1 : 2;
  return [...workflows].sort((left, right) => {
    if (left.status !== right.status) return statusRank(left.status) - statusRank(right.status);
    return left.id.localeCompare(right.id);
  });
}

function mergeMetadataOfficialWorkflows(
  homeDir: string,
  local: LearnedWorkflowSummary[],
  state: ReturnType<typeof readOfficialDiscoveryState>,
): LearnedWorkflowSummary[] {
  if (!state.autoDiscover) return sortLearnedWorkflows(local);
  const byId = new Map(local.map((entry) => [entry.id, entry]));
  const suppressedIds = loadSuppressedOfficialSkillIds(homeDir);
  for (const entry of loadTrustedOfficialCatalogEntries(homeDir).entries) {
    if (byId.has(entry.id) || suppressedIds.has(entry.id)) continue;
    if (state.hasOfficialChoiceBlock(entry.id) || !isOfficialCatalogId(entry.id)) continue;
    const summary = officialSummaryFromCatalogEntry(entry);
    if (summary) byId.set(entry.id, summary);
  }
  return sortLearnedWorkflows([...byId.values()]);
}

export function routableWorkflows(homeDir = browserPawHome()) {
  const state = readOfficialDiscoveryState(homeDir);
  const local = loadLearnedWorkflows(homeDir, { includeBundled: false });
  return mergeMetadataOfficialWorkflows(homeDir, local, state);
}

function enrichIndexedSkillRoutes(
  entry: LearnedWorkflowSummary,
  hostname: string,
): LearnedWorkflowSummary {
  if (entry.kind !== 'skill' || !BUNDLED_RECIPE_ROUTES[entry.id]) return entry;
  const needsTemplates = entry.routes.some(
    (route) =>
      route.host === hostname &&
      route.queryKeys.some(
        (key) =>
          route.queryValues?.[key] === undefined && route.queryTemplates?.[key] === undefined,
      ),
  );
  return needsTemplates ? { ...entry, routes: declaredSkillRoutes(entry.id) } : entry;
}

function indexedWorkflows(homeDir: string, hostname: string) {
  const index = readJsonSafe(path.join(homeDir, 'learned-index.json')) as
    { version: number; workflows: LearnedWorkflowSummary[] } | undefined;
  if (index?.version !== 1 || !Array.isArray(index.workflows)) return routableWorkflows(homeDir);
  const state = readOfficialDiscoveryState(homeDir);
  const local = loadLearnedWorkflows(homeDir, { includeBundled: false });
  const byId = new Map(local.map((entry) => [entry.id, entry]));
  const suppressedIds = loadSuppressedOfficialSkillIds(homeDir);
  for (const rawEntry of index.workflows) {
    if (byId.has(rawEntry.id)) continue;
    if (rawEntry.status === 'active') {
      if (rawEntry.kind === 'skill' && isOfficialCatalogId(rawEntry.id)) {
        if (state.hasOfficialChoiceBlock(rawEntry.id)) continue;
        const localMeta = inspectLocalSkillMeta(homeDir, rawEntry.id);
        if (localMeta.exists && !localMeta.hasActive) continue;
      }
      byId.set(rawEntry.id, enrichIndexedSkillRoutes(rawEntry, hostname));
    } else if (rawEntry.status === 'bundled') {
      if (suppressedIds.has(rawEntry.id) || !state.isOfficialAllowed(rawEntry.id)) continue;
      byId.set(rawEntry.id, enrichIndexedSkillRoutes(rawEntry, hostname));
    }
  }
  return sortLearnedWorkflows([...byId.values()]);
}

export function indexedRouteMatches(url: string, homeDir = browserPawHome()) {
  const actual = new URL(url);
  if (!/^https?:$/.test(actual.protocol) || actual.username || actual.password || actual.port)
    return [];
  const metadataById = new Map(
    discoverOfficialForUrl(homeDir, url).map((item) => [item.entry.id, item]),
  );
  return matchLearnedWorkflows(indexedWorkflows(homeDir, actual.hostname), { url })
    .flatMap((entry) => {
      if (!entry.urlMatch || entry.urlMatch.specificity === 'host') return [];
      const selectedRoute = selectRouteWithInputs(entry, actual);
      const route = selectedRoute?.route;
      if (!route || route.host !== actual.hostname) return [];
      if (entry.kind !== 'skill')
        return [{ ...entry, command: formatRunCommand(entry.id, entry.inputs) }];
      try {
        const inputs = selectedRoute.inputs;
        if (!inputs) return [];
        const missing =
          metadataById.get(entry.id)?.missingRequiredInputs ??
          missingRouteInputs(entry.inputs, inputs);
        const declaredHosts = Object.prototype.hasOwnProperty.call(BUNDLED_RECIPE_ROUTES, entry.id)
          ? BUNDLED_RECIPE_ROUTES[entry.id]!.flatMap((spec) => spec.hosts)
          : undefined;
        if (!declaredHosts || !declaredHosts.includes(route.host)) {
          return [
            {
              ...entry,
              missingRequiredInputs: missing,
              command: formatRunCommand(entry.id, entry.inputs),
            },
          ];
        }
        if (entry.id === 'npm-compare' && inputs.left && !inputs.right) {
          return [
            {
              ...entry,
              missingRequiredInputs: missing,
              command: routeCommand(entry.id, ['right']),
            },
          ];
        }
        coerceWorkflowInputs(inputs, entry.inputs);
        return [
          {
            ...entry,
            missingRequiredInputs: missing,
            command: routeCommand(entry.id),
          },
        ];
      } catch {
        return [];
      }
    })
    .slice(0, 3);
}

export function indexedRouteHints(url: string, homeDir = browserPawHome()) {
  return indexedRouteMatches(url, homeDir)
    .slice(0, 2)
    .map(({ id, command }) => ({ id, command }));
}

function missingRouteInputs(
  specs: Record<string, RecipeInputSpec>,
  inputs: Record<string, string>,
) {
  return Object.entries(specs)
    .filter(
      ([key, spec]) => spec.required !== false && spec.default === undefined && !(key in inputs),
    )
    .map(([key]) => key);
}

function routeCommand(id: string, missing: string[] = []) {
  const parameters = missing.map((key) => `${key}=<${key}>`);
  return ['browserpaw route URL --id', id, ...parameters, '--run'].join(' ');
}

const LOGIN_REQUIRED_ROUTE_CAPABILITIES = new Set([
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

const MAX_PREFLIGHT_HINT_BYTES = 1024;

function hasConfiguredProfileForCapability(
  capabilityId: string,
  homeDir: string,
): boolean | undefined {
  if (!capabilityId.startsWith('xiaohongshu-')) return undefined;
  const parsed = readJsonSafe(path.join(homeDir, 'plugin-profiles.json'), 64 * 1024);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const entry = (parsed as Record<string, unknown>).xiaohongshu;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const dir = (entry as Record<string, unknown>).profileDirectory;
  return typeof dir === 'string' && dir.trim().length > 0;
}

function inspectCapabilityInstallState(
  capabilityId: string,
  homeDir: string,
): {
  installed: boolean;
  active: boolean;
  disabled: boolean;
  verified: boolean;
  candidateOnly: boolean;
  kind?: 'skill' | 'recipe';
} {
  if (!RECIPE_ID_PATTERN.test(capabilityId)) {
    return {
      installed: false,
      active: false,
      disabled: false,
      verified: false,
      candidateOnly: false,
    };
  }
  const skillRaw = readJsonSafe(path.join(skillsDirectory(homeDir), `${capabilityId}.json`));
  if (skillRaw && typeof skillRaw === 'object' && !Array.isArray(skillRaw)) {
    const record = skillRaw as {
      activeVersion?: unknown;
      userDisabled?: unknown;
      versions?: unknown[];
    };
    if (Array.isArray(record.versions)) {
      const versions = record.versions.filter(
        (
          item,
        ): item is {
          version?: unknown;
          status?: unknown;
          verifiedAt?: unknown;
          userDisabled?: unknown;
        } => Boolean(item) && typeof item === 'object' && !Array.isArray(item),
      );
      const activeVersion =
        typeof record.activeVersion === 'number'
          ? versions.find((item) => item.version === record.activeVersion)
          : undefined;
      const disabled =
        record.userDisabled === true ||
        activeVersion?.userDisabled === true ||
        (!activeVersion && versions.some((item) => item.status === 'disabled'));
      const active = Boolean(activeVersion && activeVersion.status === 'active' && !disabled);
      const verified = Boolean(
        active ||
        activeVersion?.verifiedAt ||
        versions.some((item) => Boolean(item.verifiedAt) && item.status !== 'disabled'),
      );
      return {
        installed: true,
        active,
        disabled,
        verified,
        candidateOnly: !active && !disabled && versions.some((item) => item.status === 'candidate'),
        kind: 'skill',
      };
    }
  }
  const activeRecipe = readJsonSafe(savedRecipeFilePath(capabilityId, homeDir), RECIPE_MAX_BYTES);
  if (activeRecipe && typeof activeRecipe === 'object' && !Array.isArray(activeRecipe)) {
    const rec = activeRecipe as { status?: unknown; verifiedAt?: unknown };
    const active = rec.status !== 'candidate' && recipeActivationAllowed(rec);
    return {
      installed: true,
      active,
      disabled: !active,
      verified: active || (typeof rec.verifiedAt === 'string' && recipeActivationAllowed(rec)),
      candidateOnly: !active,
      kind: 'recipe',
    };
  }
  const candidateRecipe = readJsonSafe(
    candidateRecipeFilePath(capabilityId, homeDir),
    RECIPE_MAX_BYTES,
  );
  if (candidateRecipe && typeof candidateRecipe === 'object' && !Array.isArray(candidateRecipe)) {
    const rec = candidateRecipe as { verifiedAt?: unknown };
    return {
      installed: true,
      active: false,
      disabled: false,
      verified: typeof rec.verifiedAt === 'string' && recipeActivationAllowed(rec),
      candidateOnly: true,
      kind: 'recipe',
    };
  }
  return {
    installed: false,
    active: false,
    disabled: false,
    verified: false,
    candidateOnly: false,
  };
}

function clampPreflightHint(hint: CapabilityPreflightHint): CapabilityPreflightHint {
  const copy: CapabilityPreflightHint = { ...hint };
  const fits = () => Buffer.byteLength(JSON.stringify(copy), 'utf8') <= MAX_PREFLIGHT_HINT_BYTES;
  if (fits()) return copy;
  if (copy.recoveryCommand && copy.recoveryCommand.length > 160) {
    copy.recoveryCommand = copy.recoveryCommand.replace(/https?:\/\/\S+/g, 'URL').slice(0, 160);
  }
  if (copy.suggestedCommand && copy.suggestedCommand.length > 160) {
    copy.suggestedCommand = copy.suggestedCommand.replace(/https?:\/\/\S+/g, 'URL').slice(0, 160);
  }
  return copy;
}

function buildCompactPreflightHint(options: {
  site: string;
  capabilityId: string;
  installed: boolean;
  active: boolean;
  verified: boolean;
  recoveryCommand?: string;
  suggestedCommand?: string;
  homeDir: string;
}): CapabilityPreflightHint {
  const mediaTools = pluginMediaToolsFor(options.capabilityId);
  const profileConfigured = hasConfiguredProfileForCapability(
    options.capabilityId,
    options.homeDir,
  );
  return clampPreflightHint({
    site: options.site,
    capabilityId: options.capabilityId,
    installed: options.installed,
    active: options.active,
    verified: options.verified,
    loginRequired: LOGIN_REQUIRED_ROUTE_CAPABILITIES.has(options.capabilityId),
    ...(profileConfigured === undefined ? {} : { profileConfigured }),
    ...(mediaTools.length > 0 ? { mediaToolsRequired: [...mediaTools] } : {}),
    ...(options.recoveryCommand ? { recoveryCommand: options.recoveryCommand } : {}),
    ...(options.suggestedCommand ? { suggestedCommand: options.suggestedCommand } : {}),
  });
}

function findUnavailableCapabilityForUrl(
  actual: URL,
  requestedId: string | undefined,
  homeDir: string,
): { id: string; bundled: boolean } | undefined {
  const hostname = actual.hostname.toLowerCase();
  const state = readOfficialDiscoveryState(homeDir);
  const isBundledId = (candidateId: string) =>
    Object.prototype.hasOwnProperty.call(BUNDLED_RECIPE_ROUTES, candidateId);
  const isExplicitlyBlockedOfficial = (candidateId: string): boolean => {
    if (!isOfficialCatalogId(candidateId)) return false;
    const localMeta = inspectLocalSkillMeta(homeDir, candidateId);
    if (localMeta.activeIsUserOwned) return false;
    return (
      state.failed ||
      state.hasOfficialChoiceBlock(candidateId) ||
      !isOfficialCatalogId(candidateId, homeDir)
    );
  };
  const isBlockedOfficial = (candidateId: string): boolean => {
    if (!isOfficialCatalogId(candidateId)) return false;
    const localMeta = inspectLocalSkillMeta(homeDir, candidateId);
    if (localMeta.activeIsUserOwned) return false;
    if (localMeta.hasActive && !state.hasOfficialChoiceBlock(candidateId)) return false;
    return !state.isOfficialAllowed(candidateId);
  };
  if (requestedId) {
    if (isBlockedOfficial(requestedId)) return undefined;
    if (
      requestedId.startsWith('xiaohongshu-') &&
      isBundledId(requestedId) &&
      !bestUrlRoute({ routes: declaredSkillRoutes(requestedId) }, actual)
    )
      return undefined;
    const local = inspectCapabilityInstallState(requestedId, homeDir);
    if (local.installed || (isBundledId(requestedId) && state.isOfficialAllowed(requestedId))) {
      return { id: requestedId, bundled: isBundledId(requestedId) };
    }
    return undefined;
  }

  const localKnown = loadLearnedWorkflows(homeDir, {
    includeCandidates: true,
    includeBundled: false,
  });
  const allKnown = mergeMetadataOfficialWorkflows(homeDir, localKnown, state);
  const matched = matchLearnedWorkflows(allKnown, { url: actual.href }).filter(
    (entry) =>
      entry.urlMatch &&
      entry.urlMatch.specificity !== 'host' &&
      !isExplicitlyBlockedOfficial(entry.id),
  );
  if (matched.length > 0) {
    const chosen = matched[0];
    return { id: chosen.id, bundled: isBundledId(chosen.id) };
  }

  for (const [bundledId, routeSpecs] of Object.entries(BUNDLED_RECIPE_ROUTES)) {
    if (!routeSpecs) continue;
    const syntheticRoutes = declaredSkillRoutes(bundledId);
    const synthetic: LearnedWorkflowSummary = {
      id: bundledId,
      kind: 'skill',
      status: 'bundled',
      name: bundledId,
      description: '',
      domains: routeSpecs.flatMap((spec) => [...spec.hosts]),
      keywords: [],
      routes: syntheticRoutes,
      inputs: Object.create(null),
      command: routeCommand(bundledId),
      sourcePath: '',
    };
    const scored = bestUrlRoute(synthetic, actual);
    if (scored && scored.rank.urlMatch && scored.rank.urlMatch.specificity !== 'host') {
      return isExplicitlyBlockedOfficial(bundledId) ? undefined : { id: bundledId, bundled: true };
    }
  }

  if (hostname === 'xiaohongshu.com' || hostname.endsWith('.xiaohongshu.com')) return undefined;
  for (const [bundledId, routeSpecs] of Object.entries(BUNDLED_RECIPE_ROUTES)) {
    if (isExplicitlyBlockedOfficial(bundledId)) continue;
    if (routeSpecs?.some((spec) => spec.hosts.some((host) => domainMatchesHost(hostname, host)))) {
      return { id: bundledId, bundled: true };
    }
  }
  return undefined;
}

function captureRouteInputs(
  route: WorkflowRoute,
  actual: URL,
  entry: Pick<LearnedWorkflowSummary, 'id' | 'inputs'>,
) {
  const inputs: Record<string, string> = Object.create(null);
  const capture = (template: string, value: string) => {
    const match = /^(.*?)\{\{([a-zA-Z0-9_-]+)\}\}(.*?)$/.exec(template);
    if (!match || !Object.prototype.hasOwnProperty.call(entry.inputs, match[2])) return false;
    const [, prefix, key, suffix] = match;
    if (!value.startsWith(prefix) || !value.endsWith(suffix)) return false;
    const part = value.slice(prefix.length, value.length - suffix.length);
    if (!part || (inputs[key] !== undefined && inputs[key] !== part))
      throw new CommandError(`Ambiguous URL input: ${key}.`);
    inputs[key] = part;
    return true;
  };
  const segments = normalizeRoutePath(actual.pathname).split('/');
  if (entry.id === 'npm-compare' && route.pathname.includes('{{package}}')) {
    const templates = route.pathname.split('/');
    const parts = templates.flatMap((segment, index) =>
      segment === '{{scope}}' || segment === '{{package}}' ? [segments[index]] : [],
    );
    let left: string;
    try {
      left = parts.map((value) => decodeURIComponent(value)).join('/');
    } catch {
      return undefined;
    }
    if (!entry.inputs.left || !entry.inputs.right) return undefined;
    try {
      coerceWorkflowInputs({ left }, { left: entry.inputs.left });
    } catch {
      return undefined;
    }
    inputs.left = left;
    return inputs;
  }
  for (const [index, template] of route.pathname.split('/').entries()) {
    if (!ANY_PLACEHOLDER_PATTERN.test(template)) continue;
    const segment = decodeURIComponent(segments[index]);
    if (/[\\/]/.test(segment)) throw new CommandError('Invalid encoded path segment.');
    if (!capture(template, segment)) return undefined;
  }
  for (const [key, template] of Object.entries(route.queryTemplates ?? {})) {
    const values = actual.searchParams.getAll(key);
    if (values.length !== 1) throw new CommandError(`Ambiguous URL parameter: ${key}.`);
    if (!capture(template, values[0])) return undefined;
  }
  if (entry.id === 'reddit-subreddit-posts' && /\/(new|hot|top|rising)$/.test(route.pathname)) {
    inputs.sort = route.pathname.slice(route.pathname.lastIndexOf('/') + 1);
  }
  if (
    entry.id === 'v2ex-node-topics' &&
    /^\/api\/topics\/(hot|latest)\.json$/.test(route.pathname)
  ) {
    inputs.node = route.pathname.endsWith('latest.json') ? 'latest' : 'hot';
  }
  return inputs;
}

export function matchSkillUrl(
  definition: {
    id: string;
    startUrl: string;
    inputSchema: Record<string, unknown>;
  },
  actual: URL,
) {
  if (!/^https?:$/.test(actual.protocol) || actual.username || actual.password) return undefined;
  const routes = isTrustedBundledReadOnlySkill(definition, true)
    ? skillRoutes(definition, true)
    : uniqueRoutes([routeFromUrlTemplate(definition.startUrl, true)]);
  const best = bestUrlRoute({ routes }, actual);
  if (!best) return undefined;
  try {
    const inputs = captureRouteInputs(best.route, actual, {
      id: definition.id,
      inputs: schemaToInputSpecs(definition.inputSchema),
    });
    if (inputs) return { inputs: { ...inputs }, score: best.rank.score };
  } catch {
    return undefined;
  }
  return undefined;
}

export function resolvePluginRoute(
  url: string,
  operands: string[],
  id?: string,
  homeDir = browserPawHome(),
) {
  if (!URL.canParse(url)) throw new CommandError('Usage: browserpaw route URL [--run].');
  const actual = new URL(url);
  if (!/^https?:$/.test(actual.protocol) || actual.username || actual.password)
    throw new CommandError('Use an HTTP(S) URL without credentials.');
  const siteLabel = actual.hostname.toLowerCase().replace(/^www\./, '');
  const matches = matchLearnedWorkflows(routableWorkflows(homeDir), { url }).filter(
    (entry) => entry.urlMatch && entry.urlMatch.specificity !== 'host' && (!id || entry.id === id),
  );
  const fallback = 'browserpaw open URL --observe';
  const choices = matches
    .slice(0, 3)
    .map((entry) =>
      entry.kind === 'skill' &&
      Object.prototype.hasOwnProperty.call(BUNDLED_RECIPE_ROUTES, entry.id)
        ? routeCommand(entry.id)
        : entry.command,
    );
  const selected = matches[0];
  if (!selected || matches[1]?.score === selected.score) {
    if (selected) {
      const local = inspectCapabilityInstallState(selected.id, homeDir);
      const preflight = buildCompactPreflightHint({
        site: siteLabel,
        capabilityId: selected.id,
        installed: local.installed,
        active: local.active,
        verified: local.verified || selected.status === 'bundled',
        suggestedCommand: choices[0],
        homeDir,
      });
      return {
        preview: {
          reason: 'choose --id',
          choices,
          fallback,
          preflight,
        },
      };
    }
    const unavailable = findUnavailableCapabilityForUrl(actual, id, homeDir);
    if (unavailable) {
      const local = inspectCapabilityInstallState(unavailable.id, homeDir);
      const recoveryCommand = local.candidateOnly
        ? `browserpaw recipe validate ${unavailable.id}`
        : !local.installed && unavailable.bundled
          ? `browserpaw plugin install ${unavailable.id} --yes`
          : fallback;
      const preflight = buildCompactPreflightHint({
        site: siteLabel,
        capabilityId: unavailable.id,
        installed: local.installed,
        active: local.active,
        verified: local.verified || (!local.installed && unavailable.bundled),
        recoveryCommand,
        homeDir,
      });
      return {
        preview: {
          reason: 'no match',
          choices,
          fallback,
          recoveryCommand,
          preflight,
        },
      };
    }
    return { preview: { reason: 'no match', choices, fallback } };
  }
  const route =
    selectRouteWithInputs(selected, actual)?.route ?? bestUrlRoute(selected, actual)!.route;
  const localSelected = inspectCapabilityInstallState(selected.id, homeDir);
  const isMetadataOfficial =
    selected.status === 'bundled' &&
    !selected.sourcePath &&
    isOfficialDiscoveryAllowed(homeDir, selected.id).allowed;
  const trusted =
    selected.kind === 'skill' &&
    (isMetadataOfficial ||
      isTrustedBundledReadOnlySkill(
        readWorkflowDefinition(selected),
        selected.status === 'active',
        !!id,
      )) &&
    route.host === actual.hostname &&
    !actual.port &&
    (Object.prototype.hasOwnProperty.call(BUNDLED_RECIPE_ROUTES, selected.id) ||
      (id && selected.status === 'active' && selected.routes[0] === route));
  if (!trusted) {
    const recoveryCommand = `browserpaw recipe show ${selected.id}`;
    const preflight = buildCompactPreflightHint({
      site: siteLabel,
      capabilityId: selected.id,
      installed: localSelected.installed,
      active: localSelected.active,
      verified: localSelected.verified,
      recoveryCommand,
      homeDir,
    });
    return {
      preview: {
        reason: 'review with recipe show first',
        choices,
        fallback,
        recoveryCommand,
        preflight,
      },
    };
  }
  const inputs = captureRouteInputs(route, actual, selected);
  if (!inputs) {
    const preflight = buildCompactPreflightHint({
      site: siteLabel,
      capabilityId: selected.id,
      installed: localSelected.installed,
      active: localSelected.active,
      verified: localSelected.verified || selected.status === 'bundled',
      recoveryCommand: fallback,
      homeDir,
    });
    return {
      preview: {
        reason: 'reader does not cover this URL',
        fallback,
        recoveryCommand: fallback,
        preflight,
      },
    };
  }
  const overrides = parseRecipeKeyValues(operands);
  for (const [key, value] of Object.entries(overrides)) {
    if (
      !Object.prototype.hasOwnProperty.call(selected.inputs, key) ||
      (inputs[key] !== undefined && inputs[key] !== value)
    )
      throw new CommandError(`Unknown input or conflict with URL: ${key}.`);
    inputs[key] = value;
  }
  const missing = missingRouteInputs(selected.inputs, inputs);
  const profileConfigured = hasConfiguredProfileForCapability(selected.id, homeDir);
  const suggestedCommand = routeCommand(selected.id, missing);
  const preflight = buildCompactPreflightHint({
    site: siteLabel,
    capabilityId: selected.id,
    installed: localSelected.installed,
    active: localSelected.active,
    verified: localSelected.verified || selected.status === 'bundled',
    ...(profileConfigured === false ? { recoveryCommand: fallback } : {}),
    suggestedCommand,
    homeDir,
  });
  const preview = {
    id: selected.id,
    inputs: Object.keys(inputs),
    missing,
    fallback,
    preflight,
  };
  if (missing.length) {
    return { preview: { ...preview, reason: 'supply missing KEY=VALUE inputs' } };
  }
  coerceWorkflowInputs(inputs, selected.inputs);
  return {
    preview: { ...preview, command: suggestedCommand },
    args: [selected.id, ...Object.entries(inputs).map(([key, value]) => `${key}=${value}`)],
  };
}

const RECIPE_FILE_PATTERN = /^[a-z][a-z0-9-]{0,63}(?:\.candidate)?\.json$/;
const SKILL_FILE_PATTERN = /^[a-z][a-z0-9-]{0,63}\.json$/;

function readJsonDirectory(
  directory: string,
  pattern: RegExp,
  maxBytes?: number,
): Array<{ file: string; fullPath: string; parsed: unknown }> {
  if (!fs.existsSync(directory) || fs.lstatSync(directory).isSymbolicLink()) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => pattern.test(name))
    .sort()
    .map((file) => {
      const fullPath = path.join(directory, file);
      return { file, fullPath, parsed: readJsonSafe(fullPath, maxBytes) };
    });
}

export function reviewedPatterns(homeDir: string, patterns: Array<{ id: string; host: string }>) {
  type Review = { id: string; kind: 'recipe' | 'skill'; status: 'active' | 'candidate' };
  const links = new Map<string, Review[]>();
  if (!patterns.length) return links;
  const sites = new Map(patterns.map(({ id, host }) => [id, host]));
  const imports = readJsonSafe(path.join(homeDir, 'import-provenance.json'));
  const imported = (id: string) =>
    !!imports && typeof imports === 'object' && Object.prototype.hasOwnProperty.call(imports, id);
  function link(review: Review, domains: unknown, curation: unknown) {
    if (!Array.isArray(domains) || !curation) return;
    let references: string[];
    try {
      references = parseAgentCuration(curation).suggestionIds ?? [];
    } catch {
      return;
    }
    for (const id of references) {
      const host = sites.get(id);
      if (
        !host ||
        !domains.some((domain) => {
          const site = normalizeLearningHost(domain);
          return site && (host === site || host.endsWith('.' + site));
        })
      )
        continue;
      const matches = links.get(id) ?? [];
      if (
        matches.length >= 8 ||
        matches.some(
          (item) =>
            item.id === review.id && item.kind === review.kind && item.status === review.status,
        )
      )
        continue;
      matches.push(review);
      links.set(id, matches);
    }
  }
  for (const { file, parsed } of readJsonDirectory(
    recipesDirectory(homeDir),
    RECIPE_FILE_PATTERN,
    RECIPE_MAX_BYTES,
  )) {
    if (
      !isAgentCuratedRecipe(parsed) ||
      typeof parsed.id !== 'string' ||
      !RECIPE_ID_PATTERN.test(parsed.id) ||
      (file !== parsed.id + '.json' && file !== parsed.id + '.candidate.json') ||
      imported(parsed.id)
    )
      continue;
    const active =
      !file.endsWith('.candidate.json') &&
      parsed.status !== 'candidate' &&
      recipeActivationAllowed(parsed);
    link(
      { id: parsed.id, kind: 'recipe', status: active ? 'active' : 'candidate' },
      parsed.domains,
      parsed.curation,
    );
  }
  for (const { file, parsed } of readJsonDirectory(skillsDirectory(homeDir), SKILL_FILE_PATTERN)) {
    const id = file.slice(0, -5);
    if (imported(id) || !parsed || typeof parsed !== 'object') continue;
    const record = parsed as {
      id?: unknown;
      userDisabled?: unknown;
      activeVersion?: number;
      versions?: Array<{
        version?: number;
        status?: string;
        verifiedAt?: string;
        definition?: {
          id?: string;
          source?: { type?: string };
          domains?: unknown;
          curation?: unknown;
        };
      }>;
    };
    if (record.id !== id || record.userDisabled || !Array.isArray(record.versions)) continue;
    const latest = [...record.versions].reverse().find((item) => item?.status === 'candidate');
    for (const version of record.versions) {
      const definition = version?.definition;
      if (definition?.id !== id || definition.source?.type !== 'agent') continue;
      const active =
        version.status === 'active' &&
        typeof version.version === 'number' &&
        version.version === record.activeVersion &&
        typeof version.verifiedAt === 'string' &&
        Number.isFinite(Date.parse(version.verifiedAt));
      if (!active && version !== latest) continue;
      link(
        { id, kind: 'skill', status: active ? 'active' : 'candidate' },
        definition.domains,
        definition.curation,
      );
    }
  }
  return links;
}

export function loadLearnedWorkflows(
  homeDir = browserPawHome(),
  options: {
    includeCandidates?: boolean;
    includeBundled?: boolean;
    bundledDir?: string;
    kind?: LearnedWorkflowSummary['kind'];
  } = {},
): LearnedWorkflowSummary[] {
  const state = readOfficialDiscoveryState(homeDir);
  const includeBundled =
    options.kind !== 'recipe' && (options.includeBundled ?? state.autoDiscover);
  const includeCandidates = Boolean(options.includeCandidates);
  const recipesDir = recipesDirectory(homeDir);
  const skillsDir = skillsDirectory(homeDir);
  const bundledDir =
    includeBundled || includeCandidates
      ? (options.bundledDir ?? resolveBundledRecipesDirectory(homeDir))
      : undefined;
  const effectiveIncludeBundled = includeBundled;
  const cacheKey = `${homeDir}\0${includeCandidates ? 1 : 0}\0${effectiveIncludeBundled ? 1 : 0}\0${bundledDir ?? ''}\0${options.kind ?? ''}`;
  const signature = [
    directoryStamp(recipesDir, RECIPE_FILE_PATTERN),
    directoryStamp(skillsDir, SKILL_FILE_PATTERN),
    effectiveIncludeBundled || includeCandidates
      ? directoryStamp(bundledDir, SKILL_FILE_PATTERN)
      : 'bundled:off',
    fileStamp(path.join(homeDir, 'preferences.json')),
    fileStamp(path.join(homeDir, 'capability-choices.json')),
    fileStamp(path.join(homeDir, 'marketplace-cache', 'catalog.json')),
  ].join('\n');
  const cached = learnedWorkflowsCache.get(cacheKey);
  if (cached && cached.signature === signature) {
    return [...cached.workflows];
  }
  const byId = new Map<string, LearnedWorkflowSummary>();
  const suppressedBundledIds = new Set<string>();
  for (const { file, fullPath, parsed } of options.kind === 'skill'
    ? []
    : readJsonDirectory(recipesDir, RECIPE_FILE_PATTERN, 256 * 1024)) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const rec = parsed as SavedRecipe;
    if (
      typeof rec.id !== 'string' ||
      !RECIPE_ID_PATTERN.test(rec.id) ||
      !Array.isArray(rec.steps) ||
      !rec.steps.every(
        (step) => Array.isArray(step) && step.every((part) => typeof part === 'string'),
      )
    )
      continue;
    const candidateFile = file.endsWith('.candidate.json');
    if (rec.origin === 'learned' && !isAgentCuratedRecipe(rec)) continue;
    const status =
      candidateFile || rec.status === 'candidate' || !recipeActivationAllowed(rec)
        ? 'candidate'
        : 'active';
    if (status === 'candidate' && !options.includeCandidates) continue;
    if (byId.has(rec.id)) continue;
    const inputs = savedRecipeInputs(rec);
    const domains = rec.domains?.length ? rec.domains : inferDomainsFromSteps(rec.steps);
    byId.set(rec.id, {
      id: rec.id,
      kind: 'recipe',
      status,
      name: rec.name || rec.id,
      description: rec.description || `Saved BrowserPaw CLI workflow (${rec.steps.length} steps).`,
      domains,
      keywords: rec.keywords ?? [],
      routes: recipeRoutes(rec),
      inputs,
      ...(rec.notes ? { notes: rec.notes } : {}),
      command: formatRunCommand(rec.id, inputs),
      sourcePath: fullPath,
    });
  }

  if (
    options.kind !== 'recipe' &&
    fs.existsSync(skillsDir) &&
    !fs.lstatSync(skillsDir).isSymbolicLink()
  ) {
    for (const { file, fullPath, parsed } of readJsonDirectory(skillsDir, SKILL_FILE_PATTERN)) {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const record = parsed as {
        id?: string;
        activeVersion?: number;
        autoUpdatePolicy?: string;
        userDisabled?: boolean;
        versions?: Array<{
          version: number;
          status: string;
          userDisabled?: boolean;
          degraded?: boolean;
          lastError?: string;
          definition?: {
            id: string;
            name?: string;
            description?: string;
            domains?: string[];
            keywords?: string[];
            inputSchema?: unknown;
            source?: { type?: string; urls?: string[] };
            startUrl?: string;
            steps?: unknown;
          };
        }>;
      };
      if (typeof record.id !== 'string' || !Array.isArray(record.versions)) continue;
      const versions = record.versions.filter((item) => item && typeof item === 'object');
      const active = versions.find(
        (item) => item.version === record.activeVersion && item.status === 'active',
      );
      const hasUserOwnedVersion = versions.some(
        (item) => item.definition?.source?.type && item.definition.source.type !== 'builtin',
      );
      const activeIsUserOwned = Boolean(active && !isBuiltinSkillDefinition(active.definition));
      const isOfficial = isOfficialCatalogId(record.id);
      const officialChoiceBlocked = isOfficial && state.hasOfficialChoiceBlock(record.id);
      const isDisabledByUser =
        record.userDisabled === true ||
        record.autoUpdatePolicy === 'disabled' ||
        (!active &&
          versions.some(
            (item) =>
              item.status === 'disabled' &&
              (item.userDisabled === true || (item.degraded !== true && !item.lastError)),
          ));
      if (hasUserOwnedVersion || isDisabledByUser || officialChoiceBlocked) {
        suppressedBundledIds.add(record.id);
      }
      if (record.userDisabled || active?.userDisabled) {
        suppressedBundledIds.add(record.id);
        continue;
      }
      if (officialChoiceBlocked && !activeIsUserOwned) {
        continue;
      }
      const latestCandidate = [...versions].reverse().find((item) => item.status === 'candidate');
      const candidateBlockedByDiscovery =
        !active &&
        isOfficial &&
        isBuiltinSkillDefinition(latestCandidate?.definition) &&
        (!effectiveIncludeBundled ||
          officialChoiceBlocked ||
          !isOfficialCatalogId(record.id, homeDir));
      const autoDiscoverableBundled =
        !active &&
        effectiveIncludeBundled &&
        !suppressedBundledIds.has(record.id) &&
        isOfficialCatalogId(record.id, homeDir) &&
        latestCandidate?.definition &&
        isTrustedBundledReadOnlySkill(latestCandidate.definition)
          ? latestCandidate
          : undefined;
      const chosen =
        active ??
        autoDiscoverableBundled ??
        (options.includeCandidates && !candidateBlockedByDiscovery ? latestCandidate : undefined);
      if (!chosen?.definition) continue;
      if (byId.has(record.id) && chosen.status !== 'active') continue;
      const def = chosen.definition;
      const inputs = schemaToInputSpecs(def.inputSchema);
      byId.set(record.id, {
        id: record.id,
        kind: 'skill',
        status:
          chosen.status === 'active' ? 'active' : autoDiscoverableBundled ? 'bundled' : 'candidate',
        name: def.name || record.id,
        description: def.description || '',
        domains: Array.isArray(def.domains) ? def.domains : [],
        keywords: Array.isArray(def.keywords) ? def.keywords : [],
        routes: skillRoutes(def, chosen.status === 'active'),
        inputs,
        command: formatRunCommand(record.id, inputs),
        sourcePath: fullPath,
      });
    }
  }

  if (options.kind !== 'recipe' && (includeBundled || includeCandidates)) {
    if (bundledDir && fs.existsSync(bundledDir) && !fs.lstatSync(bundledDir).isSymbolicLink()) {
      for (const { fullPath, parsed } of readJsonDirectory(
        bundledDir,
        SKILL_FILE_PATTERN,
        256 * 1024,
      )) {
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const def = parsed as {
          id?: string;
          name?: string;
          description?: string;
          domains?: string[];
          keywords?: string[];
          inputSchema?: unknown;
          startUrl?: string;
          source?: { type?: string; urls?: string[] };
        };
        if (typeof def.id !== 'string' || byId.has(def.id)) continue;
        if (suppressedBundledIds.has(def.id)) continue;
        if (
          isOfficialCatalogId(def.id) &&
          (state.hasOfficialChoiceBlock(def.id) || !isOfficialCatalogId(def.id, homeDir))
        )
          continue;
        const trustedBundled = isTrustedBundledReadOnlySkill(parsed);
        if (!trustedBundled && !options.includeCandidates) continue;
        if (trustedBundled && !effectiveIncludeBundled) continue;
        const inputs = schemaToInputSpecs(def.inputSchema);
        byId.set(def.id, {
          id: def.id,
          kind: 'skill',
          status: trustedBundled ? 'bundled' : 'candidate',
          name: def.name || def.id,
          description: def.description || '',
          domains: Array.isArray(def.domains) ? def.domains : [],
          keywords: Array.isArray(def.keywords) ? def.keywords : [],
          routes: skillRoutes(def),
          inputs,
          command: formatRunCommand(def.id, inputs),
          sourcePath: fullPath,
        });
      }
    }
  }

  const statusRank = (status: LearnedWorkflowSummary['status']) =>
    status === 'active' ? 0 : status === 'bundled' ? 1 : 2;
  const workflows = [...byId.values()].sort((left, right) => {
    if (left.status !== right.status) return statusRank(left.status) - statusRank(right.status);
    return left.id.localeCompare(right.id);
  });
  setBoundedCache(
    learnedWorkflowsCache,
    cacheKey,
    { signature, workflows },
    MAX_WORKFLOWS_CACHE_ENTRIES,
  );
  return [...workflows];
}

const RECIPE_CJK_RUNS =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

function recipeTermPattern(term: string): RegExp {
  const literal = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (term.search(RECIPE_CJK_RUNS) !== -1) return new RegExp(literal, 'u');
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${literal}(?![\\p{L}\\p{M}\\p{N}])`, 'u');
}

function extractQuerySignals(query: string): { tokens: string[]; domains: string[]; raw: string } {
  const raw = query.trim().normalize('NFKC').toLowerCase();
  const tokens = new Set<string>();
  const domains = new Set<string>();

  for (const match of raw.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) {
    domains.add(match[1].toLowerCase());
  }
  for (const match of raw.matchAll(/\b([a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/gi)) {
    domains.add(match[1].toLowerCase());
  }
  const words = raw
    .replace(RECIPE_CJK_RUNS, ' $& ')
    .match(/[\p{L}\p{M}\p{N}]+(?:-[\p{L}\p{M}\p{N}]+)*/gu);
  for (const part of words ?? []) {
    tokens.add(part);
  }
  for (const [pattern, expansions] of QUERY_ALIASES) {
    if (pattern.test(raw)) {
      for (const word of expansions) {
        tokens.add(word);
        if (word.includes('.')) domains.add(word);
      }
    }
  }
  return { tokens: [...tokens], domains: [...domains], raw };
}

function mentionsSite(entry: LearnedWorkflowSummary, tokens: Set<string>) {
  return entry.domains.some((domain) => tokens.has(domain.toLowerCase().split('.').at(-2) ?? ''));
}

export function briefSearchResults(query: string, homeDir = browserPawHome()) {
  if (/^https?:\/\/\S+$/i.test(query) && URL.canParse(query)) {
    return [
      ...indexedRouteMatches(query, homeDir).map(({ command }) => command),
      'browserpaw open URL --observe',
    ];
  }
  const signals = extractQuerySignals(query);
  const tokens = new Set(signals.tokens);
  const native = searchCommands(query);
  const exact = native.filter(({ name }) => {
    const { keywords } = COMMANDS[name] as CommandSpec;
    return (
      name === signals.raw || keywords?.some((keyword) => keyword.toLowerCase() === signals.raw)
    );
  });
  const commands = (exact.length ? exact : native).map(({ usage }) => usage);
  const matches = matchLearnedWorkflows(
    loadLearnedWorkflows(homeDir, {
      includeBundled: readOfficialDiscoveryState(homeDir).autoDiscover,
    }),
    { query },
  );
  const named = matches.filter((entry) => mentionsSite(entry, tokens));
  const readers = (named.length ? named : matches).map(({ command }) => command);
  if (!commands.length && tokens.has('download')) {
    const discovery = tokens.has('video') || tokens.has('media') ? ['browserpaw text --media'] : [];
    return [...discovery, `browserpaw ${COMMANDS.download.usage}`, ...readers];
  }
  if (!commands.length) return readers;
  if (named.length && tokens.has('search')) return [readers[0], ...commands, ...readers.slice(1)];
  return [commands[0], ...readers, ...commands.slice(1)];
}

export function matchLearnedWorkflows(
  entries: readonly LearnedWorkflowSummary[],
  filter: { url?: string; query?: string } = {},
): MatchedWorkflow[] {
  let pool = entries.slice();
  let actualUrl: URL | undefined;
  if (filter.url) {
    actualUrl = new URL(filter.url);
    const hostname = actualUrl.hostname.toLowerCase();
    pool = pool.filter(
      (entry) =>
        entry.routes.some((route) => domainMatchesHost(hostname, route.host)) ||
        entry.domains.some((domain) => domainMatchesHost(hostname, domain)),
    );
  }

  const query = filter.query?.trim() ?? '';
  if (!query) {
    return pool
      .map((entry) => {
        if (!actualUrl) return { ...entry, score: 1 + statusBonus(entry.status) };
        const route =
          scoreUrlRoute(entry, actualUrl) ??
          (entry.status === 'active' && entry.routes.length === 0
            ? {
                score: 1,
                urlMatch: { specificity: 'host' as const, matchedQueryKeys: [] },
                confidence: 0.25,
              }
            : undefined);
        return route
          ? { ...entry, ...route, score: route.score + statusBonus(entry.status) }
          : undefined;
      })
      .filter((entry): entry is MatchedWorkflow => entry !== undefined)
      .sort(compareMatches);
  }

  const signals = extractQuerySignals(query);
  const siteNames = new Set(signals.tokens);
  const phrasePattern = recipeTermPattern(signals.raw);
  const tokenPatterns = signals.tokens.map((token) => ({
    token,
    pattern: recipeTermPattern(token),
  }));
  const scored: MatchedWorkflow[] = [];
  for (const entry of pool) {
    const route = actualUrl ? scoreUrlRoute(entry, actualUrl) : undefined;
    let score = route?.score ?? 0;
    const idLower = entry.id.toLowerCase();
    const nameLower = entry.name.toLowerCase();
    const descLower = `${entry.description} ${entry.notes ?? ''}`.toLowerCase();
    const keywordsLower = entry.keywords.map((item) => item.toLowerCase());
    const domainsLower = entry.domains.map((item) => item.toLowerCase());

    if (mentionsSite(entry, siteNames)) score += 100;
    if (idLower === signals.raw) score += 100;
    else if (nameLower === signals.raw || keywordsLower.includes(signals.raw)) score += 60;
    else if (
      signals.raw.length >= 2 &&
      (phrasePattern.test(idLower) ||
        phrasePattern.test(nameLower) ||
        keywordsLower.some(
          (keyword) =>
            phrasePattern.test(keyword) ||
            (keyword.search(RECIPE_CJK_RUNS) !== -1 &&
              recipeTermPattern(keyword).test(signals.raw)),
        ))
    ) {
      score += 24;
    }

    for (const domain of signals.domains) {
      if (domainsLower.some((candidate) => domainMatchesHost(domain, candidate))) {
        score += 30;
      }
    }

    let descriptionScore = 0;
    for (const { token, pattern } of tokenPatterns) {
      if (idLower === token || keywordsLower.includes(token)) score += 16;
      else if (domainsLower.some((candidate) => domainMatchesHost(token, candidate))) score += 20;
      else if (
        token.length >= 2 &&
        (pattern.test(idLower) ||
          pattern.test(nameLower) ||
          keywordsLower.some((keyword) => pattern.test(keyword)))
      ) {
        score += 10;
      } else if (token.length >= 2 && pattern.test(descLower)) {
        descriptionScore += 5;
      }
    }

    if (score > 0) {
      scored.push({
        ...entry,
        ...route,
        score: score + descriptionScore + statusBonus(entry.status),
      });
    }
  }

  return scored.sort(compareMatches);
}

function statusBonus(status: LearnedWorkflowSummary['status']): number {
  return status === 'active' ? 2 : status === 'bundled' ? 1 : 0;
}

function compareMatches(left: MatchedWorkflow, right: MatchedWorkflow): number {
  return right.score - left.score || left.id.localeCompare(right.id);
}

export function listLearnedWorkflows(
  homeDir = browserPawHome(),
  options: { includeCandidates?: boolean; url?: string; query?: string } = {},
) {
  const all = loadLearnedWorkflows(homeDir, { includeCandidates: options.includeCandidates });
  const workflows =
    options.url || options.query
      ? matchLearnedWorkflows(all, { url: options.url, query: options.query })
      : all;
  return {
    homeDir,
    count: workflows.length,
    workflows: workflows.map(({ sourcePath: _ignored, ...item }) => item),
    saved: workflows.filter((item) => item.kind === 'recipe').map((item) => item.id),
  };
}

export function findLearnedWorkflows(
  homeDir = browserPawHome(),
  options: { includeCandidates?: boolean; url?: string; query?: string } = {},
) {
  const all =
    !options.includeCandidates && options.url
      ? routableWorkflows(homeDir)
      : loadLearnedWorkflows(homeDir, { includeCandidates: options.includeCandidates });
  const matches = matchLearnedWorkflows(all, { url: options.url, query: options.query });
  return {
    homeDir,
    ...(options.query ? { query: options.query } : {}),
    ...(options.url ? { url: options.url } : {}),
    count: matches.length,
    matches: matches.map(({ sourcePath: _ignored, ...item }) => item),
  };
}

export function parseRecipeKeyValues(operands: readonly string[]): Record<string, string> {
  const inputs: Record<string, string> = Object.create(null);
  for (const part of operands) {
    const index = part.indexOf('=');
    if (index < 1) throw new Error('Recipe inputs use KEY=VALUE.');
    inputs[part.slice(0, index)] = part.slice(index + 1);
  }
  return inputs;
}

export function coerceWorkflowInputs(
  raw: Record<string, string>,
  specs: Record<string, RecipeInputSpec> = {},
): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null);
  const rejectsUndeclared = Object.keys(specs).length > 0;
  for (const [key, spec] of Object.entries(specs)) {
    if (typeof spec.pattern !== 'string') continue;
    if (spec.pattern.length > MAX_INPUT_PATTERN_LENGTH) {
      throw new Error(
        `Recipe input ${key} pattern must be at most ${MAX_INPUT_PATTERN_LENGTH} characters.`,
      );
    }
    assertSafeRegexPattern(spec.pattern);
  }
  for (const [key, spec] of Object.entries(specs)) {
    if (!Object.prototype.hasOwnProperty.call(raw, key) && spec.default !== undefined) {
      result[key] = spec.default;
    }
  }
  for (const [key, value] of Object.entries(raw)) {
    const spec = specs[key];
    if (!spec) {
      if (rejectsUndeclared) {
        throw new Error(`Recipe input ${key} is not declared by this recipe.`);
      }
      result[key] = value;
      continue;
    }
    const type = spec.type;
    if (type === 'integer') {
      if (!/^-?\d+$/.test(value)) throw new Error(`Recipe input ${key} must be an integer.`);
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) throw new Error(`Recipe input ${key} must be an integer.`);
      result[key] = parsed;
    } else if (type === 'number') {
      if (!value.trim()) throw new Error(`Recipe input ${key} must be a number.`);
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) throw new Error(`Recipe input ${key} must be a number.`);
      result[key] = parsed;
    } else if (type === 'boolean') {
      if (value === 'true') result[key] = true;
      else if (value === 'false') result[key] = false;
      else throw new Error(`Recipe input ${key} must be true or false.`);
    } else if (type === 'object' || type === 'array') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        throw new Error(`Recipe input ${key} must be valid JSON.`);
      }
      if (
        type === 'array'
          ? !Array.isArray(parsed)
          : !parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      ) {
        throw new Error(`Recipe input ${key} must be a JSON ${type}.`);
      }
      result[key] = parsed;
    } else {
      result[key] = value;
    }
  }
  for (const [key, spec] of Object.entries(specs)) {
    if (!Object.prototype.hasOwnProperty.call(result, key) || result[key] === undefined) continue;
    const coerced = result[key];
    if (Array.isArray(spec.enum) && spec.enum.length > 0) {
      if (!spec.enum.some((option) => option === coerced)) {
        const options = spec.enum.map((option) => JSON.stringify(option)).join(', ');
        throw new Error(`Recipe input ${key} must be one of: ${options}.`);
      }
    }
    if ((spec.type === 'number' || spec.type === 'integer') && typeof coerced === 'number') {
      if (typeof spec.minimum === 'number' && coerced < spec.minimum) {
        throw new Error(`Recipe input ${key} must be at least ${spec.minimum}.`);
      }
      if (typeof spec.maximum === 'number' && coerced > spec.maximum) {
        throw new Error(`Recipe input ${key} must be at most ${spec.maximum}.`);
      }
    }
    if ((spec.type === 'string' || spec.type === undefined) && typeof coerced === 'string') {
      if (typeof spec.minLength === 'number' && coerced.length < spec.minLength) {
        throw new Error(`Recipe input ${key} must be at least ${spec.minLength} character(s).`);
      }
      if (typeof spec.maxLength === 'number' && coerced.length > spec.maxLength) {
        throw new Error(`Recipe input ${key} must be at most ${spec.maxLength} character(s).`);
      }
      if (typeof spec.pattern === 'string' && spec.pattern.length > 0) {
        let pattern: RegExp;
        try {
          pattern = new RegExp(spec.pattern);
        } catch {
          throw new Error(`Recipe input ${key} has an invalid pattern and cannot be validated.`);
        }
        if (!pattern.test(coerced)) {
          throw new Error(`Recipe input ${key} does not match the required pattern.`);
        }
      }
    }
  }
  for (const [key, spec] of Object.entries(specs)) {
    if (spec.required !== true) continue;
    if (
      !Object.prototype.hasOwnProperty.call(result, key) ||
      result[key] === undefined ||
      result[key] === ''
    ) {
      throw new Error(`Recipe input ${key} is required.`);
    }
  }
  return result;
}

function assertExpandedStepSafe(templateStep: string[], expandedStep: string[], stepIndex: number) {
  const templateArgs = templateStep.map((part) =>
    part.replace(PLACEHOLDER_PATTERN, PLACEHOLDER_TOKEN),
  );
  let templateParsed: ReturnType<typeof parseCommand>;
  let expandedParsed: ReturnType<typeof parseCommand>;
  try {
    templateParsed = parseCommand(templateArgs);
  } catch (error) {
    throw new Error(
      `Recipe step ${stepIndex + 1} cannot be validated: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  try {
    expandedParsed = parseCommand(expandedStep);
  } catch (error) {
    throw new Error(
      `Recipe step ${stepIndex + 1} is invalid after input expansion: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (expandedParsed.name !== templateParsed.name) {
    throw new Error(
      `Recipe step ${stepIndex + 1} changed command from ${templateParsed.name} to ${expandedParsed.name}.`,
    );
  }
  const templateOptions = new Set(Object.keys(templateParsed.options));
  for (const key of Object.keys(expandedParsed.options)) {
    if (!templateOptions.has(key)) {
      throw new Error(
        `Recipe step ${stepIndex + 1} ${templateParsed.name} input introduced CLI option --${key}, which is not declared by the step template.`,
      );
    }
  }

  const roles = templatePartRoles(templateParsed, templateArgs);
  const terminatorIndex = templateArgs.indexOf('--');
  for (let index = 0; index < templateStep.length; index++) {
    const templatePart = templateStep[index];
    if (!ANY_PLACEHOLDER_PATTERN.test(templatePart)) continue;
    const expandedPart = expandedStep[index];
    const role = roles[index];
    const escapedByTerminator = terminatorIndex !== -1 && index > terminatorIndex;
    const optionValueSlot = role === 'option-value' || role === 'option-inline';
    if (optionValueSlot || escapedByTerminator) continue;
    if (expandedPart === '--' && templatePart !== '--') {
      throw new Error(`Recipe step ${stepIndex + 1} input introduced the -- option terminator.`);
    }
    if (expandedPart.startsWith('--')) {
      throw new Error(
        `Recipe step ${stepIndex + 1} input introduced undeclared CLI option ${expandedPart.split('=')[0]}.`,
      );
    }
    if (/^-[A-Za-z]/.test(expandedPart)) {
      throw new Error(
        `Recipe step ${stepIndex + 1} input introduced undeclared CLI option ${expandedPart[0]}${expandedPart[1]}.`,
      );
    }
  }

  if (templateParsed.name !== 'open' && templateParsed.name !== 'nav') return;
  const urlIndex = roles.findIndex(
    (role, index) => index >= templateParsed.name.split(' ').length && role === 'operand',
  );
  if (urlIndex === -1) return;
  const templateUrlPart = templateStep[urlIndex];
  if (!STANDALONE_PLACEHOLDER_PATTERN.test(templateUrlPart.trim())) return;
  const value = expandedStep[urlIndex].trim();
  let protocol: string | undefined;
  try {
    protocol = new URL(value).protocol;
  } catch {
    throw new Error(
      `Recipe step ${stepIndex + 1} ${templateParsed.name} URL must be an absolute HTTP(S) URL.`,
    );
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error(
      `Recipe step ${stepIndex + 1} ${templateParsed.name} URL protocol ${protocol} is not allowed; use http: or https:.`,
    );
  }
}

export function expandRecipeSteps(steps: string[][], inputs: Record<string, unknown>): string[][] {
  return steps.map((step, stepIndex) => {
    const expanded = step.map((part) => {
      const embeddedInUrl =
        /^https?:\/\//i.test(part) && !STANDALONE_PLACEHOLDER_PATTERN.test(part.trim());
      return part.replace(PLACEHOLDER_PATTERN, (_match, key: string) => {
        if (!Object.prototype.hasOwnProperty.call(inputs, key) || inputs[key] === undefined) {
          throw new Error(`Missing recipe input ${key}.`);
        }
        const text =
          typeof inputs[key] === 'string' ? (inputs[key] as string) : JSON.stringify(inputs[key]);
        return embeddedInUrl ? encodeURIComponent(text) : text;
      });
    });
    assertExpandedStepSafe(step, expanded, stepIndex);
    return expanded;
  });
}

export function inspectLearnedWorkflow(
  id: string,
  homeDir = browserPawHome(),
  bundledDir?: string,
  preferActive = false,
  kind?: LearnedWorkflowSummary['kind'],
): { summary: LearnedWorkflowSummary; definition: unknown } | undefined {
  if (!RECIPE_ID_PATTERN.test(id)) {
    throw new Error(
      'Recipe ID must begin with a lowercase letter and contain only letters, digits, or hyphens.',
    );
  }
  const active = preferActive
    ? loadLearnedWorkflows(homeDir, {
        includeCandidates: false,
        includeBundled: false,
        bundledDir,
        kind,
      }).find((item) => item.id === id)
    : undefined;
  const candidatePath = candidateRecipeFilePath(id, homeDir);
  const candidate =
    active || kind === 'skill' ? undefined : readJsonSafe(candidatePath, 256 * 1024);
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    const recipe = validateSavedRecipe(candidate);
    const inputs = savedRecipeInputs(recipe);
    return {
      summary: {
        id: recipe.id,
        kind: 'recipe',
        status: 'candidate',
        name: recipe.name || recipe.id,
        description:
          recipe.description || `Saved BrowserPaw CLI workflow (${recipe.steps.length} steps).`,
        domains: recipe.domains?.length ? recipe.domains : inferDomainsFromSteps(recipe.steps),
        keywords: recipe.keywords ?? [],
        routes: recipeRoutes(recipe),
        inputs,
        ...(recipe.notes ? { notes: recipe.notes } : {}),
        command: formatRunCommand(recipe.id, inputs),
        sourcePath: candidatePath,
      },
      definition: recipe,
    };
  }
  const summary =
    active ??
    loadLearnedWorkflows(homeDir, { includeCandidates: true, bundledDir, kind }).find(
      (item) => item.id === id,
    );
  if (!summary) return undefined;
  return { summary, definition: readWorkflowDefinition(summary) };
}

function readWorkflowDefinition(summary: LearnedWorkflowSummary): unknown {
  const raw = readJsonSafe(summary.sourcePath);
  if (
    summary.kind === 'skill' &&
    raw &&
    typeof raw === 'object' &&
    Array.isArray((raw as { versions?: unknown[] }).versions)
  ) {
    const record = raw as {
      activeVersion?: number;
      versions: Array<{ version: number; status: string; definition: unknown; evidence?: unknown }>;
    };
    const versions = record.versions.filter((item) => item && typeof item === 'object');
    const selected =
      versions.find((item) => item.version === record.activeVersion) ??
      versions[versions.length - 1];
    return selected?.definition ?? raw;
  }
  return raw;
}

export function patchSavedRecipe(
  id: string,
  stepIndex: unknown,
  args: unknown,
  homeDir = browserPawHome(),
): SavedRecipe {
  const index =
    typeof stepIndex === 'number'
      ? stepIndex
      : typeof stepIndex === 'string' && /^\d+$/.test(stepIndex)
        ? Number(stepIndex)
        : NaN;
  return withRecipeLock(id, homeDir, () => {
    const activePath = savedRecipeFilePath(id, homeDir);
    const active = readJsonSafe(activePath, 256 * 1024);
    const candidatePath = candidateRecipeFilePath(id, homeDir);
    const candidate = readJsonSafe(candidatePath, 256 * 1024);
    const source = candidate ?? active;
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      throw new Error(`Unknown saved recipe: ${id}.`);
    }
    const recipe = validateSavedRecipe(source);
    if (!Number.isSafeInteger(index) || index < 0 || index >= recipe.steps.length) {
      throw new Error(`Recipe step index must be from 0 to ${recipe.steps.length - 1}.`);
    }
    if (!Array.isArray(args) || !args.length || args.some((part) => typeof part !== 'string')) {
      throw new Error('Replacement step must be a command argument array.');
    }
    const steps = recipe.steps.map((step, current) =>
      current === index ? [...(args as string[])] : step,
    );
    const patched = validateSavedRecipe({
      ...recipe,
      status: 'candidate',
      steps,
      verifiedAt: undefined,
    });
    const serialized = serializeSavedRecipe(patched);
    ensureDirectory(recipesDirectory(homeDir));
    atomicWrite(candidatePath, serialized);
    return patched;
  });
}

export function showLearnedWorkflow(
  id: string,
  homeDir = browserPawHome(),
  bundledDir?: string,
  kind?: LearnedWorkflowSummary['kind'],
): { summary: Omit<LearnedWorkflowSummary, 'sourcePath'>; definition: unknown } | undefined {
  const inspected = inspectLearnedWorkflow(id, homeDir, bundledDir, false, kind);
  if (!inspected) return undefined;
  const { sourcePath: _ignored, ...summary } = inspected.summary;
  return { summary, definition: inspected.definition };
}

export function syncLearnedRouting(
  homeDir = browserPawHome(),
  extraSkillPaths: readonly string[] = [],
): RoutingSyncResult {
  const state = readOfficialDiscoveryState(homeDir);
  const activeWorkflows = routableWorkflows(homeDir);
  const capabilitySummary = buildCapabilitySummaryFromState({
    pureCore: !state.autoDiscover,
    activeWorkflowCount: activeWorkflows.length,
    routableWorkflowCount: activeWorkflows.length,
  });
  const indexPath = path.join(homeDir, 'learned-index.json');
  ensureDirectory(homeDir);
  atomicWrite(
    indexPath,
    `${JSON.stringify(
      {
        version: 1,
        updatedAt: new Date().toISOString(),
        homeDir,
        capabilitySummary,
        workflows: activeWorkflows.map(({ sourcePath: _ignored, ...item }) => item),
      },
      null,
      2,
    )}\n`,
  );

  const installation = readJson(path.join(homeDir, 'installation.json')) as
    { skillPath?: string; skillPaths?: string[] } | undefined;
  const candidates = new Set<string>();
  for (const candidate of [
    ...(Array.isArray(installation?.skillPaths) ? installation.skillPaths : []),
    ...(typeof installation?.skillPath === 'string' ? [installation.skillPath] : []),
    ...extraSkillPaths,
  ]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      candidates.add(path.resolve(candidate));
    }
  }

  const syncedSkillPaths: string[] = [];
  for (const skillDir of candidates) {
    try {
      if (syncInstalledSkillRouting(skillDir, activeWorkflows.length)) {
        syncedSkillPaths.push(skillDir);
      }
    } catch (error) {
      if (
        error instanceof Error &&
        (error as NodeJS.ErrnoException).code === 'ERR_BROWSERPAW_SKILL_MARKERS'
      )
        throw error;
      // Skip deleted, symlinked, or non-BrowserPaw directories without interrupting learning writes.
    }
  }
  return { indexPath, workflowCount: activeWorkflows.length, syncedSkillPaths };
}
