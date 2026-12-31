import { createHash } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { MAX_JSON_FILE_BYTES, acquireLock, assertNoLinks, atomicWrite } from './cli-files';

export const TEMPORARY_COPY_MARKER_VERSION = 1 as const;
export const TEMPORARY_COPY_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Only CLI staging copies listed here may ever be reclaimed automatically. */
export const TEMPORARY_COPY_TEMP_FILE_NAMES: ReadonlySet<string> = new Set(['bookmarks']);

const MARKER_PREFIX = '.tmp-copy-';
const MARKER_SUFFIX = '.marker.json';
const LOCK_FILE = '.output-retention.lock';
const MIN_AGE_NS = BigInt(TEMPORARY_COPY_MIN_AGE_MS) * BigInt(1_000_000);
const NS_PER_MS = BigInt(1_000_000);
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const digest = /^[\da-f]{64}$/;
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const terminalTaskStatuses = new Set(['finished', 'cancelled']);
const MAX_SCAN_BYTES = MAX_JSON_FILE_BYTES;
const MAX_SCAN_DEPTH = 64;

export interface TemporaryCopyMarker {
  version: typeof TEMPORARY_COPY_MARKER_VERSION;
  kind: 'temporary-copy';
  taskId: string | null;
  requestId: string;
  tempFileName: string;
  createdAt: string;
  formalPath: string;
  sizeBytes: number;
  sha256: string;
}

export interface TemporaryCopyMarkerInput {
  requestId: string;
  taskId: string | null;
  tempFileName: string;
  formalPath: string;
  createdAt?: string;
}

export function temporaryCopyMarkerFileName(tempFileName: string): string {
  return `${MARKER_PREFIX}${tempFileName}${MARKER_SUFFIX}`;
}

interface Identity {
  dev: bigint;
  ino: bigint;
  size: number;
  mtimeNs: bigint;
}

interface FileFacts extends Identity {
  nlink: number;
  sha256: string;
}

interface Candidate {
  bucket: string;
  requestId: string;
  bucketDirectory: string;
  directory: string;
  tempFileName: string;
  markerName: string;
  tempPath: string;
  markerPath: string;
}

interface Verified {
  marker: TemporaryCopyMarker;
  markerIdentity: Identity;
  temp: FileFacts;
  formal: FileFacts;
}

type Probe = 'missing' | 'unreadable' | 'link' | 'file' | 'directory' | 'other';
type TextRead = { state: 'missing' } | { state: 'unreadable' } | { state: 'ok'; text: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function lstatBig(path: string) {
  try {
    return lstatSync(path, { throwIfNoEntry: false, bigint: true });
  } catch {
    return undefined;
  }
}

/** Only a genuine absence counts as `missing`; every other failure is uncertain. */
function probePath(path: string): Probe {
  try {
    assertNoLinks(path);
  } catch {
    return 'unreadable';
  }
  let stat;
  try {
    stat = lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
  if (!stat) return 'missing';
  if (stat.isSymbolicLink()) return 'link';
  if (stat.isFile()) return 'file';
  if (stat.isDirectory()) return 'directory';
  return 'other';
}

function isManagedDirectory(path: string): boolean {
  return probePath(path) === 'directory';
}

function readDirectory(path: string): string[] | undefined {
  try {
    return readdirSync(path);
  } catch {
    return undefined;
  }
}

function readTextStrict(path: string): TextRead {
  const probe = probePath(path);
  if (probe === 'missing') return { state: 'missing' };
  if (probe !== 'file') return { state: 'unreadable' };
  try {
    if (lstatSync(path).size > MAX_SCAN_BYTES) return { state: 'unreadable' };
    return { state: 'ok', text: readFileSync(path, 'utf8') };
  } catch {
    return { state: 'unreadable' };
  }
}

function hashDescriptor(descriptor: number): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (;;) {
    const read = readSync(descriptor, buffer, 0, buffer.length, null);
    if (read <= 0) break;
    hash.update(read === buffer.length ? buffer : buffer.subarray(0, read));
  }
  return hash.digest('hex');
}

function identityOf(path: string): Identity | undefined {
  const stat = lstatBig(path);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return undefined;
  return { dev: stat.dev, ino: stat.ino, size: Number(stat.size), mtimeNs: stat.mtimeNs };
}

/** Hashes the exact inode that was opened, so a swapped path cannot pass. */
function inspectFile(path: string): FileFacts | undefined {
  const link = lstatBig(path);
  if (!link || link.isSymbolicLink() || !link.isFile()) return undefined;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, 'r');
    const handle = fstatSync(descriptor, { bigint: true });
    if (!handle.isFile() || handle.dev !== link.dev || handle.ino !== link.ino) return undefined;
    return {
      dev: handle.dev,
      ino: handle.ino,
      size: Number(handle.size),
      mtimeNs: handle.mtimeNs,
      nlink: Number(handle.nlink),
      sha256: hashDescriptor(descriptor),
    };
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function sameIdentity(left: Identity, right: Identity): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs
  );
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function normalizeForMatch(value: string): string {
  return value
    .trim()
    .replace(/^file:\/\//i, '')
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .toLowerCase();
}

function stringReferences(
  value: string,
  target: string,
  tempFileName: string,
  scoped: boolean,
): boolean {
  const normalized = normalizeForMatch(value);
  if (!normalized) return false;
  if (normalized.includes(target)) return true;
  if (normalized.endsWith(`/${tempFileName}`)) return true;
  return scoped && normalized === tempFileName;
}

/** Returns true when the scan could not see every string in `value`. */
function collectStrings(value: unknown, out: string[], depth = 0): boolean {
  if (depth > MAX_SCAN_DEPTH) return true;
  if (typeof value === 'string') {
    out.push(value);
    return false;
  }
  if (Array.isArray(value)) {
    let truncated = false;
    for (const item of value) truncated = collectStrings(item, out, depth + 1) || truncated;
    return truncated;
  }
  if (isPlainRecord(value)) {
    let truncated = false;
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      truncated = collectStrings(item, out, depth + 1) || truncated;
    }
    return truncated;
  }
  return false;
}

/** True when any string in `value` points at the temporary copy. */
export function referencesTemporaryCopy(value: unknown, tempPath: string): boolean {
  const target = normalizeForMatch(tempPath);
  const tempFileName = basename(tempPath);
  const strings: string[] = [];
  const truncated = collectStrings(value, strings);
  if (truncated) return true;
  return strings.some((item) => stringReferences(item, target, tempFileName, true));
}

function documentReferences(
  text: string,
  target: string,
  tempFileName: string,
  scoped: boolean,
): 'referenced' | 'clean' | 'unknown' {
  if (stringReferences(text, target, tempFileName, false)) return 'referenced';
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return 'unknown';
  }
  const strings: string[] = [];
  if (collectStrings(parsed, strings)) return 'unknown';
  return strings.some((item) => stringReferences(item, target, tempFileName, scoped))
    ? 'referenced'
    : 'clean';
}

const knownTaskStatuses = new Set(['active', 'finished', 'cancelled']);

/** Mirrors the ledger writer's entry validation so a truncated entry never counts. */
function isValidTaskEntry(taskId: string, value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  return (
    value.id === taskId &&
    typeof value.name === 'string' &&
    typeof value.status === 'string' &&
    knownTaskStatuses.has(value.status) &&
    typeof value.maxPages === 'number' &&
    Number.isFinite(value.maxPages) &&
    typeof value.createdAt === 'number' &&
    Number.isFinite(value.createdAt) &&
    typeof value.updatedAt === 'number' &&
    Number.isFinite(value.updatedAt) &&
    Array.isArray(value.pages) &&
    value.pages.every(isPlainRecord) &&
    Array.isArray(value.pendingCreations) &&
    value.pendingCreations.every(isPlainRecord)
  );
}

function parseTaskLedger(text: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed) || parsed.version !== 1 || !isPlainRecord(parsed.tasks))
    return undefined;
  for (const [taskId, entry] of Object.entries(parsed.tasks)) {
    if (!isValidTaskEntry(taskId, entry)) return undefined;
  }
  return parsed.tasks;
}

function parseMarker(raw: unknown, candidate: Candidate): TemporaryCopyMarker | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const taskId = candidate.bucket === 'misc' ? null : candidate.bucket;
  if (raw.version !== TEMPORARY_COPY_MARKER_VERSION || raw.kind !== 'temporary-copy')
    return undefined;
  if (raw.requestId !== candidate.requestId || raw.taskId !== taskId) return undefined;
  if (raw.tempFileName !== candidate.tempFileName) return undefined;
  const createdAt = raw.createdAt;
  if (typeof createdAt !== 'string' || !isoTimestamp.test(createdAt)) return undefined;
  const createdAtMs = Date.parse(createdAt);
  if (!Number.isFinite(createdAtMs) || new Date(createdAtMs).toISOString() !== createdAt)
    return undefined;
  const formalPath = raw.formalPath;
  if (typeof formalPath !== 'string' || !formalPath.trim() || !isAbsolute(formalPath))
    return undefined;
  const sizeBytes = raw.sizeBytes;
  if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
    return undefined;
  const sha256 = raw.sha256;
  if (typeof sha256 !== 'string' || !digest.test(sha256)) return undefined;
  return {
    version: TEMPORARY_COPY_MARKER_VERSION,
    kind: 'temporary-copy',
    taskId,
    requestId: candidate.requestId,
    tempFileName: candidate.tempFileName,
    createdAt,
    formalPath,
    sizeBytes,
    sha256,
  };
}

function markerTempFileName(fileName: string): string | undefined {
  if (!fileName.startsWith(MARKER_PREFIX) || !fileName.endsWith(MARKER_SUFFIX)) return undefined;
  const tempFileName = fileName.slice(MARKER_PREFIX.length, fileName.length - MARKER_SUFFIX.length);
  if (basename(tempFileName) !== tempFileName || !tempFileName) return undefined;
  return TEMPORARY_COPY_TEMP_FILE_NAMES.has(tempFileName) ? tempFileName : undefined;
}

function siblingsReference(candidate: Candidate, target: string): boolean {
  const entries = readDirectory(candidate.directory);
  if (!entries) return true;
  for (const entry of entries) {
    if (entry === candidate.tempFileName || entry === candidate.markerName) continue;
    const read = readTextStrict(join(candidate.directory, entry));
    if (read.state !== 'ok') return true;
    if (/\.json$/i.test(entry)) {
      if (documentReferences(read.text, target, candidate.tempFileName, true) !== 'clean')
        return true;
    } else if (stringReferences(read.text, target, candidate.tempFileName, false)) {
      return true;
    }
  }
  return false;
}

function verifyCandidate(root: string, candidate: Candidate, now: number): Verified | undefined {
  if (!isManagedDirectory(root)) return undefined;
  if (!isManagedDirectory(candidate.bucketDirectory) || !isManagedDirectory(candidate.directory))
    return undefined;
  if (probePath(candidate.markerPath) !== 'file' || probePath(candidate.tempPath) !== 'file')
    return undefined;

  const markerRead = readTextStrict(candidate.markerPath);
  if (markerRead.state !== 'ok') return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(markerRead.text);
  } catch {
    return undefined;
  }
  const marker = parseMarker(raw, candidate);
  if (!marker) return undefined;
  const markerIdentity = identityOf(candidate.markerPath);
  if (!markerIdentity) return undefined;

  const formalPath = marker.formalPath;
  if (isInside(root, formalPath) || isInside(candidate.directory, formalPath)) return undefined;
  if (probePath(formalPath) !== 'file') return undefined;

  const temp = inspectFile(candidate.tempPath);
  const formal = inspectFile(formalPath);
  if (!temp || !formal) return undefined;
  if (temp.dev === formal.dev && temp.ino === formal.ino) return undefined;
  if (temp.ino <= BigInt(0) || formal.ino <= BigInt(0)) return undefined;
  if (temp.nlink !== 1) return undefined;
  if (temp.size !== marker.sizeBytes || formal.size !== marker.sizeBytes) return undefined;
  if (temp.sha256 !== marker.sha256 || formal.sha256 !== marker.sha256) return undefined;

  const createdAtMs = Date.parse(marker.createdAt);
  const createdNs = BigInt(createdAtMs) * NS_PER_MS;
  const newest = createdNs > temp.mtimeNs ? createdNs : temp.mtimeNs;
  if (newest > BigInt(now) * NS_PER_MS - MIN_AGE_NS) return undefined;

  const home = dirname(root);
  const target = normalizeForMatch(candidate.tempPath);

  const ledger = readTextStrict(join(home, 'tasks.json'));
  if (ledger.state === 'unreadable') return undefined;
  let tasks: Record<string, unknown> | undefined;
  if (ledger.state === 'ok') {
    tasks = parseTaskLedger(ledger.text);
    if (!tasks) return undefined;
    if (documentReferences(ledger.text, target, candidate.tempFileName, true) !== 'clean')
      return undefined;
  }
  if (candidate.bucket !== 'misc') {
    if (!tasks || !Object.prototype.hasOwnProperty.call(tasks, candidate.bucket)) return undefined;
    const entry = tasks[candidate.bucket];
    if (!isPlainRecord(entry) || entry.id !== candidate.bucket) return undefined;
    if (typeof entry.status !== 'string' || !terminalTaskStatuses.has(entry.status))
      return undefined;
  }

  const workflows = readTextStrict(join(home, 'workflows.json'));
  if (workflows.state === 'unreadable') return undefined;
  if (workflows.state === 'ok') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(workflows.text);
    } catch {
      return undefined;
    }
    if (!isPlainRecord(parsed) || !Array.isArray(parsed.workflows)) return undefined;
    if (documentReferences(workflows.text, target, candidate.tempFileName, true) !== 'clean')
      return undefined;
  }

  if (siblingsReference(candidate, target)) return undefined;

  return { marker, markerIdentity, temp, formal };
}

function removeIfEmpty(path: string): void {
  if (!isManagedDirectory(path)) return;
  const entries = readDirectory(path);
  if (!entries || entries.length) return;
  try {
    rmdirSync(path);
  } catch {
    // Another writer filled the directory again; keep it.
  }
}

function reclaim(root: string, candidate: Candidate, first: Verified, now: number): void {
  const second = verifyCandidate(root, candidate, now);
  if (!second) return;
  if (!sameIdentity(first.markerIdentity, second.markerIdentity)) return;
  if (!sameIdentity(first.temp, second.temp) || !sameIdentity(first.formal, second.formal)) return;
  if (JSON.stringify(first.marker) !== JSON.stringify(second.marker)) return;

  const current = identityOf(candidate.tempPath);
  if (!current || !sameIdentity(current, second.temp)) return;
  try {
    unlinkSync(candidate.tempPath);
  } catch {
    return;
  }
  const marker = identityOf(candidate.markerPath);
  if (marker && sameIdentity(marker, second.markerIdentity)) {
    try {
      unlinkSync(candidate.markerPath);
    } catch {
      // Keep the marker so a later run can retry the verification.
    }
  }
  removeIfEmpty(candidate.directory);
  removeIfEmpty(candidate.bucketDirectory);
}

/**
 * Reclaims verified temporary staging copies only. Unmarked files, standalone
 * exports, receipts and anything still referenced are never removed.
 */
export async function pruneOutput(root: string, current: string, now = Date.now()): Promise<void> {
  assertNoLinks(root);
  if (!Number.isSafeInteger(now)) return;
  if (!isManagedDirectory(root)) return;
  const buckets = readDirectory(root);
  if (!buckets) return;
  const protectedRequest = resolve(current);
  const candidates: Candidate[] = [];
  for (const bucket of buckets) {
    if (bucket !== 'misc' && !uuid.test(bucket)) continue;
    const bucketDirectory = join(root, bucket);
    if (!isManagedDirectory(bucketDirectory)) continue;
    const requests = readDirectory(bucketDirectory);
    if (!requests) continue;
    for (const requestId of requests) {
      if (!uuid.test(requestId)) continue;
      const directory = join(bucketDirectory, requestId);
      if (resolve(directory) === protectedRequest) continue;
      if (!isManagedDirectory(directory)) continue;
      const files = readDirectory(directory);
      if (!files) continue;
      for (const file of files) {
        const tempFileName = markerTempFileName(file);
        if (!tempFileName) continue;
        candidates.push({
          bucket,
          requestId,
          bucketDirectory,
          directory,
          tempFileName,
          markerName: file,
          tempPath: join(directory, tempFileName),
          markerPath: join(directory, file),
        });
      }
    }
  }
  if (!candidates.length) return;

  const verified: { candidate: Candidate; facts: Verified }[] = [];
  for (const candidate of candidates) {
    const facts = verifyCandidate(root, candidate, now);
    if (facts) verified.push({ candidate, facts });
  }
  if (!verified.length) return;

  let unlock: (() => void) | undefined;
  try {
    unlock = acquireLock(join(root, LOCK_FILE));
  } catch {
    return;
  }
  try {
    for (const { candidate, facts } of verified) {
      try {
        reclaim(root, candidate, facts, now);
      } catch {
        // Any uncertainty keeps the files untouched.
      }
    }
  } finally {
    try {
      unlock();
    } catch {
      // Lock cleanup is best effort.
    }
  }
}

/**
 * Marks a CLI staging copy as reclaimable. The caller must already have
 * verified that nothing references the temporary file.
 */
export async function writeTemporaryCopyMarker(
  root: string,
  input: TemporaryCopyMarkerInput,
): Promise<string> {
  const { requestId, taskId, tempFileName } = input;
  if (!uuid.test(requestId)) throw new Error('Invalid request id for a temporary copy marker.');
  if (taskId !== null && !uuid.test(taskId))
    throw new Error('Invalid task id for a temporary copy marker.');
  if (basename(tempFileName) !== tempFileName || !TEMPORARY_COPY_TEMP_FILE_NAMES.has(tempFileName))
    throw new Error('Unsupported temporary copy file name.');
  const createdAt = input.createdAt ?? new Date().toISOString();
  const createdAtMs = Date.parse(createdAt);
  if (
    !isoTimestamp.test(createdAt) ||
    !Number.isFinite(createdAtMs) ||
    new Date(createdAtMs).toISOString() !== createdAt
  )
    throw new Error('Invalid temporary copy timestamp.');
  if (
    typeof input.formalPath !== 'string' ||
    !input.formalPath.trim() ||
    !isAbsolute(input.formalPath)
  )
    throw new Error('Invalid formal path for a temporary copy marker.');

  const directory = join(root, taskId ?? 'misc', requestId);
  const tempPath = join(directory, tempFileName);
  const markerPath = join(directory, temporaryCopyMarkerFileName(tempFileName));
  const formalPath = resolve(input.formalPath);
  if (isInside(root, formalPath) || isInside(directory, formalPath))
    throw new Error('Formal output must live outside the managed output root.');
  if (!isManagedDirectory(root) || !isManagedDirectory(directory))
    throw new Error('Temporary copy marker requires a managed request directory.');
  if (probePath(tempPath) !== 'file' || probePath(formalPath) !== 'file')
    throw new Error('Temporary copy marker requires two readable files.');

  const candidate: Candidate = {
    bucket: taskId ?? 'misc',
    requestId,
    bucketDirectory: join(root, taskId ?? 'misc'),
    directory,
    tempFileName,
    markerName: temporaryCopyMarkerFileName(tempFileName),
    tempPath,
    markerPath,
  };
  if (siblingsReference(candidate, normalizeForMatch(tempPath)))
    throw new Error('Temporary copy is still referenced inside the request directory.');

  const temp = inspectFile(tempPath);
  const formal = inspectFile(formalPath);
  if (!temp || !formal) throw new Error('Temporary copy marker requires two readable files.');
  if (temp.ino <= BigInt(0) || formal.ino <= BigInt(0)) throw new Error('Unknown file identity.');
  if (temp.dev === formal.dev && temp.ino === formal.ino)
    throw new Error('Temporary copy must be an independent file.');
  if (temp.nlink !== 1) throw new Error('Temporary copy must not be hard linked.');
  if (temp.size !== formal.size || temp.sha256 !== formal.sha256)
    throw new Error('Temporary copy must match the formal output.');

  const marker: TemporaryCopyMarker = {
    version: TEMPORARY_COPY_MARKER_VERSION,
    kind: 'temporary-copy',
    taskId,
    requestId,
    tempFileName,
    createdAt,
    formalPath,
    sizeBytes: formal.size,
    sha256: formal.sha256,
  };

  const unlock = acquireLock(join(root, LOCK_FILE));
  try {
    if (
      !isManagedDirectory(root) ||
      !isManagedDirectory(directory) ||
      probePath(tempPath) !== 'file' ||
      probePath(formalPath) !== 'file' ||
      siblingsReference(candidate, normalizeForMatch(tempPath))
    )
      throw new Error('Temporary copy changed before the marker could be written.');
    const lockedTemp = inspectFile(tempPath);
    const lockedFormal = inspectFile(formalPath);
    if (
      !lockedTemp ||
      !lockedFormal ||
      lockedTemp.nlink !== 1 ||
      !sameIdentity(temp, lockedTemp) ||
      !sameIdentity(formal, lockedFormal) ||
      lockedTemp.sha256 !== marker.sha256 ||
      lockedFormal.sha256 !== marker.sha256
    )
      throw new Error('Temporary copy changed before the marker could be written.');
    atomicWrite(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
  } finally {
    unlock();
  }
  return markerPath;
}
