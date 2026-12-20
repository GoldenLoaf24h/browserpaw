import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { basename, join, resolve } from 'node:path';
import {
  CLI_CLIENT_CAPABILITIES,
  CLI_HOST_CAPABILITIES,
  CLI_HOST_PROTOCOL_RANGE,
  CURRENT_VERSION,
  DEFAULT_SERVER_PORT,
  LEGACY_HOST_CLI_CAPABILITIES,
  formatProtocolRangeHeader,
  hasCapability,
  isCompatibleExtensionVersion,
  negotiateProtocol,
  summarizeNegotiation,
} from 'chrome-mcp-shared';
import {
  acquireLock,
  assertNoLinks,
  atomicWrite,
  ensureDirectory,
  renameWithRetry,
} from './cli-files';
import { redactDiagnosticText } from './diagnostic-redaction';
import { readBridgeToken } from './server/token';

export const HOST_UPDATER_SCHEMA_VERSION = 1;
export const HOST_LAUNCHER_VERSION = 1;
export const HOST_PERSISTENCE_SCHEMA_VERSION = 1;
export const HOST_LAUNCHER_MARKER = '// browserpaw-host-launcher-v1';
export const HOST_SLOT_ID_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+-[a-f0-9]{16}$/;
const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const FINGERPRINT_PATTERN = /^[a-f0-9]{16}$/;
const MAX_HISTORY_ENTRIES = 10;
const MAX_RETAINED_SLOTS = 3;
const DEFAULT_IDLE_WAIT_MS = 5000;
const DEFAULT_VERIFY_TIMEOUT_MS = 15000;
const DEFAULT_SUPPRESS_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_JSON_BYTES = 1024 * 1024;

export type HostUpdatePhase =
  | 'idle'
  | 'staged'
  | 'waiting_idle'
  | 'draining'
  | 'switching'
  | 'verifying'
  | 'committed'
  | 'rolled_back'
  | 'failed';

export interface HostSlotRecord {
  slotId: string;
  version: string;
  fingerprint: string;
  sha256: string;
  stagedAt: string;
  persistenceSchemaVersion: number;
  source?: string;
}

export interface HostSuppressedSlot {
  slotId: string;
  reason: string;
  failedAt: string;
  retryAfter?: number;
}

export interface HostUpdateAttemptRecord {
  attemptId: string;
  slotId: string;
  version: string;
  fingerprint: string;
  phase: HostUpdatePhase;
  startedAt: string;
  finishedAt?: string;
  reason?: string;
  rollbackToSlotId?: string;
  verifiedRunningPid?: number;
  verifiedExtensionBuildId?: string;
  verifiedExtensionId?: string;
}

export interface HostUpdaterState {
  schemaVersion: 1;
  phase: HostUpdatePhase;
  activeSlotId?: string;
  previousSlotId?: string;
  stagedSlotId?: string;
  pendingSlotId?: string;
  slots: Record<string, HostSlotRecord>;
  suppressedSlots: Record<string, HostSuppressedSlot>;
  launcherVersion?: number;
  pilotAutoActivate?: boolean;
  lastAttempt?: HostUpdateAttemptRecord;
  history: HostUpdateAttemptRecord[];
  updatedAt: string;
}

export interface HostIdleDetails {
  inFlightRequests: number;
  pendingNativeRequests: number;
  activeTabReservations: number;
  activeManagementOps: number;
  activeFileLeases: number;
  activeTasks: number;
  activeTaskLeases: number;
  pendingPageCreations: number;
  activeTaskDownloads: number;
  confirmationWindowActive: boolean;
  extensionConnected: boolean;
  draining: boolean;
  restarting: boolean;
  pid?: number;
  instanceId?: string;
  version?: string;
  buildFingerprint?: string;
  hostSlotId?: string;
}

export interface HostIdleSnapshot {
  idle: boolean;
  reasons: string[];
  details: HostIdleDetails;
}

export interface HostStageResult {
  staged: boolean;
  alreadyActive?: boolean;
  alreadyStaged?: boolean;
  suppressed?: boolean;
  slot?: HostSlotRecord;
  reason?: string;
  state: HostUpdaterState;
}

export interface HostActivationResult {
  ok: boolean;
  outcome:
    | 'committed'
    | 'already_active'
    | 'deferred_busy'
    | 'rolled_back'
    | 'ineligible'
    | 'suppressed'
    | 'no_candidate'
    | 'lock_busy'
    | 'failed';
  slotId?: string;
  activeSlotId?: string;
  previousSlotId?: string;
  reason?: string;
  busyReasons?: string[];
  rollbackVerified?: boolean;
  verified?: {
    pid?: number;
    instanceId?: string;
    version?: string;
    buildFingerprint?: string;
    extensionId?: string;
    extensionBuildId?: string;
    capabilitiesProbeOk: boolean;
    readOnlyTabsProbeOk: boolean;
    nativeProtocolOk: boolean;
  };
  diagnostics: RedactedHostUpdateDiagnostics;
}

export interface HostRollbackResult {
  ok: boolean;
  outcome:
    | 'rolled_back'
    | 'deferred_busy'
    | 'rollback_unverified'
    | 'no_rollback_slot'
    | 'lock_busy'
    | 'failed';
  targetSlotId?: string;
  previousActiveSlotId?: string;
  reason?: string;
  busyReasons?: string[];
  reconnected?: boolean;
  verified?: {
    pid?: number;
    instanceId?: string;
    version?: string;
    buildFingerprint?: string;
    readOnlyTabsProbeOk: boolean;
  };
  diagnostics: RedactedHostUpdateDiagnostics;
}

export interface HostLauncherUpgradeResult {
  upgraded: boolean;
  alreadyMigrated: boolean;
  launcherVersion: number;
  activeSlotId?: string;
  previousSlotId?: string;
  preservedLegacyHost: boolean;
  extensionId?: string;
}

export interface RedactedHostUpdateDiagnostics {
  schemaVersion: number;
  phase: HostUpdatePhase;
  launcherMigrated: boolean;
  launcherVersion?: number;
  pilotAutoActivate: boolean;
  activeSlotId?: string;
  activeVersion?: string;
  activeFingerprint?: string;
  previousSlotId?: string;
  previousVersion?: string;
  previousFingerprint?: string;
  stagedSlotId?: string;
  stagedVersion?: string;
  stagedFingerprint?: string;
  pendingSlotId?: string;
  suppressedCount: number;
  suppressedSlots: Array<{ slotId: string; reason: string; failedAt: string }>;
  syncPending: boolean;
  launcherFallback?: {
    failedSlotId?: string;
    fallbackSlotId?: string;
    reason?: string;
    at?: string;
  };
  lastAttempt?: {
    slotId: string;
    version: string;
    fingerprint: string;
    phase: HostUpdatePhase;
    startedAt: string;
    finishedAt?: string;
    reason?: string;
    rollbackToSlotId?: string;
  };
  slotCount: number;
}

export interface UpdaterHttpResponse {
  ok: boolean;
  status: number;
  json<T = unknown>(): Promise<T>;
  text(): Promise<string>;
}

export interface UpdaterRuntimeHooks {
  request?: (
    port: number,
    path: string,
    options: {
      method: 'GET' | 'POST';
      headers?: Record<string, string>;
      body?: string;
      timeoutMs?: number;
    },
  ) => Promise<UpdaterHttpResponse>;
  killProcess?: (pid: number) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export const HOST_LAUNCHER_SOURCE = `${HOST_LAUNCHER_MARKER}
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const hostDir = __dirname;
const versionsDir = path.join(hostDir, 'versions');
const statePath = path.join(hostDir, 'updater-state.json');
const bootPendingPath = path.join(hostDir, 'boot-pending.json');
const fallbackPath = path.join(hostDir, 'launcher-fallback.json');
const legacyHostPath = path.join(hostDir, 'host.cjs');
const SLOT_PATTERN = /^[0-9]+\\.[0-9]+\\.[0-9]+-[a-f0-9]{16}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function isSafeRegularFile(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

function isSafeDirectory(dirPath) {
  try {
    const stat = fs.lstatSync(dirPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

function readJsonFile(filePath) {
  if (!isSafeRegularFile(filePath)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return undefined;
  }
}

function writeJsonFile(filePath, data) {
  const tempPath = filePath + '.' + process.pid + '.' + Date.now() + '.tmp';
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2) + '\\n', { mode: 0o600 });
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tempPath, filePath);
        return;
      } catch (err) {
        if (!err || (err.code !== 'EPERM' && err.code !== 'EBUSY' && err.code !== 'EACCES') || attempt === 4) {
          throw err;
        }
      }
    }
  } catch {
    try { fs.rmSync(tempPath, { force: true }); } catch {}
  }
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function recordFallback(failedSlotId, fallbackSlotId, reason) {
  writeJsonFile(fallbackPath, {
    failedSlotId: failedSlotId || undefined,
    fallbackSlotId: fallbackSlotId || undefined,
    reason: String(reason || 'launcher_fallback').slice(0, 200),
    at: new Date().toISOString(),
  });
}

function resolveSlotBundle(state, slotId) {
  if (typeof slotId !== 'string' || !SLOT_PATTERN.test(slotId)) return undefined;
  if (!state || !state.slots || typeof state.slots !== 'object') return undefined;
  const record = state.slots[slotId];
  if (!record || typeof record !== 'object' || typeof record.sha256 !== 'string' || !SHA256_PATTERN.test(record.sha256)) {
    return undefined;
  }
  if (!isSafeDirectory(versionsDir)) return undefined;
  const slotDir = path.join(versionsDir, slotId);
  if (!isSafeDirectory(slotDir)) return undefined;
  const bundlePath = path.join(slotDir, 'host.cjs');
  if (!isSafeRegularFile(bundlePath)) return undefined;
  try {
    if (sha256File(bundlePath) !== record.sha256) return undefined;
  } catch {
    return undefined;
  }
  return { slotId, slotDir, bundlePath, record };
}

function boot() {
  const state = readJsonFile(statePath);
  const candidates = [];
  let pendingFailedReason = null;
  const pendingSlotId =
    state &&
    state.schemaVersion === 1 &&
    (state.phase === 'switching' || state.phase === 'verifying') &&
    typeof state.pendingSlotId === 'string' &&
    SLOT_PATTERN.test(state.pendingSlotId)
      ? state.pendingSlotId
      : undefined;
  const attemptId =
    state && state.lastAttempt && typeof state.lastAttempt.attemptId === 'string'
      ? state.lastAttempt.attemptId
      : '';

  if (pendingSlotId) {
    const bootPending = readJsonFile(bootPendingPath);
    const alreadyAttempted =
      bootPending &&
      bootPending.slotId === pendingSlotId &&
      (bootPending.attemptId || '') === attemptId &&
      typeof bootPending.attempts === 'number' &&
      bootPending.attempts >= 1;
    if (alreadyAttempted) {
      pendingFailedReason = 'candidate_boot_crash_loop';
    } else {
      writeJsonFile(bootPendingPath, {
        slotId: pendingSlotId,
        attemptId,
        attempts: 1,
        pid: process.pid,
        startedAt: new Date().toISOString(),
      });
      candidates.push({ slotId: pendingSlotId, isPending: true });
    }
  }

  if (state && state.schemaVersion === 1) {
    if (typeof state.activeSlotId === 'string' && state.activeSlotId !== pendingSlotId) {
      candidates.push({ slotId: state.activeSlotId, isPending: false });
    }
    if (
      typeof state.previousSlotId === 'string' &&
      state.previousSlotId !== pendingSlotId &&
      state.previousSlotId !== state.activeSlotId
    ) {
      candidates.push({ slotId: state.previousSlotId, isPending: false });
    }
  }

  for (const item of candidates) {
    const resolved = resolveSlotBundle(state, item.slotId);
    if (!resolved) {
      if (item.isPending && !pendingFailedReason) {
        pendingFailedReason = 'candidate_integrity_mismatch';
      }
      continue;
    }
    process.env.BROWSERPAW_HOST_SLOT_ID = resolved.slotId;
    process.env.BROWSERPAW_HOST_SLOT_DIR = resolved.slotDir;
    process.env.BROWSERPAW_HOST_BUNDLE_PATH = resolved.bundlePath;
    process.env.BROWSERPAW_HOST_LAUNCHER_VERSION = '1';
    if (pendingSlotId && !item.isPending && pendingFailedReason) {
      recordFallback(pendingSlotId, resolved.slotId, pendingFailedReason);
    }
    try {
      require(resolved.bundlePath);
      return;
    } catch (error) {
      process.stderr.write(
        'BrowserPaw launcher failed to start slot ' +
          resolved.slotId +
          ': ' +
          (error && error.message ? error.message : String(error)) +
          '\\n',
      );
      if (item.isPending && !pendingFailedReason) {
        pendingFailedReason = 'candidate_load_error';
      }
    }
  }

  if (isSafeRegularFile(legacyHostPath)) {
    delete process.env.BROWSERPAW_HOST_SLOT_ID;
    delete process.env.BROWSERPAW_HOST_SLOT_DIR;
    process.env.BROWSERPAW_HOST_BUNDLE_PATH = legacyHostPath;
    process.env.BROWSERPAW_HOST_LAUNCHER_VERSION = '1';
    if (pendingSlotId && pendingFailedReason) {
      recordFallback(pendingSlotId, 'legacy', pendingFailedReason);
    }
    require(legacyHostPath);
    return;
  }

  process.stderr.write('BrowserPaw host launcher found no valid host bundle to start.\\n');
  process.exit(1);
}

boot();
`;

export const UPGRADED_RUN_HOST_BAT = [
  '@echo off',
  'setlocal DisableDelayedExpansion',
  'for %%I in ("%~dp0..") do set "BROWSERPAW_HOME=%%~fI"',
  'set /p "NODE_EXEC="<"%~dp0node_path.txt"',
  'if not defined NODE_EXEC exit /b 1',
  'if exist "%~dp0host-launcher.cjs" (',
  '  "%NODE_EXEC%" "%~dp0host-launcher.cjs" %*',
  ') else (',
  '  "%NODE_EXEC%" "%~dp0host.cjs" %*',
  ')',
  'exit /b %ERRORLEVEL%',
  '',
].join('\r\n');

export const UPGRADED_RUN_HOST_SH = [
  '#!/bin/sh',
  'set -eu',
  'host_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)',
  'export BROWSERPAW_HOME="$(dirname -- "$host_dir")"',
  'IFS= read -r node_path < "$host_dir/node_path.txt" || [ -n "$node_path" ]',
  'if [ -f "$host_dir/host-launcher.cjs" ]; then',
  '  exec "$node_path" "$host_dir/host-launcher.cjs" "$@"',
  'fi',
  'exec "$node_path" "$host_dir/host.cjs" "$@"',
  '',
].join('\n');

export function hostDirectory(homeDir: string): string {
  return join(homeDir, 'host');
}

export function hostVersionsDirectory(homeDir: string): string {
  return join(hostDirectory(homeDir), 'versions');
}

export function hostUpdaterStatePath(homeDir: string): string {
  return join(hostDirectory(homeDir), 'updater-state.json');
}

export function hostUpdaterLockPath(homeDir: string): string {
  return join(hostDirectory(homeDir), '.updater.lock');
}

export function hostLauncherPath(homeDir: string): string {
  return join(hostDirectory(homeDir), 'host-launcher.cjs');
}

export function hostBootPendingPath(homeDir: string): string {
  return join(hostDirectory(homeDir), 'boot-pending.json');
}

export function hostLauncherFallbackPath(homeDir: string): string {
  return join(hostDirectory(homeDir), 'launcher-fallback.json');
}

export function formatHostSlotId(version: string, fingerprint: string): string {
  return `${version}-${fingerprint}`;
}

export function sha256Buffer(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function sha256FileHex(filePath: string): string {
  assertNoLinks(filePath);
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Expected a regular file: ${filePath}`);
  }
  return sha256Buffer(readFileSync(filePath));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  const compact = redactDiagnosticText(reason).replace(/\s+/g, ' ').trim();
  return compact ? compact.slice(0, 240) : undefined;
}

function defaultUpdaterState(nowIso = new Date().toISOString()): HostUpdaterState {
  return {
    schemaVersion: HOST_UPDATER_SCHEMA_VERSION,
    phase: 'idle',
    slots: {},
    suppressedSlots: {},
    pilotAutoActivate: false,
    history: [],
    updatedAt: nowIso,
  };
}

function validateSlotRecord(slotId: string, raw: unknown): HostSlotRecord | undefined {
  if (!HOST_SLOT_ID_PATTERN.test(slotId) || !isRecord(raw)) return undefined;
  const version =
    typeof raw.version === 'string' && SEMVER_PATTERN.test(raw.version) ? raw.version : undefined;
  const fingerprint =
    typeof raw.fingerprint === 'string' && FINGERPRINT_PATTERN.test(raw.fingerprint)
      ? raw.fingerprint
      : undefined;
  const sha256 =
    typeof raw.sha256 === 'string' && SHA256_HEX_PATTERN.test(raw.sha256) ? raw.sha256 : undefined;
  if (!version || !fingerprint || !sha256 || !sha256.startsWith(fingerprint)) return undefined;
  if (slotId !== formatHostSlotId(version, fingerprint)) return undefined;
  const persistenceSchemaVersion =
    typeof raw.persistenceSchemaVersion === 'number' &&
    Number.isInteger(raw.persistenceSchemaVersion) &&
    raw.persistenceSchemaVersion >= 1
      ? raw.persistenceSchemaVersion
      : HOST_PERSISTENCE_SCHEMA_VERSION;
  return {
    slotId,
    version,
    fingerprint,
    sha256,
    stagedAt: typeof raw.stagedAt === 'string' ? raw.stagedAt : new Date(0).toISOString(),
    persistenceSchemaVersion,
    ...(typeof raw.source === 'string' ? { source: raw.source } : {}),
  };
}

const VALID_PHASES = new Set<HostUpdatePhase>([
  'idle',
  'staged',
  'waiting_idle',
  'draining',
  'switching',
  'verifying',
  'committed',
  'rolled_back',
  'failed',
]);

function validateAttempt(raw: unknown): HostUpdateAttemptRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const slotId = typeof raw.slotId === 'string' ? raw.slotId : undefined;
  const version = typeof raw.version === 'string' ? raw.version : undefined;
  const fingerprint = typeof raw.fingerprint === 'string' ? raw.fingerprint : undefined;
  const phase =
    typeof raw.phase === 'string' && VALID_PHASES.has(raw.phase as HostUpdatePhase)
      ? (raw.phase as HostUpdatePhase)
      : undefined;
  const startedAt = typeof raw.startedAt === 'string' ? raw.startedAt : undefined;
  if (!slotId || !version || !fingerprint || !phase || !startedAt) return undefined;
  return {
    attemptId: typeof raw.attemptId === 'string' ? raw.attemptId : startedAt,
    slotId,
    version,
    fingerprint,
    phase,
    startedAt,
    ...(typeof raw.finishedAt === 'string' ? { finishedAt: raw.finishedAt } : {}),
    ...(typeof raw.reason === 'string' ? { reason: sanitizeReason(raw.reason) } : {}),
    ...(typeof raw.rollbackToSlotId === 'string' ? { rollbackToSlotId: raw.rollbackToSlotId } : {}),
    ...(typeof raw.verifiedRunningPid === 'number'
      ? { verifiedRunningPid: raw.verifiedRunningPid }
      : {}),
    ...(typeof raw.verifiedExtensionBuildId === 'string'
      ? { verifiedExtensionBuildId: raw.verifiedExtensionBuildId }
      : {}),
    ...(typeof raw.verifiedExtensionId === 'string'
      ? { verifiedExtensionId: raw.verifiedExtensionId }
      : {}),
  };
}

export function readHostUpdaterState(homeDir: string): HostUpdaterState {
  const statePath = hostUpdaterStatePath(homeDir);
  let stat;
  try {
    assertNoLinks(statePath);
    stat = lstatSync(statePath, { throwIfNoEntry: false });
  } catch {
    return defaultUpdaterState();
  }
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_JSON_BYTES) {
    return defaultUpdaterState();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return defaultUpdaterState();
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== HOST_UPDATER_SCHEMA_VERSION) {
    return defaultUpdaterState();
  }
  const slots: Record<string, HostSlotRecord> = {};
  if (isRecord(parsed.slots)) {
    for (const [slotId, record] of Object.entries(parsed.slots)) {
      const valid = validateSlotRecord(slotId, record);
      if (valid) slots[slotId] = valid;
    }
  }
  const suppressedSlots: Record<string, HostSuppressedSlot> = {};
  if (isRecord(parsed.suppressedSlots)) {
    for (const [slotId, entry] of Object.entries(parsed.suppressedSlots)) {
      if (!HOST_SLOT_ID_PATTERN.test(slotId) || !isRecord(entry)) continue;
      if (typeof entry.reason !== 'string' || typeof entry.failedAt !== 'string') continue;
      suppressedSlots[slotId] = {
        slotId,
        reason: sanitizeReason(entry.reason) ?? 'failed',
        failedAt: entry.failedAt,
        ...(typeof entry.retryAfter === 'number' && Number.isFinite(entry.retryAfter)
          ? { retryAfter: entry.retryAfter }
          : {}),
      };
    }
  }
  const pickSlot = (value: unknown): string | undefined =>
    typeof value === 'string' && Object.prototype.hasOwnProperty.call(slots, value)
      ? value
      : undefined;
  const phase =
    typeof parsed.phase === 'string' && VALID_PHASES.has(parsed.phase as HostUpdatePhase)
      ? (parsed.phase as HostUpdatePhase)
      : 'idle';
  const history = Array.isArray(parsed.history)
    ? parsed.history
        .map((item) => validateAttempt(item))
        .filter((item): item is HostUpdateAttemptRecord => Boolean(item))
        .slice(-MAX_HISTORY_ENTRIES)
    : [];
  const lastAttempt = validateAttempt(parsed.lastAttempt);
  return {
    schemaVersion: HOST_UPDATER_SCHEMA_VERSION,
    phase,
    ...(pickSlot(parsed.activeSlotId) ? { activeSlotId: pickSlot(parsed.activeSlotId) } : {}),
    ...(pickSlot(parsed.previousSlotId) ? { previousSlotId: pickSlot(parsed.previousSlotId) } : {}),
    ...(pickSlot(parsed.stagedSlotId) ? { stagedSlotId: pickSlot(parsed.stagedSlotId) } : {}),
    ...(pickSlot(parsed.pendingSlotId) ? { pendingSlotId: pickSlot(parsed.pendingSlotId) } : {}),
    slots,
    suppressedSlots,
    ...(typeof parsed.launcherVersion === 'number' && Number.isInteger(parsed.launcherVersion)
      ? { launcherVersion: parsed.launcherVersion }
      : {}),
    pilotAutoActivate: parsed.pilotAutoActivate === true,
    ...(lastAttempt ? { lastAttempt } : {}),
    history,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
  };
}

export function writeHostUpdaterState(homeDir: string, state: HostUpdaterState): void {
  ensureDirectory(hostDirectory(homeDir));
  const next: HostUpdaterState = {
    ...state,
    schemaVersion: HOST_UPDATER_SCHEMA_VERSION,
    history: state.history.slice(-MAX_HISTORY_ENTRIES),
    updatedAt: new Date().toISOString(),
  };
  atomicWrite(hostUpdaterStatePath(homeDir), JSON.stringify(next, null, 2) + '\n');
}

export function acquireHostUpdateLock(homeDir: string): () => void {
  ensureDirectory(hostDirectory(homeDir));
  return acquireLock(hostUpdaterLockPath(homeDir), { verifyProcessIdentity: true });
}

export function isPilotAutoActivateEnabled(homeDir: string, state?: HostUpdaterState): boolean {
  if (process.env.BROWSERPAW_NO_AUTO_UPDATE === '1') return false;
  if (process.env.BROWSERPAW_HOST_AUTO_ACTIVATE_PILOT === '0') return false;
  if (process.env.BROWSERPAW_HOST_AUTO_ACTIVATE_PILOT === '1') return true;
  const resolved = state ?? readHostUpdaterState(homeDir);
  return resolved.pilotAutoActivate === true;
}

export function isLauncherMigrated(homeDir: string): boolean {
  const dir = hostDirectory(homeDir);
  const launcherFile = hostLauncherPath(homeDir);
  try {
    assertNoLinks(launcherFile);
    const launcherStat = lstatSync(launcherFile, { throwIfNoEntry: false });
    if (!launcherStat || launcherStat.isSymbolicLink() || !launcherStat.isFile()) return false;
    const launcherText = readFileSync(launcherFile, 'utf8');
    if (!launcherText.startsWith(HOST_LAUNCHER_MARKER)) return false;
    const wrapperPath = join(dir, process.platform === 'win32' ? 'run_host.bat' : 'run_host.sh');
    assertNoLinks(wrapperPath);
    const wrapperStat = lstatSync(wrapperPath, { throwIfNoEntry: false });
    if (!wrapperStat || wrapperStat.isSymbolicLink() || !wrapperStat.isFile()) return false;
    const wrapperText = readFileSync(wrapperPath, 'utf8');
    return wrapperText.includes('host-launcher.cjs');
  } catch {
    return false;
  }
}

export function resolveActiveHostSlot(
  homeDir: string,
  state?: HostUpdaterState,
): { slot: HostSlotRecord; slotDir: string; bundlePath: string } | undefined {
  const current = state ?? readHostUpdaterState(homeDir);
  if (!current.activeSlotId) return undefined;
  const slot = current.slots[current.activeSlotId];
  if (!slot) return undefined;
  const slotDir = join(hostVersionsDirectory(homeDir), slot.slotId);
  const bundlePath = join(slotDir, 'host.cjs');
  try {
    assertNoLinks(bundlePath);
    const stat = lstatSync(bundlePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return undefined;
    return { slot, slotDir, bundlePath };
  } catch {
    return undefined;
  }
}

export function verifySlotIntegrity(
  homeDir: string,
  slot: HostSlotRecord,
): { ok: boolean; reason?: string } {
  if (!HOST_SLOT_ID_PATTERN.test(slot.slotId)) {
    return { ok: false, reason: 'invalid_slot_id' };
  }
  if (slot.persistenceSchemaVersion > HOST_PERSISTENCE_SCHEMA_VERSION) {
    return { ok: false, reason: 'incompatible_persistence_schema' };
  }
  const slotDir = join(hostVersionsDirectory(homeDir), slot.slotId);
  const bundlePath = join(slotDir, 'host.cjs');
  try {
    assertNoLinks(slotDir);
    assertNoLinks(bundlePath);
    const stat = lstatSync(bundlePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      return { ok: false, reason: 'slot_bundle_missing' };
    }
    const actualSha = sha256FileHex(bundlePath);
    if (actualSha !== slot.sha256 || !actualSha.startsWith(slot.fingerprint)) {
      return { ok: false, reason: 'slot_integrity_mismatch' };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason:
        sanitizeReason(error instanceof Error ? error.message : String(error)) ?? 'slot_unreadable',
    };
  }
}

function copyDirectoryAtomically(sourceDir: string, destinationDir: string): void {
  ensureDirectory(resolve(destinationDir, '..'));
  const staging = `${destinationDir}.staging-${randomUUID()}`;
  const backup = `${destinationDir}.backup-${randomUUID()}`;
  let removeBackup = false;
  try {
    cpSync(sourceDir, staging, { recursive: true });
    const existed = existsSync(destinationDir);
    if (existed) renameWithRetry(destinationDir, backup);
    try {
      renameWithRetry(staging, destinationDir);
      removeBackup = true;
    } catch (error) {
      if (existed && existsSync(backup)) {
        try {
          renameWithRetry(backup, destinationDir);
          removeBackup = true;
        } catch {
          // Keep backup intact if rollback rename fails.
        }
      }
      throw error;
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
    if (removeBackup) rmSync(backup, { recursive: true, force: true });
  }
}

function installSlotDirectory(
  homeDir: string,
  sourceDistDir: string,
  version: string,
  sourceLabel: string,
  persistenceSchemaVersion = HOST_PERSISTENCE_SCHEMA_VERSION,
): HostSlotRecord {
  if (!SEMVER_PATTERN.test(version)) {
    throw new Error(`Invalid host version: ${version}`);
  }
  if (persistenceSchemaVersion > HOST_PERSISTENCE_SCHEMA_VERSION) {
    throw new Error(
      `Host candidate requires unsupported persistence schema v${persistenceSchemaVersion} (supported <= v${HOST_PERSISTENCE_SCHEMA_VERSION}).`,
    );
  }
  const sourceHost = join(sourceDistDir, 'host.cjs');
  assertNoLinks(sourceHost);
  const hostStat = lstatSync(sourceHost, { throwIfNoEntry: false });
  if (!hostStat || hostStat.isSymbolicLink() || !hostStat.isFile()) {
    throw new Error(`Missing host bundle at ${sourceHost}`);
  }
  const hostBytes = readFileSync(sourceHost);
  if (hostBytes.length === 0) {
    throw new Error(`Empty host bundle at ${sourceHost}`);
  }
  const sha256 = sha256Buffer(hostBytes);
  const fingerprint = sha256.slice(0, 16);
  const slotId = formatHostSlotId(version, fingerprint);
  const versionsDir = hostVersionsDirectory(homeDir);
  ensureDirectory(versionsDir);
  const targetDir = join(versionsDir, slotId);
  const stagedAt = new Date().toISOString();
  const record: HostSlotRecord = {
    slotId,
    version,
    fingerprint,
    sha256,
    stagedAt,
    persistenceSchemaVersion,
    source: sourceLabel,
  };

  if (existsSync(targetDir)) {
    const existingCheck = verifySlotIntegrity(homeDir, record);
    if (existingCheck.ok) {
      const existingMetaPath = join(targetDir, 'slot-meta.json');
      if (!existsSync(existingMetaPath)) {
        atomicWrite(
          existingMetaPath,
          JSON.stringify({ schemaVersion: 1, ...record }, null, 2) + '\n',
        );
      }
      return record;
    }
  }

  const stagingDir = join(versionsDir, `.staging-${randomUUID()}`);
  mkdirSync(stagingDir, { recursive: false, mode: 0o700 });
  try {
    const stagedHost = join(stagingDir, 'host.cjs');
    atomicWrite(stagedHost, hostBytes);
    if (process.platform !== 'win32') {
      chmodSync(stagedHost, 0o755);
    }
    const sourceRecipes = join(sourceDistDir, 'recipes');
    if (existsSync(sourceRecipes) && !lstatSync(sourceRecipes).isSymbolicLink()) {
      cpSync(sourceRecipes, join(stagingDir, 'recipes'), { recursive: true });
    }
    const sourceMarketplace = join(sourceDistDir, 'marketplace');
    if (existsSync(sourceMarketplace) && !lstatSync(sourceMarketplace).isSymbolicLink()) {
      cpSync(sourceMarketplace, join(stagingDir, 'marketplace'), { recursive: true });
    }
    atomicWrite(join(stagingDir, 'host-version.txt'), `${version}\n`);
    atomicWrite(join(stagingDir, 'host-fingerprint.txt'), `${fingerprint}\n`);
    atomicWrite(
      join(stagingDir, 'slot-meta.json'),
      JSON.stringify({ schemaVersion: 1, ...record }, null, 2) + '\n',
    );

    if (existsSync(targetDir)) {
      const backupDir = join(versionsDir, `.backup-${randomUUID()}`);
      renameWithRetry(targetDir, backupDir);
      try {
        renameWithRetry(stagingDir, targetDir);
      } catch (error) {
        try {
          renameWithRetry(backupDir, targetDir);
        } catch {
          // Preserve backup if restore fails.
        }
        throw error;
      }
      rmSync(backupDir, { recursive: true, force: true });
    } else {
      renameWithRetry(stagingDir, targetDir);
    }
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }

  const verified = verifySlotIntegrity(homeDir, record);
  if (!verified.ok) {
    throw new Error(`Staged slot failed integrity check: ${verified.reason}`);
  }
  return record;
}

function readHostDiscoveryRaw(homeDir: string):
  | {
      port?: number;
      pid?: number;
      instanceId?: string;
      version?: string;
      buildFingerprint?: string;
      hostSlotId?: string;
    }
  | undefined {
  const discoveryPath = join(homeDir, 'host.json');
  try {
    assertNoLinks(discoveryPath);
    const stat = lstatSync(discoveryPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > 16384) return undefined;
    const parsed = JSON.parse(readFileSync(discoveryPath, 'utf8'));
    if (!isRecord(parsed)) return undefined;
    return {
      ...(typeof parsed.port === 'number' ? { port: parsed.port } : {}),
      ...(typeof parsed.pid === 'number' ? { pid: parsed.pid } : {}),
      ...(typeof parsed.instanceId === 'string' ? { instanceId: parsed.instanceId } : {}),
      ...(typeof parsed.version === 'string' ? { version: parsed.version } : {}),
      ...(typeof parsed.buildFingerprint === 'string'
        ? { buildFingerprint: parsed.buildFingerprint }
        : {}),
      ...(typeof parsed.hostSlotId === 'string' ? { hostSlotId: parsed.hostSlotId } : {}),
    };
  } catch {
    return undefined;
  }
}

export function getProtectedHostSlotIds(homeDir: string, state: HostUpdaterState): Set<string> {
  const protectedIds = new Set<string>();
  if (state.activeSlotId) protectedIds.add(state.activeSlotId);
  if (state.previousSlotId) protectedIds.add(state.previousSlotId);
  if (state.stagedSlotId) protectedIds.add(state.stagedSlotId);
  if (state.pendingSlotId) protectedIds.add(state.pendingSlotId);
  const running = readHostDiscoveryRaw(homeDir);
  if (running?.hostSlotId && HOST_SLOT_ID_PATTERN.test(running.hostSlotId)) {
    protectedIds.add(running.hostSlotId);
  }
  if (running?.version && running?.buildFingerprint) {
    const candidateId = formatHostSlotId(running.version, running.buildFingerprint);
    if (HOST_SLOT_ID_PATTERN.test(candidateId)) protectedIds.add(candidateId);
  }
  return protectedIds;
}

export function getProtectedManagedVersions(homeDir: string): Set<string> {
  const versions = new Set<string>();
  const state = readHostUpdaterState(homeDir);
  for (const slotId of getProtectedHostSlotIds(homeDir, state)) {
    const record = state.slots[slotId];
    if (record?.version) {
      versions.add(record.version);
    } else {
      const dash = slotId.indexOf('-');
      if (dash > 0) {
        const parsed = slotId.slice(0, dash);
        if (SEMVER_PATTERN.test(parsed)) versions.add(parsed);
      }
    }
  }
  const running = readHostDiscoveryRaw(homeDir);
  if (running?.version && SEMVER_PATTERN.test(running.version)) {
    versions.add(running.version);
  }
  return versions;
}

export function pruneHostSlots(homeDir: string, state: HostUpdaterState): HostUpdaterState {
  const versionsDir = hostVersionsDirectory(homeDir);
  if (!existsSync(versionsDir)) return state;
  const protectedIds = getProtectedHostSlotIds(homeDir, state);
  const sortedKnown = Object.values(state.slots).sort((left, right) =>
    right.stagedAt.localeCompare(left.stagedAt),
  );
  for (const slot of sortedKnown) {
    if (protectedIds.size >= MAX_RETAINED_SLOTS) break;
    protectedIds.add(slot.slotId);
  }

  const nextSlots: Record<string, HostSlotRecord> = {};
  for (const [slotId, record] of Object.entries(state.slots)) {
    if (protectedIds.has(slotId)) {
      nextSlots[slotId] = record;
    }
  }

  try {
    for (const entry of readdirSync(versionsDir)) {
      if (!HOST_SLOT_ID_PATTERN.test(entry)) continue;
      if (protectedIds.has(entry)) continue;
      try {
        rmSync(join(versionsDir, entry), { recursive: true, force: true });
      } catch {
        // Best-effort cleanup if a slot file is locked by an exiting process.
      }
    }
  } catch {
    // Ignore directory read failures during best-effort pruning.
  }

  return {
    ...state,
    slots: nextSlots,
  };
}

export function installHostLauncherFiles(homeDir: string): void {
  const dir = hostDirectory(homeDir);
  ensureDirectory(dir);
  atomicWrite(hostLauncherPath(homeDir), HOST_LAUNCHER_SOURCE);
  atomicWrite(join(dir, 'run_host.bat'), UPGRADED_RUN_HOST_BAT);
  const runHostSh = join(dir, 'run_host.sh');
  atomicWrite(runHostSh, UPGRADED_RUN_HOST_SH);
  if (process.platform !== 'win32') {
    chmodSync(runHostSh, 0o755);
    chmodSync(hostLauncherPath(homeDir), 0o755);
  }
}

function snapshotExistingHostIntoSlot(
  homeDir: string,
  state: HostUpdaterState,
  fallbackVersion: string,
): { state: HostUpdaterState; slot?: HostSlotRecord } {
  const dir = hostDirectory(homeDir);
  const legacyBundle = join(dir, 'host.cjs');
  try {
    assertNoLinks(legacyBundle);
    const stat = lstatSync(legacyBundle, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
      return { state };
    }
  } catch {
    return { state };
  }
  let existingVersion = fallbackVersion;
  try {
    const raw = readFileSync(join(dir, 'host-version.txt'), 'utf8').trim();
    if (SEMVER_PATTERN.test(raw)) existingVersion = raw;
  } catch {
    // Use fallbackVersion when host-version.txt is absent.
  }
  const record = installSlotDirectory(homeDir, dir, existingVersion, 'existing-install');
  return {
    slot: record,
    state: {
      ...state,
      slots: { ...state.slots, [record.slotId]: record },
    },
  };
}

function syncCompatMetadataFromSlot(homeDir: string, slot: HostSlotRecord): void {
  const dir = hostDirectory(homeDir);
  ensureDirectory(dir);
  atomicWrite(join(dir, 'host-version.txt'), `${slot.version}\n`);
  atomicWrite(join(dir, 'host-fingerprint.txt'), `${slot.fingerprint}\n`);
  rmSync(join(dir, 'host-sync-pending'), { force: true });
}

export function registerInstalledSlotFromSetup(
  homeDir: string,
  sourceDistDir: string,
  version: string,
  sourceLabel = 'setup',
): { activeSlot: HostSlotRecord; previousSlotId?: string } {
  const unlock = acquireHostUpdateLock(homeDir);
  try {
    let state = readHostUpdaterState(homeDir);
    const priorActiveSlotId = state.activeSlotId;
    let previousSlotId = state.previousSlotId;

    if (!priorActiveSlotId) {
      const snapshot = snapshotExistingHostIntoSlot(homeDir, state, version);
      state = snapshot.state;
      if (snapshot.slot) {
        previousSlotId = snapshot.slot.slotId;
      }
    }

    const activeSlot = installSlotDirectory(homeDir, sourceDistDir, version, sourceLabel);
    installHostLauncherFiles(homeDir);

    if (priorActiveSlotId && priorActiveSlotId !== activeSlot.slotId) {
      previousSlotId = priorActiveSlotId;
    } else if (previousSlotId === activeSlot.slotId) {
      previousSlotId =
        state.previousSlotId !== activeSlot.slotId ? state.previousSlotId : undefined;
    }

    const nextSuppressed = { ...state.suppressedSlots };
    delete nextSuppressed[activeSlot.slotId];
    rmSync(hostBootPendingPath(homeDir), { force: true });
    rmSync(hostLauncherFallbackPath(homeDir), { force: true });

    let nextState: HostUpdaterState = {
      ...state,
      phase: 'committed',
      activeSlotId: activeSlot.slotId,
      ...(previousSlotId ? { previousSlotId } : {}),
      ...(state.stagedSlotId && state.stagedSlotId !== activeSlot.slotId
        ? { stagedSlotId: state.stagedSlotId }
        : {}),
      pendingSlotId: undefined,
      slots: { ...state.slots, [activeSlot.slotId]: activeSlot },
      suppressedSlots: nextSuppressed,
      launcherVersion: HOST_LAUNCHER_VERSION,
    };
    nextState = pruneHostSlots(homeDir, nextState);
    writeHostUpdaterState(homeDir, nextState);
    return { activeSlot, ...(previousSlotId ? { previousSlotId } : {}) };
  } finally {
    unlock();
  }
}

export function ensureExistingHostSnapshotted(
  homeDir: string,
  fallbackVersion = CURRENT_VERSION,
): HostSlotRecord | undefined {
  const unlock = acquireHostUpdateLock(homeDir);
  try {
    const state = readHostUpdaterState(homeDir);
    if (state.activeSlotId && state.slots[state.activeSlotId]) {
      return state.slots[state.activeSlotId];
    }
    const snapshot = snapshotExistingHostIntoSlot(homeDir, state, fallbackVersion);
    if (!snapshot.slot) return undefined;
    writeHostUpdaterState(homeDir, {
      ...snapshot.state,
      activeSlotId: snapshot.slot.slotId,
    });
    return snapshot.slot;
  } finally {
    unlock();
  }
}

export function upgradeHostLauncherExplicit(
  homeDir: string,
  options: { fallbackVersion?: string; readExtensionId?: () => string | undefined } = {},
): HostLauncherUpgradeResult {
  const unlock = acquireHostUpdateLock(homeDir);
  try {
    const beforeExtensionId = options.readExtensionId?.();
    const alreadyMigrated = isLauncherMigrated(homeDir);
    let state = readHostUpdaterState(homeDir);
    let preservedLegacyHost = false;

    if (!state.activeSlotId) {
      const snapshot = snapshotExistingHostIntoSlot(
        homeDir,
        state,
        options.fallbackVersion ?? CURRENT_VERSION,
      );
      state = snapshot.state;
      if (snapshot.slot) {
        preservedLegacyHost = true;
        state = {
          ...state,
          activeSlotId: snapshot.slot.slotId,
          ...(state.previousSlotId && state.previousSlotId !== snapshot.slot.slotId
            ? { previousSlotId: state.previousSlotId }
            : {}),
        };
      }
    }

    installHostLauncherFiles(homeDir);
    state = {
      ...state,
      launcherVersion: HOST_LAUNCHER_VERSION,
    };
    writeHostUpdaterState(homeDir, state);

    const afterExtensionId = options.readExtensionId?.();
    if (beforeExtensionId && afterExtensionId && beforeExtensionId !== afterExtensionId) {
      throw new Error(
        `Extension ID changed unexpectedly during launcher upgrade (${beforeExtensionId} -> ${afterExtensionId}).`,
      );
    }

    return {
      upgraded: !alreadyMigrated || preservedLegacyHost,
      alreadyMigrated,
      launcherVersion: HOST_LAUNCHER_VERSION,
      ...(state.activeSlotId ? { activeSlotId: state.activeSlotId } : {}),
      ...(state.previousSlotId ? { previousSlotId: state.previousSlotId } : {}),
      preservedLegacyHost,
      ...(afterExtensionId ? { extensionId: afterExtensionId } : {}),
    };
  } finally {
    unlock();
  }
}

export function recoverInterruptedHostUpdate(
  homeDir: string,
  options: { now?: () => number; assumeLockHeld?: boolean } = {},
): { recovered: boolean; state: HostUpdaterState; reason?: string } {
  const runRecovery = (): { recovered: boolean; state: HostUpdaterState; reason?: string } => {
    const now = options.now?.() ?? Date.now();
    const state = readHostUpdaterState(homeDir);
    const interrupted =
      state.phase === 'draining' ||
      state.phase === 'switching' ||
      state.phase === 'verifying' ||
      Boolean(state.pendingSlotId);
    if (!interrupted) {
      return { recovered: false, state };
    }
    const failedSlotId = state.pendingSlotId;
    const fallbackSlotId = state.activeSlotId ?? state.previousSlotId;
    const suppressedSlots = { ...state.suppressedSlots };
    const reason = 'interrupted_switch_recovered';
    if (failedSlotId && HOST_SLOT_ID_PATTERN.test(failedSlotId)) {
      suppressedSlots[failedSlotId] = {
        slotId: failedSlotId,
        reason,
        failedAt: new Date(now).toISOString(),
        retryAfter: now + DEFAULT_SUPPRESS_TTL_MS,
      };
    }
    const failedRecord = failedSlotId ? state.slots[failedSlotId] : undefined;
    const attempt: HostUpdateAttemptRecord | undefined = failedRecord
      ? {
          attemptId: state.lastAttempt?.attemptId ?? randomUUID(),
          slotId: failedRecord.slotId,
          version: failedRecord.version,
          fingerprint: failedRecord.fingerprint,
          phase: 'rolled_back',
          startedAt: state.lastAttempt?.startedAt ?? new Date(now).toISOString(),
          finishedAt: new Date(now).toISOString(),
          reason,
          ...(fallbackSlotId ? { rollbackToSlotId: fallbackSlotId } : {}),
        }
      : state.lastAttempt;
    const nextState: HostUpdaterState = {
      ...state,
      phase: fallbackSlotId ? 'rolled_back' : 'failed',
      ...(fallbackSlotId ? { activeSlotId: fallbackSlotId } : {}),
      pendingSlotId: undefined,
      suppressedSlots,
      ...(attempt ? { lastAttempt: attempt } : {}),
      history: attempt ? [...state.history, attempt].slice(-MAX_HISTORY_ENTRIES) : state.history,
    };
    rmSync(hostBootPendingPath(homeDir), { force: true });
    if (fallbackSlotId && nextState.slots[fallbackSlotId]) {
      syncCompatMetadataFromSlot(homeDir, nextState.slots[fallbackSlotId]);
    }
    writeHostUpdaterState(homeDir, nextState);
    return { recovered: true, state: nextState, reason };
  };

  if (options.assumeLockHeld) {
    return runRecovery();
  }
  let unlock: (() => void) | undefined;
  try {
    unlock = acquireHostUpdateLock(homeDir);
  } catch {
    return { recovered: false, state: readHostUpdaterState(homeDir) };
  }
  try {
    return runRecovery();
  } finally {
    unlock();
  }
}

export function stageHostCandidate(
  homeDir: string,
  sourceDistDir: string,
  version: string,
  options: {
    source?: string;
    force?: boolean;
    persistenceSchemaVersion?: number;
    now?: () => number;
  } = {},
): HostStageResult {
  const unlock = acquireHostUpdateLock(homeDir);
  try {
    const now = options.now?.() ?? Date.now();
    let state = recoverInterruptedHostUpdate(homeDir, {
      now: () => now,
      assumeLockHeld: true,
    }).state;
    if (!state.activeSlotId) {
      const snapshot = snapshotExistingHostIntoSlot(homeDir, state, CURRENT_VERSION);
      state = snapshot.state;
      if (snapshot.slot) {
        state = { ...state, activeSlotId: snapshot.slot.slotId };
      }
    }

    const candidate = installSlotDirectory(
      homeDir,
      sourceDistDir,
      version,
      options.source ?? 'local',
      options.persistenceSchemaVersion ?? HOST_PERSISTENCE_SCHEMA_VERSION,
    );

    if (state.activeSlotId === candidate.slotId) {
      const nextState: HostUpdaterState = {
        ...state,
        slots: { ...state.slots, [candidate.slotId]: candidate },
      };
      writeHostUpdaterState(homeDir, nextState);
      return {
        staged: false,
        alreadyActive: true,
        slot: candidate,
        reason: 'already_active',
        state: nextState,
      };
    }

    const suppressed = state.suppressedSlots[candidate.slotId];
    if (suppressed && !options.force) {
      if (suppressed.retryAfter === undefined || now < suppressed.retryAfter) {
        return {
          staged: false,
          suppressed: true,
          slot: candidate,
          reason: `candidate_suppressed:${suppressed.reason}`,
          state,
        };
      }
    }

    const nextSuppressed = { ...state.suppressedSlots };
    if (options.force) delete nextSuppressed[candidate.slotId];

    const alreadyStaged = state.stagedSlotId === candidate.slotId && state.phase === 'staged';
    let nextState: HostUpdaterState = {
      ...state,
      phase: 'staged',
      stagedSlotId: candidate.slotId,
      slots: { ...state.slots, [candidate.slotId]: candidate },
      suppressedSlots: nextSuppressed,
    };
    nextState = pruneHostSlots(homeDir, nextState);
    writeHostUpdaterState(homeDir, nextState);
    return {
      staged: true,
      alreadyStaged,
      slot: candidate,
      state: nextState,
    };
  } finally {
    unlock();
  }
}

function defaultLoopbackRequest(
  port: number,
  requestPath: string,
  options: {
    method: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  },
): Promise<UpdaterHttpResponse> {
  return new Promise((resolveResponse, rejectResponse) => {
    let settled = false;
    const settleError = (error: unknown) => {
      if (settled) return;
      settled = true;
      rejectResponse(error);
    };
    const payload = options.body !== undefined ? Buffer.from(options.body, 'utf8') : undefined;
    const signal = AbortSignal.timeout(options.timeoutMs ?? 4000);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: options.method,
        agent: false,
        headers: {
          connection: 'close',
          ...(options.headers ?? {}),
          ...(payload !== undefined ? { 'content-length': String(payload.length) } : {}),
        },
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          settleError(new Error('Unexpected redirect from local BrowserPaw host.'));
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('error', settleError);
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const raw = Buffer.concat(chunks).toString('utf8');
          resolveResponse({
            ok: status >= 200 && status < 300,
            status,
            text: async () => raw,
            json: async <T = unknown>() => JSON.parse(raw) as T,
          });
        });
      },
    );
    req.on('error', settleError);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function resolveHostPortForHome(homeDir: string): number {
  const raw =
    process.env.BROWSERPAW_PORT || readHostDiscoveryRaw(homeDir)?.port || DEFAULT_SERVER_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return DEFAULT_SERVER_PORT;
  return port;
}

async function authenticatedHostRequest(
  homeDir: string,
  port: number,
  requestPath: string,
  options: { method: 'GET' | 'POST'; body?: Record<string, unknown>; timeoutMs?: number },
  hooks: UpdaterRuntimeHooks,
): Promise<UpdaterHttpResponse> {
  const doRequest = hooks.request ?? defaultLoopbackRequest;
  const token = readBridgeToken(homeDir);
  return doRequest(port, requestPath, {
    method: options.method,
    headers: {
      'x-browserpaw-token': token,
      'x-browserpaw-protocol-range': formatProtocolRangeHeader(CLI_HOST_PROTOCOL_RANGE),
      ...(options.body ? { 'content-type': 'application/json' } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    timeoutMs: options.timeoutMs ?? 4000,
  });
}

async function probePingIdentity(
  port: number,
  expected: { instanceId?: string; pid?: number } | undefined,
  hooks: UpdaterRuntimeHooks,
): Promise<{
  ok: boolean;
  info?: Record<string, unknown>;
  negotiation?: ReturnType<typeof negotiateProtocol>;
  reason?: string;
}> {
  const doRequest = hooks.request ?? defaultLoopbackRequest;
  try {
    const res = await doRequest(port, '/ping', { method: 'GET', timeoutMs: 2000 });
    if (!res.ok) return { ok: false, reason: `ping_http_${res.status}` };
    const info = await res.json();
    if (!isRecord(info) || info.service !== 'browserpaw-native-host') {
      return { ok: false, reason: 'ping_invalid_service' };
    }
    if (expected?.instanceId && info.instanceId !== expected.instanceId) {
      return { ok: false, reason: 'ping_instance_mismatch' };
    }
    if (expected?.pid !== undefined && info.pid !== undefined && info.pid !== expected.pid) {
      return { ok: false, reason: 'ping_pid_mismatch' };
    }
    const negotiation = negotiateProtocol({
      channel: 'cli_host',
      localRange: CLI_HOST_PROTOCOL_RANGE,
      localCapabilities: CLI_CLIENT_CAPABILITIES,
      peerPayload: info,
      legacyPeerCapabilities: LEGACY_HOST_CLI_CAPABILITIES,
    });
    if (!negotiation.ok) {
      return {
        ok: false,
        info,
        negotiation,
        reason: negotiation.errorCode ?? 'cli_host_protocol_incompatible',
      };
    }
    return { ok: true, info, negotiation };
  } catch (error) {
    return {
      ok: false,
      reason:
        sanitizeReason(error instanceof Error ? error.message : String(error)) ?? 'ping_failed',
    };
  }
}

async function verifyLiveHostCandidate(
  homeDir: string,
  targetSlot: HostSlotRecord,
  baseline: {
    oldPid?: number;
    oldInstanceId?: string;
    expectedExtensionId?: string;
    expectedExtensionBuildId?: string;
  },
  timeoutMs: number,
  hooks: UpdaterRuntimeHooks,
): Promise<{
  ok: boolean;
  reason?: string;
  verified?: HostActivationResult['verified'];
  observedPid?: number;
}> {
  const now = hooks.now ?? Date.now;
  const sleep =
    hooks.sleep ?? ((ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)));
  const deadline = now() + timeoutMs;
  let lastReason = 'reconnect_timeout';
  let observedPid: number | undefined;

  while (now() < deadline) {
    const fallback = readLauncherFallback(homeDir);
    if (fallback?.failedSlotId === targetSlot.slotId) {
      return {
        ok: false,
        reason: fallback.reason ?? 'launcher_fallback_triggered',
        observedPid,
      };
    }

    const discovery = readHostDiscoveryRaw(homeDir);
    const port = resolveHostPortForHome(homeDir);

    if (discovery && (!baseline.oldInstanceId || discovery.instanceId !== baseline.oldInstanceId)) {
      if (discovery.pid) observedPid = discovery.pid;
      const ping = await probePingIdentity(port, discovery, hooks);
      if (!ping.ok) {
        lastReason = ping.reason ?? 'ping_failed';
      } else {
        try {
          const statusRes = await authenticatedHostRequest(
            homeDir,
            port,
            '/v1/status?fresh=1',
            { method: 'GET', timeoutMs: 3000 },
            hooks,
          );
          if (!statusRes.ok) {
            lastReason = `status_http_${statusRes.status}`;
          } else {
            const status = await statusRes.json();
            if (!isRecord(status)) {
              lastReason = 'status_invalid_json';
            } else {
              if (typeof status.pid === 'number') observedPid = status.pid;
              const runningFingerprint =
                typeof status.buildFingerprint === 'string' ? status.buildFingerprint : undefined;
              const runningVersion =
                typeof status.version === 'string' ? status.version : undefined;
              const connected = status.connected === true;
              const extension = isRecord(status.extension) ? status.extension : undefined;
              const nativeProtocol = isRecord(status.nativeProtocol)
                ? status.nativeProtocol
                : isRecord(extension?.protocol)
                  ? extension.protocol
                  : undefined;
              const nativeProtocolOk = nativeProtocol ? nativeProtocol.ok === true : connected;
              const handshakeId = isRecord(status.extensionHandshakeIdentity)
                ? status.extensionHandshakeIdentity
                : undefined;
              const extensionId =
                (typeof extension?.extensionId === 'string' ? extension.extensionId : undefined) ??
                (typeof handshakeId?.extensionId === 'string'
                  ? handshakeId.extensionId
                  : undefined);
              const extensionBuildId =
                (typeof extension?.buildId === 'string' ? extension.buildId : undefined) ??
                (typeof handshakeId?.extensionBuildId === 'string'
                  ? handshakeId.extensionBuildId
                  : undefined) ??
                (typeof handshakeId?.buildId === 'string' ? handshakeId.buildId : undefined);

              if (runningFingerprint !== targetSlot.fingerprint) {
                lastReason = `fingerprint_mismatch:${runningFingerprint ?? 'missing'}`;
              } else if (runningVersion !== targetSlot.version) {
                lastReason = `version_mismatch:${runningVersion ?? 'missing'}`;
              } else if (!connected) {
                lastReason = 'extension_not_connected';
              } else if (!nativeProtocolOk) {
                lastReason = `native_protocol_rejected:${String(nativeProtocol?.errorCode ?? 'unknown')}`;
              } else if (
                baseline.expectedExtensionId &&
                extensionId !== baseline.expectedExtensionId
              ) {
                lastReason = extensionId ? 'extension_id_changed' : 'extension_id_missing';
              } else if (
                baseline.expectedExtensionBuildId &&
                extensionBuildId !== baseline.expectedExtensionBuildId
              ) {
                lastReason = extensionBuildId
                  ? 'extension_build_changed'
                  : 'extension_build_missing';
              } else {
                // V3a: Host read-only capabilities probe
                const supportsCapabilities = ping.negotiation
                  ? hasCapability(ping.negotiation, CLI_HOST_CAPABILITIES.UNIFIED_ROUTE_SUMMARY_V1)
                  : false;
                let capabilitiesProbeOk = !supportsCapabilities;
                if (supportsCapabilities) {
                  const capsRes = await authenticatedHostRequest(
                    homeDir,
                    port,
                    '/v1/capabilities',
                    { method: 'GET', timeoutMs: 3000 },
                    hooks,
                  );
                  const capsBody = capsRes.ok
                    ? await capsRes.json().catch(() => undefined)
                    : undefined;
                  capabilitiesProbeOk =
                    capsRes.ok &&
                    isRecord(capsBody) &&
                    capsBody.pluginsMandatory === false &&
                    (capsBody.hostBuildFingerprint === undefined ||
                      capsBody.hostBuildFingerprint === targetSlot.fingerprint);
                }
                if (!capabilitiesProbeOk) {
                  lastReason = 'capabilities_probe_failed';
                } else {
                  // V3b: End-to-end browser read-only probe (tabs), never replaying any write action
                  const probeRes = await authenticatedHostRequest(
                    homeDir,
                    port,
                    '/v1/run',
                    {
                      method: 'POST',
                      body: { requestId: randomUUID(), argv: ['tabs'] },
                      timeoutMs: 4000,
                    },
                    hooks,
                  );
                  const probeBody = probeRes.ok
                    ? await probeRes.json().catch(() => undefined)
                    : undefined;
                  const resultObj =
                    isRecord(probeBody) && isRecord(probeBody.result)
                      ? probeBody.result
                      : undefined;
                  const readOnlyTabsProbeOk =
                    probeRes.ok && Boolean(resultObj) && resultObj?.isError !== true;
                  if (!readOnlyTabsProbeOk) {
                    lastReason = 'readonly_tabs_probe_failed';
                  } else {
                    return {
                      ok: true,
                      observedPid,
                      verified: {
                        ...(typeof status.pid === 'number' ? { pid: status.pid } : {}),
                        ...(typeof status.instanceId === 'string'
                          ? { instanceId: status.instanceId }
                          : {}),
                        version: runningVersion,
                        buildFingerprint: runningFingerprint,
                        ...(extensionId ? { extensionId } : {}),
                        ...(extensionBuildId ? { extensionBuildId } : {}),
                        capabilitiesProbeOk: true,
                        readOnlyTabsProbeOk: true,
                        nativeProtocolOk: true,
                      },
                    };
                  }
                }
              }
            }
          }
        } catch (error) {
          lastReason =
            sanitizeReason(error instanceof Error ? error.message : String(error)) ??
            'verify_error';
        }
      }
    }

    await sleep(150);
  }

  return { ok: false, reason: lastReason, observedPid };
}

function readLauncherFallback(
  homeDir: string,
): { failedSlotId?: string; fallbackSlotId?: string; reason?: string; at?: string } | undefined {
  const fallbackPath = hostLauncherFallbackPath(homeDir);
  try {
    assertNoLinks(fallbackPath);
    const stat = lstatSync(fallbackPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > 16384) return undefined;
    const parsed = JSON.parse(readFileSync(fallbackPath, 'utf8'));
    if (!isRecord(parsed)) return undefined;
    return {
      ...(typeof parsed.failedSlotId === 'string' ? { failedSlotId: parsed.failedSlotId } : {}),
      ...(typeof parsed.fallbackSlotId === 'string'
        ? { fallbackSlotId: parsed.fallbackSlotId }
        : {}),
      ...(typeof parsed.reason === 'string' ? { reason: sanitizeReason(parsed.reason) } : {}),
      ...(typeof parsed.at === 'string' ? { at: parsed.at } : {}),
    };
  } catch {
    return undefined;
  }
}

function readBootPending(
  homeDir: string,
): { slotId?: string; attemptId?: string; attempts?: number; pid?: number } | undefined {
  const pendingPath = hostBootPendingPath(homeDir);
  try {
    assertNoLinks(pendingPath);
    const stat = lstatSync(pendingPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > 16384) return undefined;
    const parsed = JSON.parse(readFileSync(pendingPath, 'utf8'));
    if (!isRecord(parsed)) return undefined;
    return {
      ...(typeof parsed.slotId === 'string' ? { slotId: parsed.slotId } : {}),
      ...(typeof parsed.attemptId === 'string' ? { attemptId: parsed.attemptId } : {}),
      ...(typeof parsed.attempts === 'number' ? { attempts: parsed.attempts } : {}),
      ...(typeof parsed.pid === 'number' ? { pid: parsed.pid } : {}),
    };
  } catch {
    return undefined;
  }
}

async function requestGracefulHandoffOrTerminate(
  homeDir: string,
  port: number,
  expectedPid: number | undefined,
  allowForceKill: boolean,
  hooks: UpdaterRuntimeHooks,
): Promise<{ accepted: boolean; busyReasons?: string[]; reason?: string }> {
  try {
    const res = await authenticatedHostRequest(
      homeDir,
      port,
      '/v1/updater/handoff',
      {
        method: 'POST',
        body: {
          ...(expectedPid !== undefined ? { expectedCurrentPid: expectedPid } : {}),
        },
        timeoutMs: 3000,
      },
      hooks,
    );
    if (res.status === 202) return { accepted: true };
    const payload = await res.json().catch(() => ({}));
    if (res.status === 409 && isRecord(payload)) {
      const busyReasons = Array.isArray(payload.reasons)
        ? payload.reasons.filter((item): item is string => typeof item === 'string')
        : [typeof payload.code === 'string' ? payload.code : 'host_busy'];
      if (!allowForceKill || payload.code === 'pid_mismatch') {
        return { accepted: false, busyReasons, reason: busyReasons[0] ?? 'host_busy' };
      }
    }
    if (!allowForceKill) {
      return {
        accepted: false,
        reason:
          isRecord(payload) && typeof payload.code === 'string'
            ? payload.code
            : `handoff_http_${res.status}`,
      };
    }
  } catch (error) {
    if (!allowForceKill) {
      return {
        accepted: false,
        reason:
          sanitizeReason(error instanceof Error ? error.message : String(error)) ??
          'handoff_failed',
      };
    }
  }

  if (allowForceKill && expectedPid && expectedPid > 0 && expectedPid !== process.pid) {
    const killProcess =
      hooks.killProcess ??
      ((pid: number) => {
        try {
          process.kill(pid);
        } catch {
          // Process already exited.
        }
      });
    killProcess(expectedPid);
    return { accepted: true };
  }
  return { accepted: false, reason: 'handoff_unavailable' };
}

export async function activateStagedHost(
  homeDir: string,
  options: {
    slotId?: string;
    waitIdleMs?: number;
    verifyTimeoutMs?: number;
    force?: boolean;
    hooks?: UpdaterRuntimeHooks;
  } = {},
): Promise<HostActivationResult> {
  const hooks = options.hooks ?? {};
  const now = hooks.now ?? Date.now;
  const sleep =
    hooks.sleep ?? ((ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)));
  const waitIdleMs = options.waitIdleMs ?? DEFAULT_IDLE_WAIT_MS;
  const verifyTimeoutMs = options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;

  let unlock: (() => void) | undefined;
  try {
    unlock = acquireHostUpdateLock(homeDir);
  } catch {
    return {
      ok: false,
      outcome: 'lock_busy',
      reason: 'update_lock_busy',
      diagnostics: getRedactedHostUpdateDiagnostics(homeDir),
    };
  }

  try {
    let state = recoverInterruptedHostUpdate(homeDir, { now, assumeLockHeld: true }).state;
    const targetSlotId = options.slotId ?? state.stagedSlotId;
    if (!targetSlotId || !state.slots[targetSlotId]) {
      return {
        ok: false,
        outcome: 'no_candidate',
        ...(state.activeSlotId ? { activeSlotId: state.activeSlotId } : {}),
        reason: 'no_staged_candidate',
        diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
      };
    }
    const candidate = state.slots[targetSlotId];
    if (state.activeSlotId === candidate.slotId) {
      return {
        ok: true,
        outcome: 'already_active',
        slotId: candidate.slotId,
        activeSlotId: candidate.slotId,
        ...(state.previousSlotId ? { previousSlotId: state.previousSlotId } : {}),
        diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
      };
    }

    const suppressed = state.suppressedSlots[candidate.slotId];
    if (
      suppressed &&
      !options.force &&
      (suppressed.retryAfter === undefined || now() < suppressed.retryAfter)
    ) {
      return {
        ok: false,
        outcome: 'suppressed',
        slotId: candidate.slotId,
        ...(state.activeSlotId ? { activeSlotId: state.activeSlotId } : {}),
        reason: `candidate_suppressed:${suppressed.reason}`,
        diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
      };
    }

    const integrity = verifySlotIntegrity(homeDir, candidate);
    if (!integrity.ok) {
      return {
        ok: false,
        outcome: 'failed',
        slotId: candidate.slotId,
        ...(state.activeSlotId ? { activeSlotId: state.activeSlotId } : {}),
        reason: integrity.reason ?? 'slot_integrity_mismatch',
        diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
      };
    }

    if (!isLauncherMigrated(homeDir)) {
      return {
        ok: false,
        outcome: 'ineligible',
        slotId: candidate.slotId,
        ...(state.activeSlotId ? { activeSlotId: state.activeSlotId } : {}),
        reason: 'launcher_migration_required',
        diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
      };
    }

    const discovery = readHostDiscoveryRaw(homeDir);
    const port = resolveHostPortForHome(homeDir);
    const ping = discovery
      ? await probePingIdentity(port, discovery, hooks)
      : { ok: false, reason: 'host_not_running' };
    if (!ping.ok || !ping.negotiation) {
      return {
        ok: false,
        outcome: 'ineligible',
        slotId: candidate.slotId,
        ...(state.activeSlotId ? { activeSlotId: state.activeSlotId } : {}),
        reason: ping.reason ?? 'host_unreachable',
        diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
      };
    }
    if (!hasCapability(ping.negotiation, CLI_HOST_CAPABILITIES.HOST_STAGED_UPDATE_V1)) {
      return {
        ok: false,
        outcome: 'ineligible',
        slotId: candidate.slotId,
        ...(state.activeSlotId ? { activeSlotId: state.activeSlotId } : {}),
        reason: 'host_lacks_staged_update_handoff',
        diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
      };
    }

    // Capture pre-switch extension identity & eligibility
    let expectedExtensionId: string | undefined;
    let expectedExtensionBuildId: string | undefined;
    try {
      const statusRes = await authenticatedHostRequest(
        homeDir,
        port,
        '/v1/status?fresh=1',
        { method: 'GET', timeoutMs: 3000 },
        hooks,
      );
      if (!statusRes.ok) {
        return {
          ok: false,
          outcome: 'ineligible',
          slotId: candidate.slotId,
          ...(state.activeSlotId ? { activeSlotId: state.activeSlotId } : {}),
          reason: `status_http_${statusRes.status}`,
          diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
        };
      }
      const statusBody = await statusRes.json();
      if (!isRecord(statusBody) || statusBody.connected !== true) {
        return {
          ok: false,
          outcome: 'ineligible',
          slotId: candidate.slotId,
          ...(state.activeSlotId ? { activeSlotId: state.activeSlotId } : {}),
          reason: 'extension_disconnected',
          diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
        };
      }
      const ext = isRecord(statusBody.extension) ? statusBody.extension : undefined;
      const handshake = isRecord(statusBody.extensionHandshakeIdentity)
        ? statusBody.extensionHandshakeIdentity
        : undefined;
      const extVersion =
        (typeof ext?.manifestVersion === 'string' ? ext.manifestVersion : undefined) ??
        (typeof handshake?.extensionVersion === 'string'
          ? handshake.extensionVersion
          : undefined) ??
        (typeof handshake?.manifestVersion === 'string' ? handshake.manifestVersion : undefined);
      if (extVersion && !isCompatibleExtensionVersion(extVersion)) {
        return {
          ok: false,
          outcome: 'ineligible',
          slotId: candidate.slotId,
          ...(state.activeSlotId ? { activeSlotId: state.activeSlotId } : {}),
          reason: 'extension_incompatible',
          diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
        };
      }
      expectedExtensionId =
        (typeof ext?.extensionId === 'string' ? ext.extensionId : undefined) ??
        (typeof handshake?.extensionId === 'string' ? handshake.extensionId : undefined);
      expectedExtensionBuildId =
        (typeof ext?.buildId === 'string' ? ext.buildId : undefined) ??
        (typeof handshake?.extensionBuildId === 'string'
          ? handshake.extensionBuildId
          : undefined) ??
        (typeof handshake?.buildId === 'string' ? handshake.buildId : undefined);
    } catch (error) {
      return {
        ok: false,
        outcome: 'ineligible',
        slotId: candidate.slotId,
        ...(state.activeSlotId ? { activeSlotId: state.activeSlotId } : {}),
        reason:
          sanitizeReason(error instanceof Error ? error.message : String(error)) ?? 'status_failed',
        diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
      };
    }

    // State: waiting_idle
    const attemptId = randomUUID();
    const startedAt = new Date(now()).toISOString();
    state = {
      ...state,
      phase: 'waiting_idle',
      lastAttempt: {
        attemptId,
        slotId: candidate.slotId,
        version: candidate.version,
        fingerprint: candidate.fingerprint,
        phase: 'waiting_idle',
        startedAt,
      },
    };
    writeHostUpdaterState(homeDir, state);

    const idleDeadline = now() + Math.max(0, waitIdleMs);
    let lastBusyReasons: string[] = [];
    let idleConfirmed = false;
    for (;;) {
      let idleSnap: HostIdleSnapshot | undefined;
      try {
        const idleRes = await authenticatedHostRequest(
          homeDir,
          port,
          '/v1/updater/idle',
          { method: 'GET', timeoutMs: 2500 },
          hooks,
        );
        if (idleRes.ok) {
          const body = await idleRes.json();
          if (isRecord(body) && typeof body.idle === 'boolean' && Array.isArray(body.reasons)) {
            idleSnap = body as unknown as HostIdleSnapshot;
          }
        }
      } catch {
        idleSnap = undefined;
      }
      if (idleSnap?.idle) {
        idleConfirmed = true;
        break;
      }
      lastBusyReasons = idleSnap?.reasons?.length ? idleSnap.reasons : ['idle_probe_uncertain'];
      if (now() >= idleDeadline) break;
      await sleep(150);
    }

    if (!idleConfirmed) {
      const deferredAttempt: HostUpdateAttemptRecord = {
        attemptId,
        slotId: candidate.slotId,
        version: candidate.version,
        fingerprint: candidate.fingerprint,
        phase: 'staged',
        startedAt,
        finishedAt: new Date(now()).toISOString(),
        reason: `deferred_busy:${lastBusyReasons.join(',')}`,
      };
      state = {
        ...state,
        phase: 'staged',
        lastAttempt: deferredAttempt,
        history: [...state.history, deferredAttempt].slice(-MAX_HISTORY_ENTRIES),
      };
      writeHostUpdaterState(homeDir, state);
      return {
        ok: false,
        outcome: 'deferred_busy',
        slotId: candidate.slotId,
        ...(state.activeSlotId ? { activeSlotId: state.activeSlotId } : {}),
        reason: lastBusyReasons[0] ?? 'host_busy',
        busyReasons: lastBusyReasons,
        diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
      };
    }

    // State: draining -> switching
    const priorActiveSlotId = state.activeSlotId;
    rmSync(hostBootPendingPath(homeDir), { force: true });
    rmSync(hostLauncherFallbackPath(homeDir), { force: true });

    state = {
      ...state,
      phase: 'switching',
      pendingSlotId: candidate.slotId,
      lastAttempt: {
        attemptId,
        slotId: candidate.slotId,
        version: candidate.version,
        fingerprint: candidate.fingerprint,
        phase: 'switching',
        startedAt,
      },
    };
    writeHostUpdaterState(homeDir, state);

    const handoff = await requestGracefulHandoffOrTerminate(
      homeDir,
      port,
      discovery?.pid,
      false,
      hooks,
    );
    if (!handoff.accepted) {
      const busyDuringDrain = Boolean(handoff.busyReasons?.length);
      const deferredAttempt: HostUpdateAttemptRecord = {
        attemptId,
        slotId: candidate.slotId,
        version: candidate.version,
        fingerprint: candidate.fingerprint,
        phase: 'staged',
        startedAt,
        finishedAt: new Date(now()).toISOString(),
        reason: sanitizeReason(handoff.reason) ?? 'handoff_rejected',
      };
      state = {
        ...state,
        phase: 'staged',
        pendingSlotId: undefined,
        lastAttempt: deferredAttempt,
        history: [...state.history, deferredAttempt].slice(-MAX_HISTORY_ENTRIES),
      };
      writeHostUpdaterState(homeDir, state);
      return {
        ok: false,
        outcome: busyDuringDrain ? 'deferred_busy' : 'failed',
        slotId: candidate.slotId,
        ...(state.activeSlotId ? { activeSlotId: state.activeSlotId } : {}),
        reason: handoff.reason ?? 'handoff_rejected',
        ...(handoff.busyReasons ? { busyReasons: handoff.busyReasons } : {}),
        diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
      };
    }

    // State: verifying
    state = {
      ...state,
      phase: 'verifying',
      lastAttempt: {
        attemptId,
        slotId: candidate.slotId,
        version: candidate.version,
        fingerprint: candidate.fingerprint,
        phase: 'verifying',
        startedAt,
      },
    };
    writeHostUpdaterState(homeDir, state);

    const verification = await verifyLiveHostCandidate(
      homeDir,
      candidate,
      {
        oldPid: discovery?.pid,
        oldInstanceId: discovery?.instanceId,
        expectedExtensionId,
        expectedExtensionBuildId,
      },
      verifyTimeoutMs,
      hooks,
    );

    if (verification.ok && verification.verified) {
      const committedAttempt: HostUpdateAttemptRecord = {
        attemptId,
        slotId: candidate.slotId,
        version: candidate.version,
        fingerprint: candidate.fingerprint,
        phase: 'committed',
        startedAt,
        finishedAt: new Date(now()).toISOString(),
        verifiedRunningPid: verification.verified.pid,
        verifiedExtensionBuildId: verification.verified.extensionBuildId,
        verifiedExtensionId: verification.verified.extensionId,
      };
      const nextSuppressed = { ...state.suppressedSlots };
      delete nextSuppressed[candidate.slotId];
      rmSync(hostBootPendingPath(homeDir), { force: true });
      rmSync(hostLauncherFallbackPath(homeDir), { force: true });
      syncCompatMetadataFromSlot(homeDir, candidate);
      let committedState: HostUpdaterState = {
        ...state,
        phase: 'committed',
        activeSlotId: candidate.slotId,
        ...(priorActiveSlotId && priorActiveSlotId !== candidate.slotId
          ? { previousSlotId: priorActiveSlotId }
          : state.previousSlotId && state.previousSlotId !== candidate.slotId
            ? { previousSlotId: state.previousSlotId }
            : {}),
        stagedSlotId: state.stagedSlotId === candidate.slotId ? undefined : state.stagedSlotId,
        pendingSlotId: undefined,
        suppressedSlots: nextSuppressed,
        lastAttempt: committedAttempt,
        history: [...state.history, committedAttempt].slice(-MAX_HISTORY_ENTRIES),
      };
      committedState = pruneHostSlots(homeDir, committedState);
      writeHostUpdaterState(homeDir, committedState);
      return {
        ok: true,
        outcome: 'committed',
        slotId: candidate.slotId,
        activeSlotId: committedState.activeSlotId,
        ...(committedState.previousSlotId ? { previousSlotId: committedState.previousSlotId } : {}),
        verified: verification.verified,
        diagnostics: getRedactedHostUpdateDiagnostics(homeDir, committedState),
      };
    }

    // Verification failed or timed out -> automatic rollback & suppress candidate
    const failureReason = sanitizeReason(verification.reason) ?? 'verification_failed';
    const rollbackSlotId = priorActiveSlotId ?? state.previousSlotId;
    const suppressedSlots: Record<string, HostSuppressedSlot> = {
      ...state.suppressedSlots,
      [candidate.slotId]: {
        slotId: candidate.slotId,
        reason: failureReason,
        failedAt: new Date(now()).toISOString(),
        retryAfter: now() + DEFAULT_SUPPRESS_TTL_MS,
      },
    };
    const rollbackAttempt: HostUpdateAttemptRecord = {
      attemptId,
      slotId: candidate.slotId,
      version: candidate.version,
      fingerprint: candidate.fingerprint,
      phase: 'rolled_back',
      startedAt,
      finishedAt: new Date(now()).toISOString(),
      reason: failureReason,
      ...(rollbackSlotId ? { rollbackToSlotId: rollbackSlotId } : {}),
    };
    const bootPendingBeforeClear = readBootPending(homeDir);
    rmSync(hostBootPendingPath(homeDir), { force: true });
    const rolledBackState: HostUpdaterState = {
      ...state,
      phase: 'rolled_back',
      ...(rollbackSlotId ? { activeSlotId: rollbackSlotId } : {}),
      pendingSlotId: undefined,
      suppressedSlots,
      lastAttempt: rollbackAttempt,
      history: [...state.history, rollbackAttempt].slice(-MAX_HISTORY_ENTRIES),
    };
    if (rollbackSlotId && rolledBackState.slots[rollbackSlotId]) {
      syncCompatMetadataFromSlot(homeDir, rolledBackState.slots[rollbackSlotId]);
    }
    writeHostUpdaterState(homeDir, rolledBackState);

    // If the broken candidate process is still running, trigger handoff/termination so extension reconnects to rollbackSlotId
    let rollbackVerified = false;
    if (rollbackSlotId && rolledBackState.slots[rollbackSlotId]) {
      const rollbackSlot = rolledBackState.slots[rollbackSlotId];
      const liveNow = readHostDiscoveryRaw(homeDir);
      const fallbackAfter = readLauncherFallback(homeDir);
      const liveIsAlreadyRollback =
        liveNow?.buildFingerprint === rollbackSlot.fingerprint &&
        (!discovery?.instanceId || liveNow.instanceId !== discovery.instanceId) &&
        (await probePingIdentity(port, liveNow, hooks)).ok;
      const launcherAlreadyFellBack =
        fallbackAfter?.failedSlotId === candidate.slotId &&
        fallbackAfter?.fallbackSlotId === rollbackSlotId;
      if (!liveIsAlreadyRollback && !launcherAlreadyFellBack) {
        const bootPendingPid =
          bootPendingBeforeClear?.slotId === candidate.slotId &&
          (bootPendingBeforeClear.attemptId ?? '') === attemptId &&
          typeof bootPendingBeforeClear.pid === 'number'
            ? bootPendingBeforeClear.pid
            : undefined;
        const badPid =
          verification.observedPid ??
          (liveNow?.buildFingerprint === candidate.fingerprint ? liveNow.pid : undefined) ??
          bootPendingPid;
        if (badPid !== undefined && badPid !== discovery?.pid) {
          await requestGracefulHandoffOrTerminate(homeDir, port, badPid, true, hooks);
        }
      }
      const restoreVerify = await verifyLiveHostCandidate(
        homeDir,
        rollbackSlot,
        {
          oldInstanceId:
            liveNow?.buildFingerprint === rollbackSlot.fingerprint &&
            liveNow.instanceId !== discovery?.instanceId
              ? undefined
              : (liveNow?.instanceId ?? discovery?.instanceId),
          expectedExtensionId,
          expectedExtensionBuildId,
        },
        Math.min(verifyTimeoutMs, 15000),
        hooks,
      );
      rollbackVerified = restoreVerify.ok;
    }

    return {
      ok: false,
      outcome: 'rolled_back',
      slotId: candidate.slotId,
      ...(rollbackSlotId ? { activeSlotId: rollbackSlotId } : {}),
      ...(state.previousSlotId ? { previousSlotId: state.previousSlotId } : {}),
      reason: failureReason,
      rollbackVerified,
      diagnostics: getRedactedHostUpdateDiagnostics(homeDir, rolledBackState),
    };
  } finally {
    unlock();
  }
}

export async function rollbackHost(
  homeDir: string,
  options: {
    slotId?: string;
    verifyTimeoutMs?: number;
    suppressPreviousActive?: boolean;
    force?: boolean;
    reason?: string;
    hooks?: UpdaterRuntimeHooks;
  } = {},
): Promise<HostRollbackResult> {
  const hooks = options.hooks ?? {};
  const now = hooks.now ?? Date.now;
  const verifyTimeoutMs = options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;

  let unlock: (() => void) | undefined;
  try {
    unlock = acquireHostUpdateLock(homeDir);
  } catch {
    return {
      ok: false,
      outcome: 'lock_busy',
      reason: 'update_lock_busy',
      diagnostics: getRedactedHostUpdateDiagnostics(homeDir),
    };
  }

  try {
    const state = recoverInterruptedHostUpdate(homeDir, { now, assumeLockHeld: true }).state;
    const targetSlotId = options.slotId ?? state.previousSlotId;
    if (!targetSlotId || !state.slots[targetSlotId]) {
      return {
        ok: false,
        outcome: 'no_rollback_slot',
        reason: 'no_previous_known_good_slot',
        diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
      };
    }
    const targetSlot = state.slots[targetSlotId];
    const integrity = verifySlotIntegrity(homeDir, targetSlot);
    if (!integrity.ok) {
      return {
        ok: false,
        outcome: 'failed',
        targetSlotId,
        reason: integrity.reason ?? 'rollback_slot_corrupt',
        diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
      };
    }

    const previousActiveSlotId = state.activeSlotId;
    const discovery = readHostDiscoveryRaw(homeDir);
    const port = resolveHostPortForHome(homeDir);
    const migrated = isLauncherMigrated(homeDir);
    const needsLiveSwitch = Boolean(
      discovery && migrated && discovery.buildFingerprint !== targetSlot.fingerprint,
    );

    if (needsLiveSwitch && !options.force) {
      try {
        const idleRes = await authenticatedHostRequest(
          homeDir,
          port,
          '/v1/updater/idle',
          { method: 'GET', timeoutMs: 2500 },
          hooks,
        );
        if (idleRes.ok) {
          const idleBody = await idleRes.json().catch(() => undefined);
          if (isRecord(idleBody) && idleBody.idle === false) {
            const busyReasons = Array.isArray(idleBody.reasons)
              ? idleBody.reasons.filter((item): item is string => typeof item === 'string')
              : ['host_busy'];
            return {
              ok: false,
              outcome: 'deferred_busy',
              targetSlotId: targetSlot.slotId,
              ...(previousActiveSlotId ? { previousActiveSlotId } : {}),
              reason: busyReasons[0] ?? 'host_busy',
              busyReasons: busyReasons.length ? busyReasons : ['host_busy'],
              reconnected: false,
              diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
            };
          }
        }
      } catch {
        // If the running host is hung or unreachable, allow rollback to proceed.
      }
    }

    const suppressedSlots = { ...state.suppressedSlots };
    delete suppressedSlots[targetSlot.slotId];
    const reason = sanitizeReason(options.reason) ?? 'manual_rollback';
    if (
      options.suppressPreviousActive !== false &&
      previousActiveSlotId &&
      previousActiveSlotId !== targetSlot.slotId
    ) {
      suppressedSlots[previousActiveSlotId] = {
        slotId: previousActiveSlotId,
        reason,
        failedAt: new Date(now()).toISOString(),
        retryAfter: now() + DEFAULT_SUPPRESS_TTL_MS,
      };
    }

    const attempt: HostUpdateAttemptRecord = {
      attemptId: randomUUID(),
      slotId: targetSlot.slotId,
      version: targetSlot.version,
      fingerprint: targetSlot.fingerprint,
      phase: 'rolled_back',
      startedAt: new Date(now()).toISOString(),
      finishedAt: new Date(now()).toISOString(),
      reason,
      rollbackToSlotId: targetSlot.slotId,
    };
    rmSync(hostBootPendingPath(homeDir), { force: true });
    rmSync(hostLauncherFallbackPath(homeDir), { force: true });
    const nextState: HostUpdaterState = {
      ...state,
      phase: 'rolled_back',
      activeSlotId: targetSlot.slotId,
      ...(previousActiveSlotId && previousActiveSlotId !== targetSlot.slotId
        ? { previousSlotId: previousActiveSlotId }
        : state.previousSlotId
          ? { previousSlotId: state.previousSlotId }
          : {}),
      pendingSlotId: undefined,
      suppressedSlots,
      lastAttempt: attempt,
      history: [...state.history, attempt].slice(-MAX_HISTORY_ENTRIES),
    };
    syncCompatMetadataFromSlot(homeDir, targetSlot);
    writeHostUpdaterState(homeDir, nextState);

    let reconnected = false;
    let verified: HostRollbackResult['verified'];
    if (discovery && migrated) {
      if (discovery.buildFingerprint !== targetSlot.fingerprint) {
        if (options.force) {
          await requestGracefulHandoffOrTerminate(homeDir, port, discovery.pid, true, hooks);
        } else {
          const handoff = await requestGracefulHandoffOrTerminate(
            homeDir,
            port,
            discovery.pid,
            false,
            hooks,
          );
          if (!handoff.accepted) {
            if (handoff.busyReasons?.length) {
              writeHostUpdaterState(homeDir, state);
              if (previousActiveSlotId && state.slots[previousActiveSlotId]) {
                syncCompatMetadataFromSlot(homeDir, state.slots[previousActiveSlotId]);
              }
              return {
                ok: false,
                outcome: 'deferred_busy',
                targetSlotId: targetSlot.slotId,
                ...(previousActiveSlotId ? { previousActiveSlotId } : {}),
                reason: handoff.reason ?? handoff.busyReasons[0] ?? 'host_busy',
                busyReasons: handoff.busyReasons,
                reconnected: false,
                diagnostics: getRedactedHostUpdateDiagnostics(homeDir, state),
              };
            }
            if (discovery.pid && discovery.pid > 0 && discovery.pid !== process.pid) {
              const killProcess =
                hooks.killProcess ??
                ((pid: number) => {
                  try {
                    process.kill(pid);
                  } catch {
                    // Process already exited.
                  }
                });
              killProcess(discovery.pid);
            }
          }
        }
      }
      const check = await verifyLiveHostCandidate(
        homeDir,
        targetSlot,
        {
          oldInstanceId:
            discovery.buildFingerprint === targetSlot.fingerprint
              ? undefined
              : discovery.instanceId,
        },
        verifyTimeoutMs,
        hooks,
      );
      reconnected = check.ok;
      if (!check.ok) {
        return {
          ok: false,
          outcome: 'rollback_unverified',
          targetSlotId: targetSlot.slotId,
          ...(previousActiveSlotId ? { previousActiveSlotId } : {}),
          reason: sanitizeReason(check.reason) ?? 'reconnect_timeout',
          reconnected: false,
          diagnostics: getRedactedHostUpdateDiagnostics(homeDir, nextState),
        };
      }
      if (check.verified) {
        verified = {
          pid: check.verified.pid,
          instanceId: check.verified.instanceId,
          version: check.verified.version,
          buildFingerprint: check.verified.buildFingerprint,
          readOnlyTabsProbeOk: check.verified.readOnlyTabsProbeOk,
        };
      }
    }

    return {
      ok: true,
      outcome: 'rolled_back',
      targetSlotId: targetSlot.slotId,
      ...(previousActiveSlotId ? { previousActiveSlotId } : {}),
      reason,
      reconnected,
      ...(verified ? { verified } : {}),
      diagnostics: getRedactedHostUpdateDiagnostics(homeDir, nextState),
    };
  } finally {
    unlock();
  }
}

export function getRedactedHostUpdateDiagnostics(
  homeDir: string,
  stateOverride?: HostUpdaterState,
): RedactedHostUpdateDiagnostics {
  const state = stateOverride ?? readHostUpdaterState(homeDir);
  const activeSlot = state.activeSlotId ? state.slots[state.activeSlotId] : undefined;
  const previousSlot = state.previousSlotId ? state.slots[state.previousSlotId] : undefined;
  const stagedSlot = state.stagedSlotId ? state.slots[state.stagedSlotId] : undefined;
  const fallback = readLauncherFallback(homeDir);
  const syncPending = (() => {
    try {
      return Boolean(
        lstatSync(join(hostDirectory(homeDir), 'host-sync-pending'), { throwIfNoEntry: false }),
      );
    } catch {
      return true;
    }
  })();
  const suppressedList = Object.values(state.suppressedSlots).map((entry) => ({
    slotId: entry.slotId,
    reason: sanitizeReason(entry.reason) ?? 'failed',
    failedAt: entry.failedAt,
  }));
  return {
    schemaVersion: state.schemaVersion,
    phase: state.phase,
    launcherMigrated: isLauncherMigrated(homeDir),
    ...(state.launcherVersion !== undefined ? { launcherVersion: state.launcherVersion } : {}),
    pilotAutoActivate: isPilotAutoActivateEnabled(homeDir, state),
    ...(activeSlot
      ? {
          activeSlotId: activeSlot.slotId,
          activeVersion: activeSlot.version,
          activeFingerprint: activeSlot.fingerprint,
        }
      : {}),
    ...(previousSlot
      ? {
          previousSlotId: previousSlot.slotId,
          previousVersion: previousSlot.version,
          previousFingerprint: previousSlot.fingerprint,
        }
      : {}),
    ...(stagedSlot
      ? {
          stagedSlotId: stagedSlot.slotId,
          stagedVersion: stagedSlot.version,
          stagedFingerprint: stagedSlot.fingerprint,
        }
      : {}),
    ...(state.pendingSlotId ? { pendingSlotId: state.pendingSlotId } : {}),
    suppressedCount: suppressedList.length,
    suppressedSlots: suppressedList,
    syncPending,
    ...(fallback ? { launcherFallback: fallback } : {}),
    ...(state.lastAttempt
      ? {
          lastAttempt: {
            slotId: state.lastAttempt.slotId,
            version: state.lastAttempt.version,
            fingerprint: state.lastAttempt.fingerprint,
            phase: state.lastAttempt.phase,
            startedAt: state.lastAttempt.startedAt,
            ...(state.lastAttempt.finishedAt ? { finishedAt: state.lastAttempt.finishedAt } : {}),
            ...(state.lastAttempt.reason
              ? { reason: sanitizeReason(state.lastAttempt.reason) }
              : {}),
            ...(state.lastAttempt.rollbackToSlotId
              ? { rollbackToSlotId: state.lastAttempt.rollbackToSlotId }
              : {}),
          },
        }
      : {}),
    slotCount: Object.keys(state.slots).length,
  };
}

export function summarizeProtocolForUpdater(
  negotiation: ReturnType<typeof negotiateProtocol> | undefined,
): ReturnType<typeof summarizeNegotiation> | undefined {
  return negotiation ? summarizeNegotiation(negotiation) : undefined;
}

export function copyHostDirectoryAtomically(sourceDir: string, destinationDir: string): void {
  copyDirectoryAtomically(sourceDir, destinationDir);
}

export function readSlotBundleFingerprint(homeDir: string): {
  version?: string;
  fingerprint?: string;
  slotId?: string;
} {
  const active = resolveActiveHostSlot(homeDir);
  if (active) {
    try {
      const fingerprint = sha256FileHex(active.bundlePath).slice(0, 16);
      return { version: active.slot.version, fingerprint, slotId: active.slot.slotId };
    } catch {
      // Fall back to legacy host files below.
    }
  }
  const dir = hostDirectory(homeDir);
  let fingerprint: string | undefined;
  try {
    const bundlePath = join(dir, 'host.cjs');
    const stat = statSync(bundlePath);
    if (stat.isFile()) fingerprint = sha256FileHex(bundlePath).slice(0, 16);
  } catch {
    try {
      const stored = readFileSync(join(dir, 'host-fingerprint.txt'), 'utf8').trim();
      if (stored) fingerprint = stored;
    } catch {
      // No stored fingerprint.
    }
  }
  let version: string | undefined;
  try {
    const stored = readFileSync(join(dir, 'host-version.txt'), 'utf8').trim();
    if (stored) version = stored;
  } catch {
    // No stored version.
  }
  return { ...(version ? { version } : {}), ...(fingerprint ? { fingerprint } : {}) };
}

export function resolveHostBundlePathFromEnv(): string | undefined {
  const bundlePath = process.env.BROWSERPAW_HOST_BUNDLE_PATH;
  if (!bundlePath || basename(bundlePath) !== 'host.cjs') return undefined;
  try {
    assertNoLinks(bundlePath);
    const stat = lstatSync(bundlePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return undefined;
    return bundlePath;
  } catch {
    return undefined;
  }
}
