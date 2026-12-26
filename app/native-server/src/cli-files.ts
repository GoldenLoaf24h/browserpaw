import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const STALE_LOCK_AGE_MS = 10 * 60 * 1000;
const WINDOWS_CIM_IDENTITY_PREFIX = 'cim:';
const WINDOWS_SUBSECOND_DIGITS = 7;
const WINDOWS_TICKS_PER_SECOND = 10_000_000;
const WINDOWS_CIM_TICK_TOLERANCE = 20_000_000;
export const MAX_JSON_FILE_BYTES = 4 * 1024 * 1024;
const RENAME_RETRY_DELAYS_MS = [15, 30, 60, 120] as const;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

interface LockPayload {
  pid: number;
  token: string;
  createdAt: string;
  processIdentity?: string;
}

interface LockOwner {
  pid: number;
  token?: string;
  createdAt?: unknown;
  processIdentity?: unknown;
}

/**
 * `timeoutMs` and `retryDelayMs` are accepted for compatibility with existing
 * call sites. Lock acquisition is intentionally non-blocking, so they do not
 * alter behavior.
 */
export interface AcquireLockOptions {
  verifyProcessIdentity?: boolean;
  timeoutMs?: number;
  retryDelayMs?: number;
}

let cachedSelfIdentity: string | undefined;
let cachedSelfIdentityComputed = false;

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function isLockOwner(value: unknown, allowLegacyGuard: boolean): value is LockOwner {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    typeof record.pid !== 'number' ||
    !Number.isSafeInteger(record.pid) ||
    record.pid < 1 ||
    record.pid > 0x7fffffff ||
    (!allowLegacyGuard && typeof record.token !== 'string')
  )
    return false;
  return true;
}

function sleepSync(milliseconds: number): void {
  const shared = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(shared), 0, 0, milliseconds);
}

export function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (
        !RENAME_RETRY_CODES.has(errorCode(error) ?? '') ||
        attempt >= RENAME_RETRY_DELAYS_MS.length
      )
        throw error;
      sleepSync(RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}

export function assertNoLinks(target: string): void {
  let current = path.resolve(target);
  for (;;) {
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    const isMacSystemRootLink =
      stat?.isSymbolicLink() &&
      (current === '/var' || current === '/tmp' || current === '/etc') &&
      path.resolve(path.dirname(current), fs.readlinkSync(current)) === `/private${current}`;
    if (stat?.isSymbolicLink() && !isMacSystemRootLink)
      throw new Error(`Symlink or junction forbidden: ${current}`);
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

export function ensureDirectory(target: string): void {
  assertNoLinks(target);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  assertNoLinks(target);
  if (!fs.statSync(target).isDirectory()) throw new Error(`Not a directory: ${target}`);
}

export function readJson<T = unknown>(target: string): T | undefined {
  assertNoLinks(target);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isSymbolicLink()) throw new Error(`Symlink or junction forbidden: ${target}`);
  if (!stat.isFile()) throw new Error(`Not a regular file: ${target}`);
  if (stat.size > MAX_JSON_FILE_BYTES)
    throw new Error(`JSON file exceeds ${MAX_JSON_FILE_BYTES} byte limit: ${target}`);
  return JSON.parse(fs.readFileSync(target, 'utf8')) as unknown as T;
}

export function atomicWrite(target: string, data: string | Buffer): void {
  assertNoLinks(target);
  const temporary = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${randomUUID()}.tmp`,
  );
  try {
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(descriptor, data);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    renameWithRetry(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function probeProcessIdentity(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') {
      const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat
        .slice(stat.lastIndexOf(')') + 2)
        .trim()
        .split(/ +/);
      return bootId && fields[19]
        ? `${bootId}:${fields[0] === 'Z' ? 'exited' : fields[19]}`
        : undefined;
    }
    const options: ExecFileSyncOptionsWithStringEncoding = {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    };
    if (process.platform === 'win32') {
      const executable = path.join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      const ticks = execFileSync(
        executable,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `try { $proc = Get-Process -Id ${pid} -ErrorAction Stop; if ($null -ne $proc.StartTime) { $proc.StartTime.ToUniversalTime().Ticks; exit 0 } } catch {}; $cimProcess = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction Stop; if ($null -ne $cimProcess -and $null -ne $cimProcess.CreationDate) { '${WINDOWS_CIM_IDENTITY_PREFIX}' + $cimProcess.CreationDate.ToUniversalTime().Ticks }`,
        ],
        options,
      ).trim();
      return /^(?:cim:)?\d+$/.test(ticks) ? ticks : undefined;
    }
    if (process.platform === 'darwin') {
      return (
        execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
          ...options,
          env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
        }).trim() || undefined
      );
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function readProcessIdentity(pid: number): string | undefined {
  if (pid === process.pid) {
    if (!cachedSelfIdentityComputed) {
      cachedSelfIdentity = probeProcessIdentity(pid);
      cachedSelfIdentityComputed = true;
    }
    return cachedSelfIdentity;
  }
  return probeProcessIdentity(pid);
}

export function __resetSelfIdentityCacheForTests(): void {
  cachedSelfIdentity = undefined;
  cachedSelfIdentityComputed = false;
}

function parseWindowsTicks(identity: string): { seconds: number; subsecond: number } | undefined {
  const normalized = identity.startsWith(WINDOWS_CIM_IDENTITY_PREFIX)
    ? identity.slice(WINDOWS_CIM_IDENTITY_PREFIX.length)
    : identity;
  if (!/^\d+$/.test(normalized)) return undefined;
  const secondsPart =
    normalized.length > WINDOWS_SUBSECOND_DIGITS
      ? normalized.slice(0, -WINDOWS_SUBSECOND_DIGITS)
      : '0';
  const subsecondPart = normalized.slice(-WINDOWS_SUBSECOND_DIGITS);
  const seconds = Number(secondsPart);
  const subsecond = Number(subsecondPart);
  if (!Number.isSafeInteger(seconds) || !Number.isSafeInteger(subsecond)) return undefined;
  return { seconds, subsecond };
}

function processIdentitiesDiffer(ownerIdentity: string, currentIdentity: string): boolean {
  if (currentIdentity === ownerIdentity) return false;
  if (
    ownerIdentity.startsWith(WINDOWS_CIM_IDENTITY_PREFIX) ||
    currentIdentity.startsWith(WINDOWS_CIM_IDENTITY_PREFIX)
  ) {
    const ownerTicks = parseWindowsTicks(ownerIdentity);
    const currentTicks = parseWindowsTicks(currentIdentity);
    if (!ownerTicks || !currentTicks) return false;
    const secondDelta = Math.abs(currentTicks.seconds - ownerTicks.seconds);
    if (secondDelta > 3) return true;
    const tickDelta = Math.abs(
      (currentTicks.seconds - ownerTicks.seconds) * WINDOWS_TICKS_PER_SECOND +
        (currentTicks.subsecond - ownerTicks.subsecond),
    );
    return tickDelta > WINDOWS_CIM_TICK_TOLERANCE;
  }
  return true;
}

function ownerExited(owner: LockOwner, now = Date.now()): boolean {
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    // ESRCH means the process is gone. EPERM means it exists but is not ours;
    // treat it as alive instead of throwing. Any other unexpected error keeps
    // the lock conservative (not reaped).
    if (errorCode(error) === 'ESRCH') return true;
    if (errorCode(error) !== 'EPERM') return false;
  }
  if (typeof owner.processIdentity === 'string') {
    const currentIdentity = readProcessIdentity(owner.pid);
    return (
      currentIdentity !== undefined &&
      processIdentitiesDiffer(owner.processIdentity, currentIdentity)
    );
  }
  // Without a process identity we can still recover locks left behind after a
  // PID was reused by an unrelated process: fall back to the lock's age.
  const createdAt = Date.parse(String(owner.createdAt));
  return Number.isFinite(createdAt) && now - createdAt > STALE_LOCK_AGE_MS;
}

function sameFile(left: fs.Stats | undefined, right: fs.Stats | undefined): boolean {
  if (!left?.isFile() || !right?.isFile()) return false;
  return left.dev === right.dev && left.ino === right.ino;
}

export function acquireLock(
  target: string,
  { verifyProcessIdentity = false }: AcquireLockOptions = {},
): () => void {
  assertNoLinks(target);
  const reapTarget = `${target}.reap`;
  assertNoLinks(reapTarget);
  const busy = (): Error =>
    Object.assign(
      new Error(
        'Session busy or stale lock; verify the previous owner has stopped before removing its .lock file. Unknown actions must not be replayed.',
      ),
      { code: 'EBUSY' },
    );
  const token = randomUUID();
  const payload: LockPayload = {
    pid: process.pid,
    token,
    createdAt: new Date().toISOString(),
  };
  if (verifyProcessIdentity || process.platform === 'linux')
    payload.processIdentity = readProcessIdentity(process.pid);

  const readOwner = (filename: string, allowLegacyGuard = false): LockOwner | undefined => {
    try {
      const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
      if (!stat?.isFile()) return undefined;
      const value: unknown = JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (!isLockOwner(value, allowLegacyGuard)) return undefined;
      return value;
    } catch {
      return undefined;
    }
  };
  const readLock = (): LockOwner | undefined => readOwner(target);
  const readGuard = (): LockOwner | undefined => readOwner(reapTarget, true);
  const isOurs = (owner: LockOwner | undefined): boolean =>
    owner !== undefined && owner.pid === process.pid && owner.token === token;
  const clearStaleGuard = (): boolean => {
    const stat = fs.lstatSync(reapTarget, { throwIfNoEntry: false });
    if (!stat) return true;
    if (!stat.isFile()) return false;
    const guard = readGuard();
    if (guard ? !ownerExited(guard) : Date.now() - stat.mtimeMs <= STALE_LOCK_AGE_MS) return false;
    const current = fs.lstatSync(reapTarget, { throwIfNoEntry: false });
    if (!current) return true;
    if (
      !sameFile(stat, current) ||
      stat.mtimeMs !== current.mtimeMs ||
      stat.size !== current.size ||
      JSON.stringify(readGuard()) !== JSON.stringify(guard)
    )
      return false;
    fs.rmSync(reapTarget, { force: true });
    return true;
  };
  const isStaleCorruptLock = (): boolean => {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    return (
      Boolean(stat?.isFile()) &&
      Date.now() - (stat?.mtimeMs ?? 0) > STALE_LOCK_AGE_MS &&
      !readLock()
    );
  };
  const writeExclusive = (filename: string, owner: LockPayload): void => {
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(filename, 'wx', 0o600);
      fs.writeFileSync(descriptor, JSON.stringify(owner));
    } catch (error) {
      if (descriptor !== undefined) {
        const written = fs.fstatSync(descriptor);
        if (sameFile(written, fs.lstatSync(filename, { throwIfNoEntry: false })))
          fs.rmSync(filename, { force: true });
      }
      throw error;
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
  };
  const unlock = (): void => {
    if (isOurs(readLock())) fs.rmSync(target, { force: true });
  };
  const writeFresh = (reaping = false): void => {
    writeExclusive(target, payload);
    try {
      if (reaping) {
        if (!isOurs(readGuard())) throw busy();
      } else if (!clearStaleGuard() || fs.existsSync(reapTarget)) {
        throw busy();
      }
      if (!isOurs(readLock())) throw busy();
    } catch (error) {
      unlock();
      throw error;
    }
  };

  try {
    writeFresh();
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;

    const existing = readLock();
    if (!existing && !isStaleCorruptLock()) throw busy();
    if (existing && !ownerExited(existing)) throw busy();

    const guard: LockPayload = {
      ...payload,
      processIdentity: payload.processIdentity ?? readProcessIdentity(process.pid),
    };
    for (let attempt = 0; ; attempt++) {
      try {
        assertNoLinks(reapTarget);
        writeExclusive(reapTarget, guard);
        break;
      } catch (reapError) {
        if (errorCode(reapError) !== 'EEXIST') throw reapError;
        if (attempt >= 3 || !clearStaleGuard()) throw busy();
      }
    }
    try {
      const confirmed = readLock();
      if (existing) {
        if (
          !confirmed ||
          confirmed.token !== existing.token ||
          confirmed.pid !== existing.pid ||
          confirmed.processIdentity !== existing.processIdentity
        )
          throw busy();
      } else if (confirmed || !isStaleCorruptLock()) {
        throw busy();
      }
      if (!isOurs(readGuard())) throw busy();
      fs.rmSync(target, { force: true });
      writeFresh(true);
    } finally {
      if (isOurs(readGuard())) fs.rmSync(reapTarget, { force: true });
    }
  }

  return unlock;
}
