import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  CHROME_WEB_STORE_EXTENSION_ID,
  CURRENT_VERSION,
  EDGE_ADDONS_EXTENSION_ID,
  GITHUB_REPO_URL,
  isCompatibleExtensionVersion,
  parseCommand,
  type CallToolResult,
} from 'chrome-mcp-shared';
import { commandFailed, isFailureData } from './command-result';
import { dispatchDebug } from './commands-debug';

async function startHttpServer(
  handler: RequestListener,
): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port');
  return { server, port: address.port };
}

async function loadRunCommands(): Promise<typeof import('./command-client').runCommands> {
  return (await import('./command-client')).runCommands;
}

describe('Extension version compatibility and CLI status reporting', () => {
  let homeDir: string;
  let servers: Server[];

  beforeEach(() => {
    servers = [];
    homeDir = mkdtempSync(join(tmpdir(), 'browserpaw-cmdclient-'));
    jest.replaceProperty(process, 'env', {
      ...process.env,
      BROWSERPAW_HOME: homeDir,
      BROWSERPAW_NO_UPDATE_CHECK: '1',
      BROWSERPAW_NO_AUTO_UPDATE: '1',
      BROWSERPAW_EXTENSION_SYNC_DIR: undefined,
    });
  });

  afterEach(async () => {
    for (const server of servers) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    jest.dontMock('chrome-mcp-shared');
    jest.dontMock('./cli-setup');
    jest.resetModules();
    jest.restoreAllMocks();
    rmSync(homeDir, { recursive: true, force: true });
  });

  it('previews URL routes and searches compact plugin syntax without a host', async () => {
    const run = await loadRunCommands();
    const output = jest.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['route', 'https://github.com/vuejs/core', '--json'])).toBe(0);
    expect(JSON.parse(output.mock.calls[0][0]).data).toMatchObject({
      id: 'github-repo-readme',
      missing: [],
    });
    expect(await run(['search', 'github', 'readme', '--brief', '--limit', '2', '--json'])).toBe(0);
    const items = JSON.parse(output.mock.calls[1][0]).data.items;
    expect(items.length).toBeLessThanOrEqual(2);
    expect(items.join(' ')).toContain('recipe run github-repo-readme');
    expect(await run(['route', 'https://example.org/', '--run', '--json'])).toBe(2);
    expect(JSON.parse(output.mock.calls[2][0])).toMatchObject({
      requestDispatched: false,
      error: { code: 'route_unavailable' },
    });
    expect(
      await run(['search', 'https://github.com/vuejs/core?ignored=private', '--brief', '--json']),
    ).toBe(0);
    expect(JSON.parse(output.mock.calls[3][0]).data.items).toEqual([
      'browserpaw route URL --id github-repo-readme --run',
      'browserpaw open URL --observe',
    ]);
    expect(await run(['search', '知乎搜索', '--brief', '--json'])).toBe(0);
    const suggestions = JSON.parse(output.mock.calls[4][0]).data.items;
    expect(suggestions[0]).toContain('zhihu-public-search');
    expect(suggestions.join(' ')).not.toMatch(/youtube-|github-/);
    expect(
      await run(['search', 'https://news.ycombinator.com/item?id=123', '--brief', '--json']),
    ).toBe(0);
    expect(JSON.parse(output.mock.calls[5][0]).data.items).toEqual([
      'browserpaw open URL --observe',
    ]);
    expect(await run(['search', '关闭弹窗', '--brief'])).toBe(0);
    expect(output.mock.calls[6][0]).toBe('browserpaw dismiss [--max N]');
  });

  it('evaluates isCompatibleExtensionVersion across matching, patch-skew, floor, and major-mismatch pairs', () => {
    expect(isCompatibleExtensionVersion('5.0.0', '5.0.0')).toBe(true);
    expect(isCompatibleExtensionVersion('5.0.1', '5.0.0')).toBe(true);
    expect(isCompatibleExtensionVersion('5.1.0.1', '5.1.0')).toBe(true);
    expect(isCompatibleExtensionVersion('5.0.0', '5.0.1')).toBe(true);
    expect(isCompatibleExtensionVersion('4.9.0', '5.0.0')).toBe(false);
    expect(isCompatibleExtensionVersion('6.0.0', '5.0.1')).toBe(false);
    expect(isCompatibleExtensionVersion('5.0.0', '6.0.0')).toBe(false);
    expect(isCompatibleExtensionVersion('5.0.0', '5.1.0', '5.1.0')).toBe(false);
    expect(isCompatibleExtensionVersion(undefined, '5.0.0')).toBe(false);
    expect(isCompatibleExtensionVersion('invalid', '5.0.0')).toBe(false);
  });

  it.each(['5.0.1', CURRENT_VERSION])(
    'keeps status read-only and leaves host %s running without syncing or restarting when staging is incomplete',
    async (version) => {
      const hostDirectory = join(homeDir, 'host');
      mkdirSync(hostDirectory);
      writeFileSync(join(hostDirectory, 'host-version.txt'), CURRENT_VERSION);
      writeFileSync(join(hostDirectory, 'host-sync-pending'), 'pending\n');
      writeFileSync(join(homeDir, 'token'), 'f'.repeat(64), { mode: 0o600 });
      const routes: Array<string | undefined> = [];
      const fakeHost = await startHttpServer((request, response) => {
        routes.push(request.url);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            version,
            connected: true,
            extension: { manifestVersion: CURRENT_VERSION },
          }),
        );
      });
      servers.push(fakeHost.server);
      writeFileSync(
        join(homeDir, 'host.json'),
        JSON.stringify({ port: fakeHost.port, pid: process.pid, version }),
      );
      const stdout: string[] = [];
      jest.spyOn(console, 'log').mockImplementation((...args) => stdout.push(args.join(' ')));
      const runCommands = await loadRunCommands();

      expect(await runCommands(['status', '--json'])).toBe(version === CURRENT_VERSION ? 0 : 3);
      expect(routes).toEqual(['/v1/status']);
      expect(JSON.parse(stdout[0] ?? '{}')).toMatchObject({
        data: {
          updater: {
            syncPending: true,
          },
        },
      });
    },
  );

  it('succeeds in status with a compatible older extension (5.0.0 vs 5.0.1 CLI) and reports extensionUpdateAvailable', async () => {
    const token = 'b'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });

    let reportedExtensionVersion = '5.0.0';
    const fakeHost = await startHttpServer((req, res) => {
      if (req.headers['x-browserpaw-token'] !== token) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            protocol: 1,
            version: '5.0.1',
            connected: true,
            pid: process.pid,
            port: fakeHost.port,
            extension: { manifestVersion: reportedExtensionVersion },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: '5.0.1', protocol: 1 }),
    );

    const stdout: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => {
      stdout.push(args.map(String).join(' '));
    });

    const actualShared =
      jest.requireActual<typeof import('chrome-mcp-shared')>('chrome-mcp-shared');
    jest.resetModules();
    jest.doMock('chrome-mcp-shared', () => ({
      ...actualShared,
      CURRENT_VERSION: '5.0.1',
      LATEST_EXTENSION_VERSION: '5.0.1',
    }));
    const { runCommands } = await import('./command-client');

    const exitCode = await runCommands(['status', '--json']);
    expect(exitCode).toBe(0);
    const receipt = JSON.parse(stdout[0]!) as {
      ok: boolean;
      data: {
        extensionUpdateAvailable?: boolean;
        extensionLatestVersion?: string;
        extensionReleaseAsset?: string;
      };
    };
    expect(receipt.ok).toBe(true);
    expect(receipt.data.extensionUpdateAvailable).toBe(true);
    expect(receipt.data.extensionLatestVersion).toBe('5.0.1');
    expect(receipt.data.extensionReleaseAsset).toBe(
      `${GITHUB_REPO_URL}/releases/download/v5.0.1/browserpaw-extension.zip`,
    );

    // Incompatible older extension still fails with version_mismatch
    stdout.length = 0;
    reportedExtensionVersion = '4.9.0';
    const mismatchExit = await runCommands(['status', '--json']);
    expect(mismatchExit).toBe(3);
    expect(JSON.parse(stdout[0]!)).toMatchObject({
      ok: false,
      error: { code: 'version_mismatch' },
    });
  });

  it('suppresses extensionUpdateAvailable on CLI-only releases when loaded extension matches LATEST_EXTENSION_VERSION', async () => {
    const token = 'c'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });

    let reportedExtensionVersion = '5.0.1';
    const fakeHost = await startHttpServer((req, res) => {
      if (req.headers['x-browserpaw-token'] !== token) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            protocol: 1,
            version: '5.0.2',
            connected: true,
            pid: process.pid,
            port: fakeHost.port,
            extension: { manifestVersion: reportedExtensionVersion },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: '5.0.2', protocol: 1 }),
    );

    const stdout: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => {
      stdout.push(args.map(String).join(' '));
    });

    const actualShared =
      jest.requireActual<typeof import('chrome-mcp-shared')>('chrome-mcp-shared');
    jest.resetModules();
    jest.doMock('chrome-mcp-shared', () => ({
      ...actualShared,
      CURRENT_VERSION: '5.0.2',
      LATEST_EXTENSION_VERSION: '5.0.1',
    }));
    const { runCommands } = await import('./command-client');

    const matchingExit = await runCommands(['status', '--json']);
    expect(matchingExit).toBe(0);
    const matchingReceipt = JSON.parse(stdout[0]!) as {
      ok: boolean;
      data: {
        extensionUpdateAvailable?: boolean;
        extensionLatestVersion?: string;
        extensionReleaseAsset?: string;
      };
    };
    expect(matchingReceipt.ok).toBe(true);
    expect(matchingReceipt.data.extensionUpdateAvailable).toBeUndefined();
    expect(matchingReceipt.data.extensionLatestVersion).toBeUndefined();
    expect(matchingReceipt.data.extensionReleaseAsset).toBeUndefined();

    stdout.length = 0;
    reportedExtensionVersion = '5.0.0';
    const olderExit = await runCommands(['status', '--json']);
    expect(olderExit).toBe(0);
    const olderReceipt = JSON.parse(stdout[0]!) as {
      ok: boolean;
      data: {
        extensionUpdateAvailable?: boolean;
        extensionLatestVersion?: string;
        extensionReleaseAsset?: string;
      };
    };
    expect(olderReceipt.data.extensionUpdateAvailable).toBe(true);
    expect(olderReceipt.data.extensionLatestVersion).toBe('5.0.1');
    expect(olderReceipt.data.extensionReleaseAsset).toBe(
      `${GITHUB_REPO_URL}/releases/download/v5.0.1/browserpaw-extension.zip`,
    );

    stdout.length = 0;
    reportedExtensionVersion = '4.9.0';
    const incompatibleExit = await runCommands(['status', '--json']);
    expect(incompatibleExit).toBe(3);
    expect(JSON.parse(stdout[0]!).error.message).toContain(
      `${GITHUB_REPO_URL}/releases/download/v5.0.1/browserpaw-extension.zip`,
    );
  });

  it('separates build comparison from connection health and respects directory precedence', async () => {
    const token = 'a'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    let runningBuild: string | undefined = 'paw-loaded';
    let connected = true;
    let freshSupported = true;
    let runningExtensionId: string | undefined;
    const statusUrls: Array<string | undefined> = [];
    const fakeHost = await startHttpServer((req, res) => {
      if (req.headers['x-browserpaw-token'] !== token) {
        res.writeHead(401).end();
        return;
      }
      statusUrls.push(req.url);
      if (!freshSupported && req.url === '/v1/status?fresh=1') {
        res.writeHead(405).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: CURRENT_VERSION,
          connected,
          extension: {
            ...(runningExtensionId ? { extensionId: runningExtensionId } : {}),
            manifestVersion: CURRENT_VERSION,
            buildId: runningBuild,
            healthy: true,
          },
        }),
      );
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    const writeBuild = (directory: string, buildId: string) => {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'manifest.json'), JSON.stringify({ version: CURRENT_VERSION }));
      writeFileSync(join(directory, 'browserpaw-build.json'), JSON.stringify({ buildId }));
    };
    const managed = join(homeDir, 'extension');
    const workspace = join(homeDir, 'checkout');
    const workspaceBuild = join(workspace, 'staged extension');
    const envBuild = join(homeDir, 'env extension');
    const explicitBuild = join(homeDir, 'explicit extension');
    writeBuild(managed, 'paw-loaded');
    writeBuild(workspaceBuild, 'paw-staged');
    writeBuild(envBuild, 'paw-loaded');
    writeBuild(explicitBuild, 'paw-explicit');
    const subdir = join(workspace, 'source');
    mkdirSync(subdir, { recursive: true });
    mkdirSync(join(workspace, '.git'));
    const stdout = jest.spyOn(console, 'log').mockImplementation(() => {});
    const runCommands = await loadRunCommands();
    jest.spyOn(process, 'cwd').mockReturnValue(subdir);
    const status = async (...args: string[]) => {
      stdout.mockClear();
      const exit = await runCommands(['status', '--json', ...args]);
      expect(stdout).toHaveBeenCalledTimes(1);
      const receipt = JSON.parse(String(stdout.mock.calls[0]?.[0]));
      expect(receipt.requestId).toEqual(expect.any(String));
      return { exit, receipt };
    };
    expect(await status('--strict-build')).toMatchObject({
      exit: 0,
      receipt: { ok: true, data: { dirSource: 'managed', buildComparison: 'match' } },
    });
    expect(statusUrls).toContain('/v1/status?fresh=1');
    freshSupported = false;
    expect(await status('--strict-build')).toMatchObject({
      exit: 0,
      receipt: { ok: true, data: { buildComparison: 'match' } },
    });
    expect(statusUrls.slice(-2)).toEqual(['/v1/status?fresh=1', '/v1/status']);
    freshSupported = true;

    writeFileSync(
      join(workspace, 'browserpaw.local.json'),
      JSON.stringify({ extensionSyncDir: 'staged extension' }),
    );
    expect(await status()).toMatchObject({
      exit: 0,
      receipt: {
        ok: true,
        data: {
          connected: true,
          buildComparison: 'mismatch',
          buildMismatch: true,
          expectedBuildId: 'paw-staged',
          actualBuildId: 'paw-loaded',
          comparedDir: workspaceBuild,
          dirSource: 'workspace',
          buildWarning: expect.stringContaining('confirm the loaded directory'),
        },
      },
    });
    expect(await status('--strict-build')).toMatchObject({
      exit: 1,
      receipt: { ok: false, error: { code: 'build_mismatch' } },
    });

    process.env.BROWSERPAW_EXTENSION_SYNC_DIR = envBuild;
    expect(await status('--strict-build')).toMatchObject({
      exit: 0,
      receipt: {
        data: { dirSource: 'environment', buildComparison: 'match', comparedDir: envBuild },
      },
    });
    expect(await status('--extension-dir', explicitBuild)).toMatchObject({
      exit: 0,
      receipt: { data: { dirSource: 'explicit', expectedBuildId: 'paw-explicit' } },
    });

    runningBuild = undefined;
    expect(await status()).toMatchObject({
      exit: 0,
      receipt: { data: { buildComparison: 'unavailable', expectedBuildId: 'paw-loaded' } },
    });
    expect(await status('--strict-build')).toMatchObject({
      exit: 1,
      receipt: { error: { code: 'build_unavailable' } },
    });
    writeFileSync(join(explicitBuild, 'manifest.json'), '{');
    expect(await status('--extension-dir', explicitBuild)).toMatchObject({
      exit: 0,
      receipt: { data: { buildComparison: 'unavailable', comparedDir: explicitBuild } },
    });

    delete process.env.BROWSERPAW_EXTENSION_SYNC_DIR;
    runningExtensionId = CHROME_WEB_STORE_EXTENSION_ID;
    runningBuild = 'paw-cws-store';
    const storeStatus = await status();
    expect(storeStatus).toMatchObject({
      exit: 0,
      receipt: {
        ok: true,
        data: {
          dirSource: 'chrome-web-store',
          buildComparison: 'store',
          buildMismatch: false,
          actualBuildId: 'paw-cws-store',
        },
      },
    });
    expect(storeStatus.receipt.data.buildWarning).toBeUndefined();
    expect(await status('--strict-build')).toMatchObject({
      exit: 1,
      receipt: {
        ok: false,
        error: {
          code: 'build_unavailable',
          message: expect.stringContaining('Chrome Web Store'),
        },
      },
    });
    runningExtensionId = EDGE_ADDONS_EXTENSION_ID;
    runningBuild = 'paw-edge-store';
    const edgeStoreStatus = await status();
    expect(edgeStoreStatus).toMatchObject({
      exit: 0,
      receipt: {
        ok: true,
        data: {
          dirSource: 'edge-addons',
          buildComparison: 'store',
          buildMismatch: false,
          actualBuildId: 'paw-edge-store',
        },
      },
    });
    expect(edgeStoreStatus.receipt.data.buildWarning).toBeUndefined();
    expect(await status('--strict-build')).toMatchObject({
      exit: 1,
      receipt: {
        ok: false,
        error: {
          code: 'build_unavailable',
          message: expect.stringContaining('Microsoft Edge Add-ons'),
        },
      },
    });
    writeBuild(explicitBuild, 'paw-explicit');
    expect(await status('--extension-dir', explicitBuild)).toMatchObject({
      exit: 0,
      receipt: {
        data: {
          dirSource: 'explicit',
          buildComparison: 'mismatch',
          buildMismatch: true,
          expectedBuildId: 'paw-explicit',
          actualBuildId: 'paw-edge-store',
        },
      },
    });
    runningExtensionId = undefined;

    connected = false;
    const disconnected = await status();
    expect(disconnected).toMatchObject({
      exit: 3,
      receipt: { error: { code: 'extension_disconnected' } },
    });
    expect(disconnected.receipt.error.hint).toBeUndefined();
  });

  it('renders tabs as safe table cells and preserves the JSON receipt', async () => {
    const token = 'a'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    const tab = {
      tabId: 12,
      title: 'Activity\tA\nFake row\u001b[31m',
      url: 'https://example.test/activity',
    };
    let data: Record<string, unknown> = {
      windows: [{ windowId: 4, tabs: [{ ...tab, active: true }] }],
    };
    const fakeHost = await startHttpServer((req, res) => {
      if (req.headers['x-browserpaw-token'] !== token) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: { content: [], structuredContent: data } }));
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    const stdout = jest.spyOn(console, 'log').mockImplementation(() => {});
    const runCommands = await loadRunCommands();
    const runTabs = async (...args: string[]) => {
      stdout.mockClear();
      expect(await runCommands(['tabs', ...args])).toBe(0);
      expect(stdout).toHaveBeenCalledTimes(1);
      return String(stdout.mock.calls[0]?.[0]);
    };

    expect(await runTabs()).toBe(
      'WINDOW\tTAB\tACTIVE\tTITLE\tURL\n4\t12\tyes\tActivity A Fake row [31m\thttps://example.test/activity',
    );
    expect(JSON.parse(await runTabs('--json'))).toMatchObject({
      ok: true,
      command: 'tabs',
      requestId: expect.any(String),
      outcome: 'done',
      data,
    });
    data = { ...data, truncated: true, totalMatches: 2 };
    expect(await runTabs('--limit', '1')).toContain('Showing 1 of 2 matching tabs.');
    data = { tabs: [{ ...tab, windowId: 4, active: false }] };
    expect(await runTabs('Activity')).toContain('4\t12\tno\tActivity');
    data = { tabs: [{ ...tab, windowId: 4, snippet: 'matches' }] };
    expect(await runTabs('Activity', '--content')).toContain('4\t12\t-\tActivity');
    data = { windows: [] };
    expect(await runTabs()).toBe('No matching tabs.');
    data = {
      tabs: Array.from({ length: 20 }, (_, tabId) => ({ ...tab, tabId, title: 'x'.repeat(1900) })),
    };
    expect(await runTabs()).toMatch(/^Tab results were saved to .*result\.json\.$/);
  });

  it('does not treat nested image-shaped JSON from eval as transport media', async () => {
    const token = 'd'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    const fakeHost = await startHttpServer((req, res) => {
      if (req.headers['x-browserpaw-token'] !== token) {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  result: { type: 'image', data: 'thumbnail.png' },
                }),
              },
            ],
          },
        }),
      );
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: '5.0.1', protocol: 1 }),
    );
    const stdout: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => {
      stdout.push(args.map(String).join(' '));
    });
    const runCommands = await loadRunCommands();

    const exitCode = await runCommands([
      'eval',
      'return {type:"image",data:"thumbnail.png"}',
      '--tab',
      '12',
      '--json',
    ]);

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout[0]!)).toMatchObject({
      ok: true,
      data: { result: { type: 'image', data: 'thumbnail.png' } },
    });
  });

  it.each(['application/json', 'Application/JSON; charset=UTF-8'])(
    'exports a captured %s response as exact bytes',
    async (mimeType) => {
      const responseBody = JSON.stringify({ text: '\u6d4b\u8bd5' });
      const bytes = Buffer.from(responseBody, 'utf8');
      const token = 'f'.repeat(64);
      writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
      const outputPath = join(homeDir, 'response.json');
      const argv = ['network', 'show', '1.2', '--tab', '12', '--out', outputPath, '--json'];
      const result = await dispatchDebug(parseCommand(argv), async () => ({
        content: [
          {
            type: 'text',
            text: JSON.stringify({ tabId: 12, request: { requestId: '1.2', responseBody } }),
          },
          {
            type: 'resource',
            resource: {
              uri: 'browserpaw://network/1.2/body.txt',
              mimeType,
              blob: bytes.toString('base64'),
            },
          },
        ],
      }));
      const fakeHost = await startHttpServer((req, res) => {
        if (req.headers['x-browserpaw-token'] !== token) {
          res.writeHead(401).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ result }));
      });
      servers.push(fakeHost.server);
      writeFileSync(
        join(homeDir, 'host.json'),
        JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
      );
      const stdout = jest.spyOn(console, 'log').mockImplementation(() => {});
      const runCommands = await loadRunCommands();
      const exitCode = await runCommands(argv);

      expect(exitCode).toBe(0);
      expect(readFileSync(outputPath)).toEqual(bytes);
      expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({
        ok: true,
        data: {
          outputPath,
          file: { mimeType, bytes: bytes.byteLength },
          content: [
            { type: 'artifact_ref', originalType: 'resource', mimeType, bytes: bytes.byteLength },
          ],
        },
      });
    },
  );

  it('fails --out when target exists unless --overwrite is passed', async () => {
    const token = 'e'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    const outputPath = join(homeDir, 'shot.png');
    writeFileSync(outputPath, 'old-bytes');
    const pngBytes = Buffer.from('new-png-bytes');
    const fakeHost = await startHttpServer((req, res) => {
      if (req.headers['x-browserpaw-token'] !== token) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          result: {
            content: [
              { type: 'text', text: JSON.stringify({ success: true }) },
              { type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' },
            ],
          },
        }),
      );
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    const stdout = jest.spyOn(console, 'log').mockImplementation(() => {});
    const runCommands = await loadRunCommands();
    try {
      const failCode = await runCommands(['screenshot', '--out', outputPath, '--json']);
      expect(failCode).not.toBe(0);
      expect(readFileSync(outputPath, 'utf8')).toBe('old-bytes');

      const okCode = await runCommands([
        'screenshot',
        '--out',
        outputPath,
        '--overwrite',
        '--json',
      ]);
      expect(okCode).toBe(0);
      expect(readFileSync(outputPath)).toEqual(pngBytes);
    } finally {
      stdout.mockRestore();
    }
  });

  it('redacts network list by default and keeps explicitly revealed URLs out of saved receipts', async () => {
    const requestUrl = 'https://user:fixture-password@example.test/?api_key=fixture-key&view=1';
    const result = {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            requests: [{ url: requestUrl }],
            padding: 'x'.repeat(4200),
          }),
        },
      ],
      structuredContent: { requests: [{ url: requestUrl }], padding: 'x'.repeat(4200) },
    };
    const argv = ['network', 'list', '--tab', '12', '--json'];
    const ordinary = await dispatchDebug(parseCommand(argv), async () => result);
    const revealed = await dispatchDebug(parseCommand([...argv, '--reveal']), async () => result);
    expect(JSON.stringify(ordinary)).not.toContain('fixture-');
    expect(JSON.stringify(ordinary)).not.toContain('view=1');
    expect(revealed).toBe(result);

    writeFileSync(join(homeDir, 'token'), 'f'.repeat(64), { mode: 0o600 });
    const fakeHost = await startHttpServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ result: revealed }));
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    const stdout = jest.spyOn(console, 'log').mockImplementation(() => {});
    const runCommands = await loadRunCommands();

    expect(await runCommands([...argv, '--reveal'])).toBe(0);
    const receipt = JSON.parse(String(stdout.mock.calls[0]?.[0]));
    expect(receipt.data.requests).toEqual([{ url: requestUrl }]);
    const saved = readFileSync(receipt.data.resultPath, 'utf8');
    expect(saved).not.toContain('fixture-');
    expect(JSON.parse(saved).structuredContent).toMatchObject({
      requests: [{ url: 'https://<redacted>@example.test/?api_key=<redacted>&view=<redacted>' }],
      redacted: true,
    });
  });

  it('always persists failed command receipts and returns their resultPath', async () => {
    writeFileSync(join(homeDir, 'token'), 'a'.repeat(64), { mode: 0o600 });
    const failed = {
      content: [{ type: 'text' as const, text: 'Target not found.' }],
      structuredContent: {
        ok: false,
        status: 'failed',
        code: 'target_not_found',
        taskId: 'task-failed',
      },
      isError: true,
    };
    const fakeHost = await startHttpServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ result: failed }));
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    const stdout: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => {
      stdout.push(args.map(String).join(' '));
    });
    const runCommands = await loadRunCommands();

    expect(await runCommands(['click', '4', '--tab', '12', '--json'])).toBe(1);
    const receipt = JSON.parse(stdout[0]!) as {
      taskId?: string;
      error: { code: string; hint?: string };
      data: { resultPath?: string; code?: string };
    };
    expect(receipt.error.code).toBe('target_not_found');
    expect(receipt.taskId).toBe('task-failed');
    expect(receipt.error.hint).toBe('Run browserpaw observe to refresh element refs, then retry.');
    expect(receipt.data).toMatchObject({
      code: 'target_not_found',
      resultPath: expect.any(String),
    });
    const saved = JSON.parse(readFileSync(receipt.data.resultPath!, 'utf8'));
    expect(saved).toMatchObject({
      isError: true,
      structuredContent: { ok: false, status: 'failed', code: 'target_not_found' },
    });
  });

  it('maps an HTTP 499 cancellation to exit code 1 instead of disconnected', async () => {
    writeFileSync(join(homeDir, 'token'), 'a'.repeat(64), { mode: 0o600 });
    const fakeHost = await startHttpServer((_request, response) => {
      response.writeHead(499, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ code: 'cancelled', message: 'Request cancelled.' }));
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    const stdout: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => {
      stdout.push(args.map(String).join(' '));
    });
    const runCommands = await loadRunCommands();

    expect(await runCommands(['click', '4', '--tab', '12', '--json'])).toBe(1);
    const receipt = JSON.parse(stdout[stdout.length - 1]!) as {
      error: { code: string; message: string };
    };
    expect(receipt.error).toMatchObject({
      code: 'cancelled',
      message: 'Request cancelled.',
    });
  });

  it.each([
    ['status error', { status: 'error' }],
    ['outcome failed', { outcome: 'failed' }],
    ['outcome blocked', { outcome: 'blocked' }],
    ['outcome unknown', { outcome: 'unknown' }],
    ['outcome cancelled', { outcome: 'cancelled' }],
  ])('keeps commandFailed and isFailureData aligned for %s', (_label, data) => {
    const result: CallToolResult = { content: [], structuredContent: data };

    expect(isFailureData(data)).toBe(true);
    expect(commandFailed(result)).toBe(true);
  });

  it('reports a blocked dialog as a no-retry receipt with matching tool and error flags', async () => {
    writeFileSync(join(homeDir, 'token'), 'a'.repeat(64), { mode: 0o600 });
    const dialogBlocked = {
      success: false,
      status: 'blocked',
      error: 'Blocked by open alert dialog: Are you sure?',
      retry: false,
      requiresDialogAction: true,
      interaction: {
        execution: { status: 'not_dispatched', reason: 'dialog_opened' },
        verification: { status: 'not_requested' },
      },
      dialog: { type: 'alert', message: 'Are you sure?', defaultPrompt: '' },
    };
    const blocked = {
      content: [{ type: 'text' as const, text: JSON.stringify(dialogBlocked) }],
      structuredContent: dialogBlocked,
      isError: false,
    };
    const fakeHost = await startHttpServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ result: blocked }));
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    const stdout: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => {
      stdout.push(args.map(String).join(' '));
    });
    const runCommands = await loadRunCommands();

    expect(await runCommands(['click', '4', '--tab', '12', '--json'])).toBe(1);
    const receipt = JSON.parse(stdout[0]!) as {
      status: string;
      requestDispatched: boolean | null;
      data: { retry?: boolean; requiresDialogAction?: boolean };
      error: { code: string; retry: boolean; hint?: string };
    };
    expect(receipt.status).toBe('blocked');
    expect(receipt.requestDispatched).toBe(false);
    expect(receipt.error.code).toBe('blocked');
    expect(receipt.error.retry).toBe(false);
    expect(receipt.data.retry).toBe(false);
    expect(receipt.error.retry).toBe(receipt.data.retry);
    expect(receipt.data.requiresDialogAction).toBe(true);
    expect(receipt.error.hint).toBe(
      'Handle the blocking browser dialog with browserpaw dialog accept or browserpaw dialog dismiss, then retry.',
    );
  });

  it.each([
    ['data.taskId', { taskId: 'task-direct' }, [], 'task-direct'],
    ['data.task.id', { task: { id: 'task-nested' } }, [], 'task-nested'],
    ['the --task option', { taskId: 'task-data' }, ['--task', 'task-option'], 'task-option'],
  ])('keeps %s on a successful receipt', async (_label, structuredContent, extra, expected) => {
    writeFileSync(join(homeDir, 'token'), 'a'.repeat(64), { mode: 0o600 });
    const fakeHost = await startHttpServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ result: { content: [], structuredContent } }));
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    const stdout: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => {
      stdout.push(args.map(String).join(' '));
    });
    const runCommands = await loadRunCommands();

    expect(await runCommands(['open', 'https://example.test/', ...extra, '--json'])).toBe(0);
    const receipt = JSON.parse(stdout[0]!) as { ok: boolean; taskId?: string };
    expect(receipt.ok).toBe(true);
    expect(receipt.taskId).toBe(expected);
  });

  it('rejects an input file above 8 MiB before dispatch', async () => {
    const file = join(homeDir, 'oversize.js');
    writeFileSync(file, '');
    truncateSync(file, 8 * 1024 * 1024 + 1);
    const stdout = jest.spyOn(console, 'log').mockImplementation(() => {});
    const runCommands = await loadRunCommands();

    expect(await runCommands(['eval', '--file', file, '--json'])).toBe(1);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({
      requestDispatched: false,
      error: { message: 'Input is too large (maximum 8 MiB).' },
    });
  });

  it('sends regular UTF-8 file content as command input', async () => {
    const file = join(homeDir, 'input.js');
    const input = 'return "测试";';
    writeFileSync(file, input);
    writeFileSync(join(homeDir, 'token'), 'f'.repeat(64), { mode: 0o600 });
    let received: unknown;
    const fakeHost = await startHttpServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      received = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ result: { content: [], structuredContent: { success: true } } }),
      );
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const runCommands = await loadRunCommands();

    expect(await runCommands(['eval', '--file', file, '--json'])).toBe(0);
    expect(received).toMatchObject({ input });
  });

  it('counts stdin bytes rather than code units before dispatch', async () => {
    jest
      .spyOn(process, 'stdin', 'get')
      .mockReturnValue(
        Readable.from([Buffer.from('界'.repeat(3 * 1024 * 1024))]) as typeof process.stdin,
      );
    const stdout = jest.spyOn(console, 'log').mockImplementation(() => {});
    const runCommands = await loadRunCommands();

    expect(await runCommands(['fill', 'css:#field', '--input', '-', '--json'])).toBe(1);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({
      requestDispatched: false,
      error: { message: 'Input is too large (maximum 8 MiB).' },
    });
  });

  it('keeps receipt control fields when large UTF-8 payloads move to resultPath', async () => {
    const token = 'e'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    const fakeHost = await startHttpServer((req, res) => {
      if (req.headers['x-browserpaw-token'] !== token) {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  receipt: { id: 'receipt-1' },
                  navigation: { status: 'committed' },
                  tabId: 12,
                  documentId: 'doc-12',
                  url: 'https://large.example/',
                  outcome: 'done',
                  previousUrl: 'https://large.example/before',
                  currentUrl: 'https://large.example/',
                  urlChanged: true,
                  resultMeta: { valueType: 'array', structuralTruncated: false },
                  navigationAdoption: { status: 'adopted', documentId: 'doc-12' },
                  observation: {
                    status: 'observed',
                    tabId: 12,
                    documentId: 'doc-12',
                    snapshotId: 'snap-12',
                    totalElements: 400,
                    interactiveCount: 42,
                    changeSummary: '+1 ~1: +[4] alert "Saved"',
                    treeString: '[1] button "Continue"',
                    data: { detail: true },
                  },
                  changeSummary: '+1 ~1: +[4] alert "Saved"',
                  reindexedCount: 3,
                  reindexedRanges: '[1..3]->[2..4] +1',
                  snapshotId: 'snap-top',
                  blockingOverlays: [{ kind: 'floating', closeRef: 43 }],
                  tabUrl: 'https://large.example/',
                  tabTitle: 'Large Example',
                  interactiveCount: 42,
                  treeString: '# reindexed: 3 unchanged lines shifted refs\n+[4] alert "Saved"',
                  diffText: '# reindexed: 3 unchanged lines shifted refs\n+[4] alert "Saved"',
                  chainedSnapshot: {
                    urlChanged: true,
                    currentUrl: 'https://large.example/',
                    hasActiveModal: false,
                    blockingOverlays: [{ kind: 'floating', closeRef: 43 }],
                    deltaSummary: { added: 1, modified: 1, removed: 0 },
                    reindexedCount: 3,
                    reindexedRanges: '[1..3]->[2..4] +1',
                    changeSummary: '+1 ~1: +[4] alert "Saved"',
                    keyChanges: [{ type: 'added', index: 4, tagName: 'div', text: 'Saved' }],
                  },
                  hasMore: true,
                  nextCursor: 250,
                  totalElements: 400,
                  omitted_elements: 150,
                  selectorMatched: true,
                  assetsCount: 6,
                  items: Array.from({ length: 20 }, () => 'x'.repeat(1900)),
                }),
              },
            ],
          },
        }),
      );
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: '5.0.1', protocol: 1 }),
    );
    const stdout: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => {
      stdout.push(args.map(String).join(' '));
    });
    const runCommands = await loadRunCommands();

    const exitCode = await runCommands([
      'eval',
      'return {items: Array(20).fill("x".repeat(1900))}',
      '--tab',
      '12',
      '--json',
    ]);

    expect(exitCode).toBe(0);
    const receipt = JSON.parse(stdout[0]!) as {
      data: Record<string, unknown>;
    };
    expect(receipt.data).toMatchObject({
      truncated: true,
      receipt: { id: 'receipt-1' },
      navigation: { status: 'committed' },
      tabId: 12,
      documentId: 'doc-12',
      url: 'https://large.example/',
      outcome: 'done',
      previousUrl: 'https://large.example/before',
      currentUrl: 'https://large.example/',
      urlChanged: true,
      resultMeta: { valueType: 'array', structuralTruncated: false },
      navigationAdoption: { status: 'adopted', documentId: 'doc-12' },
      changeSummary: '+1 ~1: +[4] alert "Saved"',
      reindexedCount: 3,
      reindexedRanges: '[1..3]->[2..4] +1',
      snapshotId: 'snap-top',
      blockingOverlays: [{ kind: 'floating', closeRef: 43 }],
      tabUrl: 'https://large.example/',
      tabTitle: 'Large Example',
      interactiveCount: 42,
      treeString: '# reindexed: 3 unchanged lines shifted refs\n+[4] alert "Saved"',
      chainedSnapshot: {
        urlChanged: true,
        currentUrl: 'https://large.example/',
        hasActiveModal: false,
        blockingOverlays: [{ kind: 'floating', closeRef: 43 }],
        deltaSummary: { added: 1, modified: 1, removed: 0 },
        reindexedCount: 3,
        reindexedRanges: '[1..3]->[2..4] +1',
        changeSummary: '+1 ~1: +[4] alert "Saved"',
      },
      observation: {
        status: 'observed',
        tabId: 12,
        documentId: 'doc-12',
        snapshotId: 'snap-12',
        totalElements: 400,
        interactiveCount: 42,
        changeSummary: '+1 ~1: +[4] alert "Saved"',
        treeString: '[1] button "Continue"',
      },
      hasMore: true,
      nextCursor: 250,
      totalElements: 400,
      omitted_elements: 150,
      selectorMatched: true,
      assetsCount: 6,
      resultPath: expect.any(String),
    });
    expect(receipt.data.items).toBeUndefined();
    expect(receipt.data.diffText).toBeUndefined();
    expect(receipt.data.observation).not.toHaveProperty('data');
  });

  it('keeps the first complete observation lines alongside a large tree artifact', async () => {
    writeFileSync(join(homeDir, 'token'), 'e'.repeat(64), { mode: 0o600 });
    const treeString =
      '[Overlay Blocking Content: browserpaw click 42]\n' + '[42] button "关闭广告"\n'.repeat(650);
    const fakeHost = await startHttpServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          result: { content: [{ type: 'text', text: JSON.stringify({ treeString }) }] },
        }),
      );
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid }),
    );
    const stdout = jest.spyOn(console, 'log').mockImplementation(() => {});
    const runCommands = await loadRunCommands();
    expect(await runCommands(['observe', '--tab', '12', '--json'])).toBe(0);
    const { data } = JSON.parse(String(stdout.mock.calls[0]?.[0]));
    expect(data.treeString.type).toBe('artifact_ref');
    expect(data.treePreview).toContain('browserpaw click 42');
    expect(data.treePreview).toMatch(/关闭广告"$/);
    expect(Buffer.byteLength(data.treePreview)).toBeLessThanOrEqual(2048);
  });

  it('refuses to send the bridge token when /ping reports a different instanceId', async () => {
    const token = 'e'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    const routes: string[] = [];
    let leakedToken: string | undefined;
    const fakeHost = await startHttpServer((req, res) => {
      routes.push(req.url ?? '');
      if (req.method === 'GET' && req.url === '/ping') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            service: 'browserpaw-native-host',
            protocol: 1,
            pid: process.pid,
            instanceId: 'instance-B',
          }),
        );
        return;
      }
      leakedToken = req.headers['x-browserpaw-token'] as string | undefined;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          protocol: 1,
          version: CURRENT_VERSION,
          connected: true,
          pid: process.pid,
          port: fakeHost.port,
          extension: { manifestVersion: CURRENT_VERSION },
        }),
      );
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({
        port: fakeHost.port,
        pid: process.pid,
        version: CURRENT_VERSION,
        protocol: 1,
        service: 'browserpaw-native-host',
        instanceId: 'instance-A',
      }),
    );
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const runCommands = await loadRunCommands();

    expect(await runCommands(['status', '--json'])).toBe(3);
    expect(routes).toContain('/ping');
    expect(routes.some((route) => route.startsWith('/v1/'))).toBe(false);
    expect(leakedToken).toBeUndefined();
  });

  it('refuses to send the bridge token when /ping reports a foreign service', async () => {
    const token = 'e'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    const routes: string[] = [];
    let leakedToken: string | undefined;
    const fakeHost = await startHttpServer((req, res) => {
      routes.push(req.url ?? '');
      if (req.method === 'GET' && req.url === '/ping') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ status: 'ok', service: 'some-other-service', instanceId: 'instance-A' }),
        );
        return;
      }
      leakedToken = req.headers['x-browserpaw-token'] as string | undefined;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ connected: true }));
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({
        port: fakeHost.port,
        pid: process.pid,
        version: CURRENT_VERSION,
        instanceId: 'instance-A',
      }),
    );
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const runCommands = await loadRunCommands();

    expect(await runCommands(['status', '--json'])).toBe(3);
    expect(routes.some((route) => route.startsWith('/v1/'))).toBe(false);
    expect(leakedToken).toBeUndefined();
  });

  it('falls back to the configured port when host.json is corrupt instead of crashing', async () => {
    const token = 'e'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    const fakeHost = await startHttpServer((req, res) => {
      if (req.headers['x-browserpaw-token'] !== token) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            protocol: 1,
            version: CURRENT_VERSION,
            connected: true,
            pid: process.pid,
            port: fakeHost.port,
            extension: { manifestVersion: CURRENT_VERSION },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(fakeHost.server);
    writeFileSync(join(homeDir, 'host.json'), '{"port": 1,');
    process.env.BROWSERPAW_PORT = String(fakeHost.port);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const runCommands = await loadRunCommands();

    expect(await runCommands(['status', '--json'])).toBe(0);
  });

  it('treats corrupt, oversized, and symlinked host.json as missing discovery', async () => {
    const client = await import('./command-client');
    client.__resetHostCachesForTests();
    writeFileSync(join(homeDir, 'host.json'), '{"port": 1,');
    expect(client.readHostDiscovery()).toBeUndefined();

    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: 12307, instanceId: 'x', pad: 'x'.repeat(5000) }),
    );
    client.__resetHostCachesForTests();
    expect(client.readHostDiscovery()).toBeUndefined();

    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: 12307, instanceId: 'instance-ok' }),
    );
    client.__resetHostCachesForTests();
    expect(client.readHostDiscovery()).toMatchObject({ port: 12307, instanceId: 'instance-ok' });

    rmSync(join(homeDir, 'host.json'));
    const target = join(homeDir, 'real-discovery.json');
    writeFileSync(target, JSON.stringify({ port: 12307, instanceId: 'symlinked' }));
    try {
      symlinkSync(target, join(homeDir, 'host.json'), 'file');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') return;
      throw error;
    }
    client.__resetHostCachesForTests();
    expect(client.readHostDiscovery()).toBeUndefined();
  });

  it('rejects an empty --out value before it resolves to the working directory', async () => {
    const runCommands = await loadRunCommands();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      await runCommands(['download', '--url', 'https://example.test/file', '--out=', '--json']),
    ).toBe(2);
  });

  it('absolutizes relative upload and download --out paths inside batch steps', async () => {
    const token = 'e'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    let captured: { input?: unknown } | undefined;
    const fakeHost = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk as Buffer));
      req.on('end', () => {
        captured = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input?: unknown };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ result: { content: [], structuredContent: { ok: true } } }));
      });
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    const stepsFile = join(homeDir, 'steps.json');
    writeFileSync(
      stepsFile,
      JSON.stringify([
        ['upload', '#file', 'relative-upload.txt', '--click'],
        ['download', '--url', 'https://example.test/file', '--out', 'relative-download.txt'],
      ]),
    );
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const runCommands = await loadRunCommands();

    expect(await runCommands(['batch', stepsFile, '--task', 'tsk', '--json'])).toBe(0);
    expect(captured?.input).toEqual([
      ['upload', '--click', '--', '#file', resolve('relative-upload.txt')],
      ['download', '--url', 'https://example.test/file', '--out', resolve('relative-download.txt')],
    ]);
  });

  it('parses inline batch --steps JSON, absolutizes paths, and rejects conflicting FILE operands', async () => {
    const token = 'e'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    let captured: { input?: unknown } | undefined;
    const fakeHost = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk as Buffer));
      req.on('end', () => {
        captured = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input?: unknown };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ result: { content: [], structuredContent: { ok: true } } }));
      });
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const runCommands = await loadRunCommands();

    const inlineSteps = JSON.stringify([
      ['fill', '1', 'hello'],
      ['upload', '2', 'inline-upload.txt'],
    ]);
    expect(await runCommands(['batch', '--steps', inlineSteps, '--task', 'tsk', '--json'])).toBe(0);
    expect(captured?.input).toEqual([
      ['fill', '1', 'hello'],
      ['upload', '--', '2', resolve('inline-upload.txt')],
    ]);

    expect(
      await runCommands([
        'batch',
        'steps.json',
        '--steps',
        '[["click","1"]]',
        '--task',
        'tsk',
        '--json',
      ]),
    ).toBe(2);
  });

  it('prefers concise error text over raw JSON and redacts query secrets on unknown outcomes', async () => {
    const token = 'f'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    const fakeHost = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: false,
                  status: 'unknown',
                  requiresDialogAction: true,
                  previousUrl: 'http://127.0.0.1:31894/interact?token=url-secret',
                  interruptedReason:
                    'Dialog opened on http://127.0.0.1:31894/interact?token=url-secret',
                }),
              },
            ],
          },
        }),
      );
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    const logs: string[] = [];
    jest
      .spyOn(console, 'log')
      .mockImplementation((line?: unknown) => logs.push(String(line ?? '')));
    const runCommands = await loadRunCommands();

    expect(await runCommands(['click', 'css:#prompt-btn', '--json'])).toBe(4);
    const receipt = JSON.parse(logs[logs.length - 1]);
    expect(receipt.error.code).toBe('outcome_unknown');
    expect(receipt.error.message).toContain('Dialog opened');
    expect(receipt.error.message).not.toContain('url-secret');
    expect(receipt.error.message).not.toContain('"previousUrl"');
  });

  it('extracts message from object-shaped error payloads instead of leaking raw JSON', async () => {
    const token = 'e'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    const fakeHost = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  status: 'unknown',
                  error: {
                    kind: 'timeout',
                    message: 'Evaluation timed out on https://app.example/?token=eval-secret',
                  },
                }),
              },
            ],
          },
        }),
      );
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    const logs: string[] = [];
    jest
      .spyOn(console, 'log')
      .mockImplementation((line?: unknown) => logs.push(String(line ?? '')));
    const runCommands = await loadRunCommands();

    expect(await runCommands(['eval', '1+1', '--json'])).toBe(4);
    const receipt = JSON.parse(logs[logs.length - 1]);
    expect(receipt.error.message).toContain('Evaluation timed out');
    expect(receipt.error.message).not.toContain('eval-secret');
    expect(receipt.error.message).not.toContain('"kind"');
  });
});

describe('CLI failure recovery guidance', () => {
  it('keeps the existing exit-code hints and prefers structured hints', async () => {
    const { buildFailureHint } = await import('./command-client');

    expect(buildFailureHint(4, 'outcome_unknown', 'Outcome unknown.', 'click', undefined)).toBe(
      'Observe the page or check task status before acting again.',
    );
    expect(buildFailureHint(3, 'extension_disconnected', 'Disconnected.', 'click', undefined)).toBe(
      'Run browserpaw status and check the BrowserPaw extension.',
    );
    expect(
      buildFailureHint(3, 'extension_disconnected', 'Disconnected.', 'status', undefined),
    ).toBeUndefined();
    expect(
      buildFailureHint(1, 'command_failed', 'Anything.', 'click', { hint: 'Use the fix.' }),
    ).toBe('Use the fix.');
    expect(
      buildFailureHint(1, 'command_failed', 'Anything.', 'click', {
        error: { hint: 'Use the nested fix.' },
      }),
    ).toBe('Use the nested fix.');
    expect(buildFailureHint(1, 'command_failed', 'Anything.', 'click', {})).toBeUndefined();
  });

  it('routes usage failures to the most specific help topic', async () => {
    const { buildFailureHint } = await import('./command-client');

    expect(
      buildFailureHint(2, 'invalid_arguments', 'Incorrect operands.', 'click', undefined),
    ).toBe('Run browserpaw help click to check usage and options.');
    expect(
      buildFailureHint(2, 'invalid_arguments', 'Missing value for --tab.', undefined, undefined),
    ).toBe('Run browserpaw help to see available commands.');
    expect(
      buildFailureHint(
        2,
        'invalid_arguments',
        'Provide keywords. Run browserpaw help search.',
        'search',
        undefined,
      ),
    ).toBeUndefined();
  });

  it('maps structured recovery signals to concrete next steps', async () => {
    const { buildFailureHint } = await import('./command-client');

    expect(
      buildFailureHint(1, 'fetch_failed', 'Blocked.', 'webfetch', {
        escalation: { suggestedCommand: 'browserpaw open https://example.test/' },
      }),
    ).toBe('Try: browserpaw open https://example.test/');
    expect(
      buildFailureHint(1, 'blocked', 'Blocked by open alert dialog: Are you sure?', 'click', {
        requiresDialogAction: true,
      }),
    ).toBe(
      'Handle the blocking browser dialog with browserpaw dialog accept or browserpaw dialog dismiss, then retry.',
    );
    expect(
      buildFailureHint(1, 'blocked', 'Dialog opened.', 'click', {
        interaction: { execution: { reason: 'dialog_open' } },
      }),
    ).toBe(
      'Handle the blocking browser dialog with browserpaw dialog accept or browserpaw dialog dismiss, then retry.',
    );
    expect(
      buildFailureHint(1, 'screenshot_page_unstable', 'Page moved.', 'screenshot', undefined),
    ).toBe('Wait for animations or layout changes to settle, or retry without --full.');
    expect(
      buildFailureHint(
        1,
        'command_failed',
        'Element not found in the latest snapshot.',
        'click',
        undefined,
      ),
    ).toBe('Run browserpaw observe to refresh element refs, then retry.');
    expect(
      buildFailureHint(
        1,
        'blocked',
        'Element with index [99999] not found in active DOM index map.',
        'click',
        undefined,
      ),
    ).toBe('Run browserpaw observe to refresh element refs, then retry.');
  });

  it('infers known command names from argv when parseCommand fails with an unknown option', async () => {
    const { runCommands } = await import('./command-client');
    const spy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const code = await runCommands(['click', '--not-a-real-flag', '--json']);
      expect(code).toBe(2);
      const receipt = JSON.parse(String(spy.mock.calls[0]?.[0] ?? '{}'));
      expect(receipt.error?.hint).toBe('Run browserpaw help click to check usage and options.');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('PR 1: CLI-Host protocol negotiation and status diagnostics', () => {
  let homeDir: string;
  const servers: Server[] = [];
  const savedEnv = { ...process.env };

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'browserpaw-proto-cli-'));
    process.env.BROWSERPAW_HOME = homeDir;
    process.env.BROWSERPAW_NO_AUTO_UPDATE = '1';
    process.env.BROWSERPAW_NO_UPDATE_CHECK = '1';
  });

  afterEach(async () => {
    jest.dontMock('chrome-mcp-shared');
    jest.resetModules();
    jest.restoreAllMocks();
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    rmSync(homeDir, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  it('accepts a compatible legacy 5.2.0 host across version/fingerprint skew and prints redacted identity diagnostics', async () => {
    const secretToken = 'a1'.repeat(32);
    writeFileSync(join(homeDir, 'token'), secretToken, { mode: 0o600 });
    mkdirSync(join(homeDir, 'host'), { recursive: true });
    writeFileSync(join(homeDir, 'host', 'host.cjs'), 'legacy-disk-host-bytes');
    writeFileSync(join(homeDir, 'host', 'host-version.txt'), '5.2.0\n');

    const fakeHost = await startHttpServer((req, res) => {
      if (req.method === 'GET' && req.url === '/ping') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            service: 'browserpaw-native-host',
            version: '5.2.0',
            protocol: 1,
            instanceId: 'inst-legacy-520',
            pid: process.pid,
          }),
        );
        return;
      }
      if (req.headers['x-browserpaw-token'] !== secretToken) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            protocol: 1,
            version: '5.2.0',
            service: 'browserpaw-native-host',
            instanceId: 'inst-legacy-520',
            buildFingerprint: '34adee681ea00fe0',
            connected: true,
            pid: process.pid,
            port: fakeHost.port,
            token: secretToken,
            extension: {
              extensionId: 'acgijhnbfiojlegncoakpnllhbepgjnf',
              manifestVersion: '5.2.0',
              buildId: 'paw-5eb87978668e',
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({
        port: fakeHost.port,
        pid: process.pid,
        version: '5.2.0',
        protocol: 1,
        instanceId: 'inst-legacy-520',
        buildFingerprint: '34adee681ea00fe0',
      }),
    );

    const stdout: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => stdout.push(args.join(' ')));
    const actualShared =
      jest.requireActual<typeof import('chrome-mcp-shared')>('chrome-mcp-shared');
    jest.resetModules();
    jest.doMock('chrome-mcp-shared', () => ({
      ...actualShared,
      CURRENT_VERSION: '5.3.0',
      LATEST_EXTENSION_VERSION: '5.2.0',
    }));
    const { runCommands } = await import('./command-client');
    const exitCode = await runCommands(['status', '--json']);
    expect(exitCode).toBe(0);
    const raw = stdout[0]!;
    expect(raw).not.toContain(secretToken);
    const receipt = JSON.parse(raw);
    expect(receipt).toMatchObject({
      ok: true,
      data: {
        identities: {
          cli: { version: '5.3.0', protocolRange: { min: 1, max: 1 } },
          diskHost: { present: true, version: '5.2.0' },
          runningHost: {
            version: '5.2.0',
            buildFingerprint: '34adee681ea00fe0',
            instanceId: 'inst-legacy-520',
          },
          extension: {
            extensionId: 'acgijhnbfiojlegncoakpnllhbepgjnf',
            manifestVersion: '5.2.0',
            buildId: 'paw-5eb87978668e',
          },
        },
        protocols: {
          cliHost: { ok: true, mode: 'legacy', negotiatedProtocol: 1 },
        },
      },
    });
    expect(receipt.data.degradedReasons).toContain('legacy_peer_without_capabilities');
    expect(receipt.data.degradedReasons).toContain('host_version_skew');
  });

  it('fails closed with protocol_incompatible or protocol_invalid and actionable hints', async () => {
    const token = 'b2'.repeat(32);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    let statusBody: Record<string, unknown> = {
      protocol: 2,
      protocolRange: { min: 2, max: 3 },
      capabilities: ['cli.run.v1'],
      version: CURRENT_VERSION,
      connected: true,
      extension: { manifestVersion: CURRENT_VERSION },
    };
    const fakeHost = await startHttpServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(statusBody));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: CURRENT_VERSION }),
    );

    const stdout: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => stdout.push(args.join(' ')));
    jest.resetModules();
    const { runCommands } = await import('./command-client');

    expect(await runCommands(['status', '--json'])).toBe(3);
    expect(JSON.parse(stdout[0]!)).toMatchObject({
      ok: false,
      error: { code: 'protocol_incompatible', hint: expect.stringMatching(/setup|restart/i) },
    });

    stdout.length = 0;
    statusBody = {
      protocolRange: { min: 4, max: 1 },
      version: CURRENT_VERSION,
      connected: true,
      extension: { manifestVersion: CURRENT_VERSION },
    };
    expect(await runCommands(['status', '--json'])).toBe(3);
    expect(JSON.parse(stdout[0]!)).toMatchObject({
      ok: false,
      error: { code: 'protocol_invalid', hint: expect.any(String) },
    });

    stdout.length = 0;
    statusBody = {
      protocol: 1,
      protocolRange: { min: 1, max: 1 },
      capabilities: ['cli.run.v1'],
      version: CURRENT_VERSION,
      connected: true,
      nativeProtocol: {
        ok: false,
        channel: 'native',
        mode: 'rejected',
        errorCode: 'protocol_incompatible',
        errorMessage: 'No common native protocol version.',
        hint: 'Reload a compatible extension.',
      },
    };
    expect(await runCommands(['status', '--json'])).toBe(3);
    expect(JSON.parse(stdout[0]!)).toMatchObject({
      ok: false,
      error: { code: 'protocol_incompatible', hint: 'Reload a compatible extension.' },
    });

    stdout.length = 0;
    statusBody = {
      protocol: 1,
      protocolRange: { min: 1, max: 1 },
      capabilities: ['cli.run.v1'],
      version: CURRENT_VERSION,
      connected: true,
      extension: {
        manifestVersion: CURRENT_VERSION,
        extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        buildId: 'paw-fallback-proto',
        protocol: {
          ok: true,
          channel: 'native',
          mode: 'legacy_fallback',
          protocolVersion: 1,
          capabilities: [],
          degradedReasons: ['legacy_peer_without_negotiation'],
        },
      },
    };
    expect(await runCommands(['status', '--json'])).toBe(0);
    const fallbackStatusReceipt = JSON.parse(stdout[0]!) as {
      ok: boolean;
      data: {
        protocols?: { native?: Record<string, unknown> };
        degradedReasons?: string[];
      };
    };
    expect(fallbackStatusReceipt.ok).toBe(true);
    expect(fallbackStatusReceipt.data.protocols?.native).toMatchObject({
      ok: true,
      mode: 'legacy_fallback',
      protocolVersion: 1,
    });
    expect(fallbackStatusReceipt.data.degradedReasons).toContain('legacy_peer_without_negotiation');
  });

  it('uses Host /v1/route when cli.unified_route_summary.v1 is negotiated and falls back cleanly for legacy Hosts', async () => {
    const token = 'c3'.repeat(32);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    const seenRoutes: string[] = [];
    let advertiseUnified = true;
    const fakeHost = await startHttpServer(async (req, res) => {
      seenRoutes.push(`${req.method} ${req.url}`);
      if (req.method === 'GET' && req.url === '/ping') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            service: 'browserpaw-native-host',
            version: CURRENT_VERSION,
            protocol: 1,
            protocolRange: { min: 1, max: 1 },
            capabilities: advertiseUnified
              ? [
                  'cli.run.v1',
                  'cli.status.fresh.v1',
                  'cli.restart.v1',
                  'cli.unified_route_summary.v1',
                ]
              : ['cli.run.v1', 'cli.status.fresh.v1', 'cli.restart.v1'],
            instanceId: 'inst-route-1',
            pid: process.pid,
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/route') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { url?: string };
        if (body.url === 'file:///bad') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              code: 'invalid_arguments',
              message: 'Use an HTTP(S) URL without credentials.',
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            route: {
              source: 'host',
              nativeFallback: 'browserpaw open URL --observe',
              preview: {
                id: 'github-repo-readme',
                inputs: ['owner', 'repo'],
                missing: [],
                fallback: 'browserpaw open URL --observe',
                command: 'browserpaw route URL --id github-repo-readme --run',
                preflight: {
                  site: 'github.com',
                  capabilityId: 'github-repo-readme',
                  installed: false,
                  active: false,
                  verified: true,
                  loginRequired: false,
                  suggestedCommand: 'browserpaw route URL --id github-repo-readme --run',
                },
              },
              args: ['github-repo-readme', 'owner=vuejs', 'repo=core'],
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({
        port: fakeHost.port,
        pid: process.pid,
        instanceId: 'inst-route-1',
        version: CURRENT_VERSION,
      }),
    );

    const stdout: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => stdout.push(args.join(' ')));
    const runModern = await loadRunCommands();
    expect(await runModern(['route', 'https://github.com/vuejs/core', '--json'])).toBe(0);
    const hostReceipt = JSON.parse(stdout[0]!) as { data: Record<string, unknown> };
    expect(seenRoutes).toContain('POST /v1/route');

    // 400 from Host /v1/route preserves exit code 2 and invalid_arguments error code
    stdout.length = 0;
    expect(await runModern(['route', 'file:///bad', '--json'])).toBe(2);
    expect(JSON.parse(stdout[0]!)).toMatchObject({
      ok: false,
      error: { code: 'invalid_arguments' },
    });

    // Legacy Host without cli.unified_route_summary.v1 skips /v1/route and produces identical preview locally
    advertiseUnified = false;
    seenRoutes.length = 0;
    stdout.length = 0;
    jest.resetModules();
    const runLegacy = await loadRunCommands();
    expect(await runLegacy(['route', 'https://github.com/vuejs/core', '--json'])).toBe(0);
    const legacyReceipt = JSON.parse(stdout[0]!) as { data: Record<string, unknown> };
    expect(seenRoutes).not.toContain('POST /v1/route');
    expect(hostReceipt.data).toEqual(legacyReceipt.data);
  });

  it('runs local host lifecycle commands (status, upgrade-launcher, stage, activate, rollback) without auto-restarting', async () => {
    const token = 'c'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    const hostDir = join(homeDir, 'host');
    mkdirSync(hostDir, { recursive: true });
    writeFileSync(join(hostDir, 'host.cjs'), '// initial host v1\n');
    writeFileSync(join(hostDir, 'host-version.txt'), `${CURRENT_VERSION}\n`);

    const candidateDir = join(homeDir, 'candidate-v2');
    mkdirSync(join(candidateDir, 'recipes'), { recursive: true });
    writeFileSync(join(candidateDir, 'host.cjs'), '// candidate host v2\n');
    writeFileSync(join(candidateDir, 'recipes', 'demo.json'), JSON.stringify({ id: 'demo' }));

    const seenRoutes: string[] = [];
    const fakeHost = await startHttpServer((req, res) => {
      seenRoutes.push(`${req.method} ${req.url}`);
      if (req.method === 'GET' && req.url === '/ping') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            service: 'browserpaw-native-host',
            version: CURRENT_VERSION,
            protocol: 1,
            protocolRange: { min: 1, max: 1 },
            capabilities: [
              'cli.run.v1',
              'cli.status.fresh.v1',
              'cli.restart.v1',
              'cli.unified_route_summary.v1',
              'cli.host_staged_update.v1',
            ],
            instanceId: 'inst-host-cmd',
            pid: process.pid,
          }),
        );
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/updater/idle') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            idle: false,
            reasons: ['active_tasks'],
            details: {
              inFlightRequests: 0,
              pendingNativeRequests: 0,
              activeTabReservations: 0,
              activeManagementOps: 0,
              activeFileLeases: 0,
              activeTasks: 1,
              activeTaskLeases: 1,
              pendingPageCreations: 0,
              activeTaskDownloads: 0,
              confirmationWindowActive: false,
              extensionConnected: true,
              draining: false,
              restarting: false,
              pid: process.pid,
            },
          }),
        );
        return;
      }
      if (req.method === 'GET' && (req.url === '/v1/status' || req.url === '/v1/status?fresh=1')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: CURRENT_VERSION,
            connected: true,
            pid: process.pid,
            instanceId: 'inst-host-cmd',
            extension: {
              manifestVersion: CURRENT_VERSION,
              extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              buildId: 'build-stable',
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({
        port: fakeHost.port,
        pid: process.pid,
        instanceId: 'inst-host-cmd',
        version: CURRENT_VERSION,
      }),
    );
    writeFileSync(
      join(homeDir, 'installation.json'),
      JSON.stringify({ version: CURRENT_VERSION, extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }),
    );

    const stdout: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => stdout.push(args.join(' ')));
    const runCommands = await loadRunCommands();

    // 1. host status reports launcher unmigrated and live idle snapshot
    expect(await runCommands(['host', 'status', '--json'])).toBe(0);
    const statusBefore = JSON.parse(stdout.pop()!) as { data: Record<string, unknown> };
    expect(statusBefore.data).toMatchObject({
      updater: { launcherMigrated: false },
      runningHost: { reachable: true, supportsStagedUpdate: true },
      idle: { idle: false, reasons: ['active_tasks'] },
    });

    // 2. host upgrade-launcher migrates wrapper and snapshots existing host without changing extensionId
    expect(await runCommands(['host', 'upgrade-launcher', '--json'])).toBe(0);
    const upgraded = JSON.parse(stdout.pop()!) as { data: Record<string, unknown> };
    expect(upgraded.data).toMatchObject({
      upgraded: true,
      preservedLegacyHost: true,
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      diagnostics: { launcherMigrated: true },
    });

    // 3. host stage --from-dir stages candidate side-by-side without overwriting host/host.cjs
    expect(
      await runCommands([
        'host',
        'stage',
        '--from-dir',
        candidateDir,
        '--version',
        CURRENT_VERSION,
        '--json',
      ]),
    ).toBe(0);
    const staged = JSON.parse(stdout.pop()!) as {
      data: { staged: boolean; slot: { slotId: string }; diagnostics: Record<string, unknown> };
    };
    expect(staged.data.staged).toBe(true);
    expect(staged.data.diagnostics).toMatchObject({
      phase: 'staged',
      stagedSlotId: staged.data.slot.slotId,
    });

    // 4. host activate defers cleanly when active_tasks is busy (exit code 1, code host_busy)
    expect(await runCommands(['host', 'activate', '--wait-idle', '0', '--json'])).toBe(1);
    const deferred = JSON.parse(stdout.pop()!) as {
      ok: boolean;
      error: { code: string };
      data: { outcome: string; busyReasons: string[] };
    };
    expect(deferred).toMatchObject({
      ok: false,
      error: {
        code: 'host_busy',
      },
      data: { outcome: 'deferred_busy', busyReasons: ['active_tasks'] },
    });

    // 5. host rollback with no previous slot exits with code 2
    expect(await runCommands(['host', 'rollback', '--json'])).toBe(2);
    expect(JSON.parse(stdout.pop()!)).toMatchObject({
      ok: false,
      error: { code: 'no_previous_known_good_slot' },
    });

    // 5b. host rollback defers with host_busy while tasks are active, and --force bypasses the busy gate
    expect(
      await runCommands(['host', 'rollback', '--slot', staged.data.slot.slotId, '--json']),
    ).toBe(1);
    expect(JSON.parse(stdout.pop()!)).toMatchObject({
      ok: false,
      error: { code: 'host_busy' },
      data: { outcome: 'deferred_busy', busyReasons: ['active_tasks'] },
    });
    expect(
      await runCommands([
        'host',
        'rollback',
        '--slot',
        staged.data.slot.slotId,
        '--force',
        '--timeout',
        '150',
        '--json',
      ]),
    ).toBe(1);
    expect(JSON.parse(stdout.pop()!)).toMatchObject({
      ok: false,
      error: { code: 'rollback_unverified' },
      data: { outcome: 'rollback_unverified' },
    });

    // 6. host stage --check returns disabled when BROWSERPAW_NO_UPDATE_CHECK=1
    expect(await runCommands(['host', 'stage', '--check', '--json'])).toBe(0);
    expect(JSON.parse(stdout.pop()!)).toMatchObject({
      ok: true,
      data: { checked: false, disabled: true, reason: 'updates_disabled' },
    });

    // 7. host stage rejects a remote manifest that omits verified tarball/integrity with exit code 1
    const untrustedRegistry = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          name: 'browserpaw',
          version: '5.9.9',
          repository: { url: 'git+https://github.com/GoldenLoaf24h/browserpaw.git' },
          dist: { tarball: 'https://evil.example/browserpaw-5.9.9.tgz' },
        }),
      );
    });
    servers.push(untrustedRegistry.server);
    const prevNoCheck = process.env.BROWSERPAW_NO_UPDATE_CHECK;
    const prevNoAuto = process.env.BROWSERPAW_NO_AUTO_UPDATE;
    const prevRegistry = process.env.BROWSERPAW_UPDATE_REGISTRY_URL;
    process.env.BROWSERPAW_NO_UPDATE_CHECK = '0';
    process.env.BROWSERPAW_NO_AUTO_UPDATE = '0';
    process.env.BROWSERPAW_UPDATE_REGISTRY_URL = `http://127.0.0.1:${untrustedRegistry.port}/browserpaw/latest`;
    try {
      expect(await runCommands(['host', 'stage', '--json'])).toBe(1);
      expect(JSON.parse(stdout.pop()!)).toMatchObject({
        ok: false,
        error: { code: 'manifest_missing_verified_tarball' },
      });
    } finally {
      if (prevNoCheck === undefined) delete process.env.BROWSERPAW_NO_UPDATE_CHECK;
      else process.env.BROWSERPAW_NO_UPDATE_CHECK = prevNoCheck;
      if (prevNoAuto === undefined) delete process.env.BROWSERPAW_NO_AUTO_UPDATE;
      else process.env.BROWSERPAW_NO_AUTO_UPDATE = prevNoAuto;
      if (prevRegistry === undefined) delete process.env.BROWSERPAW_UPDATE_REGISTRY_URL;
      else process.env.BROWSERPAW_UPDATE_REGISTRY_URL = prevRegistry;
    }

    expect(seenRoutes).not.toContain('POST /v1/restart');
  });

  it('FX-15: enforces read-once-per-task vs download-every-retry media prompts, clears on install, and returns route recovery hints', async () => {
    const installedTools = new Set<string>();
    const host = await startHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (req.url === '/ping') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            version: CURRENT_VERSION,
            connected: true,
          }),
        );
        return;
      }
      if (req.url === '/v1/management') {
        const action = body.action;
        const params = (body.params ?? {}) as Record<string, unknown>;
        if (action === 'marketplace_media_status') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              data: {
                tools: (['yt-dlp', 'ffmpeg', 'gallery-dl'] as const).map((tool) => ({
                  tool,
                  installed: installedTools.has(tool),
                })),
              },
            }),
          );
          return;
        }
        if (action === 'marketplace_install_media') {
          const tool = String(params.tool ?? '');
          installedTools.add(tool);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              data: { installed: true, tool, status: { tool, installed: true } },
            }),
          );
          return;
        }
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
    servers.push(host.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: host.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    writeFileSync(join(homeDir, 'token'), 'a'.repeat(64));

    const runCommands = await loadRunCommands();
    const stdout: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => stdout.push(args.join(' ')));

    // 1. Read-only check warns once for (plugin, task-1), then stays silent on repeat in task-1
    expect(
      await runCommands([
        'plugin',
        'media',
        'check',
        'x-post-detail',
        '--intent',
        'read',
        '--task',
        'task-1',
        '--json',
      ]),
    ).toBe(0);
    expect(JSON.parse(stdout.pop()!).data).toMatchObject({
      pluginId: 'x-post-detail',
      intent: 'read',
      taskId: 'task-1',
      missing: ['yt-dlp', 'gallery-dl'],
      prompt: true,
    });

    expect(
      await runCommands([
        'plugin',
        'media',
        'check',
        'x-post-detail',
        '--intent',
        'read',
        '--task',
        'task-1',
        '--json',
      ]),
    ).toBe(0);
    expect(JSON.parse(stdout.pop()!).data).toMatchObject({
      pluginId: 'x-post-detail',
      intent: 'read',
      taskId: 'task-1',
      prompt: false,
    });

    // 2. A distinct task receives its own one-time read warning
    expect(
      await runCommands([
        'plugin',
        'media',
        'check',
        'x-post-detail',
        '--intent',
        'read',
        '--task',
        'task-2',
        '--json',
      ]),
    ).toBe(0);
    expect(JSON.parse(stdout.pop()!).data).toMatchObject({
      pluginId: 'x-post-detail',
      taskId: 'task-2',
      prompt: true,
    });

    // 3. Download intent prompts on every retry while dependencies remain missing
    for (const attempt of [1, 2]) {
      expect(
        await runCommands([
          'plugin',
          'media',
          'check',
          'x-post-detail',
          '--intent',
          'download',
          '--task',
          'task-1',
          '--json',
        ]),
      ).toBe(0);
      expect(JSON.parse(stdout.pop()!).data).toMatchObject({
        intent: 'download',
        prompt: true,
        missing: ['yt-dlp', 'gallery-dl'],
      });
      expect(attempt).toBeGreaterThan(0);
    }

    // 4. Successful media install clears stored read-warning state for that plugin
    expect(
      await runCommands([
        'plugin',
        'media',
        'install',
        'x-post-detail',
        '--tool',
        'yt-dlp',
        '--yes',
        '--json',
      ]),
    ).toBe(0);
    expect(JSON.parse(stdout.pop()!).ok).toBe(true);

    const promptState = JSON.parse(readFileSync(join(homeDir, 'media-prompts.json'), 'utf8')) as {
      readPrompts: Record<string, string>;
    };
    expect(promptState.readPrompts['x-post-detail::task-1']).toBeUndefined();
    expect(promptState.readPrompts['x-post-detail::task-2']).toBeUndefined();

    // Next read check for remaining missing tool warns again after install cleared state
    expect(
      await runCommands([
        'plugin',
        'media',
        'check',
        'x-post-detail',
        '--intent',
        'read',
        '--task',
        'task-1',
        '--json',
      ]),
    ).toBe(0);
    expect(JSON.parse(stdout.pop()!).data).toMatchObject({
      missing: ['gallery-dl'],
      prompt: true,
    });

    // 5. Unavailable route under pureCore returns executable recovery hint without fabricating a run
    writeFileSync(join(homeDir, 'preferences.json'), JSON.stringify({ pureCore: true }));
    expect(await runCommands(['route', 'https://x.com/alice/status/999', '--run', '--json'])).toBe(
      2,
    );
    const unavailableReceipt = JSON.parse(stdout.pop()!);
    expect(unavailableReceipt).toMatchObject({
      ok: false,
      requestDispatched: false,
      error: {
        code: 'route_unavailable',
        hint: 'Run: browserpaw plugin install x-post-detail --yes',
      },
      data: {
        preflight: {
          site: 'x.com',
          capabilityId: 'x-post-detail',
          installed: false,
          active: false,
          recoveryCommand: 'browserpaw plugin install x-post-detail --yes',
        },
      },
    });
  });

  it('routes profile list through profiles_list and rejects extra arguments', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const secretToken = 'b2'.repeat(32);
    writeFileSync(join(homeDir, 'token'), secretToken, { mode: 0o600 });
    jest.spyOn(console, 'log').mockImplementation((...args) => stdout.push(args.join(' ')));
    jest.spyOn(console, 'error').mockImplementation((...args) => stderr.push(args.join(' ')));
    const seenActions: unknown[] = [];
    const fakeHost = await startHttpServer((req, res) => {
      if (req.method === 'GET' && req.url === '/ping') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            service: 'browserpaw-native-host',
            version: CURRENT_VERSION,
            protocol: 1,
            instanceId: 'inst-profile-cli',
            pid: process.pid,
          }),
        );
        return;
      }
      if (req.headers['x-browserpaw-token'] !== secretToken) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/management') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          seenActions.push(body ? JSON.parse(body) : {});
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              data: {
                profiles: [{ directory: 'Default', displayName: 'Primary', exists: true }],
                selectedProfiles: {},
                profileStatuses: {},
              },
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({
        pid: process.pid,
        port: fakeHost.port,
        version: CURRENT_VERSION,
        protocol: 1,
        protocolRange: { min: 1, max: 1 },
        instanceId: 'inst-profile-cli',
        capabilities: ['cli.run.v1'],
      }),
    );
    const runCommands = await loadRunCommands();
    expect(await runCommands(['profile', 'list', 'extra', '--json'])).toBe(2);
    stderr.pop();
    expect(await runCommands(['profile', 'list', '--json'])).toBe(0);
    const receipt = JSON.parse(stdout.pop()!);
    expect(receipt).toMatchObject({
      ok: true,
      command: 'profile list',
      outcome: 'done',
      data: {
        profiles: [{ directory: 'Default', displayName: 'Primary', exists: true }],
        selectedProfiles: {},
        profileStatuses: {},
      },
    });
    expect(await runCommands(['profile', 'list'])).toBe(0);
    expect(stdout.pop()).toBe('Default\tPrimary\tpresent');
    expect(seenActions).toEqual([
      { action: 'profiles_list', params: {} },
      { action: 'profiles_list', params: {} },
    ]);
  });
});
