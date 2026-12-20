import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  CHROME_WEB_STORE_EXTENSION_ID,
  CURRENT_VERSION,
  EDGE_ADDONS_EXTENSION_ID,
  parseCommand,
} from 'chrome-mcp-shared';
import { BrowserType, detectInstalledBrowsers, getBrowserConfig } from './scripts/browser-config';
import { installSkill, syncInstalledSkillRouting, upgradeInstalledSkill } from './skill-install';
import { manageInstallation as runInstallation, syncInstalledHostFromDist } from './cli-setup';

jest.mock('./skill-install', () => {
  const actual = jest.requireActual<typeof import('./skill-install')>('./skill-install');
  return {
    ...actual,
    installSkill: jest.fn(),
    syncInstalledSkillRouting: jest.fn(),
    upgradeInstalledSkill: jest.fn(),
  };
});

jest.mock('./scripts/browser-config', () => {
  const actual = jest.requireActual<typeof import('./scripts/browser-config')>(
    './scripts/browser-config',
  );
  return {
    ...actual,
    getBrowserConfig: jest.fn(),
    detectInstalledBrowsers: jest.fn(),
    assertSystemRuntimePaths: jest.fn(),
  };
});

const mockedInstallSkill = jest.mocked(installSkill);
const mockedSyncInstalledSkillRouting = jest.mocked(syncInstalledSkillRouting);
const mockedUpgradeInstalledSkill = jest.mocked(upgradeInstalledSkill);
const mockedGetBrowserConfig = jest.mocked(getBrowserConfig);
const mockRequestHost = jest.fn(async () => Response.json({ connected: false }));
const requestHost = mockRequestHost as unknown as Parameters<typeof runInstallation>[1];

describe('BrowserPaw setup transaction', () => {
  const originalPlatform = process.platform;
  let homeDir: string;
  let sourceDir: string;
  let previousHome: string | undefined;
  let extensionFails: boolean;
  let recipesFail: boolean;
  let chmodSync: ReturnType<typeof jest.spyOn>;

  const manageInstallation = (
    command: Parameters<typeof runInstallation>[0],
    request: typeof requestHost,
  ) => runInstallation(command, request, sourceDir);

  function bundleExtension(version: string, buildId: string) {
    const extension = path.join(sourceDir, 'extension');
    fs.mkdirSync(extension, { recursive: true });
    const files = {
      'manifest.json': JSON.stringify({
        name: 'browserpaw',
        version,
        key: Buffer.from('browserpaw-test-key').toString('base64'),
      }),
      'popup.html': `${buildId}\n`,
    };
    const artifacts = Object.fromEntries(
      Object.entries(files).map(([name, contents]) => {
        fs.writeFileSync(path.join(extension, name), contents);
        return [name, createHash('sha256').update(contents).digest('hex')];
      }),
    );
    fs.writeFileSync(
      path.join(extension, 'browserpaw-build.json'),
      JSON.stringify({
        buildId,
        buildMode: 'production',
        artifacts,
      }),
    );
  }

  function useWin32() {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  }

  function togglePathCase(value: string): string {
    return value.replace(/[A-Za-z]/, (letter) =>
      letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase(),
    );
  }

  beforeEach(() => {
    previousHome = process.env.BROWSERPAW_HOME;
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-setup-'));
    sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-setup-source-'));
    process.env.BROWSERPAW_HOME = homeDir;
    jest.spyOn(os, 'homedir').mockReturnValue(homeDir);
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    extensionFails = false;
    recipesFail = false;

    for (const name of ['host.cjs', 'run_host.bat', 'run_host.sh'])
      fs.writeFileSync(path.join(sourceDir, name), `${name}\n`);
    fs.mkdirSync(path.join(sourceDir, 'recipes'));
    fs.writeFileSync(path.join(sourceDir, 'recipes', 'example.json'), '{}\n');
    bundleExtension('5.0.0', 'paw-first');
    const originalCpSync = fs.cpSync.bind(fs);
    jest.spyOn(fs, 'cpSync').mockImplementation((source, destination, options) => {
      if (String(source) === path.join(sourceDir, 'extension') && extensionFails)
        throw new Error('simulated extension copy failure');
      if (String(source) === path.join(sourceDir, 'recipes') && recipesFail)
        throw new Error('simulated recipes copy failure');
      return originalCpSync(source, destination, options);
    });
    const originalChmodSync = fs.chmodSync.bind(fs);
    chmodSync = jest
      .spyOn(fs, 'chmodSync')
      .mockImplementation(((file: fs.PathLike, mode: fs.Mode) =>
        originalChmodSync(file, mode)) as typeof fs.chmodSync);

    mockedGetBrowserConfig.mockImplementation((browser) => ({
      type: browser,
      displayName: browser,
      userManifestPath: path.join(homeDir, 'browsers', `${browser}.json`),
      systemManifestPath: path.join(homeDir, 'system', `${browser}.json`),
    }));
    mockedInstallSkill.mockImplementation((options = {}) => {
      const installedPath = path.join(homeDir, 'managed-skill', 'browserpaw');
      fs.mkdirSync(installedPath, { recursive: true });
      fs.writeFileSync(path.join(installedPath, 'SKILL.md'), '# BrowserPaw\n');
      return {
        installedPath,
        version: String(options.version ?? '5.0.0'),
        scope: 'custom',
      };
    });
    mockedSyncInstalledSkillRouting.mockReturnValue(true);
    mockedUpgradeInstalledSkill.mockReturnValue(undefined);
    mockRequestHost.mockReset().mockResolvedValue(Response.json({ connected: false }));
    jest.mocked(detectInstalledBrowsers).mockReset().mockReturnValue([BrowserType.CHROMIUM]);
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.BROWSERPAW_HOME;
    else process.env.BROWSERPAW_HOME = previousHome;
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    jest.restoreAllMocks();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(sourceDir, { recursive: true, force: true });
  });

  it('records Skill mode after setup and preserves a complete extension during upgrades', async () => {
    const first = await manageInstallation(
      parseCommand(['setup', '--browser', 'chromium', '--no-skill']),
      requestHost,
    );
    const recordPath = path.join(homeDir, 'installation.json');
    expect(first).toMatchObject({ extensionPrepared: true });
    expect(mockedInstallSkill).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(recordPath, 'utf8'))).toMatchObject({
      skillMode: 'disabled',
      browsers: [BrowserType.CHROMIUM],
    });

    const extensionFile = path.join(homeDir, 'extension', 'popup.html');
    fs.writeFileSync(extensionFile, 'user extension\n');
    const second = await manageInstallation(parseCommand(['setup']), requestHost);
    expect(second).toMatchObject({ extensionPrepared: false, extensionPreserved: true });
    expect(mockedInstallSkill).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(extensionFile, 'utf8')).toBe('user extension\n');
    expect(JSON.parse(fs.readFileSync(recordPath, 'utf8')).skillMode).toBe('managed');

    chmodSync.mockClear();
    await manageInstallation(parseCommand(['setup']), requestHost);
    expect(chmodSync).toHaveBeenCalledWith(path.join(homeDir, 'host', 'run_host.sh'), 0o755);
  });

  it('stages a verified upgrade, preserves the existing build on copy failure and avoids downgrades', async () => {
    const setup = parseCommand(['setup', '--no-skill']);
    await manageInstallation(setup, requestHost);
    const installed = path.join(homeDir, 'extension', 'popup.html');
    const inode = fs.statSync(path.dirname(installed)).ino;
    bundleExtension('5.1.0', 'paw-second');
    extensionFails = true;
    await expect(manageInstallation(setup, requestHost)).rejects.toThrow(/extension copy failure/);
    expect(fs.readFileSync(installed, 'utf8')).toBe('paw-first\n');
    extensionFails = false;
    expect(syncInstalledHostFromDist(homeDir, sourceDir, '5.1.0')).toBe(true);
    expect(fs.readFileSync(installed, 'utf8')).toBe('paw-second\n');
    expect(fs.statSync(path.dirname(installed)).ino).toBe(inode);
    await expect(manageInstallation(setup, requestHost)).resolves.toMatchObject({
      extensionPrepared: false,
    });
    bundleExtension('5.0.0', 'paw-third');
    await expect(manageInstallation(setup, requestHost)).resolves.toMatchObject({
      extensionPreserved: true,
    });
    expect(fs.readFileSync(installed, 'utf8')).toBe('paw-second\n');
    expect(mockRequestHost).not.toHaveBeenCalled();
  });

  it('does not claim an unrecorded extension with a different verified build', async () => {
    const setup = parseCommand(['setup', '--no-skill']);
    await manageInstallation(setup, requestHost);
    fs.unlinkSync(path.join(homeDir, 'installation.json'));
    bundleExtension('5.1.0', 'paw-second');
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(manageInstallation(setup, requestHost)).resolves.toMatchObject({
        extensionPreserved: true,
      });
    await expect(
      manageInstallation(parseCommand(['uninstall']), requestHost),
    ).resolves.toMatchObject({
      extensionPreserved: true,
    });
    expect(fs.readFileSync(path.join(homeDir, 'extension', 'popup.html'), 'utf8')).toBe(
      'paw-first\n',
    );
  });

  it('checks and repairs native registration and Node path, and verifies the running extension version', async () => {
    await manageInstallation(
      parseCommand(['setup', '--browser', 'auto', '--system', '--no-skill']),
      requestHost,
    );
    const manifestPath = path.join(homeDir, 'system', 'chromium.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const installation = JSON.parse(
      fs.readFileSync(path.join(homeDir, 'installation.json'), 'utf8'),
    ) as { extensionId: string };
    expect(manifest.allowed_origins).toEqual([
      `chrome-extension://${installation.extensionId}/`,
      'chrome-extension://kdghgnagnmhiajodpddfjelnfcdmdkac/',
      'chrome-extension://kicdjjpdheljnbcoepjpaaecjlinobfo/',
    ]);
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, type: 'invalid', allowed_origins: [] }),
    );
    fs.writeFileSync(
      path.join(homeDir, 'host', 'node_path.txt'),
      path.join(homeDir, 'missing-node'),
    );
    mockRequestHost.mockImplementation(async () =>
      Response.json({ connected: true, extension: { manifestVersion: '4.0.0' } }),
    );
    mockRequestHost.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(manageInstallation(parseCommand(['doctor']), requestHost)).resolves.toMatchObject({
      registrationScope: 'system',
      nodeAvailable: false,
      extensionCompatible: false,
      registeredBrowsers: [
        { browser: 'chromium', registered: false, errors: ['manifest_type', 'allowed_origins'] },
      ],
    });
    expect(mockRequestHost.mock.calls.slice(-2)).toEqual([
      ['status?fresh=1', undefined, 4000],
      ['status', undefined, 4000],
    ]);
    await expect(
      manageInstallation(parseCommand(['doctor', '--fix']), requestHost),
    ).resolves.toMatchObject({
      nodeAvailable: true,
      registeredBrowsers: [{ browser: 'chromium', registered: true, errors: [] }],
    });
    const repairedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(repairedManifest.allowed_origins).toEqual([
      `chrome-extension://${installation.extensionId}/`,
      'chrome-extension://kdghgnagnmhiajodpddfjelnfcdmdkac/',
      'chrome-extension://kicdjjpdheljnbcoepjpaaecjlinobfo/',
    ]);
    expect(mockRequestHost).toHaveBeenLastCalledWith('status?fresh=1', undefined, 4000);
    fs.writeFileSync(path.join(homeDir, 'tasks.json'), '{}\n');
    await expect(
      manageInstallation(parseCommand(['uninstall']), requestHost),
    ).resolves.toMatchObject({ dataPreserved: true });
    expect(fs.existsSync(manifestPath)).toBe(false);
    expect(fs.existsSync(path.join(homeDir, 'tasks.json'))).toBe(true);
  });

  it('does not write an installation record before extension preparation succeeds', async () => {
    extensionFails = true;
    await expect(
      manageInstallation(parseCommand(['setup', '--no-skill']), requestHost),
    ).rejects.toThrow(/extension copy failure/);
    expect(fs.existsSync(path.join(homeDir, 'installation.json'))).toBe(false);

    extensionFails = false;
    await expect(
      manageInstallation(parseCommand(['setup', '--no-skill']), requestHost),
    ).resolves.toMatchObject({ extensionPrepared: true });
  });

  it('repairs a missing extension and preserves explicit plugin Skill ownership', async () => {
    await manageInstallation(
      parseCommand(['setup', '--browser', 'chromium', '--no-skill']),
      requestHost,
    );
    const recordPath = path.join(homeDir, 'installation.json');
    const installation = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as { extensionId: string };
    fs.writeFileSync(
      recordPath,
      JSON.stringify({
        version: '5.0.0',
        browsers: ['chromium'],
        skillMode: 'plugin',
        extensionId: installation.extensionId,
      }),
    );
    fs.rmSync(path.join(homeDir, 'extension'), { recursive: true, force: true });
    mockedInstallSkill.mockClear();

    const repaired = await manageInstallation(parseCommand(['setup']), requestHost);
    expect(repaired).toMatchObject({ extensionPrepared: true });
    expect(mockedInstallSkill).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(homeDir, 'extension', 'manifest.json'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(recordPath, 'utf8')).skillMode).toBe('plugin');
  });

  it('publishes host version and fingerprint only after recipes are fully staged', async () => {
    recipesFail = true;
    await expect(
      manageInstallation(parseCommand(['setup', '--no-skill']), requestHost),
    ).rejects.toThrow(/recipes copy failure/);
    expect(fs.existsSync(path.join(homeDir, 'installation.json'))).toBe(false);
    expect(fs.existsSync(path.join(homeDir, 'host', 'host-version.txt'))).toBe(false);
    expect(fs.existsSync(path.join(homeDir, 'host', 'host-fingerprint.txt'))).toBe(false);
    expect(fs.existsSync(path.join(homeDir, 'host', 'host-sync-pending'))).toBe(true);

    recipesFail = false;
    await manageInstallation(parseCommand(['setup', '--no-skill']), requestHost);
    expect(fs.readFileSync(path.join(homeDir, 'host', 'host-version.txt'), 'utf8').trim()).toBe(
      CURRENT_VERSION,
    );
    expect(
      fs.readFileSync(path.join(homeDir, 'host', 'host-fingerprint.txt'), 'utf8').trim(),
    ).toMatch(/^[0-9a-f]{16}$/);
    expect(fs.existsSync(path.join(homeDir, 'host', 'recipes', 'example.json'))).toBe(true);
    expect(fs.existsSync(path.join(homeDir, 'host', 'host-sync-pending'))).toBe(false);
  });

  it('keeps the recorded version and marks the skill stale when an installed skill upgrade fails', async () => {
    await manageInstallation(parseCommand(['setup']), requestHost);
    const recordPath = path.join(homeDir, 'installation.json');
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as {
      skillPath: string;
      extensionId: string;
    };
    const extraSkill = path.join(homeDir, 'extra-skill', 'browserpaw');
    fs.mkdirSync(extraSkill, { recursive: true });
    fs.writeFileSync(
      path.join(extraSkill, '.browserpaw-skill.json'),
      JSON.stringify({ name: 'browserpaw', version: '5.0.0' }),
    );
    fs.writeFileSync(
      recordPath,
      JSON.stringify({
        ...record,
        version: '5.0.0',
        skillScope: 'custom',
        skillPaths: [record.skillPath, extraSkill],
      }),
    );
    mockedInstallSkill.mockReturnValue({
      installedPath: record.skillPath,
      version: '5.0.1',
      scope: 'custom',
    });
    mockedUpgradeInstalledSkill.mockImplementation(() => {
      throw new Error('simulated stale skill upgrade failure');
    });

    const result = await manageInstallation(parseCommand(['setup']), requestHost);
    const updated = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as {
      version: string;
      skillStale?: boolean;
      skillSyncError?: string;
    };
    expect(result).toMatchObject({ skillStale: true });
    expect(updated.version).toBe('5.0.0');
    expect(updated.skillStale).toBe(true);
    expect(updated.skillSyncError).toContain('simulated stale skill upgrade failure');
    expect(fs.existsSync(path.join(homeDir, 'host', 'host-sync-pending'))).toBe(true);

    mockedUpgradeInstalledSkill.mockReset();
    await expect(manageInstallation(parseCommand(['setup']), requestHost)).resolves.toMatchObject({
      installed: true,
    });
    expect(fs.existsSync(path.join(homeDir, 'host', 'host-sync-pending'))).toBe(false);
  });

  it('preserves the recorded skill scope on repeat setup', async () => {
    await manageInstallation(parseCommand(['setup']), requestHost);
    const recordPath = path.join(homeDir, 'installation.json');
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as {
      version: string;
      skillPath: string;
      extensionId: string;
    };
    fs.writeFileSync(
      recordPath,
      JSON.stringify({ ...record, version: '5.0.0', skillScope: 'project' }),
    );
    mockedInstallSkill.mockClear();

    await manageInstallation(parseCommand(['setup']), requestHost);
    expect(mockedInstallSkill).toHaveBeenCalledWith(
      expect.objectContaining({ scopeHint: 'project' }),
    );
    expect(JSON.parse(fs.readFileSync(recordPath, 'utf8')).skillScope).toBe('project');
  });

  it('does not flag extension_build_mismatch when the connected extension is the Chrome Web Store build', async () => {
    bundleExtension(CURRENT_VERSION, 'paw-staged');
    await manageInstallation(
      parseCommand(['setup', '--browser', 'chromium', '--no-skill']),
      requestHost,
    );
    mockRequestHost.mockResolvedValue(
      Response.json({
        connected: true,
        extension: {
          extensionId: CHROME_WEB_STORE_EXTENSION_ID,
          manifestVersion: CURRENT_VERSION,
          buildId: 'paw-cws-store',
        },
      }),
    );
    const storeReport = await manageInstallation(parseCommand(['doctor']), requestHost);
    expect(storeReport).toMatchObject({ issues: [] });

    mockRequestHost.mockResolvedValue(
      Response.json({
        connected: true,
        extension: {
          extensionId: EDGE_ADDONS_EXTENSION_ID,
          manifestVersion: CURRENT_VERSION,
          buildId: 'paw-edge-store',
        },
      }),
    );
    const edgeStoreReport = await manageInstallation(parseCommand(['doctor']), requestHost);
    expect(edgeStoreReport).toMatchObject({ issues: [] });

    mockRequestHost.mockResolvedValue(
      Response.json({
        connected: true,
        extension: {
          extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          manifestVersion: CURRENT_VERSION,
          buildId: 'paw-unpacked-other',
        },
      }),
    );
    const unpackedReport = await manageInstallation(parseCommand(['doctor']), requestHost);
    expect(unpackedReport).toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({ code: 'extension_build_mismatch' }),
      ]),
    });
  });

  it('guides fresh setup users to the Chrome Web Store first while preserving unpacked fallback', async () => {
    const first = await manageInstallation(
      parseCommand(['setup', '--browser', 'chromium', '--no-skill']),
      requestHost,
    );
    expect(first).toMatchObject({
      installed: true,
      next: expect.stringContaining(
        `https://chromewebstore.google.com/detail/browserpaw/${CHROME_WEB_STORE_EXTENSION_ID}`,
      ),
    });
  });

  it('quarantines a corrupt installation.json so setup and doctor recover cleanly', async () => {
    const recordPath = path.join(homeDir, 'installation.json');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(recordPath, '{not valid json', 'utf8');

    const doctorReport = await manageInstallation(parseCommand(['doctor']), requestHost);
    expect(doctorReport).toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({ code: 'installation_record_corrupt' }),
      ]),
    });

    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const repaired = await manageInstallation(
        parseCommand(['setup', '--browser', 'chromium', '--no-skill']),
        requestHost,
      );
      expect(repaired).toMatchObject({ installed: true });
    } finally {
      errSpy.mockRestore();
    }
    expect(
      fs.readdirSync(homeDir).some((name) => name.startsWith('installation.json.corrupt.')),
    ).toBe(true);
  });

  it('registers Microsoft Edge Native Messaging when setup targets --browser edge', async () => {
    const result = await manageInstallation(
      parseCommand(['setup', '--browser', 'edge', '--no-skill']),
      requestHost,
    );
    expect(result).toMatchObject({ installed: true });
    const record = JSON.parse(fs.readFileSync(path.join(homeDir, 'installation.json'), 'utf8'));
    expect(record.browsers).toEqual([BrowserType.EDGE]);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(homeDir, 'browsers', 'edge.json'), 'utf8'),
    );
    expect(manifest.allowed_origins).toEqual([
      `chrome-extension://${record.extensionId}/`,
      `chrome-extension://${CHROME_WEB_STORE_EXTENSION_ID}/`,
      `chrome-extension://${EDGE_ADDONS_EXTENSION_ID}/`,
    ]);
    await expect(
      manageInstallation(parseCommand(['setup', '--browser', 'edge', '--no-skill']), requestHost),
    ).resolves.toMatchObject({ installed: true });
    expect(
      fs.readdirSync(homeDir).some((name) => name.startsWith('installation.json.corrupt.')),
    ).toBe(false);
  });

  it('registers Chrome, Chromium, and Microsoft Edge together with --browser all', async () => {
    await manageInstallation(
      parseCommand(['setup', '--browser', 'all', '--no-skill']),
      requestHost,
    );
    const record = JSON.parse(fs.readFileSync(path.join(homeDir, 'installation.json'), 'utf8'));
    expect(record.browsers).toEqual([BrowserType.CHROME, BrowserType.CHROMIUM, BrowserType.EDGE]);
  });

  it('treats case variants as the same registration owner on win32 during setup', async () => {
    useWin32();
    await manageInstallation(
      parseCommand(['setup', '--browser', 'chromium', '--no-skill']),
      requestHost,
    );
    const manifestPath = path.join(homeDir, 'browsers', 'chromium.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { path: string };
    expect(manifest.path.endsWith('run_host.bat')).toBe(true);
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, path: togglePathCase(manifest.path) }),
    );

    await expect(
      manageInstallation(
        parseCommand(['setup', '--browser', 'chromium', '--no-skill']),
        requestHost,
      ),
    ).resolves.toMatchObject({ installed: true });
    expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).path).toBe(manifest.path);
  });

  it('treats case variants as the same registration owner on win32 during uninstall', async () => {
    useWin32();
    await manageInstallation(
      parseCommand(['setup', '--browser', 'chromium', '--no-skill']),
      requestHost,
    );
    const manifestPath = path.join(homeDir, 'browsers', 'chromium.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { path: string };
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, path: togglePathCase(manifest.path) }),
    );

    await manageInstallation(parseCommand(['uninstall']), requestHost);
    expect(fs.existsSync(manifestPath)).toBe(false);
  });

  it('treats case variants as the same registration owner on win32 during doctor', async () => {
    useWin32();
    await manageInstallation(
      parseCommand(['setup', '--browser', 'chromium', '--no-skill']),
      requestHost,
    );
    const manifestPath = path.join(homeDir, 'browsers', 'chromium.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { path: string };
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, path: togglePathCase(manifest.path) }),
    );
    mockRequestHost.mockResolvedValue(
      Response.json({
        connected: true,
        extension: { manifestVersion: CURRENT_VERSION },
      }),
    );

    const report = await manageInstallation(parseCommand(['doctor']), requestHost);
    expect(report).toMatchObject({
      registeredBrowsers: [
        {
          browser: BrowserType.CHROMIUM,
          path: manifestPath,
          registered: true,
          errors: [],
        },
      ],
    });
  });

  it('persists an Edge store extension ID across setup and doctor repairs', async () => {
    const storeId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const recordPath = path.join(homeDir, 'installation.json');
    const edgeManifestPath = path.join(homeDir, 'browsers', 'edge.json');
    await manageInstallation(
      parseCommand(['setup', '--browser', 'edge', '--extension-id', storeId, '--no-skill']),
      requestHost,
    );
    expect(JSON.parse(fs.readFileSync(recordPath, 'utf8')).extraExtensionIds).toEqual([storeId]);
    expect(JSON.parse(fs.readFileSync(edgeManifestPath, 'utf8')).allowed_origins).toContain(
      `chrome-extension://${storeId}/`,
    );

    await manageInstallation(
      parseCommand(['setup', '--browser', 'edge', '--no-skill']),
      requestHost,
    );
    expect(JSON.parse(fs.readFileSync(recordPath, 'utf8')).extraExtensionIds).toEqual([storeId]);
    expect(JSON.parse(fs.readFileSync(edgeManifestPath, 'utf8')).allowed_origins).toContain(
      `chrome-extension://${storeId}/`,
    );

    await manageInstallation(parseCommand(['doctor', '--fix']), requestHost);
    expect(JSON.parse(fs.readFileSync(edgeManifestPath, 'utf8')).allowed_origins).toContain(
      `chrome-extension://${storeId}/`,
    );
  });

  it('rejects a malformed store extension ID before registering it', async () => {
    await expect(
      manageInstallation(
        parseCommand(['setup', '--browser', 'edge', '--extension-id', 'not-a-store-id']),
        requestHost,
      ),
    ).rejects.toThrow('32 letters');
    expect(fs.existsSync(path.join(homeDir, 'browsers', 'edge.json'))).toBe(false);
  });

  it('registers side-by-side host slots and launcher on setup, outputs updater diagnostics in doctor, and recovers interrupted updates on doctor --fix', async () => {
    const setupResult = await manageInstallation(
      parseCommand(['setup', '--browser', 'chrome', '--no-skill']),
      requestHost,
    );
    expect(setupResult).toMatchObject({ installed: true });
    const statePath = path.join(homeDir, 'host', 'updater-state.json');
    expect(fs.existsSync(statePath)).toBe(true);
    expect(fs.existsSync(path.join(homeDir, 'host', 'host-launcher.cjs'))).toBe(true);
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
      activeSlotId: string;
      slots: Record<string, { version: string }>;
    };
    expect(state.activeSlotId).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+-[a-f0-9]{16}$/);
    expect(
      fs.existsSync(path.join(homeDir, 'host', 'versions', state.activeSlotId, 'host.cjs')),
    ).toBe(true);

    // Simulate an interrupted switch in updater-state.json
    const interruptedSlotId = '5.2.0-deadbeefdeadbeef';
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        ...state,
        phase: 'switching',
        pendingSlotId: interruptedSlotId,
        slots: {
          ...state.slots,
          [interruptedSlotId]: {
            slotId: interruptedSlotId,
            version: '5.2.0',
            fingerprint: 'deadbeefdeadbeef',
            sha256: 'deadbeefdeadbeef'.repeat(4),
            stagedAt: new Date().toISOString(),
            persistenceSchemaVersion: 1,
          },
        },
      }),
    );
    mockRequestHost.mockResolvedValue(
      Response.json({
        connected: true,
        version: CURRENT_VERSION,
        hostSlotId: state.activeSlotId,
        extension: {
          manifestVersion: CURRENT_VERSION,
          protocol: {
            ok: true,
            channel: 'native',
            mode: 'legacy_fallback',
            protocolVersion: 1,
            capabilities: [],
            degradedReasons: ['legacy_peer_without_negotiation'],
          },
        },
      }),
    );

    const doctorFixed = await manageInstallation(parseCommand(['doctor', '--fix']), requestHost);
    expect(doctorFixed).toMatchObject({
      updater: {
        launcherMigrated: true,
        activeSlotId: state.activeSlotId,
        phase: 'rolled_back',
        suppressedCount: 1,
      },
      identities: {
        diskHost: { hostSlotId: state.activeSlotId },
        runningHost: { hostSlotId: state.activeSlotId },
      },
      protocols: {
        native: {
          ok: true,
          mode: 'legacy_fallback',
          protocolVersion: 1,
        },
      },
      degradedReasons: expect.arrayContaining(['legacy_peer_without_negotiation']),
    });
  });
});
