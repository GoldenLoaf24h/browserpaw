import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  CURRENT_VERSION,
  GITHUB_REPO_URL,
  parseCommand,
  type CallToolResult,
} from 'chrome-mcp-shared';
import {
  checkForCliUpdate,
  checkRemoteReleaseForHost,
  downloadTarballBytes,
  ensureOnDemandCliUpdate,
  extractVerifiedPackageTgz,
  maybeDelegateToManagedCli,
  resolveActiveManagedCli,
  stageRemoteReleaseForHost,
} from './cli-update';
import { createBrowserServices } from './browser-services';
import * as browserDispatch from './browser-dispatch';
import type { SkillDefinition } from './browser-skills';
import { tryParseCallResult } from './browser-tasks';
import { dispatchCommand } from './command-dispatch';
import {
  readHostUpdaterState,
  writeHostUpdaterState,
  installHostLauncherFiles,
} from './host-updater';
import { findLearnedWorkflows, resolveBundledRecipesDirectory } from './learned-recipes';
import { createDomExtractionStep, DOM_EXTRACTION_OUTPUT_SCHEMA } from './skill-read-program';

function renameWithRetry(source: string, destination: string, attempts = 40): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= attempts || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

function createTarEntry(
  name: string,
  content: Buffer | string,
  typeflag: '0' | '2' | '5' = '0',
  linkname = '',
): Buffer {
  const data =
    typeflag === '0'
      ? Buffer.isBuffer(content)
        ? content
        : Buffer.from(content)
      : Buffer.alloc(0);
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write(typeflag === '5' ? '0000755\0' : '0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write(
    Math.floor(Date.now() / 1000)
      .toString(8)
      .padStart(11, '0') + '\0',
    136,
    12,
    'ascii',
  );
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, 'ascii');
  if (linkname) header.write(linkname, 157, 100, 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i];
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  if (data.length === 0) return header;
  const padLen = (512 - (data.length % 512)) % 512;
  return Buffer.concat([header, data, Buffer.alloc(padLen, 0)]);
}

function buildTgz(
  entries: Array<{
    name: string;
    content?: Buffer | string;
    type?: '0' | '2' | '5';
    linkname?: string;
  }>,
): {
  tgz: Buffer;
  integrity: string;
} {
  const chunks = entries.map((e) =>
    createTarEntry(e.name, e.content ?? '', e.type ?? '0', e.linkname),
  );
  chunks.push(Buffer.alloc(1024, 0));
  const tgz = gzipSync(Buffer.concat(chunks));
  const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
  return { tgz, integrity };
}

function buildFakeReleaseTgz(
  version: string,
  markerFile?: string,
  recipe?: SkillDefinition,
  extraPkgFields?: Record<string, unknown>,
) {
  const cliScript = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const payload = { version: ${JSON.stringify(version)}, args, delegated: process.env.BROWSERPAW_CLI_DELEGATED === '1' };
${markerFile ? `fs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify(payload));` : ''}
if (args[0] === '--version') console.log(${JSON.stringify(version)});
else console.log(JSON.stringify({ ok: true, ...payload }));
`;
  return buildTgz([
    {
      name: 'package/package.json',
      content: JSON.stringify({
        name: 'browserpaw',
        version,
        repository: { type: 'git', url: `git+${GITHUB_REPO_URL}.git` },
        bin: { browserpaw: './dist/v5/cli.cjs' },
        ...(extraPkgFields ?? {}),
      }),
    },
    { name: 'package/dist/v5/cli.cjs', content: cliScript },
    { name: 'package/dist/v5/host.cjs', content: `// host ${version}\n` },
    { name: 'package/dist/v5/cli-files.cjs', content: 'module.exports = {};\n' },
    { name: 'package/dist/v5/run_host.bat', content: '@echo off\r\n' },
    { name: 'package/dist/v5/run_host.sh', content: '#!/bin/sh\n' },
    {
      name: 'package/dist/v5/skill/browserpaw/SKILL.md',
      content: `---\nname: browserpaw\ndescription: BrowserPaw ${version}\n---\n# BrowserPaw ${version}\n`,
    },
    {
      name: 'package/dist/v5/recipes/' + (recipe?.id ?? 'demo-recipe') + '.json',
      content: JSON.stringify(recipe ?? { id: 'demo-recipe', version }),
    },
  ]);
}

async function startHttpServer(
  handler: RequestListener,
): Promise<{ server: Server; url: string; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port');
  return { server, url: `http://127.0.0.1:${address.port}`, port: address.port };
}

describe('On-demand CLI auto-update, delegation, and host version compatibility', () => {
  let homeDir: string;
  let servers: Server[];

  beforeEach(() => {
    servers = [];
    homeDir = mkdtempSync(join(tmpdir(), 'browserpaw-autoupdate-'));
    jest.replaceProperty(process, 'env', {
      ...process.env,
      BROWSERPAW_HOME: homeDir,
      BROWSERPAW_NO_UPDATE_CHECK: '0',
      BROWSERPAW_NO_AUTO_UPDATE: '0',
      BROWSERPAW_CLI_DELEGATED: '',
    });
  });

  afterEach(async () => {
    for (const server of servers) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    jest.restoreAllMocks();
    rmSync(homeDir, { recursive: true, force: true });
  });

  it('rejects tampered SHA-512 integrity, symlinks, and traversal entries during tarball extraction', () => {
    const valid = buildFakeReleaseTgz('5000.1.0');
    const outOk = join(homeDir, 'extract-ok');
    mkdirSync(outOk);
    extractVerifiedPackageTgz(valid.tgz, valid.integrity, outOk);
    expect(existsSync(join(outOk, 'package', 'dist', 'v5', 'cli.cjs'))).toBe(true);

    const outBadHash = join(homeDir, 'extract-bad-hash');
    mkdirSync(outBadHash);
    const badIntegrity = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
    expect(() => extractVerifiedPackageTgz(valid.tgz, badIntegrity, outBadHash)).toThrow(
      /SHA-512 integrity/i,
    );

    const symlinkTar = buildTgz([
      { name: 'package/dist/v5/evil', type: '2', linkname: '/etc/passwd' },
    ]);
    const outSymlink = join(homeDir, 'extract-symlink');
    mkdirSync(outSymlink);
    expect(() =>
      extractVerifiedPackageTgz(symlinkTar.tgz, symlinkTar.integrity, outSymlink),
    ).toThrow(/Unsupported tar entry type/i);

    const traversalTar = buildTgz([{ name: 'package/../../escape.txt', content: 'nope' }]);
    const outTraversal = join(homeDir, 'extract-traversal');
    mkdirSync(outTraversal);
    expect(() =>
      extractVerifiedPackageTgz(traversalTar.tgz, traversalTar.integrity, outTraversal),
    ).toThrow(/Unsafe tar path segment/i);
  });

  it('enforces tarball byte limits while streaming chunked responses without Content-Length', async () => {
    let chunksSent = 0;
    let streamAborted = false;
    const oversizedServer = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/gzip' });
      const chunk = Buffer.alloc(1024, 0x61);
      const timer = setInterval(() => {
        if (res.destroyed || chunksSent >= 256) {
          clearInterval(timer);
          if (!res.destroyed) res.end();
          return;
        }
        chunksSent += 1;
        res.write(chunk);
      }, 5);
      res.once('close', () => {
        streamAborted = true;
        clearInterval(timer);
      });
    });
    servers.push(oversizedServer.server);

    await expect(
      downloadTarballBytes(`${oversizedServer.url}/oversized.tgz`, 4096),
    ).rejects.toThrow(/exceeds maximum allowed download size/i);
    expect(chunksSent).toBeLessThan(64);
    expect(streamAborted || chunksSent < 64).toBe(true);
  });

  it('installs a verified release on-demand, stages host side-by-side without overwriting the running host, delegates commands offline, and never downgrades newer local builds', async () => {
    const invocationRecord = join(homeDir, 'delegated-run.json');
    const releaseV1 = buildFakeReleaseTgz('5000.1.0', invocationRecord);
    const releaseV2 = buildFakeReleaseTgz('5000.2.0', invocationRecord);
    const currentRelease = { version: '5000.1.0', ...releaseV1 };
    let metadataRequests = 0;

    const registry = await startHttpServer((req, res) => {
      if (req.url === '/browserpaw/latest') {
        metadataRequests += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'browserpaw',
            version: currentRelease.version,
            repository: { url: `git+${GITHUB_REPO_URL}.git` },
            dist: {
              tarball: `${registry.url}/browserpaw/-/browserpaw-${currentRelease.version}.tgz`,
              integrity: currentRelease.integrity,
            },
          }),
        );
        return;
      }
      if (req.url === `/browserpaw/-/browserpaw-${currentRelease.version}.tgz`) {
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(currentRelease.tgz);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(registry.server);
    process.env.BROWSERPAW_UPDATE_REGISTRY_URL = `${registry.url}/browserpaw/latest`;

    // Seed an existing installation (host + managed skill) to verify automatic host/skill refresh
    const skillDir = join(homeDir, 'managed-skills', 'browserpaw');
    mkdirSync(join(homeDir, 'host', 'recipes'), { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(homeDir, 'host', 'host.cjs'), '// old host 5.0.0\n');
    writeFileSync(join(homeDir, 'host', 'host-version.txt'), '5.0.0\n');
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: browserpaw\ndescription: Old\n---\n# Old\n',
    );
    writeFileSync(
      join(skillDir, '.browserpaw-skill.json'),
      JSON.stringify({ name: 'browserpaw', version: '5.0.0', scope: 'custom' }),
    );
    writeFileSync(
      join(homeDir, 'installation.json'),
      JSON.stringify({
        version: '5.0.0',
        browsers: ['chrome'],
        skillMode: 'managed',
        skillPath: skillDir,
        skillScope: 'custom',
        skillPaths: [skillDir],
        extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
    );

    // 1. On-demand update installs 5000.1.0 managed CLI and stages host candidate side-by-side
    const first = await ensureOnDemandCliUpdate({ currentVersion: '5.0.0' });
    expect(first).toMatchObject({ activeVersion: '5000.1.0', updated: true });
    expect(metadataRequests).toBe(1);
    expect(readFileSync(join(homeDir, 'host', 'host.cjs'), 'utf8')).toContain('old host 5.0.0');
    expect(readFileSync(join(homeDir, 'host', 'host-version.txt'), 'utf8').trim()).toBe('5.0.0');
    expect(existsSync(join(homeDir, 'host', 'recipes', 'demo-recipe.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(homeDir, 'installation.json'), 'utf8')).version).toBe(
      '5.0.0',
    );
    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf8')).toContain('# Old');
    const updaterState = readHostUpdaterState(homeDir);
    expect(updaterState.phase).toBe('staged');
    expect(updaterState.activeSlotId).toMatch(/^5\.0\.0-[a-f0-9]{16}$/);
    expect(updaterState.stagedSlotId).toMatch(/^5000\.1\.0-[a-f0-9]{16}$/);
    const stagedDir = join(homeDir, 'host', 'versions', updaterState.stagedSlotId!);
    expect(readFileSync(join(stagedDir, 'host.cjs'), 'utf8')).toContain('host 5000.1.0');
    expect(existsSync(join(stagedDir, 'recipes', 'demo-recipe.json'))).toBe(true);

    // 2. Within 24h throttle, second check performs 0 network requests
    const second = await ensureOnDemandCliUpdate({ currentVersion: '5.0.0' });
    expect(second).toMatchObject({ activeVersion: '5000.1.0', updated: false });
    expect(metadataRequests).toBe(1);

    // 3. Shut down registry (offline!) and verify original entry shim still delegates actual commands
    await new Promise<void>((resolve) => registry.server.close(() => resolve()));
    servers = servers.filter((s) => s !== registry.server);

    const exitCode = await maybeDelegateToManagedCli(['recipe', 'list', '--json']);
    expect(exitCode).toBe(0);
    expect(JSON.parse(readFileSync(invocationRecord, 'utf8'))).toEqual({
      version: '5000.1.0',
      args: ['recipe', 'list', '--json'],
      delegated: true,
    });
    // Local host lifecycle commands never delegate to a managed CLI so recovery remains local
    expect(await maybeDelegateToManagedCli(['host', 'status', '--json'])).toBeUndefined();

    // 4. Newer local/dev CLI never downgrades to an older managed install
    expect(resolveActiveManagedCli(homeDir, '5000.9.0')).toBeUndefined();

    // 5. After 24h expiry, a newer upstream 5000.2.0 fails cleanly when tampered and preserves 5000.1.0
    const badRegistry = await startHttpServer((req, res) => {
      if (req.url === '/browserpaw/latest') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'browserpaw',
            version: '5000.2.0',
            repository: { url: `git+${GITHUB_REPO_URL}.git` },
            dist: {
              tarball: `${badRegistry.url}/browserpaw/-/browserpaw-5000.2.0.tgz`,
              integrity: `sha512-${Buffer.alloc(64, 9).toString('base64')}`,
            },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end(releaseV2.tgz);
    });
    servers.push(badRegistry.server);
    process.env.BROWSERPAW_UPDATE_REGISTRY_URL = `${badRegistry.url}/browserpaw/latest`;
    const statePath = join(homeDir, 'cli-update.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    writeFileSync(statePath, JSON.stringify({ ...state, checkedAt: 0, autoUpdateCheckedAt: 0 }));

    const tampered = await ensureOnDemandCliUpdate({ currentVersion: '5.0.0' });
    expect(tampered).toMatchObject({ activeVersion: '5000.1.0', updated: false });
    expect(resolveActiveManagedCli(homeDir, '5.0.0')?.version).toBe('5000.1.0');
  });

  it('stages a bundled recipe side-by-side until the host slot is activated, then serves it without touching existing plugin or extension files', async () => {
    const oldVersion = '5.0.0';
    const recipe: SkillDefinition = {
      id: 'registry-example-reader',
      name: 'Registry example reader',
      description: 'Read the heading of an example search',
      source: { type: 'builtin', urls: ['https://example.com/search'] },
      domains: ['example.com'],
      keywords: ['registry example'],
      startUrl: 'https://example.com/search?q={{query}}',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', minLength: 1 } },
        required: ['query'],
      },
      outputSchema: DOM_EXTRACTION_OUTPUT_SCHEMA,
      steps: [
        createDomExtractionStep({ fields: [{ name: 'heading', selector: 'h1', value: 'text' }] }),
      ],
      verification: {
        tool: 'chrome_read_dom',
        args: { format: 'compact' },
        resultPath: '/treeString',
      },
      tests: ['alpha', 'beta'].map((query) => ({
        inputs: { query },
        expect: { type: 'object', properties: { success: { const: true } }, required: ['success'] },
        observe: { type: 'string', pattern: query },
      })),
    };
    const release = buildFakeReleaseTgz(CURRENT_VERSION, undefined, recipe);
    const registry = await startHttpServer((req, res) => {
      if (req.url === '/browserpaw/latest') {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            name: 'browserpaw',
            version: CURRENT_VERSION,
            repository: { url: 'git+' + GITHUB_REPO_URL + '.git' },
            dist: { tarball: registry.url + '/browserpaw.tgz', integrity: release.integrity },
          }),
        );
      } else if (req.url === '/browserpaw.tgz') {
        res.end(release.tgz);
      } else {
        res.writeHead(404).end();
      }
    });
    servers.push(registry.server);
    process.env.BROWSERPAW_UPDATE_REGISTRY_URL = registry.url + '/browserpaw/latest';

    const installation = join(homeDir, 'installation.json');
    writeFileSync(
      installation,
      JSON.stringify({
        version: oldVersion,
        browsers: ['chrome'],
        skillMode: 'disabled',
        skillPaths: [],
        extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
    );
    const plugin = join(homeDir, 'plugins', 'browserpaw');
    const pluginSkill = join(plugin, 'skills', 'browserpaw');
    mkdirSync(pluginSkill, { recursive: true });
    mkdirSync(join(homeDir, 'extension'));
    mkdirSync(join(homeDir, 'recipes'));
    const originalFiles = [
      [join(plugin, 'plugin.json'), JSON.stringify({ name: 'browserpaw', version: oldVersion })],
      [
        join(pluginSkill, 'SKILL.md'),
        'Find and run workflows with browserpaw recipe find and recipe run.\n',
      ],
      [
        join(homeDir, 'extension', 'manifest.json'),
        JSON.stringify({ manifest_version: 3, version: oldVersion }),
      ],
      [
        join(homeDir, 'recipes', 'user-reader.json'),
        JSON.stringify({ id: 'user-reader', steps: [['text']] }),
      ],
    ];
    for (const [file, body] of originalFiles) writeFileSync(file, body);
    const find = () => findLearnedWorkflows(homeDir, { query: recipe.id }).matches;
    expect(find()).toEqual([]);

    await expect(ensureOnDemandCliUpdate({ currentVersion: oldVersion })).resolves.toMatchObject({
      activeVersion: CURRENT_VERSION,
      updated: true,
    });
    // Staged candidate recipes must NOT take effect before activation
    expect(find()).toEqual([]);
    const stagedState = readHostUpdaterState(homeDir);
    expect(stagedState.phase).toBe('staged');
    expect(stagedState.stagedSlotId).toMatch(
      new RegExp(`^${CURRENT_VERSION.replace(/\./g, '\\.')}-`),
    );
    expect(JSON.parse(readFileSync(installation, 'utf8'))).toMatchObject({
      version: oldVersion,
      skillMode: 'disabled',
      skillPaths: [],
    });

    // Activate the staged slot pointer; bundled recipes now resolve from the active slot
    writeHostUpdaterState(homeDir, {
      ...stagedState,
      phase: 'committed',
      activeSlotId: stagedState.stagedSlotId,
      stagedSlotId: undefined,
    });
    expect(find()).toEqual([expect.objectContaining({ id: recipe.id, status: 'bundled' })]);

    // Keep the same extension transport and a pre-existing user tab throughout validation.
    const userTab = { tabId: 1, url: 'https://example.com/saved', documentId: 'user-doc' };
    const tabs: Array<typeof userTab & { isAgentManaged?: boolean }> = [userTab];
    const result = (data: object): CallToolResult => ({
      content: [{ type: 'text', text: JSON.stringify(data) }],
    });
    const call = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
      switch (name) {
        case 'get_windows_and_tabs':
          return result({
            browserInstanceId: 'existing-extension',
            windows: [{ windowId: 1, tabs }],
          });
        case 'chrome_navigate':
          tabs.push({
            tabId: 2,
            url: String(args.url),
            documentId: 'recipe-doc',
            isAgentManaged: true,
          });
          return result({ success: true, created: true, tabId: 2 });
        case 'chrome_read_dom':
        case 'chrome_javascript': {
          const page = tabs[1].url;
          const heading = new URL(page).searchParams.get('q');
          return name === 'chrome_read_dom'
            ? result({ treeString: heading })
            : result({ result: { success: true, fields: { heading }, sources: { page } } });
        }
        case 'chrome_close_tabs':
          tabs.splice(1, 1);
          return result({ success: true, closedTabIds: [2] });
        case 'chrome_get_markdown':
          if (args.tabId === userTab.tabId) return result({ text: 'Saved workflow still works' });
      }
      throw new Error('Unexpected extension call: ' + name);
    };
    const activeRecipesDir = resolveBundledRecipesDirectory(homeDir);
    expect(activeRecipesDir).toBe(
      join(homeDir, 'host', 'versions', stagedState.stagedSlotId!, 'recipes'),
    );
    const service = createBrowserServices(call, homeDir, activeRecipesDir);
    jest
      .spyOn(browserDispatch, 'handleBrowserCall')
      .mockImplementation((name, args, owner, signal) =>
        name === 'chrome_skill' ? service.execute(name, args, owner, signal) : call(name, args),
      );
    const run = (args: string[]) =>
      dispatchCommand(parseCommand(args), new AbortController().signal);
    const bundled = await run(['recipe', 'run', recipe.id, 'query=updated']);
    expect(bundled.isError).toBe(false);
    expect(tryParseCallResult(bundled)).toMatchObject({
      id: recipe.id,
      output: { success: true, fields: { heading: 'updated' } },
    });
    expect(service.skills.get(recipe.id)).toMatchObject({ status: 'active' });

    const saved = await run(['recipe', 'run', 'user-reader', '--tab', '1']);
    expect(saved.isError).toBe(false);
    expect(JSON.stringify(saved.structuredContent)).toContain('Saved workflow still works');
    expect(tabs).toEqual([userTab]);
    for (const [file, body] of originalFiles) expect(readFileSync(file, 'utf8')).toBe(body);
  });

  it('keeps --help/--version and discovery commands offline and still auto-installs on the next normal command even after a notify-only check wrote checkedAt', async () => {
    const invocationRecord = join(homeDir, 'ordered-delegated-run.json');
    const release = buildFakeReleaseTgz('5000.3.0', invocationRecord);
    let metadataRequests = 0;
    let tarballRequests = 0;

    const registry = await startHttpServer((req, res) => {
      if (req.url === '/browserpaw/latest') {
        metadataRequests += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'browserpaw',
            version: '5000.3.0',
            repository: { url: `git+${GITHUB_REPO_URL}.git` },
            dist: {
              tarball: `${registry.url}/browserpaw/-/browserpaw-5000.3.0.tgz`,
              integrity: release.integrity,
            },
          }),
        );
        return;
      }
      if (req.url === '/browserpaw/-/browserpaw-5000.3.0.tgz') {
        tarballRequests += 1;
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(release.tgz);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(registry.server);
    process.env.BROWSERPAW_UPDATE_REGISTRY_URL = `${registry.url}/browserpaw/latest`;

    const stdoutSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.resetModules();
    const { runCommands } = await import('./command-client');

    // 1. --help and --version make zero network requests and do not write cli-update.json
    expect(await runCommands(['--help'])).toBe(0);
    expect(await runCommands(['--version'])).toBe(0);
    expect(metadataRequests).toBe(0);
    expect(tarballRequests).toBe(0);
    expect(existsSync(join(homeDir, 'cli-update.json'))).toBe(false);

    // 2. BROWSERPAW_NO_AUTO_UPDATE=1 skips both registry metadata and installation for discovery commands
    process.env.BROWSERPAW_NO_AUTO_UPDATE = '1';
    expect(await runCommands(['recipe', 'list', '--json'])).toBe(0);
    expect(metadataRequests).toBe(0);
    expect(tarballRequests).toBe(0);
    expect(resolveActiveManagedCli(homeDir, CURRENT_VERSION)).toBeUndefined();
    expect(existsSync(join(homeDir, 'cli-update.json'))).toBe(false);

    // 3. An explicit notify-only check still records checkedAt without installing
    expect(await checkForCliUpdate()).toBe('5000.3.0');
    expect(metadataRequests).toBe(1);
    expect(tarballRequests).toBe(0);
    expect(resolveActiveManagedCli(homeDir, CURRENT_VERSION)).toBeUndefined();
    const afterNotify = JSON.parse(readFileSync(join(homeDir, 'cli-update.json'), 'utf8'));
    expect(typeof afterNotify.checkedAt).toBe('number');
    expect(afterNotify.autoUpdateCheckedAt).toBeUndefined();
    expect(afterNotify.latest).toBe('5000.3.0');

    // 4. Subsequent normal command still installs and delegates instead of being throttled by checkedAt
    process.env.BROWSERPAW_NO_AUTO_UPDATE = '0';
    expect(await runCommands(['status', '--json'])).toBe(0);
    expect(tarballRequests).toBe(1);
    expect(resolveActiveManagedCli(homeDir, CURRENT_VERSION)?.version).toBe('5000.3.0');
    expect(JSON.parse(readFileSync(invocationRecord, 'utf8'))).toEqual({
      version: '5000.3.0',
      args: ['status', '--json'],
      delegated: true,
    });

    // 5. After installation, --version delegates cleanly to the managed CLI without extra downloads
    stdoutSpy.mockClear();
    expect(await runCommands(['--version'])).toBe(0);
    expect(tarballRequests).toBe(1);
    expect(JSON.parse(readFileSync(invocationRecord, 'utf8'))).toEqual({
      version: '5000.3.0',
      args: ['--version'],
      delegated: true,
    });
  });

  it('keeps an older local host running without /v1/restart during status and keeps an un-restarted old host safe from incompatible recipe reloads', async () => {
    // 1. Live older host restart flow via runCommands(['status', '--json'])
    const token = 'a'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    let hostVersion = '4.9.0';
    let restartCalls = 0;

    const fakeHost = await startHttpServer((req, res) => {
      if (req.headers['x-browserpaw-token'] !== token) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/restart') {
        restartCalls += 1;
        hostVersion = CURRENT_VERSION;
        writeFileSync(
          join(homeDir, 'host.json'),
          JSON.stringify({
            port: fakeHost.port,
            pid: process.pid,
            version: hostVersion,
            protocol: 1,
          }),
        );
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ reloadRequested: true }));
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            protocol: 1,
            version: hostVersion,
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
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({ port: fakeHost.port, pid: process.pid, version: hostVersion, protocol: 1 }),
    );
    process.env.BROWSERPAW_NO_UPDATE_CHECK = '1';
    const stdoutSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    jest.resetModules();
    const { runCommands } = await import('./command-client');

    // 1a. When new host files have NOT been staged (and cannot sync), do NOT disrupt the running older host
    const noStageExit = await runCommands(['status', '--json']);
    expect(noStageExit).toBe(3);
    expect(restartCalls).toBe(0);
    expect(hostVersion).toBe('4.9.0');

    // 1b. Even when newer host metadata exists on disk, ordinary status never calls /v1/restart
    mkdirSync(join(homeDir, 'host'), { recursive: true });
    writeFileSync(join(homeDir, 'host', 'host-version.txt'), `${CURRENT_VERSION}\n`);
    const statusExit = await runCommands(['status', '--json']);
    expect(statusExit).toBe(3);
    expect(restartCalls).toBe(0);
    expect(hostVersion).toBe('4.9.0');
    expect(stdoutSpy).toHaveBeenCalledWith(expect.stringContaining('"version":"4.9.0"'));

    // 2. Running host reloads recipes when host-version.txt matches, and skips incompatible newer-version recipes when mismatched
    const hostDir = join(homeDir, 'simulated-host');
    const recipesDir = join(hostDir, 'recipes');
    mkdirSync(recipesDir, { recursive: true });
    writeFileSync(join(hostDir, 'host-version.txt'), `${CURRENT_VERSION}\n`);
    const sampleSkill = {
      id: 'sample-dom-skill',
      name: 'Sample DOM skill',
      description: 'Read heading',
      source: { type: 'builtin', urls: ['https://example.com/'] },
      domains: ['example.com'],
      keywords: ['sample'],
      startUrl: 'https://example.com/?q={{query}}',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', minLength: 1 } },
        required: ['query'],
        additionalProperties: false,
      },
      outputSchema: DOM_EXTRACTION_OUTPUT_SCHEMA,
      steps: [
        createDomExtractionStep({
          fields: [{ name: 'title', selector: 'h1', value: 'text' }],
        }),
      ],
      verification: {
        tool: 'chrome_read_dom',
        args: { format: 'compact', selector: 'main' },
        resultPath: '/treeString',
      },
      tests: [
        {
          inputs: { query: 'one' },
          expect: {
            type: 'object',
            properties: { success: { const: true } },
            required: ['success'],
          },
          observe: { type: 'string', pattern: 'one' },
        },
        {
          inputs: { query: 'two' },
          expect: {
            type: 'object',
            properties: { success: { const: true } },
            required: ['success'],
          },
          observe: { type: 'string', pattern: 'two' },
        },
      ],
    };
    writeFileSync(join(recipesDir, 'sample-dom-skill.json'), JSON.stringify(sampleSkill));

    const mockBrowserCall = jest.fn(async (): Promise<CallToolResult> => ({
      content: [{ type: 'text', text: '{}' }],
      isError: false,
    }));
    const service = createBrowserServices(mockBrowserCall, homeDir, recipesDir);
    const loaded = await service.execute('chrome_skill', { action: 'get', id: 'sample-dom-skill' });
    expect(loaded.isError).toBe(false);

    // Simulate a newer CLI writing a newer host-version.txt and a recipe whose JS hash is NOT in this older host's allowlist
    writeFileSync(join(hostDir, 'host-version.txt'), '5000.1.0\n');
    writeFileSync(
      join(recipesDir, 'future-js-skill.json'),
      JSON.stringify({
        ...sampleSkill,
        id: 'future-js-skill',
        steps: [
          {
            tool: 'chrome_javascript',
            args: { code: 'return { success: true, sources: { page: location.href } };' },
            resultPath: '/result',
          },
        ],
      }),
    );

    // The older still-running host does NOT crash on incompatible newer recipes and keeps serving existing skills cleanly
    const stillHealthy = await service.execute('chrome_skill', {
      action: 'get',
      id: 'sample-dom-skill',
    });
    expect(stillHealthy.isError).toBe(false);
    expect(stillHealthy.content[0].type === 'text' && stillHealthy.content[0].text).toContain(
      'sample-dom-skill',
    );
  });

  it('sets a short autoUpdateRetryAfter backoff on metadata or tarball failure, preserves prior autoUpdateCheckedAt, and retries once expired', async () => {
    const invocationRecord = join(homeDir, 'retry-delegated-run.json');
    const release = buildFakeReleaseTgz('5000.4.0', invocationRecord);
    let metadataMode: 'fail' | 'ok' = 'fail';
    let tarballMode: 'fail' | 'ok' = 'fail';
    let metadataRequests = 0;
    let tarballRequests = 0;

    const registry = await startHttpServer((req, res) => {
      if (req.url === '/browserpaw/latest') {
        metadataRequests += 1;
        if (metadataMode === 'fail') {
          res.writeHead(503);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'browserpaw',
            version: '5000.4.0',
            repository: { url: `git+${GITHUB_REPO_URL}.git` },
            dist: {
              tarball: `${registry.url}/browserpaw/-/browserpaw-5000.4.0.tgz`,
              integrity: release.integrity,
            },
          }),
        );
        return;
      }
      if (req.url === '/browserpaw/-/browserpaw-5000.4.0.tgz') {
        tarballRequests += 1;
        if (tarballMode === 'fail') {
          res.writeHead(500);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(release.tgz);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(registry.server);
    process.env.BROWSERPAW_UPDATE_REGISTRY_URL = `${registry.url}/browserpaw/latest`;

    const statePath = join(homeDir, 'cli-update.json');
    const retryMs = 10 * 60 * 1000;

    // 1. Metadata fetch failure sets ~10 min autoUpdateRetryAfter without setting autoUpdateCheckedAt
    const beforeMetaFail = Date.now();
    const metaFailResult = await ensureOnDemandCliUpdate({ currentVersion: '5.0.0' });
    const afterMetaFail = Date.now();
    expect(metaFailResult).toMatchObject({ updated: false });
    expect(metadataRequests).toBe(1);
    const afterMetaState = JSON.parse(readFileSync(statePath, 'utf8'));
    expect(afterMetaState.autoUpdateCheckedAt).toBeUndefined();
    expect(afterMetaState.autoUpdateRetryAfter).toBeGreaterThanOrEqual(beforeMetaFail + retryMs);
    expect(afterMetaState.autoUpdateRetryAfter).toBeLessThanOrEqual(afterMetaFail + retryMs);

    // Within retry backoff window, no new network call is made
    await ensureOnDemandCliUpdate({ currentVersion: '5.0.0' });
    expect(metadataRequests).toBe(1);

    // 2. Tarball install failure preserves prior autoUpdateCheckedAt and sets autoUpdateRetryAfter
    const priorAutoCheckedAt = Date.now() - 48 * 60 * 60 * 1000;
    metadataMode = 'ok';
    writeFileSync(
      statePath,
      JSON.stringify({
        checkedAt: priorAutoCheckedAt,
        autoUpdateCheckedAt: priorAutoCheckedAt,
        notified: [],
      }),
    );
    const beforeTarballFail = Date.now();
    const tarballFailResult = await ensureOnDemandCliUpdate({ currentVersion: '5.0.0' });
    const afterTarballFail = Date.now();
    expect(tarballFailResult).toMatchObject({ updated: false, latest: '5000.4.0' });
    expect(metadataRequests).toBe(2);
    expect(tarballRequests).toBe(1);
    const afterTarballState = JSON.parse(readFileSync(statePath, 'utf8'));
    expect(afterTarballState.autoUpdateCheckedAt).toBe(priorAutoCheckedAt);
    expect(afterTarballState.autoUpdateRetryAfter).toBeGreaterThanOrEqual(
      beforeTarballFail + retryMs,
    );
    expect(afterTarballState.autoUpdateRetryAfter).toBeLessThanOrEqual(afterTarballFail + retryMs);

    // Still throttled before autoUpdateRetryAfter passes
    await ensureOnDemandCliUpdate({ currentVersion: '5.0.0' });
    expect(metadataRequests).toBe(2);

    // 3. Once autoUpdateRetryAfter expires, retry runs and clears autoUpdateRetryAfter on success
    tarballMode = 'ok';
    writeFileSync(
      statePath,
      JSON.stringify({
        ...afterTarballState,
        checkedAt: Date.now(),
        autoUpdateRetryAfter: Date.now() - 1000,
      }),
    );
    const beforeRetrySuccess = Date.now();
    const retrySuccess = await ensureOnDemandCliUpdate({ currentVersion: '5.0.0' });
    expect(retrySuccess).toMatchObject({ activeVersion: '5000.4.0', updated: true });
    expect(metadataRequests).toBe(3);
    expect(tarballRequests).toBe(2);
    const finalState = JSON.parse(readFileSync(statePath, 'utf8'));
    expect(finalState.autoUpdateRetryAfter).toBeUndefined();
    expect(finalState.autoUpdateCheckedAt).toBeGreaterThanOrEqual(beforeRetrySuccess);
  });

  it('preserves autoUpdateRetryAfter when checkForCliUpdate writes cli-update.json', async () => {
    let remoteVersion = '5000.5.0';
    const registry = await startHttpServer((req, res) => {
      if (req.url === '/browserpaw/latest') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'browserpaw',
            version: remoteVersion,
            repository: { url: `git+${GITHUB_REPO_URL}.git` },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(registry.server);
    process.env.BROWSERPAW_UPDATE_REGISTRY_URL = `${registry.url}/browserpaw/latest`;

    const statePath = join(homeDir, 'cli-update.json');
    const retryAfter = Date.now() + 5 * 60 * 1000;
    writeFileSync(
      statePath,
      JSON.stringify({
        checkedAt: 0,
        autoUpdateCheckedAt: 11111,
        autoUpdateRetryAfter: retryAfter,
        notified: [],
      }),
    );

    expect(await checkForCliUpdate()).toBe('5000.5.0');
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({
      autoUpdateCheckedAt: 11111,
      autoUpdateRetryAfter: retryAfter,
      latest: '5000.5.0',
    });

    // Also preserve autoUpdateRetryAfter when autoUpdateCheckedAt was not set
    remoteVersion = '5000.6.0';
    writeFileSync(
      statePath,
      JSON.stringify({
        checkedAt: 0,
        autoUpdateRetryAfter: retryAfter,
        notified: ['5000.5.0'],
      }),
    );

    expect(await checkForCliUpdate()).toBe('5000.6.0');
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({
      notifyOnly: true,
      autoUpdateRetryAfter: retryAfter,
      latest: '5000.6.0',
    });
  });

  it('delegates to a verified local managed CLI when auto-update is disabled, unless delegation is opted out', async () => {
    const invocationRecord = join(homeDir, 'offline-delegated-run.json');
    const release = buildFakeReleaseTgz('5000.7.0', invocationRecord);
    const staging = join(homeDir, 'offline-staging');
    mkdirSync(staging);
    extractVerifiedPackageTgz(release.tgz, release.integrity, staging);
    const versionsRoot = join(homeDir, 'cli-versions');
    mkdirSync(versionsRoot);
    renameWithRetry(join(staging, 'package'), join(versionsRoot, '5000.7.0'));
    writeFileSync(join(homeDir, 'cli-update.json'), JSON.stringify({ activeVersion: '5000.7.0' }));
    process.env.BROWSERPAW_NO_AUTO_UPDATE = '1';
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    expect(resolveActiveManagedCli(homeDir, CURRENT_VERSION)?.version).toBe('5000.7.0');
    expect(await maybeDelegateToManagedCli(['recipe', 'list'])).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(invocationRecord, 'utf8'))).toEqual({
      version: '5000.7.0',
      args: ['recipe', 'list'],
      delegated: true,
    });

    rmSync(invocationRecord, { force: true });
    process.env.BROWSERPAW_NO_MANAGED_DELEGATE = '1';
    expect(await maybeDelegateToManagedCli(['recipe', 'list'])).toBeUndefined();
    expect(existsSync(invocationRecord)).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects packages whose os or cpu constraints do not match this machine', async () => {
    const wrongOs = buildFakeReleaseTgz('5000.8.0', undefined, undefined, {
      os: [process.platform === 'win32' ? 'darwin' : 'win32'],
    });
    const wrongCpu = buildFakeReleaseTgz('5000.9.0', undefined, undefined, {
      cpu: [process.arch === 'x64' ? 'arm64' : 'x64'],
    });
    let current = { version: '5000.8.0', ...wrongOs };
    const registry = await startHttpServer((req, res) => {
      if (req.url === '/browserpaw/latest') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'browserpaw',
            version: current.version,
            repository: { url: `git+${GITHUB_REPO_URL}.git` },
            dist: {
              tarball: `${registry.url}/browserpaw-${current.version}.tgz`,
              integrity: current.integrity,
            },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end(current.tgz);
    });
    servers.push(registry.server);
    process.env.BROWSERPAW_UPDATE_REGISTRY_URL = `${registry.url}/browserpaw/latest`;

    const osResult = await ensureOnDemandCliUpdate({ currentVersion: '5.0.0' });
    expect(osResult.updated).toBe(false);
    expect(resolveActiveManagedCli(homeDir, '5.0.0')).toBeUndefined();

    rmSync(join(homeDir, 'cli-update.json'), { force: true });
    current = { version: '5000.9.0', ...wrongCpu };
    const cpuResult = await ensureOnDemandCliUpdate({ currentVersion: '5.0.0' });
    expect(cpuResult.updated).toBe(false);
    expect(resolveActiveManagedCli(homeDir, '5.0.0')).toBeUndefined();
  });

  it('protects active, previous, and running managed versions during pruning and skips network checks on common commands', async () => {
    const r1 = buildFakeReleaseTgz('5000.1.0');
    const r2 = buildFakeReleaseTgz('5000.2.0');
    const r3 = buildFakeReleaseTgz('5000.3.0');
    const releases = new Map([
      ['5000.1.0', r1],
      ['5000.2.0', r2],
      ['5000.3.0', r3],
    ]);
    let latestVersion = '5000.1.0';
    let metadataCalls = 0;
    const registry = await startHttpServer((req, res) => {
      if (req.url === '/browserpaw/latest') {
        metadataCalls += 1;
        const rel = releases.get(latestVersion)!;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'browserpaw',
            version: latestVersion,
            repository: { url: `git+${GITHUB_REPO_URL}.git` },
            dist: {
              tarball: `${registry.url}/pkg-${latestVersion}.tgz`,
              integrity: rel.integrity,
            },
          }),
        );
        return;
      }
      const version = req.url?.replace('/pkg-', '').replace('.tgz', '') ?? '';
      const rel = releases.get(version);
      if (!rel) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end(rel.tgz);
    });
    servers.push(registry.server);
    process.env.BROWSERPAW_UPDATE_REGISTRY_URL = `${registry.url}/browserpaw/latest`;

    // Common browser commands do not hit the registry synchronously
    await maybeDelegateToManagedCli(['tabs', '--json']);
    await maybeDelegateToManagedCli(['observe', '--json']);
    expect(metadataCalls).toBe(0);

    // Stage 5000.1.0 and mark it as active, then stage 5000.2.0 as previous, then 5000.3.0 as staged
    const stage1 = await stageRemoteReleaseForHost(homeDir, { currentVersion: '5.0.0' });
    expect(stage1.staged).toBe(true);
    const stateAfter1 = readHostUpdaterState(homeDir);
    const slot1 = stateAfter1.stagedSlotId!;
    writeHostUpdaterState(homeDir, {
      ...stateAfter1,
      activeSlotId: slot1,
      stagedSlotId: undefined,
    });

    latestVersion = '5000.2.0';
    const stage2 = await stageRemoteReleaseForHost(homeDir, { currentVersion: '5000.1.0' });
    expect(stage2.staged).toBe(true);
    const stateAfter2 = readHostUpdaterState(homeDir);
    const slot2 = stateAfter2.stagedSlotId!;
    writeHostUpdaterState(homeDir, {
      ...stateAfter2,
      previousSlotId: slot1,
      activeSlotId: slot2,
      stagedSlotId: undefined,
    });

    latestVersion = '5000.3.0';
    const stage3 = await stageRemoteReleaseForHost(homeDir, { currentVersion: '5000.2.0' });
    expect(stage3.staged).toBe(true);

    // All three protected versions (previous 5000.1.0, active 5000.2.0, staged 5000.3.0) remain intact
    expect(existsSync(join(homeDir, 'cli-versions', '5000.1.0'))).toBe(true);
    expect(existsSync(join(homeDir, 'cli-versions', '5000.2.0'))).toBe(true);
    expect(existsSync(join(homeDir, 'cli-versions', '5000.3.0'))).toBe(true);

    // Offline / disabled remote check semantics
    process.env.BROWSERPAW_NO_UPDATE_CHECK = '1';
    expect(await checkRemoteReleaseForHost(homeDir, '5.0.0')).toMatchObject({
      checked: false,
      disabled: true,
      reason: 'updates_disabled',
    });
    delete process.env.BROWSERPAW_NO_UPDATE_CHECK;
    await new Promise<void>((resolve) => registry.server.close(() => resolve()));
    servers = servers.filter((s) => s !== registry.server);
    expect(await checkRemoteReleaseForHost(homeDir, '5.0.0')).toMatchObject({
      checked: false,
      offline: true,
      reason: 'registry_unavailable',
    });
  });

  it('only triggers host activation during on-demand update when explicit pilot auto-activate is enabled', async () => {
    const rel = buildFakeReleaseTgz('5000.4.0');
    const registry = await startHttpServer((req, res) => {
      if (req.url === '/browserpaw/latest') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'browserpaw',
            version: '5000.4.0',
            repository: { url: `git+${GITHUB_REPO_URL}.git` },
            dist: { tarball: `${registry.url}/pkg.tgz`, integrity: rel.integrity },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end(rel.tgz);
    });
    servers.push(registry.server);
    process.env.BROWSERPAW_UPDATE_REGISTRY_URL = `${registry.url}/browserpaw/latest`;

    const token = 'd'.repeat(64);
    writeFileSync(join(homeDir, 'token'), token, { mode: 0o600 });
    installHostLauncherFiles(homeDir);
    let idleChecks = 0;
    const fakeHost = await startHttpServer((req, res) => {
      if (req.url === '/ping') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            service: 'browserpaw-native-host',
            version: CURRENT_VERSION,
            protocol: 1,
            protocolRange: { min: 1, max: 1 },
            capabilities: ['cli.run.v1', 'cli.host_staged_update.v1'],
            instanceId: 'pilot-inst-1',
            pid: process.pid,
          }),
        );
        return;
      }
      if (req.url === '/v1/status?fresh=1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            connected: true,
            version: CURRENT_VERSION,
            extension: { manifestVersion: CURRENT_VERSION },
          }),
        );
        return;
      }
      if (req.url === '/v1/updater/idle') {
        idleChecks += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ idle: false, reasons: ['active_tasks'], details: {} }));
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(fakeHost.server);
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({
        port: fakeHost.port,
        pid: process.pid,
        instanceId: 'pilot-inst-1',
        version: CURRENT_VERSION,
      }),
    );

    // Default (pilot disabled): stages only, zero activation idle checks
    delete process.env.BROWSERPAW_HOST_AUTO_ACTIVATE_PILOT;
    await ensureOnDemandCliUpdate({ currentVersion: '5.0.0' });
    expect(idleChecks).toBe(0);

    // Explicit pilot enabled: attempts activation (and defers because host reports busy)
    rmSync(join(homeDir, 'cli-update.json'), { force: true });
    rmSync(join(homeDir, 'cli-versions'), { recursive: true, force: true });
    process.env.BROWSERPAW_HOST_AUTO_ACTIVATE_PILOT = '1';
    try {
      await ensureOnDemandCliUpdate({ currentVersion: '5.0.0' });
      expect(idleChecks).toBeGreaterThan(0);
      expect(readHostUpdaterState(homeDir).lastAttempt?.reason).toContain('deferred_busy');
    } finally {
      delete process.env.BROWSERPAW_HOST_AUTO_ACTIVATE_PILOT;
    }
  });
});
