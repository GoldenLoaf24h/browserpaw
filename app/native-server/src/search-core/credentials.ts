import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  isSearchCoreApiProvider,
  maskSecretHint,
  type SearchCoreApiProvider,
  type SearchCoreErrorCode,
  type SearchKeyProfileView,
} from 'chrome-mcp-shared';
import { atomicWrite, ensureDirectory, readJson } from '../cli-files';
import {
  PROVIDER_ENV_VARS,
  loadSearchCoreConfig,
  resolveSearchCoreHome,
  saveSearchCoreConfig,
  type StoredKeyProfileMetadata,
} from './config';
import type { OsCredentialVault } from './types';

const DPAPI_VAULT_FILE = 'search-credentials.dpapi.json';
const DPAPI_ENTROPY_B64 = Buffer.from('BrowserPaw.SearchCore.Credentials.v1', 'utf8').toString(
  'base64',
);
const BASE_RATE_LIMIT_COOLDOWN_MS = 30_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 300_000;
const AUTH_FAILURE_COOLDOWN_MS = 600_000;
const TRANSIENT_COOLDOWN_MS = 20_000;

interface DpapiVaultDiskShape {
  version: 1;
  backend: 'windows-dpapi';
  entries: Record<string, string>;
}

function dpapiVaultPath(homeDir: string): string {
  return join(resolveSearchCoreHome(homeDir), DPAPI_VAULT_FILE);
}

function readDpapiVaultDisk(homeDir: string): DpapiVaultDiskShape {
  try {
    const parsed = readJson<Partial<DpapiVaultDiskShape>>(dpapiVaultPath(homeDir));
    if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
      const cleanEntries: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed.entries)) {
        if (typeof v === 'string' && v.trim()) cleanEntries[k] = v.trim();
      }
      return { version: 1, backend: 'windows-dpapi', entries: cleanEntries };
    }
  } catch {
    // Fresh vault.
  }
  return { version: 1, backend: 'windows-dpapi', entries: {} };
}

function writeDpapiVaultDisk(homeDir: string, data: DpapiVaultDiskShape): void {
  const filePath = dpapiVaultPath(homeDir);
  ensureDirectory(dirname(filePath));
  atomicWrite(filePath, JSON.stringify(data, null, 2) + '\n');
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best-effort POSIX permission tightening; Windows inherits user profile ACLs.
  }
}

function runWindowsDpapi(mode: 'protect' | 'unprotect', payload: string): string {
  const script =
    mode === 'protect'
      ? [
          'Add-Type -AssemblyName System.Security',
          '$raw = [Console]::In.ReadToEnd()',
          '$bytes = [Text.Encoding]::UTF8.GetBytes($raw)',
          `$entropy = [Convert]::FromBase64String('${DPAPI_ENTROPY_B64}')`,
          '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
          '[Console]::Out.Write([Convert]::ToBase64String($enc))',
        ].join('; ')
      : [
          'Add-Type -AssemblyName System.Security',
          '$raw = [Console]::In.ReadToEnd().Trim()',
          '$bytes = [Convert]::FromBase64String($raw)',
          `$entropy = [Convert]::FromBase64String('${DPAPI_ENTROPY_B64}')`,
          '$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
          '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($dec))',
        ].join('; ');

  const shellBin = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  const result = spawnSync(shellBin, ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: payload,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  if (result.status !== 0) {
    throw new Error(`Windows DPAPI ${mode} failed with status ${String(result.status)}.`);
  }
  return (result.stdout || '').trim();
}

export class WindowsDpapiCredentialVault implements OsCredentialVault {
  readonly backendName = 'windows-dpapi';

  setSecret(homeDir: string, refId: string, secret: string): void {
    if (process.platform !== 'win32') {
      throw new Error('Windows DPAPI vault is only supported on Windows.');
    }
    const protectedPayload = runWindowsDpapi('protect', secret);
    const vault = readDpapiVaultDisk(homeDir);
    vault.entries[refId] = protectedPayload;
    writeDpapiVaultDisk(homeDir, vault);
  }

  getSecret(homeDir: string, refId: string): string | undefined {
    if (process.platform !== 'win32') return undefined;
    const vault = readDpapiVaultDisk(homeDir);
    const ciphertext = vault.entries[refId];
    if (!ciphertext) return undefined;
    try {
      const plain = runWindowsDpapi('unprotect', ciphertext);
      return plain || undefined;
    } catch {
      return undefined;
    }
  }

  deleteSecret(homeDir: string, refId: string): void {
    const vault = readDpapiVaultDisk(homeDir);
    if (!(refId in vault.entries)) return;
    delete vault.entries[refId];
    writeDpapiVaultDisk(homeDir, vault);
  }

  listSecretIds(homeDir: string): string[] {
    return Object.keys(readDpapiVaultDisk(homeDir).entries);
  }
}

export class InMemoryCredentialVault implements OsCredentialVault {
  readonly backendName = 'memory-test-vault';
  private readonly store = new Map<string, string>();

  private key(homeDir: string, refId: string): string {
    return `${resolveSearchCoreHome(homeDir)}::${refId}`;
  }

  setSecret(homeDir: string, refId: string, secret: string): void {
    this.store.set(this.key(homeDir, refId), secret);
  }

  getSecret(homeDir: string, refId: string): string | undefined {
    return this.store.get(this.key(homeDir, refId));
  }

  deleteSecret(homeDir: string, refId: string): void {
    this.store.delete(this.key(homeDir, refId));
  }

  listSecretIds(homeDir: string): string[] {
    const prefix = `${resolveSearchCoreHome(homeDir)}::`;
    const out: string[] = [];
    for (const full of this.store.keys()) {
      if (full.startsWith(prefix)) out.push(full.slice(prefix.length));
    }
    return out;
  }

  clear(): void {
    this.store.clear();
  }
}

const defaultWindowsVault = new WindowsDpapiCredentialVault();

export function resolveCredentialVault(vault?: OsCredentialVault): OsCredentialVault {
  if (vault) return vault;
  return defaultWindowsVault;
}

export interface ResolvedApiKeyCandidate {
  id: string;
  provider: SearchCoreApiProvider;
  label: string;
  storage: 'os_credential_store' | 'env_fallback';
  secret: string;
}

export function redactSearchSecrets(message: string, secrets: readonly string[]): string {
  let sanitized = message;
  for (const raw of secrets) {
    const secret = raw?.trim();
    if (!secret || secret.length < 4) continue;
    sanitized = sanitized.split(secret).join('<redacted>');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      sanitized = sanitized.split(encoded).join('<redacted>');
    }
  }
  return sanitized.replace(
    /(Bearer\s+|x-api-key[:=]\s*|x-subscription-token[:=]\s*|api_key["']?\s*[:=]\s*["']?)([^\s"',;]+)/gi,
    '$1<redacted>',
  );
}

export function addApiKeyProfile(options: {
  provider: SearchCoreApiProvider;
  label: string;
  secret: string;
  homeDir?: string;
  vault?: OsCredentialVault;
  now?: () => number;
}): SearchKeyProfileView {
  if (!isSearchCoreApiProvider(options.provider)) {
    throw new Error(`Unsupported API search provider: ${String(options.provider)}`);
  }
  const secret = options.secret.trim();
  if (!secret || secret.length < 4) {
    throw new Error('API key must be at least 4 characters long.');
  }
  const label = options.label.trim().slice(0, 64) || `${options.provider} key`;
  const home = resolveSearchCoreHome(options.homeDir);
  const vault = resolveCredentialVault(options.vault);
  const nowIso = new Date((options.now ?? Date.now)()).toISOString();
  const id = `key_${options.provider}_${randomBytes(6).toString('hex')}`;

  vault.setSecret(home, id, secret);
  const config = loadSearchCoreConfig(home);
  const metadata: StoredKeyProfileMetadata = {
    id,
    provider: options.provider,
    label,
    enabled: true,
    maskedHint: maskSecretHint(secret),
    health: 'healthy',
    consecutiveFailures: 0,
    createdAt: nowIso,
  };
  config.keys.push(metadata);
  saveSearchCoreConfig(config, home);

  return {
    ...metadata,
    storage: 'os_credential_store',
  };
}

export function toggleApiKeyProfile(options: {
  keyId: string;
  enabled: boolean;
  homeDir?: string;
}): StoredKeyProfileMetadata {
  const home = resolveSearchCoreHome(options.homeDir);
  const config = loadSearchCoreConfig(home);
  const target = config.keys.find((item) => item.id === options.keyId);
  if (!target) {
    throw new Error(`API key profile not found: ${options.keyId}`);
  }
  target.enabled = options.enabled;
  if (options.enabled && target.health === 'disabled') {
    target.health = 'healthy';
    target.consecutiveFailures = 0;
    delete target.cooldownUntil;
  } else if (!options.enabled) {
    target.health = 'disabled';
  }
  saveSearchCoreConfig(config, home);
  return target;
}

export function removeApiKeyProfile(options: {
  keyId: string;
  homeDir?: string;
  vault?: OsCredentialVault;
}): boolean {
  const home = resolveSearchCoreHome(options.homeDir);
  const vault = resolveCredentialVault(options.vault);
  const config = loadSearchCoreConfig(home);
  const index = config.keys.findIndex((item) => item.id === options.keyId);
  if (index === -1) return false;
  config.keys.splice(index, 1);
  vault.deleteSecret(home, options.keyId);
  saveSearchCoreConfig(config, home);
  return true;
}

export function removeProviderKeyProfiles(options: {
  provider: SearchCoreApiProvider;
  homeDir?: string;
  vault?: OsCredentialVault;
}): number {
  const home = resolveSearchCoreHome(options.homeDir);
  const vault = resolveCredentialVault(options.vault);
  const config = loadSearchCoreConfig(home);
  const removed = config.keys.filter((item) => item.provider === options.provider);
  if (removed.length === 0) return 0;
  for (const item of removed) {
    vault.deleteSecret(home, item.id);
  }
  config.keys = config.keys.filter((item) => item.provider !== options.provider);
  saveSearchCoreConfig(config, home);
  return removed.length;
}

export function selectOrderedApiKeyCandidates(options: {
  provider: SearchCoreApiProvider;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  vault?: OsCredentialVault;
  nowMs?: number;
  excludeIds?: ReadonlySet<string>;
}): {
  candidates: ResolvedApiKeyCandidate[];
  allSecrets: string[];
  hasCoolingDownKeys: boolean;
  hasAuthFailedKeys: boolean;
} {
  const home = resolveSearchCoreHome(options.homeDir);
  const env = options.env ?? process.env;
  const vault = resolveCredentialVault(options.vault);
  const nowMs = options.nowMs ?? Date.now();
  const exclude = options.excludeIds ?? new Set<string>();
  const config = loadSearchCoreConfig(home);

  const storedForProvider = config.keys.filter(
    (item) => item.provider === options.provider && item.enabled,
  );
  const eligibleMeta: StoredKeyProfileMetadata[] = [];
  const allSecrets: string[] = [];
  let hasCoolingDownKeys = false;
  let hasAuthFailedKeys = false;

  for (const item of storedForProvider) {
    const secret = vault.getSecret(home, item.id);
    if (secret) allSecrets.push(secret);
    if (exclude.has(item.id)) continue;
    const cooldownTs = item.cooldownUntil ? Date.parse(item.cooldownUntil) : 0;
    if (cooldownTs > nowMs) {
      if (item.health === 'auth_failed') hasAuthFailedKeys = true;
      else hasCoolingDownKeys = true;
      continue;
    }
    if (!secret) continue;
    eligibleMeta.push(item);
  }

  // Health-weighted + round-robin ordering: fewest consecutive failures first,
  // then least-recently-used timestamp, then deterministic creation order.
  eligibleMeta.sort((left, right) => {
    if (left.consecutiveFailures !== right.consecutiveFailures) {
      return left.consecutiveFailures - right.consecutiveFailures;
    }
    const leftUsed = left.lastUsedAt ? Date.parse(left.lastUsedAt) : 0;
    const rightUsed = right.lastUsedAt ? Date.parse(right.lastUsedAt) : 0;
    if (leftUsed !== rightUsed) return leftUsed - rightUsed;
    const leftCreated = left.createdAt ? Date.parse(left.createdAt) : 0;
    const rightCreated = right.createdAt ? Date.parse(right.createdAt) : 0;
    if (leftCreated !== rightCreated) return leftCreated - rightCreated;
    return left.id.localeCompare(right.id);
  });

  const candidates: ResolvedApiKeyCandidate[] = [];
  for (const item of eligibleMeta) {
    const secret = vault.getSecret(home, item.id);
    if (!secret) continue;
    candidates.push({
      id: item.id,
      provider: options.provider,
      label: item.label,
      storage: 'os_credential_store',
      secret,
    });
  }

  const envVar = PROVIDER_ENV_VARS[options.provider];
  const envSecret = typeof env[envVar] === 'string' ? env[envVar]!.trim() : '';
  if (envSecret) {
    allSecrets.push(envSecret);
    const envId = `env:${options.provider}`;
    if (!exclude.has(envId)) {
      candidates.push({
        id: envId,
        provider: options.provider,
        label: `${envVar} (env fallback)`,
        storage: 'env_fallback',
        secret: envSecret,
      });
    }
  }

  return { candidates, allSecrets, hasCoolingDownKeys, hasAuthFailedKeys };
}

export function recordApiKeySuccess(options: {
  keyId: string;
  homeDir?: string;
  nowMs?: number;
}): void {
  if (options.keyId.startsWith('env:')) return;
  const home = resolveSearchCoreHome(options.homeDir);
  const config = loadSearchCoreConfig(home);
  const item = config.keys.find((entry) => entry.id === options.keyId);
  if (!item) return;
  item.consecutiveFailures = Math.max(0, item.consecutiveFailures - 1);
  item.health = item.enabled ? 'healthy' : 'disabled';
  delete item.cooldownUntil;
  if (item.consecutiveFailures === 0) delete item.lastErrorCode;
  item.lastUsedAt = new Date(options.nowMs ?? Date.now()).toISOString();
  saveSearchCoreConfig(config, home);
}

export function recordApiKeyFailure(options: {
  keyId: string;
  code: SearchCoreErrorCode;
  retryAfterMs?: number;
  homeDir?: string;
  nowMs?: number;
}): void {
  if (options.keyId.startsWith('env:')) return;
  const home = resolveSearchCoreHome(options.homeDir);
  const config = loadSearchCoreConfig(home);
  const item = config.keys.find((entry) => entry.id === options.keyId);
  if (!item) return;
  const nowMs = options.nowMs ?? Date.now();
  item.consecutiveFailures += 1;
  item.lastUsedAt = new Date(nowMs).toISOString();
  item.lastErrorCode = options.code;

  if (options.code === 'AUTH_FAILED') {
    item.health = 'auth_failed';
    item.cooldownUntil = new Date(nowMs + AUTH_FAILURE_COOLDOWN_MS).toISOString();
  } else if (options.code === 'RATE_LIMITED') {
    item.health = 'cooldown';
    const expMs = Math.min(
      MAX_RATE_LIMIT_COOLDOWN_MS,
      BASE_RATE_LIMIT_COOLDOWN_MS * Math.pow(2, Math.min(4, item.consecutiveFailures - 1)),
    );
    const cooldownMs = Math.max(expMs, options.retryAfterMs ?? 0);
    item.cooldownUntil = new Date(
      nowMs + Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, cooldownMs),
    ).toISOString();
  } else if (item.consecutiveFailures >= 2) {
    item.health = 'cooldown';
    item.cooldownUntil = new Date(nowMs + TRANSIENT_COOLDOWN_MS).toISOString();
  }
  saveSearchCoreConfig(config, home);
}
