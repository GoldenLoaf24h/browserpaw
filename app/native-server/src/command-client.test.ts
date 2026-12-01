import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  CURRENT_VERSION,
  GITHUB_REPO_URL,
  isCompatibleExtensionVersion,
  parseCommand,
} from 'chrome-mcp-shared';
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
    });
  });

  afterEach(async () => {
    for (const server of servers) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    jest.dontMock('chrome-mcp-shared');
    jest.resetModules();
    jest.restoreAllMocks();
    rmSync(homeDir, { recursive: true, force: true });
  });

  it('evaluates isCompatibleExtensionVersion across matching, patch-skew, floor, and major-mismatch pairs', () => {
    expect(isCompatibleExtensionVersion('5.0.0', '5.0.0')).toBe(true);
    expect(isCompatibleExtensionVersion('5.0.1', '5.0.0')).toBe(true);
    expect(isCompatibleExtensionVersion('5.0.0', '5.0.1')).toBe(true);
    expect(isCompatibleExtensionVersion('4.9.0', '5.0.0')).toBe(false);
    expect(isCompatibleExtensionVersion('6.0.0', '5.0.1')).toBe(false);
    expect(isCompatibleExtensionVersion('5.0.0', '6.0.0')).toBe(false);
    expect(isCompatibleExtensionVersion('5.0.0', '5.1.0', '5.1.0')).toBe(false);
    expect(isCompatibleExtensionVersion(undefined, '5.0.0')).toBe(false);
    expect(isCompatibleExtensionVersion('invalid', '5.0.0')).toBe(false);
  });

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
      resultPath: expect.any(String),
    });
    expect(receipt.data.items).toBeUndefined();
  });
});
