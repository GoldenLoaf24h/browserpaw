const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const STALE_LOCK_AGE_MS = 10 * 60 * 1000;

function assertNoLinks(target) {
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

function ensureDirectory(target) {
  assertNoLinks(target);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  assertNoLinks(target);
  if (!fs.statSync(target).isDirectory()) throw new Error(`Not a directory: ${target}`);
}

function readJson(target) {
  assertNoLinks(target);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error(`Not a regular file: ${target}`);
  return JSON.parse(fs.readFileSync(target, 'utf8'));
}

function atomicWrite(target, data) {
  assertNoLinks(target);
  const temporary = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${randomUUID()}.tmp`,
  );
  try {
    fs.writeFileSync(temporary, data, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function readProcessIdentity(pid) {
  try {
    if (process.platform === 'linux') {
      const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/ +/);
      return bootId && fields[19] ? `${bootId}:${fields[0] === 'Z' ? 'exited' : fields[19]}` : undefined;
    }
    const options = {
      encoding: 'utf8',
      timeout: 1500,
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
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
        ],
        options,
      ).trim();
      return /^\d+$/.test(ticks) ? ticks : undefined;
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

function ownerExited(owner) {
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    return error.code === 'ESRCH';
  }
  if (typeof owner.processIdentity !== 'string') return false;
  const currentIdentity = readProcessIdentity(owner.pid);
  return currentIdentity !== undefined && currentIdentity !== owner.processIdentity;
}

function sameFile(left, right) {
  return left?.isFile() && right?.isFile() && left.dev === right.dev && left.ino === right.ino;
}

function acquireLock(target, { verifyProcessIdentity = false } = {}) {
  assertNoLinks(target);
  const reapTarget = `${target}.reap`;
  assertNoLinks(reapTarget);
  const busy = () =>
    Object.assign(
      new Error(
        'Session busy or stale lock; verify the previous owner has stopped before removing its .lock file. Unknown actions must not be replayed.',
      ),
      { code: 'EBUSY' },
    );
  const token = randomUUID();
  const payload = { pid: process.pid, token, createdAt: new Date().toISOString() };
  if (verifyProcessIdentity || process.platform === 'linux')
    payload.processIdentity = readProcessIdentity(process.pid);

  const readOwner = (filename, allowLegacyGuard = false) => {
    try {
      const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
      if (!stat?.isFile()) return undefined;
      const value = JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (
        !value ||
        !Number.isSafeInteger(value.pid) ||
        value.pid < 1 ||
        value.pid > 0x7fffffff ||
        (!allowLegacyGuard && typeof value.token !== 'string')
      )
        return undefined;
      return value;
    } catch {
      return undefined;
    }
  };
  const readLock = () => readOwner(target);
  const readGuard = () => readOwner(reapTarget, true);
  const isOurs = (owner) => owner?.pid === process.pid && owner?.token === token;
  const clearStaleGuard = () => {
    const stat = fs.lstatSync(reapTarget, { throwIfNoEntry: false });
    if (!stat) return true;
    if (!stat.isFile()) return false;
    const guard = readGuard();
    if (guard ? !ownerExited(guard) : Date.now() - stat.mtimeMs <= STALE_LOCK_AGE_MS)
      return false;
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
  const isStaleCorruptLock = () => {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    return (
      Boolean(stat?.isFile()) &&
      Date.now() - stat.mtimeMs > STALE_LOCK_AGE_MS &&
      !readLock()
    );
  };
  const writeExclusive = (filename, owner) => {
    let descriptor;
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
  const unlock = () => {
    if (isOurs(readLock())) fs.rmSync(target, { force: true });
  };
  const writeFresh = (reaping = false) => {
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
    if (error.code !== 'EEXIST') throw error;

    const existing = readLock();
    if (!existing && !isStaleCorruptLock()) throw busy();
    if (existing && !ownerExited(existing)) throw busy();

    const guard = {
      ...payload,
      processIdentity: payload.processIdentity ?? readProcessIdentity(process.pid),
    };
    for (let attempt = 0; ; attempt++) {
      try {
        assertNoLinks(reapTarget);
        writeExclusive(reapTarget, guard);
        break;
      } catch (reapError) {
        if (reapError.code !== 'EEXIST') throw reapError;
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

module.exports = { assertNoLinks, ensureDirectory, readJson, atomicWrite, acquireLock };
