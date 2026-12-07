import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { isPrivateOrLoopbackIp } from 'chrome-mcp-shared';
import { browserPawHome } from './learned-recipes';
import { normalizeThrottleHost } from './webfetch/throttle-registry';

const { acquireLock, assertNoLinks, atomicWrite, ensureDirectory } = require('./cli-files.cjs') as {
  acquireLock(target: string, options?: { timeoutMs?: number; retryDelayMs?: number }): () => void;
  assertNoLinks(target: string): void;
  atomicWrite(target: string, data: string): void;
  ensureDirectory(target: string): void;
};

export const SITE_MEMORY_VERSION = 1 as const;
export const SITE_MEMORY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_SITE_MEMORY_ENTRIES = 256;
export const MAX_SITE_MEMORY_BYTES = 256 * 1024;

const MAX_REASON_CHARS = 240;
const MAX_VENDOR_CHARS = 64;
const MAX_TIER_CHARS = 32;
const VALID_HOSTNAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

export type SiteMemoryVerdict = 'browser_required' | 'http_ok';
export type SiteMemoryReasonCode = 'BROWSER_FALLBACK' | 'JS_SHELL' | 'HTTP_OK';

export interface SiteMemoryEntry {
  domain: string;
  verdict: SiteMemoryVerdict;
  preferredMethod: 'browser' | 'http';
  reason: string;
  code?: SiteMemoryReasonCode;
  vendor?: string;
  httpStatus?: number;
  lastTier?: string;
  hitCount: number;
  successCount: number;
  escalationCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  expiresAt: string;
}

export interface SiteMemoryStore {
  version: typeof SITE_MEMORY_VERSION;
  updatedAt: string;
  sites: Record<string, SiteMemoryEntry>;
}

export interface RecordSiteOutcomeInput {
  hostOrUrl: string;
  verdict: SiteMemoryVerdict;
  reason: string;
  code?: SiteMemoryReasonCode;
  vendor?: string;
  httpStatus?: number;
  lastTier?: string;
}

export interface SiteMemoryEscalation {
  recommended: true;
  code: 'BROWSER_FALLBACK';
  vendor?: string;
  reason: string;
  suggestedCommand: string;
  fromMemory: true;
}

export function siteMemoryPath(homeDir = browserPawHome()): string {
  return path.join(homeDir, 'site-memory.json');
}

function siteMemoryLockPath(homeDir = browserPawHome()): string {
  return path.join(homeDir, '.site-memory.lock');
}

function emptyStore(now = Date.now()): SiteMemoryStore {
  return {
    version: SITE_MEMORY_VERSION,
    updatedAt: new Date(now).toISOString(),
    sites: {},
  };
}

/**
 * Extracts a privacy-safe, normalized bare hostname from a host or URL string.
 * Rejects schemes with credentials, loopback/localhost targets, private IP
 * literals, and malformed hostnames so paths/queries/secrets are never persisted.
 */
export function normalizeSiteHost(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;

  let candidate = trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
      if (parsed.username || parsed.password) return undefined;
      candidate = parsed.hostname;
    } catch {
      return undefined;
    }
  } else {
    if (/[@/?#\s]/.test(candidate)) return undefined;
    if (candidate.startsWith('[')) {
      const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(candidate);
      if (!bracketed) return undefined;
      if (bracketed[2] !== undefined) {
        const port = Number(bracketed[2]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
      }
      if (isIP(bracketed[1]) !== 6) return undefined;
      candidate = bracketed[1];
    } else if (isIP(candidate) !== 6) {
      const colonIndex = candidate.lastIndexOf(':');
      if (colonIndex > 0 && candidate.indexOf(':') === colonIndex) {
        const portText = candidate.slice(colonIndex + 1);
        if (!/^\d+$/.test(portText)) return undefined;
        const port = Number(portText);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
        candidate = candidate.slice(0, colonIndex);
      }
    }
  }

  const normalized = normalizeThrottleHost(candidate);
  if (!normalized || normalized.length > 253) return undefined;
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return undefined;
  const ipVersion = isIP(normalized);
  if (ipVersion === 6) {
    let canonical: string;
    try {
      canonical = new URL(`http://[${normalized}]/`).hostname.replace(/^\[|\]$/g, '');
    } catch {
      return undefined;
    }
    if (isPrivateOrLoopbackIp(canonical)) return undefined;
    return canonical;
  }
  if (ipVersion === 4) {
    if (isPrivateOrLoopbackIp(normalized)) return undefined;
    return normalized;
  }
  if (!VALID_HOSTNAME.test(normalized) || !normalized.includes('.')) return undefined;
  return normalized;
}

function sanitizeText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.slice(0, maxLength);
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function isValidIso(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function sanitizeEntry(key: string, raw: unknown): SiteMemoryEntry | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const domain = normalizeSiteHost(typeof record.domain === 'string' ? record.domain : key);
  if (!domain) return undefined;
  const verdict =
    record.verdict === 'browser_required' || record.verdict === 'http_ok'
      ? record.verdict
      : undefined;
  if (!verdict) return undefined;
  const reason =
    sanitizeText(record.reason, MAX_REASON_CHARS) ??
    (verdict === 'browser_required'
      ? 'Browser rendering or verification required.'
      : 'HTTP extraction succeeded.');
  const firstSeenAt = isValidIso(record.firstSeenAt) ? record.firstSeenAt : undefined;
  const lastSeenAt = isValidIso(record.lastSeenAt) ? record.lastSeenAt : firstSeenAt;
  const expiresAt = isValidIso(record.expiresAt) ? record.expiresAt : undefined;
  if (!firstSeenAt || !lastSeenAt || !expiresAt) return undefined;

  const code =
    record.code === 'BROWSER_FALLBACK' || record.code === 'JS_SHELL' || record.code === 'HTTP_OK'
      ? record.code
      : undefined;
  const vendor = sanitizeText(record.vendor, MAX_VENDOR_CHARS);
  const lastTier = sanitizeText(record.lastTier, MAX_TIER_CHARS);
  const httpStatus =
    typeof record.httpStatus === 'number' &&
    Number.isInteger(record.httpStatus) &&
    record.httpStatus >= 100 &&
    record.httpStatus <= 599
      ? record.httpStatus
      : undefined;

  return {
    domain,
    verdict,
    preferredMethod: verdict === 'browser_required' ? 'browser' : 'http',
    reason,
    ...(code ? { code } : {}),
    ...(vendor ? { vendor } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(lastTier ? { lastTier } : {}),
    hitCount: Math.max(1, nonNegativeInt(record.hitCount)),
    successCount: nonNegativeInt(record.successCount),
    escalationCount: nonNegativeInt(record.escalationCount),
    firstSeenAt,
    lastSeenAt,
    expiresAt,
  };
}

function readRawStore(
  homeDir: string,
  now: number,
): {
  store: SiteMemoryStore;
  corrupt: boolean;
  expiredPruned: number;
} {
  const file = siteMemoryPath(homeDir);
  try {
    assertNoLinks(file);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { store: emptyStore(now), corrupt: false, expiredPruned: 0 };
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_SITE_MEMORY_BYTES) {
      return { store: emptyStore(now), corrupt: true, expiredPruned: 0 };
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { store: emptyStore(now), corrupt: true, expiredPruned: 0 };
    }
    const raw = parsed as Record<string, unknown>;
    if (
      raw.version !== SITE_MEMORY_VERSION ||
      !raw.sites ||
      typeof raw.sites !== 'object' ||
      Array.isArray(raw.sites)
    ) {
      return { store: emptyStore(now), corrupt: true, expiredPruned: 0 };
    }
    const sites: Record<string, SiteMemoryEntry> = {};
    let expiredPruned = 0;
    for (const [key, value] of Object.entries(raw.sites as Record<string, unknown>)) {
      const entry = sanitizeEntry(key, value);
      if (!entry) continue;
      if (Date.parse(entry.expiresAt) <= now) {
        expiredPruned++;
        continue;
      }
      sites[entry.domain] = entry;
    }
    return {
      store: {
        version: SITE_MEMORY_VERSION,
        updatedAt: isValidIso(raw.updatedAt) ? raw.updatedAt : new Date(now).toISOString(),
        sites,
      },
      corrupt: false,
      expiredPruned,
    };
  } catch {
    return { store: emptyStore(now), corrupt: true, expiredPruned: 0 };
  }
}

function quarantineCorruptFile(file: string, now: number): void {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return;
    fs.renameSync(file, `${file}.corrupt.${now}`);
  } catch {
    // Best-effort quarantine only.
  }
}

function evictToLimit(sites: Record<string, SiteMemoryEntry>): Record<string, SiteMemoryEntry> {
  const entries = Object.values(sites);
  if (entries.length <= MAX_SITE_MEMORY_ENTRIES) return sites;
  entries.sort(
    (left, right) =>
      Date.parse(right.lastSeenAt) - Date.parse(left.lastSeenAt) ||
      left.domain.localeCompare(right.domain),
  );
  const kept: Record<string, SiteMemoryEntry> = {};
  for (const entry of entries.slice(0, MAX_SITE_MEMORY_ENTRIES)) {
    kept[entry.domain] = entry;
  }
  return kept;
}

function writeStoreLocked(homeDir: string, store: SiteMemoryStore, now: number): void {
  ensureDirectory(homeDir);
  const trimmed: SiteMemoryStore = {
    version: SITE_MEMORY_VERSION,
    updatedAt: new Date(now).toISOString(),
    sites: evictToLimit(store.sites),
  };
  atomicWrite(siteMemoryPath(homeDir), `${JSON.stringify(trimmed, null, 2)}\n`);
}

export function readSiteMemory(homeDir = browserPawHome(), now = Date.now()): SiteMemoryStore {
  return readRawStore(homeDir, now).store;
}

export function lookupSiteMemory(
  hostOrUrl: string,
  options: { homeDir?: string; now?: number } = {},
): SiteMemoryEntry | undefined {
  const domain = normalizeSiteHost(hostOrUrl);
  if (!domain) return undefined;
  const now = options.now ?? Date.now();
  const store = readSiteMemory(options.homeDir ?? browserPawHome(), now);
  return store.sites[domain];
}

export function recordSiteOutcome(
  input: RecordSiteOutcomeInput,
  options: { homeDir?: string; now?: number; ttlMs?: number } = {},
): SiteMemoryEntry | undefined {
  const domain = normalizeSiteHost(input.hostOrUrl);
  if (!domain) return undefined;
  const homeDir = options.homeDir ?? browserPawHome();
  const now = options.now ?? Date.now();
  const ttlMs = Math.max(60_000, Math.floor(options.ttlMs ?? SITE_MEMORY_TTL_MS));
  const nowIso = new Date(now).toISOString();
  const expiresAt = new Date(now + ttlMs).toISOString();
  const reason =
    sanitizeText(input.reason, MAX_REASON_CHARS) ??
    (input.verdict === 'browser_required'
      ? 'Browser rendering or verification required.'
      : 'HTTP extraction succeeded.');
  const vendor = sanitizeText(input.vendor, MAX_VENDOR_CHARS);
  const lastTier = sanitizeText(input.lastTier, MAX_TIER_CHARS);
  const httpStatus =
    typeof input.httpStatus === 'number' &&
    Number.isInteger(input.httpStatus) &&
    input.httpStatus >= 100 &&
    input.httpStatus <= 599
      ? input.httpStatus
      : undefined;

  try {
    ensureDirectory(homeDir);
    const unlock = acquireLock(siteMemoryLockPath(homeDir), { timeoutMs: 2_000, retryDelayMs: 25 });
    try {
      const loaded = readRawStore(homeDir, now);
      if (loaded.corrupt) quarantineCorruptFile(siteMemoryPath(homeDir), now);
      const existing = loaded.store.sites[domain];
      const next: SiteMemoryEntry = {
        domain,
        verdict: input.verdict,
        preferredMethod: input.verdict === 'browser_required' ? 'browser' : 'http',
        reason,
        ...(input.code ? { code: input.code } : {}),
        ...(input.verdict === 'browser_required' && vendor ? { vendor } : {}),
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(input.verdict === 'http_ok' && lastTier ? { lastTier } : {}),
        hitCount: (existing?.hitCount ?? 0) + 1,
        successCount: (existing?.successCount ?? 0) + (input.verdict === 'http_ok' ? 1 : 0),
        escalationCount:
          (existing?.escalationCount ?? 0) + (input.verdict === 'browser_required' ? 1 : 0),
        firstSeenAt: existing?.firstSeenAt ?? nowIso,
        lastSeenAt: nowIso,
        expiresAt,
      };
      loaded.store.sites[domain] = next;
      writeStoreLocked(homeDir, loaded.store, now);
      return next;
    } finally {
      unlock();
    }
  } catch {
    // Site memory persistence is best-effort and must never break fetch or search commands.
    return undefined;
  }
}

export function listSiteMemory(
  options: {
    homeDir?: string;
    domain?: string;
    verdict?: SiteMemoryVerdict;
    limit?: number;
    now?: number;
  } = {},
): {
  path: string;
  total: number;
  expiredPruned: number;
  summary: { browserRequired: number; httpOk: number };
  entries: SiteMemoryEntry[];
} {
  const homeDir = options.homeDir ?? browserPawHome();
  const now = options.now ?? Date.now();
  const loaded = readRawStore(homeDir, now);
  const allEntries = Object.values(loaded.store.sites).sort(
    (left, right) =>
      Date.parse(right.lastSeenAt) - Date.parse(left.lastSeenAt) ||
      left.domain.localeCompare(right.domain),
  );
  const summary = {
    browserRequired: allEntries.filter((entry) => entry.verdict === 'browser_required').length,
    httpOk: allEntries.filter((entry) => entry.verdict === 'http_ok').length,
  };
  const filtered = allEntries.filter((entry) => {
    if (options.domain && entry.domain !== options.domain) return false;
    if (options.verdict && entry.verdict !== options.verdict) return false;
    return true;
  });
  const limit =
    typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
      ? Math.min(Math.floor(options.limit), MAX_SITE_MEMORY_ENTRIES)
      : MAX_SITE_MEMORY_ENTRIES;
  return {
    path: siteMemoryPath(homeDir),
    total: filtered.length,
    expiredPruned: loaded.expiredPruned,
    summary,
    entries: filtered.slice(0, limit),
  };
}

export function clearSiteMemory(
  options: { homeDir?: string; domain?: string; now?: number } = {},
): {
  path: string;
  clearedCount: number;
  remainingCount: number;
  clearedDomains: string[];
} {
  const homeDir = options.homeDir ?? browserPawHome();
  const now = options.now ?? Date.now();
  const file = siteMemoryPath(homeDir);
  ensureDirectory(homeDir);
  const unlock = acquireLock(siteMemoryLockPath(homeDir), { timeoutMs: 2_000, retryDelayMs: 25 });
  try {
    const loaded = readRawStore(homeDir, now);
    if (loaded.corrupt) quarantineCorruptFile(file, now);
    const existingDomains = Object.keys(loaded.store.sites).sort();
    if (options.domain) {
      const hadEntry = Object.prototype.hasOwnProperty.call(loaded.store.sites, options.domain);
      if (hadEntry) {
        delete loaded.store.sites[options.domain];
        writeStoreLocked(homeDir, loaded.store, now);
      }
      return {
        path: file,
        clearedCount: hadEntry ? 1 : 0,
        remainingCount: Object.keys(loaded.store.sites).length,
        clearedDomains: hadEntry ? [options.domain] : [],
      };
    }
    const clearedDomains = existingDomains;
    if (clearedDomains.length > 0 || fs.existsSync(file)) {
      writeStoreLocked(homeDir, emptyStore(now), now);
    }
    return {
      path: file,
      clearedCount: clearedDomains.length,
      remainingCount: 0,
      clearedDomains,
    };
  } finally {
    unlock();
  }
}

export function buildSiteMemoryEscalation(
  url: string,
  entry: SiteMemoryEntry,
): SiteMemoryEscalation {
  const vendorPrefix = entry.vendor ? `${entry.vendor}: ` : '';
  return {
    recommended: true,
    code: 'BROWSER_FALLBACK',
    ...(entry.vendor ? { vendor: entry.vendor } : {}),
    reason: `Skipped HTTP fetch via local site memory (${entry.domain} — ${vendorPrefix}${entry.reason}). Pass --no-memory to retry HTTP or open in browser.`,
    suggestedCommand: `browserpaw open ${JSON.stringify(url)} --foreground`,
    fromMemory: true,
  };
}
