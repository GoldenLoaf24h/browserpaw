import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from '@jest/globals';

const { acquireLock } = require('./cli-files.cjs') as {
  acquireLock: (target: string) => () => void;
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
