import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChromeProfileEntry } from 'chrome-mcp-shared';
import { atomicWrite, ensureDirectory } from './cli-files';
import { browserPawHome } from './learned-recipes';

const MAX_LOCAL_STATE_BYTES = 8 * 1024 * 1024;
const MAX_SELECTIONS_BYTES = 64 * 1024;
const PROFILE_DIR_PATTERN = /^[A-Za-z0-9 ._()-]{1,64}$/;
const SITE_KEY_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}$/;

export interface SelectedChromeProfileRecord {
  profileDirectory: string;
  profileName: string;
  updatedAt: string;
}

export type ProfileVerificationResult =
  | {
      ok: true;
      site: string;
      profile: ChromeProfileEntry;
      selection: SelectedChromeProfileRecord;
    }
  | {
      ok: false;
      site: string;
      code: 'profile_not_configured' | 'profile_unavailable';
      message: string;
      profileDirectory?: string;
    };

export function normalizeProfileSiteKey(siteOrPluginId: string): string {
  const lowered = siteOrPluginId
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
  if (
    lowered === 'xiaohongshu' ||
    lowered === 'xiaohongshu.com' ||
    lowered === 'xhslink.com' ||
    lowered.startsWith('xiaohongshu-')
  ) {
    return 'xiaohongshu';
  }
  if (SITE_KEY_PATTERN.test(lowered)) return lowered;
  return 'xiaohongshu';
}

export function isValidChromeProfileDirectory(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return false;
  return PROFILE_DIR_PATTERN.test(trimmed);
}

export function defaultChromeUserDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  if (env.BROWSERPAW_CHROME_USER_DATA_DIR?.trim()) {
    return path.resolve(env.BROWSERPAW_CHROME_USER_DATA_DIR.trim());
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(homeDir, 'AppData', 'Local');
    return path.join(localAppData, 'Google', 'Chrome', 'User Data');
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Google', 'Chrome');
  }
  return path.join(homeDir, '.config', 'google-chrome');
}

function maskEmailHint(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.includes('@')) return undefined;
  const [local, domain] = trimmed.split('@');
  if (!local || !domain) return undefined;
  const visible = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

function readRegularJson(filePath: string, maxBytes: number): Record<string, unknown> | undefined {
  try {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) {
      return undefined;
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function isRealDirectory(dirPath: string): boolean {
  try {
    const stat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
    return Boolean(stat && stat.isDirectory() && !stat.isSymbolicLink());
  } catch {
    return false;
  }
}

/**
 * Discovers eligible local Chrome Profiles strictly from Chrome's `Local State`
 * metadata and directory presence. Never reads or copies cookies, tokens, or
 * local storage from any profile directory.
 */
export function discoverChromeProfiles(options?: {
  userDataDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): ChromeProfileEntry[] {
  const userDataDir = path.resolve(
    options?.userDataDir ??
      defaultChromeUserDataDir(options?.platform, options?.env, options?.homeDir),
  );
  if (!isRealDirectory(userDataDir)) return [];

  const localState = readRegularJson(path.join(userDataDir, 'Local State'), MAX_LOCAL_STATE_BYTES);
  const profileSection =
    localState && typeof localState.profile === 'object' && localState.profile !== null
      ? (localState.profile as Record<string, unknown>)
      : undefined;
  const infoCache =
    profileSection &&
    typeof profileSection.info_cache === 'object' &&
    profileSection.info_cache !== null &&
    !Array.isArray(profileSection.info_cache)
      ? (profileSection.info_cache as Record<string, unknown>)
      : undefined;

  const entries = new Map<string, ChromeProfileEntry>();
  if (infoCache) {
    for (const [directory, rawInfo] of Object.entries(infoCache)) {
      if (!isValidChromeProfileDirectory(directory)) continue;
      if (directory === 'System Profile' || directory === 'Guest Profile') continue;
      const info =
        rawInfo && typeof rawInfo === 'object' && !Array.isArray(rawInfo)
          ? (rawInfo as Record<string, unknown>)
          : {};
      if (info.is_ephemeral === true || info.is_omitted_from_profile_list === true) continue;
      const displayName =
        (typeof info.name === 'string' && info.name.trim()) ||
        (typeof info.shortcut_name === 'string' && info.shortcut_name.trim()) ||
        (typeof info.gaia_name === 'string' && info.gaia_name.trim()) ||
        directory;
      const emailHint = maskEmailHint(info.user_name);
      const exists = isRealDirectory(path.join(userDataDir, directory));
      entries.set(directory, {
        id: directory,
        directory,
        displayName,
        ...(emailHint ? { emailHint } : {}),
        isDefault: directory === 'Default',
        exists,
      });
    }
  }

  if (entries.size === 0) {
    try {
      for (const dirent of fs.readdirSync(userDataDir, { withFileTypes: true })) {
        if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
        if (dirent.name !== 'Default' && !/^Profile \d+$/.test(dirent.name)) continue;
        entries.set(dirent.name, {
          id: dirent.name,
          directory: dirent.name,
          displayName: dirent.name,
          isDefault: dirent.name === 'Default',
          exists: true,
        });
      }
    } catch {
      // Ignore unreadable user data directories.
    }
  }

  return [...entries.values()].sort((left, right) => {
    if (left.isDefault !== right.isDefault) return left.isDefault ? -1 : 1;
    const byName = left.displayName.localeCompare(right.displayName);
    if (byName !== 0) return byName;
    return left.directory.localeCompare(right.directory);
  });
}

export function pluginProfilesPath(homeDir = browserPawHome()): string {
  return path.join(homeDir, 'plugin-profiles.json');
}

type StoredSelection = SelectedChromeProfileRecord & { scopeDigest?: string };
function scopeDigest(scope: string) {
  return createHash('sha256').update(scope).digest('hex');
}
function visibleSelection({
  profileDirectory,
  profileName,
  updatedAt,
}: StoredSelection): SelectedChromeProfileRecord {
  return { profileDirectory, profileName, updatedAt };
}

export function readPluginProfileSelections(
  homeDir = browserPawHome(),
): Record<string, SelectedChromeProfileRecord> {
  return Object.fromEntries(
    Object.entries(readStoredSelections(homeDir)).map(([site, selection]) => [
      site,
      visibleSelection(selection),
    ]),
  );
}

function readStoredSelections(homeDir = browserPawHome()): Record<string, StoredSelection> {
  const raw = readRegularJson(pluginProfilesPath(homeDir), MAX_SELECTIONS_BYTES);
  if (!raw) return {};
  const out: Record<string, StoredSelection> = {};
  for (const [site, entry] of Object.entries(raw)) {
    if (
      !SITE_KEY_PATTERN.test(site) ||
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry)
    ) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    if (!isValidChromeProfileDirectory(record.profileDirectory)) continue;
    if (
      record.scopeDigest !== undefined &&
      (typeof record.scopeDigest !== 'string' || !/^[a-f0-9]{64}$/.test(record.scopeDigest))
    )
      continue;
    out[site] = {
      ...(typeof record.scopeDigest === 'string' ? { scopeDigest: record.scopeDigest } : {}),
      profileDirectory: record.profileDirectory.trim(),
      profileName:
        typeof record.profileName === 'string' && record.profileName.trim()
          ? record.profileName.trim()
          : record.profileDirectory.trim(),
      updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
    };
  }
  return out;
}

export function getSelectedChromeProfile(
  siteOrPluginId: string,
  homeDir = browserPawHome(),
): SelectedChromeProfileRecord | null {
  const key = normalizeProfileSiteKey(siteOrPluginId);
  const selections = readPluginProfileSelections(homeDir);
  return selections[key] ?? null;
}

/**
 * Persists selection metadata and, when available, a one-way browser scope binding.
 * Refuses non-existent or invalid profiles and never copies cookies or tokens.
 */
export function setSelectedChromeProfile(options: {
  siteOrPluginId: string;
  profileDirectory: string | null;
  homeDir?: string;
  profileScope?: string;
  userDataDir?: string;
  now?: () => number;
}): { site: string; selection: SelectedChromeProfileRecord | null } {
  const home = options.homeDir ?? browserPawHome();
  const site = normalizeProfileSiteKey(options.siteOrPluginId);
  const selections = readStoredSelections(home);

  if (options.profileDirectory === null || options.profileDirectory.trim() === '') {
    delete selections[site];
    ensureDirectory(home);
    atomicWrite(pluginProfilesPath(home), `${JSON.stringify(selections, null, 2)}\n`);
    return { site, selection: null };
  }

  const directory = options.profileDirectory.trim();
  if (!isValidChromeProfileDirectory(directory)) {
    throw new Error(`Invalid Chrome profile directory: ${directory}`);
  }

  const discovered = discoverChromeProfiles({ userDataDir: options.userDataDir });
  const matched = discovered.find((entry) => entry.directory === directory);
  if (!matched || !matched.exists) {
    throw new Error(
      `Selected Chrome profile "${directory}" does not exist or could not be verified.`,
    );
  }

  const selection: SelectedChromeProfileRecord = {
    profileDirectory: matched.directory,
    profileName: matched.displayName,
    updatedAt: new Date((options.now ?? Date.now)()).toISOString(),
  };
  selections[site] = options.profileScope
    ? { ...selection, scopeDigest: scopeDigest(options.profileScope) }
    : selection;
  ensureDirectory(home);
  atomicWrite(pluginProfilesPath(home), `${JSON.stringify(selections, null, 2)}\n`);
  return { site, selection };
}

/**
 * Verifies that the user explicitly configured a valid existing Chrome Profile.
 * Never silently chooses another logged-in profile.
 */
export function verifySelectedChromeProfile(
  siteOrPluginId: string,
  options?: {
    homeDir?: string;
    userDataDir?: string;
    profileScope?: string;
  },
): ProfileVerificationResult {
  const home = options?.homeDir ?? browserPawHome();
  const site = normalizeProfileSiteKey(siteOrPluginId);
  const stored = readStoredSelections(home)[site];
  if (!stored) {
    return {
      ok: false,
      site,
      code: 'profile_not_configured',
      message:
        'No Chrome Profile is configured for Xiaohongshu. Select a Profile in BrowserPaw Settings before running this capability.',
    };
  }
  if (
    stored.scopeDigest &&
    (!options?.profileScope || stored.scopeDigest !== scopeDigest(options.profileScope))
  ) {
    return {
      ok: false,
      site,
      code: 'profile_unavailable',
      message:
        'Connect the Chrome Profile that saved this selection or select the profile again in BrowserPaw Settings.',
    };
  }
  const selection = visibleSelection(stored);
  const discovered = discoverChromeProfiles({ userDataDir: options?.userDataDir });
  const matched = discovered.find((entry) => entry.directory === selection.profileDirectory);
  if (!matched || !matched.exists) {
    return {
      ok: false,
      site,
      code: 'profile_unavailable',
      profileDirectory: selection.profileDirectory,
      message: `Configured Chrome Profile "${selection.profileDirectory}" could not be opened or verified. Select an existing Profile in BrowserPaw Settings.`,
    };
  }
  return {
    ok: true,
    site,
    profile: matched,
    selection,
  };
}
