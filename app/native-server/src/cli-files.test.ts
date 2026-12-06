import { spawnSync } from 'node:child_process';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, jest } from '@jest/globals';

const { acquireLock, atomicWrite, readJson, renameWithRetry } = require('./cli-files.cjs') as {
  acquireLock: (target: string) => () => void;
  atomicWrite: (target: string, data: string | Buffer) => void;
  readJson: (target: string) => unknown;
  renameWithRetry: (from: string, to: string) => void;
};

const directories: string[] = [];
function testDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'browserpaw-cli-files-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  if (!child.pid) throw new Error('Could not obtain a dead process ID');
  return child.pid;
}

describe('recoverable CLI locks', () => {
  it('writes owner metadata and releases the lock', () => {
    const target = join(testDir(), '.test.lock');
    const unlock = acquireLock(target);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toMatchObject({
      pid: process.pid,
      createdAt: expect.any(String),
    });
    unlock();
    expect(existsSync(target)).toBe(false);
  });

  it('recovers a stale reaper guard instead of wedging every future install', () => {
    const directory = testDir();
    const target = join(directory, '.test.lock');
    const reap = `${target}.reap`;
    const pid = deadPid();
    writeFileSync(
      target,
      JSON.stringify({ pid, token: 'dead', createdAt: new Date().toISOString() }),
    );
    writeFileSync(reap, JSON.stringify({ pid, createdAt: new Date().toISOString() }));

    const unlock = acquireLock(target);
    expect(JSON.parse(readFileSync(target, 'utf8')).pid).toBe(process.pid);
    expect(existsSync(reap)).toBe(false);
    unlock();
  });

  it('keeps a live reaper guard busy and removes its own partial lock', () => {
    const directory = testDir();
    const target = join(directory, '.test.lock');
    writeFileSync(
      `${target}.reap`,
      JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
    );

    expect(() => acquireLock(target)).toThrow(/busy or stale lock/i);
    expect(existsSync(target)).toBe(false);
  });
});

describe('cli-files hardening', () => {
  it('retries transient Windows rename failures with exponential backoff', () => {
    const renameSpy = jest
      .spyOn(fs, 'renameSync')
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('locked'), { code: 'EPERM' });
      })
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      })
      .mockImplementation(() => undefined);
    try {
      expect(() => renameWithRetry('from.tmp', 'to.tmp')).not.toThrow();
      expect(renameSpy).toHaveBeenCalledTimes(3);
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('fsyncs the temp file and renames atomically when writing JSON', () => {
    const target = join(testDir(), 'data.json');
    const fsyncSpy = jest.spyOn(fs, 'fsyncSync');
    try {
      atomicWrite(target, '{"ok":true}');
      expect(fsyncSpy).toHaveBeenCalled();
      expect(readFileSync(target, 'utf8')).toBe('{"ok":true}');
    } finally {
      fsyncSpy.mockRestore();
    }
  });

  it('rejects JSON files larger than 4MB and symlinked JSON targets', () => {
    const directory = testDir();
    const big = join(directory, 'big.json');
    writeFileSync(big, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));
    expect(() => readJson(big)).toThrow(/exceeds/i);

    const real = join(directory, 'real.json');
    writeFileSync(real, '{"ok":true}');
    const link = join(directory, 'link.json');
    let linked = true;
    try {
      fs.symlinkSync(real, link);
    } catch {
      linked = false;
    }
    if (linked) expect(() => readJson(link)).toThrow(/symlink|junction|forbidden/i);
  });

  it('reclaims a lock past max age even when no process identity is available', () => {
    const target = join(testDir(), '.age.lock');
    const stale = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    writeFileSync(target, JSON.stringify({ pid: process.pid, token: 'stale', createdAt: stale }));
    const unlock = acquireLock(target);
    try {
      expect(JSON.parse(readFileSync(target, 'utf8')).pid).toBe(process.pid);
    } finally {
      unlock();
    }
  });

  it('treats an EPERM from process.kill as a live foreign owner instead of crashing', () => {
    const target = join(testDir(), '.perm.lock');
    writeFileSync(
      target,
      JSON.stringify({ pid: 999999, token: 'perm', createdAt: new Date().toISOString() }),
    );
    const killSpy = jest.spyOn(process, 'kill').mockImplementation((() => {
      throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
    }) as typeof process.kill);
    try {
      expect(() => acquireLock(target)).toThrow(/busy or stale lock/i);
    } finally {
      killSpy.mockRestore();
    }
  });
});
