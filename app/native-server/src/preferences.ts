import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { NativePreferences } from 'chrome-mcp-shared';
import { isPrivateOrBlockedIp } from './file-handler';
import { browserPawHome } from './learned-recipes';

const MAX_PREFERENCES_BYTES = 64 * 1024;

const { ensureDirectory, atomicWrite } = require('./cli-files.cjs') as {
  ensureDirectory(directory: string): void;
  atomicWrite(target: string, data: string): void;
};

export const DEFAULT_NATIVE_PREFERENCES: NativePreferences = {
  pureCore: false,
  mirrorEnabled: false,
};

export function preferencesPath(homeDir = browserPawHome()): string {
  return path.join(homeDir, 'preferences.json');
}

function readPreferencesFile(homeDir: string): Record<string, unknown> | undefined {
  const file = preferencesPath(homeDir);
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_PREFERENCES_BYTES)
      return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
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

export function readNativePreferences(homeDir = browserPawHome()): NativePreferences {
  const raw = readPreferencesFile(homeDir);
  if (!raw) return { ...DEFAULT_NATIVE_PREFERENCES };
  const preferences: NativePreferences = {
    pureCore: raw.pureCore === true,
    mirrorEnabled: raw.mirrorEnabled === true,
  };
  const customMirrorBase = validateCustomMirrorBase(raw.customMirrorBase);
  if (customMirrorBase) preferences.customMirrorBase = customMirrorBase;
  return preferences;
}

export function writeNativePreferences(
  homeDir: string,
  patch: Partial<NativePreferences>,
): NativePreferences {
  const next = readNativePreferences(homeDir);
  if (patch.pureCore !== undefined) {
    if (typeof patch.pureCore !== 'boolean')
      throw new Error('Preference pureCore must be a boolean.');
    next.pureCore = patch.pureCore;
  }
  if (patch.mirrorEnabled !== undefined) {
    if (typeof patch.mirrorEnabled !== 'boolean')
      throw new Error('Preference mirrorEnabled must be a boolean.');
    next.mirrorEnabled = patch.mirrorEnabled;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'customMirrorBase')) {
    const value = patch.customMirrorBase;
    if (value === undefined || value === '') {
      delete next.customMirrorBase;
    } else {
      next.customMirrorBase = assertValidCustomMirrorBase(value);
    }
  }

  const serialized = {
    pureCore: next.pureCore,
    mirrorEnabled: next.mirrorEnabled,
    ...(next.customMirrorBase ? { customMirrorBase: next.customMirrorBase } : {}),
  };
  ensureDirectory(homeDir);
  atomicWrite(preferencesPath(homeDir), `${JSON.stringify(serialized, null, 2)}\n`);
  return next;
}

export function ensureInitialPreferences(homeDir: string, isUpgrade: boolean): NativePreferences {
  const file = preferencesPath(homeDir);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isFile() && !stat.isSymbolicLink()) return readNativePreferences(homeDir);
  return writeNativePreferences(homeDir, {
    pureCore: !isUpgrade,
    mirrorEnabled: false,
  });
}
