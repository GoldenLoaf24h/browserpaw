import { execFileSync, spawnSync } from 'node:child_process';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  acquireLock,
  atomicWrite,
  readJson,
  renameWithRetry,
  __resetSelfIdentityCacheForTests,
} from './cli-files';

jest.mock('node:child_process', () => ({
  ...jest.requireActual<typeof import('node:child_process')>('node:child_process'),
  execFileSync: jest.fn(),
}));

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

  it('caches the self process identity across win32 lock acquisitions', () => {
    const originalPlatform = process.platform;
    const execFileSyncMock = jest.mocked(execFileSync);
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    execFileSyncMock.mockReset().mockReturnValue('123456789\n');
    __resetSelfIdentityCacheForTests();
    try {
      const first = acquireLock(join(testDir(), '.first.lock'), { verifyProcessIdentity: true });
      first();
      const second = acquireLock(join(testDir(), '.second.lock'), {
        verifyProcessIdentity: true,
      });
      second();

      expect(execFileSyncMock).toHaveBeenCalledTimes(1);
      expect(execFileSyncMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({ timeout: 3000 }),
      );
    } finally {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
      execFileSyncMock.mockReset();
      __resetSelfIdentityCacheForTests();
    }
  });

  it('reclaims a win32 lock whose PID was reused by a protected process via CIM fallback', () => {
    const originalPlatform = process.platform;
    const execFileSyncMock = jest.mocked(execFileSync);
    const foreignPid = 999998;
    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true);
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const mockIdentity = (foreignOutput: string) => {
      execFileSyncMock.mockReset().mockImplementation(((_file: string, args?: unknown) => {
        const command = Array.isArray(args) ? String(args[args.length - 1]) : '';
        return command.includes(`ProcessId=${foreignPid}`) ? foreignOutput : '639338612329202408\n';
      }) as typeof execFileSync);
    };
    mockIdentity('cim:639338570927789390\n');
    __resetSelfIdentityCacheForTests();
    const target = join(testDir(), '.reused-pid.lock');
    writeFileSync(
      target,
      JSON.stringify({
        pid: foreignPid,
        token: 'stale-owner',
        createdAt: '2026-12-25T03:13:19.767Z',
        processIdentity: '639337651996149695',
      }),
    );
    try {
      const unlock = acquireLock(target, { verifyProcessIdentity: true });
      expect(JSON.parse(readFileSync(target, 'utf8')).pid).toBe(process.pid);
      expect(
        execFileSyncMock.mock.calls.some(([, args]) =>
          String(Array.isArray(args) ? args[args.length - 1] : '').includes(
            'Get-CimInstance Win32_Process',
          ),
        ),
      ).toBe(true);
      unlock();
    } finally {
      killSpy.mockRestore();
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
      execFileSyncMock.mockReset();
      __resetSelfIdentityCacheForTests();
    }
  });

  it('keeps a win32 lock busy when CIM fallback matches within truncation tolerance', () => {
    const originalPlatform = process.platform;
    const execFileSyncMock = jest.mocked(execFileSync);
    const foreignPid = 999997;
    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true);
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    execFileSyncMock.mockReset().mockImplementation(((_file: string, args?: unknown) => {
      const command = Array.isArray(args) ? String(args[args.length - 1]) : '';
      return command.includes(`ProcessId=${foreignPid}`)
        ? 'cim:639338612329202400\n'
        : '639338612329202408\n';
    }) as typeof execFileSync);
    __resetSelfIdentityCacheForTests();
    const target = join(testDir(), '.same-pid-cim.lock');
    writeFileSync(
      target,
      JSON.stringify({
        pid: foreignPid,
        token: 'live-owner',
        createdAt: new Date().toISOString(),
        processIdentity: '639338612329202408',
      }),
    );
    try {
      expect(() => acquireLock(target, { verifyProcessIdentity: true })).toThrow(
        /busy or stale lock/i,
      );
    } finally {
      killSpy.mockRestore();
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
      execFileSyncMock.mockReset();
      __resetSelfIdentityCacheForTests();
    }
  });

  it('handles second-boundary rounding and exact tolerance for win32 CIM fallback', () => {
    const originalPlatform = process.platform;
    const execFileSyncMock = jest.mocked(execFileSync);
    const foreignPid = 999996;
    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true);
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const targetBusy = join(testDir(), '.boundary-busy.lock');
      writeFileSync(
        targetBusy,
        JSON.stringify({
          pid: foreignPid,
          token: 'live-boundary',
          createdAt: new Date().toISOString(),
          processIdentity: '639338612330000002',
        }),
      );
      execFileSyncMock.mockReset().mockImplementation(((_file: string, args?: unknown) => {
        const command = Array.isArray(args) ? String(args[args.length - 1]) : '';
        return command.includes(`ProcessId=${foreignPid}`)
          ? 'cim:639338612329999999\n'
          : '639338612329202408\n';
      }) as typeof execFileSync);
      __resetSelfIdentityCacheForTests();
      expect(() => acquireLock(targetBusy, { verifyProcessIdentity: true })).toThrow(
        /busy or stale lock/i,
      );

      const targetStale = join(testDir(), '.boundary-stale.lock');
      writeFileSync(
        targetStale,
        JSON.stringify({
          pid: foreignPid,
          token: 'stale-boundary',
          createdAt: new Date().toISOString(),
          processIdentity: '639338612320000000',
        }),
      );
      execFileSyncMock.mockReset().mockImplementation(((_file: string, args?: unknown) => {
        const command = Array.isArray(args) ? String(args[args.length - 1]) : '';
        return command.includes(`ProcessId=${foreignPid}`)
          ? 'cim:639338612340000001\n'
          : '639338612329202408\n';
      }) as typeof execFileSync);
      __resetSelfIdentityCacheForTests();
      const unlock = acquireLock(targetStale, { verifyProcessIdentity: true });
      expect(JSON.parse(readFileSync(targetStale, 'utf8')).pid).toBe(process.pid);
      unlock();
    } finally {
      killSpy.mockRestore();
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
      execFileSyncMock.mockReset();
      __resetSelfIdentityCacheForTests();
    }
  });
});
