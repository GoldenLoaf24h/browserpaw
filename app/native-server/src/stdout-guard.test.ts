import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reserveStdoutForProtocol } from './stdout-guard';

describe('reserveStdoutForProtocol', () => {
  const original = Object.getOwnPropertyDescriptors(console);

  afterEach(() => {
    for (const key of Object.keys(Object.getOwnPropertyDescriptors(console))) {
      if (!(key in original)) delete (console as unknown as Record<string, unknown>)[key];
    }
    Object.defineProperties(console, original);
    jest.restoreAllMocks();
  });

  test('routes every console method to stderr', () => {
    const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    reserveStdoutForProtocol();

    console.log('log');
    console.info('info');
    console.debug('debug');
    console.dir({ dir: 1 });
    console.table([1]);

    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalled();
  });

  test.each(['index.ts'])('%s reserves stdout', (entry) => {
    const source = fs.readFileSync(path.join(__dirname, entry), 'utf8');
    expect(source).toContain('reserveStdoutForProtocol();');
  });

  test('refuses to append through a symlink or non-regular host.log and falls back to stderr', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-stdout-'));
    const previousHome = process.env.BROWSERPAW_HOME;
    process.env.BROWSERPAW_HOME = home;
    const logs = path.join(home, 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const victim = path.join(home, 'victim.txt');
    fs.writeFileSync(victim, 'safe');
    let usedSymlink = true;
    try {
      fs.symlinkSync(victim, path.join(logs, 'host.log'));
    } catch {
      usedSymlink = false;
      fs.mkdirSync(path.join(logs, 'host.log'));
    }
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      reserveStdoutForProtocol();
      console.log('pwned');
      await new Promise((resolve) => setImmediate(resolve));
      expect(stderr).toHaveBeenCalled();
      if (usedSymlink) expect(fs.readFileSync(victim, 'utf8')).toBe('safe');
    } finally {
      stderr.mockRestore();
      if (previousHome === undefined) delete process.env.BROWSERPAW_HOME;
      else process.env.BROWSERPAW_HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
