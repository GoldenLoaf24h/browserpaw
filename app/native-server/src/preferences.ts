import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type {
  CapabilityChoiceRecord,
  CapabilityStableSource,
  CapabilityUserChoiceState,
  NativePreferences,
} from 'chrome-mcp-shared';
import { isPrivateOrBlockedIp } from './file-handler';
import { browserPawHome } from './learned-recipes';
import { acquireLock, assertNoLinks, atomicWrite, ensureDirectory } from './cli-files';

const MAX_PREFERENCES_BYTES = 64 * 1024;
const MAX_CHOICES_BYTES = 256 * 1024;

export const DEFAULT_NATIVE_PREFERENCES: NativePreferences = {
  autoDiscoverOfficialPlugins: true,
  pureCore: false,
  mirrorEnabled: false,
};

export type PreferencesReadResult =
  | { status: 'missing'; preferences: NativePreferences }
  | { status: 'valid'; preferences: NativePreferences; raw: Record<string, unknown> }
  | { status: 'error'; preferences: NativePreferences; error: string };

export function preferencesPath(homeDir = browserPawHome()): string {
  return path.join(homeDir, 'preferences.json');
}

function readJsonObject(file: string, limit: number): Record<string, unknown> | undefined {
  const dir = path.dirname(file);
  assertNoLinks(dir);
  const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat && !dirStat.isDirectory()) throw new Error('Expected parent directory.');
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return undefined;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile())
    throw new Error('Expected a regular, non-link file.');
  if (stat.size > limit) throw new Error(`File exceeds the ${limit} byte limit.`);
  const text = fs.readFileSync(file, 'utf8');
  if (Buffer.byteLength(text, 'utf8') > limit)
    throw new Error(`File exceeds the ${limit} byte limit.`);
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('Expected a JSON object.');
  return parsed as Record<string, unknown>;
}

function readError(file: string, error: unknown): string {
  // JSON parser messages may contain fragments of private settings.
  const message = error instanceof SyntaxError ? 'Invalid JSON.' : (error as Error).message;
  return `Cannot read ${path.basename(file)}: ${message}`;
}

function writeJsonObject(file: string, value: object, limit: number): void {
  const data = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(data) > limit)
    throw new Error(`${path.basename(file)} exceeds the ${limit} byte limit.`);
  atomicWrite(file, data);
}

/**
 * Accepts only credential-free HTTPS mirror bases whose host is not loopback or
 * a private network address. Returns the normalized base, or undefined.
 */
export function validateCustomMirrorBase(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:') return undefined;
  if (url.username || url.password) return undefined;
  if (url.search || url.hash) return undefined;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return undefined;
  if (host === 'localhost' || host.endsWith('.localhost')) return undefined;
  if (net.isIP(host) && isPrivateOrBlockedIp(host)) return undefined;
  return trimmed;
}

export function assertValidCustomMirrorBase(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('Custom mirror base must be a non-empty HTTPS URL.');
  }
  const normalized = validateCustomMirrorBase(value);
  if (!normalized) {
    throw new Error(
      'Custom mirror base must be an HTTPS URL without credentials that does not target localhost or a private network host.',
    );
  }
  return normalized;
}

export function readNativePreferencesResult(homeDir = browserPawHome()): PreferencesReadResult {
  const file = preferencesPath(homeDir);
  try {
    const raw = readJsonObject(file, MAX_PREFERENCES_BYTES);
    if (!raw) return { status: 'missing', preferences: { ...DEFAULT_NATIVE_PREFERENCES } };
    const autoDiscoverOfficialPlugins =
      typeof raw.autoDiscoverOfficialPlugins === 'boolean'
        ? raw.autoDiscoverOfficialPlugins
        : raw.pureCore !== true;
    const preferences: NativePreferences = {
      autoDiscoverOfficialPlugins,
      pureCore: !autoDiscoverOfficialPlugins,
      mirrorEnabled: raw.mirrorEnabled === true,
    };
    const customMirrorBase = validateCustomMirrorBase(raw.customMirrorBase);
    if (customMirrorBase) preferences.customMirrorBase = customMirrorBase;
    return { status: 'valid', preferences, raw };
  } catch (error) {
    return {
      status: 'error',
      preferences: { autoDiscoverOfficialPlugins: false, pureCore: true, mirrorEnabled: false },
      error: readError(file, error),
    };
  }
}

export function readNativePreferences(homeDir = browserPawHome()): NativePreferences {
  return readNativePreferencesResult(homeDir).preferences;
}

export function writeNativePreferences(
  homeDir: string,
  patch: Partial<NativePreferences>,
): NativePreferences {
  const result = readNativePreferencesResult(homeDir);
  if (result.status === 'error') throw new Error(`Refusing to overwrite: ${result.error}`);
  const next = result.preferences;
  for (const key of ['autoDiscoverOfficialPlugins', 'pureCore', 'mirrorEnabled'] as const) {
    if (Object.prototype.hasOwnProperty.call(patch, key) && typeof patch[key] !== 'boolean')
      throw new Error(`Preference ${key} must be a boolean.`);
  }
  next.autoDiscoverOfficialPlugins =
    patch.autoDiscoverOfficialPlugins ?? !(patch.pureCore ?? next.pureCore);
  next.pureCore = !next.autoDiscoverOfficialPlugins;
  next.mirrorEnabled = patch.mirrorEnabled ?? next.mirrorEnabled;
  if (Object.prototype.hasOwnProperty.call(patch, 'customMirrorBase')) {
    const value = patch.customMirrorBase;
    if (value === undefined || value === '') {
      delete next.customMirrorBase;
    } else {
      next.customMirrorBase = assertValidCustomMirrorBase(value);
    }
  }

  ensureDirectory(homeDir);
  writeJsonObject(preferencesPath(homeDir), next, MAX_PREFERENCES_BYTES);
  return next;
}

export function ensureInitialPreferences(homeDir: string, _isUpgrade: boolean): NativePreferences {
  const result = readNativePreferencesResult(homeDir);
  return result.status === 'missing' ? writeNativePreferences(homeDir, {}) : result.preferences;
}

export function canonicalizeCapabilitySource(input: {
  source?: string;
  sourceLabel?: string;
  trustTier?: string;
  installSource?: string;
  sourceType?: string;
}): CapabilityStableSource {
  const sources = [
    input.trustTier,
    input.sourceLabel,
    input.source,
    input.sourceType,
    input.installSource,
  ];
  for (const source of sources) {
    if (source === 'reviewed-third-party' || source === 'imported-third-party') return source;
  }
  for (const source of sources) {
    if (source === 'learned' || source === 'agent') return 'learned';
    if (source === 'custom') return 'custom';
  }
  if (input.sourceType === 'recipe' && input.trustTier !== 'official') return 'custom';
  return sources.some(
    (value) => value && ['official', 'builtin', 'bundled', 'mirror', 'github'].includes(value),
  )
    ? 'official'
    : 'custom';
}

export function capabilityChoiceKey(source: CapabilityStableSource, capabilityId: string): string {
  return `${source}::${capabilityId}`;
}

export function capabilityChoicesPath(homeDir: string): string {
  return path.join(homeDir, 'capability-choices.json');
}

export interface CapabilityChoicesResult {
  status: 'missing' | 'valid' | 'error';
  choices: CapabilityChoiceRecord[];
  map: Map<string, CapabilityChoiceRecord>;
  error?: string;
}

const CHOICE_SOURCES: CapabilityStableSource[] = [
  'official',
  'reviewed-third-party',
  'imported-third-party',
  'learned',
  'custom',
];

function normalizeChoices(choices: CapabilityChoiceRecord[]) {
  const map = new Map<string, CapabilityChoiceRecord>();
  for (const item of choices) {
    if (
      !item ||
      !CHOICE_SOURCES.includes(item.source) ||
      typeof item.capabilityId !== 'string' ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(item.capabilityId) ||
      (item.state !== 'disabled' && item.state !== 'uninstalled') ||
      typeof item.updatedAt !== 'string' ||
      !Number.isFinite(Date.parse(item.updatedAt))
    )
      throw new Error('Invalid capability choice record.');
    const { source, capabilityId, state, updatedAt } = item;
    map.set(capabilityChoiceKey(source, capabilityId), { source, capabilityId, state, updatedAt });
  }
  return { map, choices: [...map.keys()].sort().map((key) => map.get(key)!) };
}

export function readCapabilityChoicesResult(homeDir: string): CapabilityChoicesResult {
  const file = capabilityChoicesPath(homeDir);
  try {
    const raw = readJsonObject(file, MAX_CHOICES_BYTES);
    if (!raw) return { status: 'missing', choices: [], map: new Map() };
    if (raw.version !== 1 || !Array.isArray(raw.choices))
      throw new Error('Invalid capability choices format or version.');
    const result = normalizeChoices(raw.choices);
    if (result.choices.length !== raw.choices.length)
      throw new Error('Duplicate capability choice records.');
    return { status: 'valid', ...result };
  } catch (error) {
    return { status: 'error', choices: [], map: new Map(), error: readError(file, error) };
  }
}

export function readCapabilityChoices(homeDir: string): CapabilityChoiceRecord[] {
  return readCapabilityChoicesResult(homeDir).choices;
}

export function getCapabilityChoice(
  homeDir: string,
  source: CapabilityStableSource,
  capabilityId: string,
): CapabilityUserChoiceState | undefined {
  return readCapabilityChoicesResult(homeDir).map.get(capabilityChoiceKey(source, capabilityId))
    ?.state;
}

function updateCapabilityChoices(
  homeDir: string,
  update: (current: CapabilityChoicesResult) => CapabilityChoiceRecord[] | undefined,
): { changed: boolean; choices: CapabilityChoiceRecord[] } {
  const file = capabilityChoicesPath(homeDir);
  ensureDirectory(homeDir);
  const release = acquireLock(`${file}.lock`);
  try {
    const current = readCapabilityChoicesResult(homeDir);
    if (current.status === 'error') throw new Error(`Refusing to overwrite: ${current.error}`);
    const next = update(current);
    if (!next) return { changed: false, choices: current.choices };
    const { choices } = normalizeChoices(next);
    writeJsonObject(file, { version: 1, choices }, MAX_CHOICES_BYTES);
    return { changed: true, choices };
  } finally {
    release();
  }
}

export function writeCapabilityChoices(
  homeDir: string,
  choices: CapabilityChoiceRecord[],
): CapabilityChoiceRecord[] {
  return updateCapabilityChoices(homeDir, () => choices).choices;
}

export function setCapabilityChoice(
  homeDir: string,
  source: CapabilityStableSource,
  capabilityId: string,
  state: CapabilityUserChoiceState,
  updatedAt = new Date().toISOString(),
): CapabilityChoiceRecord[] {
  return updateCapabilityChoices(homeDir, ({ choices }) => [
    ...choices,
    { source, capabilityId, state, updatedAt },
  ]).choices;
}

export function clearCapabilityChoice(
  homeDir: string,
  source: CapabilityStableSource,
  capabilityId: string,
  onlyIfState?: CapabilityUserChoiceState,
): { changed: boolean; choices: CapabilityChoiceRecord[] } {
  return updateCapabilityChoices(homeDir, ({ choices, map }) => {
    const existing = map.get(capabilityChoiceKey(source, capabilityId));
    if (!existing || (onlyIfState && existing.state !== onlyIfState)) return undefined;
    return choices.filter((item) => item !== existing);
  });
}

export function computeChoicesSignature(homeDir: string): string {
  const result = readCapabilityChoicesResult(homeDir);
  if (result.status === 'error') return 'error';
  return `v1:${createHash('sha256').update(JSON.stringify(result.choices)).digest('hex').slice(0, 24)}`;
}
