import { createHash } from 'node:crypto';
import * as dns from 'dns';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { parseCommand } from 'chrome-mcp-shared';
import type { SkillDefinition } from './browser-skills';
import { appendEventLog, computeInsights, readRecentEvents } from './event-log';
import {
  getActiveManagementOperationCount,
  handleManagementOperation,
  parseInstallerProgress,
} from './management-service';
import { NativeMessagingHost } from './native-messaging-host';
import { BrowserType, getBrowserConfig } from './scripts/browser-config';
import { manageInstallation } from './cli-setup';
import {
  ensureInitialPreferences,
  preferencesPath,
  readNativePreferences,
  writeNativePreferences,
} from './preferences';
import { DOM_EXTRACTION_OUTPUT_SCHEMA, createDomExtractionStep } from './skill-read-program';
import {
  loadLearnedWorkflows,
  resolvePluginRoute,
  saveRecipeCandidate,
  syncLearnedRouting,
} from './learned-recipes';
import { InMemoryCredentialVault, searchCoreConfigPath } from './search-core';

jest.mock('./scripts/browser-config', () => {
  const actual = jest.requireActual<typeof import('./scripts/browser-config')>(
    './scripts/browser-config',
  );
  return {
    ...actual,
    getBrowserConfig: jest.fn(),
    detectInstalledBrowsers: jest.fn(),
  };
});

jest.mock('dns', () => {
  const actual = jest.requireActual<typeof import('dns')>('dns');
  return { ...actual, lookup: jest.fn(actual.lookup) };
});

const mockedGetBrowserConfig = jest.mocked(getBrowserConfig);
const mockedDetectInstalledBrowsers = jest.mocked(
  jest.requireMock<typeof import('./scripts/browser-config')>('./scripts/browser-config')
    .detectInstalledBrowsers,
);

const requestedHost = (async () => Response.json({ connected: false })) as Parameters<
  typeof manageInstallation
>[1];

function definitionFor(id: string, name = id): SkillDefinition {
  return {
    id,
    name,
    description: 'Read a source-linked heading',
    source: { type: 'builtin', urls: ['https://example.com/'] },
    domains: ['example.com'],
    keywords: ['demo'],
    startUrl: 'https://example.com/?q={{query}}',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', minLength: 1 } },
      required: ['query'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        success: { const: true },
        fields: {
          type: 'object',
          properties: { title: { type: 'string', minLength: 1 } },
          required: ['title'],
          additionalProperties: false,
        },
        sources: {
          type: 'object',
          properties: { page: { const: 'https://example.com/' } },
          required: ['page'],
          additionalProperties: false,
        },
      },
      required: ['success', 'fields', 'sources'],
      additionalProperties: false,
    },
    steps: [
      createDomExtractionStep({ fields: [{ name: 'title', selector: 'h1', value: 'text' }] }),
    ],
    verification: { tool: 'chrome_read_dom', args: { format: 'compact' } },
    tests: [
      {
        inputs: { query: 'alpha' },
        expect: { properties: { fields: { properties: { title: { const: 'alpha' } } } } },
        observe: { type: 'object', required: ['text'], properties: { text: { pattern: 'alpha' } } },
      },
      {
        inputs: { query: 'beta' },
        expect: { properties: { fields: { properties: { title: { const: 'beta' } } } } },
        observe: { type: 'object', required: ['text'], properties: { text: { pattern: 'beta' } } },
      },
    ],
  };
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function writeCatalog(directory: string, entries: Array<{ id: string; sha256: string }>): string {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'catalog.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      appVersion: '5.1.0',
      plugins: entries.map((entry) => ({
        id: entry.id,
        name: entry.id,
        nameZh: entry.id,
        description: 'Demo plugin',
        descriptionZh: '演示插件',
        category: 'code',
        iconKey: 'cat-code',
        domains: ['example.com'],
        version: '5.1.0',
        sha256: entry.sha256,
        recipePath: `skills/browserpaw/assets/recipes/${entry.id}.json`,
      })),
    }),
  );
  return file;
}

function writeBundledSkill(directory: string, definition: SkillDefinition): void {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${definition.id}.json`), JSON.stringify(definition));
}

function skillRecord(homeDir: string, id: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(homeDir, 'skills', `${id}.json`), 'utf8')) as Record<
    string,
    unknown
  >;
}

function mockMirror(body: string | Buffer | ((url: string) => string), statusCode = 200) {
  return jest.spyOn(https, 'request').mockImplementation(((
    url: string,
    options: unknown,
    callback: (response: unknown) => void,
  ) => {
    void url;
    void options;
    const request = new EventEmitter() as EventEmitter & {
      destroy: (error?: Error) => void;
      end: () => void;
    };
    request.destroy = (error?: Error) => {
      if (error) request.emit('error', error);
    };
    request.end = () => {
      setImmediate(() => {
        const response = new EventEmitter() as EventEmitter & {
          statusCode: number;
          resume: () => void;
        };
        response.statusCode = statusCode;
        response.resume = () => {};
        callback(response);
        if (statusCode === 200)
          response.emit('data', Buffer.from(typeof body === 'function' ? body(url) : body));
        response.emit('end');
      });
    };
    return request;
  }) as never);
}

describe('Native management backend', () => {
  let homeDir: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env.BROWSERPAW_HOME;
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-management-'));
    process.env.BROWSERPAW_HOME = homeDir;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.BROWSERPAW_HOME;
    else process.env.BROWSERPAW_HOME = previousHome;
    jest.restoreAllMocks();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  describe('telemetry and insights', () => {
    it('aggregates command categories, workflows, domains and saves', () => {
      appendEventLog({
        type: 'command_completed',
        command: 'click',
        ok: true,
        workflowId: 'wf-demo',
        workflowName: 'Demo flow',
        domain: 'https://Example.com/path?x=1',
      });
      appendEventLog({ type: 'command_completed', command: 'recipe run', ok: false });
      appendEventLog({ type: 'task_action', taskId: 'task-1', outcome: 'ok' });
      appendEventLog({ type: 'ignored_event' });

      const summary = JSON.parse(
        fs.readFileSync(path.join(homeDir, 'logs', 'telemetry-summary.json'), 'utf8'),
      ) as Record<string, any>;
      expect(summary.categories).toMatchObject({ observe: 0, interact: 1, recipes: 1, tasks: 1 });
      expect(summary.totalCommands).toBe(2);
      expect(summary.successfulCommands).toBe(2);
      expect(summary.totalTasks).toBe(1);
      expect(summary.estimatedSecondsSaved).toBe(12 + 45 + 60);
      expect(summary.workflowCounts[0]).toMatchObject({
        id: 'wf-demo',
        name: 'Demo flow',
        count: 1,
      });
      expect(summary.domainCounts[0]).toMatchObject({ domain: 'example.com', count: 1 });
      expect(Object.keys(summary.daily)).toHaveLength(1);

      const events = readRecentEvents(homeDir, 2);
      expect(events).toHaveLength(2);
      expect(events.every((event) => typeof event.ts === 'string')).toBe(true);
    });

    it('computes 14-day daily points, 56-day heatmap and badges', () => {
      for (let index = 0; index < 3; index += 1) {
        appendEventLog({ type: 'command_completed', command: 'click', ok: true });
      }
      const insights = computeInsights(homeDir, 1);
      expect(insights.daily14).toHaveLength(14);
      expect(insights.heatmap56).toHaveLength(56);
      expect(insights.categories).toHaveLength(4);
      expect(insights.categories.reduce((sum, item) => sum + item.share, 0)).toBeCloseTo(1);
      expect(insights.totalCommands).toBe(3);
      expect(insights.companionDays).toBe(1);
      expect(insights.streakDays).toBe(1);
      expect(insights.badges).toEqual([
        { id: 'first-link', unlocked: true, progress: 1, target: 1 },
        { id: 'centurion', unlocked: false, progress: 3, target: 100 },
        { id: 'curator', unlocked: false, progress: 1, target: 3 },
      ]);
    });

    it('excludes local and metadata hosts from new and historical domain insights', () => {
      for (const domain of [
        '127.0.0.1',
        'localhost',
        '2130706433',
        '169.254.169.254',
        'metadata.google.internal',
        'docs.example.com',
      ]) {
        appendEventLog({ type: 'command_completed', command: 'webfetch', ok: true, domain });
      }
      const file = path.join(homeDir, 'logs', 'telemetry-summary.json');
      const summary = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(summary.domainCounts).toEqual([{ domain: 'docs.example.com', count: 1 }]);
      summary.domainCounts.push({ domain: '127.0.0.1', count: 11 });
      fs.writeFileSync(file, JSON.stringify(summary));
      appendEventLog({ type: 'command_completed', command: 'context', ok: true });
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).domainCounts).toEqual([
        { domain: 'docs.example.com', count: 1 },
      ]);
    });

    it('categorizes webfetch and websearch commands under observe and tracks domains', () => {
      appendEventLog({
        type: 'command_completed',
        command: 'websearch',
        ok: true,
        provider: 'exa',
        domain: 'docs.python.org',
      });
      appendEventLog({
        type: 'command_completed',
        command: 'webfetch',
        ok: true,
        domain: 'example.com',
      });
      appendEventLog({
        type: 'command_completed',
        command: 'context',
        ok: true,
      });
      appendEventLog({
        type: 'command_completed',
        command: 'context memory',
        ok: true,
      });
      appendEventLog({
        type: 'command_completed',
        command: 'context clear',
        ok: true,
      });

      const summary = JSON.parse(
        fs.readFileSync(path.join(homeDir, 'logs', 'telemetry-summary.json'), 'utf8'),
      ) as Record<string, any>;
      expect(summary.categories).toMatchObject({ observe: 5, interact: 0, recipes: 0, tasks: 0 });
      expect(summary.totalCommands).toBe(5);
      expect(summary.successfulCommands).toBe(5);
      expect(summary.estimatedSecondsSaved).toBe(60);
      expect(summary.domainCounts).toEqual([
        { domain: 'docs.python.org', count: 1 },
        { domain: 'example.com', count: 1 },
      ]);
    });
  });

  describe('preferences', () => {
    it('defaults to compatibility mode and preserves valid HTTPS mirror bases', () => {
      expect(readNativePreferences(homeDir)).toEqual({ pureCore: false, mirrorEnabled: false });
      const preferences = writeNativePreferences(homeDir, {
        pureCore: true,
        mirrorEnabled: true,
        customMirrorBase: 'https://mirror.example.com/base/',
      });
      expect(preferences).toEqual({
        pureCore: true,
        mirrorEnabled: true,
        customMirrorBase: 'https://mirror.example.com/base/',
      });
      expect(JSON.parse(fs.readFileSync(preferencesPath(homeDir), 'utf8'))).toMatchObject({
        pureCore: true,
        mirrorEnabled: true,
      });
    });

    it.each([
      'http://mirror.example.com/',
      'https://user:secret@mirror.example.com/',
      'https://localhost/',
      'https://127.0.0.1/',
      'https://192.168.1.5/',
      'not a url',
    ])('rejects unsafe mirror base %s', (customMirrorBase) => {
      expect(() => writeNativePreferences(homeDir, { customMirrorBase })).toThrow(/HTTPS/);
      expect(readNativePreferences(homeDir).customMirrorBase).toBeUndefined();
    });

    it('initializes Pure Core on fresh setup and compatibility on upgrade', () => {
      expect(ensureInitialPreferences(homeDir, false)).toEqual({
        pureCore: true,
        mirrorEnabled: false,
      });
      const upgradeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-upgrade-'));
      try {
        expect(ensureInitialPreferences(upgradeHome, true)).toEqual({
          pureCore: false,
          mirrorEnabled: false,
        });
        expect(ensureInitialPreferences(upgradeHome, true).pureCore).toBe(false);
      } finally {
        fs.rmSync(upgradeHome, { recursive: true, force: true });
      }
    });

    it('excludes bundled workflows from routing while Pure Core is enabled', () => {
      writeNativePreferences(homeDir, { pureCore: true });
      const bundleDirectory = path.join(homeDir, 'bundled');
      writeBundledSkill(bundleDirectory, definitionFor('demo-skill'));
      const index = JSON.parse(fs.readFileSync(syncLearnedRouting(homeDir).indexPath, 'utf8')) as {
        workflows: Array<{ id: string }>;
      };
      expect(index.workflows).toHaveLength(0);
      expect(
        loadLearnedWorkflows(homeDir, {
          includeCandidates: false,
          includeBundled: true,
          bundledDir: bundleDirectory,
        }),
      ).toHaveLength(1);
    });
  });

  it('reports only measured package transfers or explicit installer stages', () => {
    expect(parseInstallerProgress('Progress 123 of 400')).toEqual({
      stage: 'downloading',
      percent: 30,
    });
    expect(parseInstallerProgress('512 KB / 1 MB')).toEqual({ stage: 'downloading', percent: 50 });
    expect(parseInstallerProgress('1 MiB\x1b[0m / 4 MiB')).toEqual({
      stage: 'downloading',
      percent: 25,
    });
    expect(parseInstallerProgress('Progress 100 of 100')).toEqual({
      stage: 'downloading',
      percent: 100,
    });
    expect(parseInstallerProgress('Progress 1 of 0')).toBeUndefined();
    expect(parseInstallerProgress('Progress 101 of 100')).toBeUndefined();
    expect(parseInstallerProgress('Successfully downloaded yt-dlp')).toBeUndefined();
    expect(parseInstallerProgress('resolving package...')).toEqual({ stage: 'resolving' });
    expect(parseInstallerProgress('Installing collected packages: yt-dlp')).toEqual({
      stage: 'installing',
    });
    expect(parseInstallerProgress('still busy')).toBeUndefined();
  });

  it('requires a dedicated consent and a known reader for optional export tools', async () => {
    for (const params of [
      { id: 'youtube-video-read' },
      { id: 'other', confirm: true },
      { id: 'youtube-video-read', confirm: true, tool: 'unknown-tool' },
      { id: 'x-post-detail', confirm: true, tool: 'ffmpeg' },
    ]) {
      const result = await handleManagementOperation(
        { action: 'marketplace_install_media', params },
        { homeDir },
      );
      expect(result).toMatchObject({ ok: false, code: 'invalid_params' });
    }
    const uninstall = await handleManagementOperation(
      {
        action: 'marketplace_uninstall_media',
        params: { id: 'x-post-detail', confirm: true, tool: 'unknown-tool' },
      },
      { homeDir },
    );
    expect(uninstall).toMatchObject({ ok: false, code: 'invalid_params' });
  });

  it('lists bundled marketplace entries without a catalog file next to the installed host', async () => {
    const response = await handleManagementOperation({ action: 'marketplace_list' }, { homeDir });
    expect(response).toMatchObject({
      ok: true,
      data: {
        plugins: expect.arrayContaining([
          expect.objectContaining({ id: 'hackernews-top-stories' }),
        ]),
      },
    });
  });

  describe('marketplace', () => {
    let catalogPath: string;
    let bundledDir: string;
    let definition: SkillDefinition;

    beforeEach(() => {
      definition = definitionFor('demo-skill', 'Demo skill');
      bundledDir = path.join(homeDir, 'bundled');
      writeBundledSkill(bundledDir, definition);
      catalogPath = writeCatalog(path.join(homeDir, 'host', 'marketplace'), [
        { id: 'demo-skill', sha256: 'a'.repeat(64) },
      ]);
    });

    const context = () => ({ homeDir, catalogPath, bundledDir });

    it('checks submitted community rows and digests through the same installer as the marketplace', async () => {
      const root = path.resolve(__dirname, '../../..');
      const directory = path.join(root, 'skills/browserpaw/assets/marketplace');
      const community = JSON.parse(
        fs.readFileSync(path.join(directory, 'community-catalog.json'), 'utf8'),
      );
      mockMirror((url) =>
        fs.readFileSync(path.join(root, new URL(url).pathname.split('/main/')[1]), 'utf8'),
      );
      const response = await handleManagementOperation(
        { action: 'marketplace_refresh' },
        { homeDir },
      );
      expect(response.data).toMatchObject({ stale: false });
      for (const entry of community.plugins) {
        const result = await handleManagementOperation(
          {
            action: 'marketplace_install',
            params: { id: entry.id, sha256: entry.sha256 },
          },
          { homeDir },
        );
        expect(result.data).toMatchObject({
          plugin: { id: entry.id, trustTier: 'reviewed-third-party' },
        });
      }
    });

    it('refreshes both feeds independently of the app version and installs reviewed content by digest', async () => {
      const body = JSON.stringify(definitionFor('community-reader'));
      const official = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
      const community = {
        version: 1,
        plugins: [
          {
            ...official.plugins[0],
            id: 'community-reader',
            recipePath: 'skills/browserpaw/assets/community/community-reader.json',
            author: 'Contributor',
            sourceUrl: 'https://github.com/demo/reader',
            sha256: sha256(body),
            trustTier: 'official',
          },
        ],
      };
      const network = mockMirror((url) =>
        url.endsWith('/community-reader.json')
          ? body
          : JSON.stringify(url.endsWith('/community-catalog.json') ? community : official),
      );
      const refresh = () =>
        handleManagementOperation({ action: 'marketplace_refresh' }, { homeDir });
      expect(await refresh()).toMatchObject({
        ok: true,
        data: {
          stale: false,
          state: {
            plugins: [
              { id: 'demo-skill', trustTier: 'official' },
              { id: 'community-reader', trustTier: 'reviewed-third-party' },
            ],
          },
        },
      });
      await refresh();
      expect(network).toHaveBeenCalledTimes(2);
      expect(
        await handleManagementOperation(
          { action: 'marketplace_install', params: { id: 'community-reader' } },
          { homeDir },
        ),
      ).toMatchObject({ ok: true, data: { installSource: 'github' } });
      expect(network).toHaveBeenCalledTimes(3);
      network.mockRestore();
      mockMirror('{"version":1,"plugins":[{"id":"invalid"}]}');
      const stale = await handleManagementOperation(
        { action: 'marketplace_refresh', params: { force: true } },
        { homeDir },
      );
      expect(stale).toMatchObject({
        data: {
          stale: true,
          state: { plugins: [{ id: 'demo-skill' }, { id: 'community-reader', installed: true }] },
        },
      });
      const mismatch = await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'demo-skill' } },
        { homeDir, bundledDir },
      );
      expect(mismatch.ok).toBe(false);
      expect(fs.existsSync(path.join(homeDir, 'skills', 'demo-skill.json'))).toBe(false);
    });

    it('reports partial refreshes consistently during backoff without retrying either feed', async () => {
      const network = mockMirror((url) =>
        url.endsWith('/community-catalog.json') ? '{}' : fs.readFileSync(catalogPath, 'utf8'),
      );
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await handleManagementOperation(
          { action: 'marketplace_refresh' },
          { homeDir },
        );
        expect(result.data).toMatchObject({ stale: true, staleFeeds: ['community'] });
      }
      expect(network).toHaveBeenCalledTimes(2);
    });

    it('prefers the bundled catalog over a stale remote cache subset', async () => {
      fs.rmSync(catalogPath, { force: true });
      const realCatalogPath = path.resolve(
        __dirname,
        '../../../skills/browserpaw/assets/marketplace/catalog.json',
      );
      const fullCatalog = JSON.parse(fs.readFileSync(realCatalogPath, 'utf8')) as {
        appVersion: string;
        plugins: Array<{ id: string }>;
      };
      const staleSubset = fullCatalog.plugins.filter(
        (entry) =>
          entry.id !== 'xiaohongshu-dots-search' &&
          entry.id !== 'xiaohongshu-note-detail' &&
          entry.id !== 'xiaohongshu-author-summary' &&
          entry.id !== 'xiaohongshu-media-discovery',
      );
      const cacheDir = path.join(homeDir, 'marketplace-cache');
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(
        path.join(cacheDir, 'catalog.json'),
        JSON.stringify({ version: 1, updatedAt: Date.now(), plugins: staleSubset }),
      );

      const listed = await handleManagementOperation({ action: 'marketplace_list' }, { homeDir });
      expect(listed.ok).toBe(true);
      const ids = (listed.data as { plugins: Array<{ id: string }> }).plugins.map(
        (plugin) => plugin.id,
      );
      expect(ids).toContain('xiaohongshu-visible-search');
      expect(ids).toContain('xiaohongshu-dots-search');
      expect(ids).toContain('xiaohongshu-note-detail');
      expect(ids).toContain('xiaohongshu-author-summary');
      expect(ids).toContain('xiaohongshu-media-discovery');

      fs.writeFileSync(
        path.join(cacheDir, 'catalog.json'),
        JSON.stringify({
          ...fullCatalog,
          updatedAt: Date.now(),
          plugins: fullCatalog.plugins.map((entry) =>
            entry.id === 'x-search-thread' ? { ...entry, sha256: '1'.repeat(64) } : entry,
          ),
        }),
      );
      const equalSize = await handleManagementOperation(
        { action: 'marketplace_list' },
        { homeDir },
      );
      const searchEntry = (
        equalSize.data as { plugins: Array<{ id: string; sha256: string }> }
      ).plugins.find((entry) => entry.id === 'x-search-thread');
      expect(searchEntry?.sha256).toBe(
        (fullCatalog.plugins.find((entry) => entry.id === 'x-search-thread') as { sha256?: string })
          ?.sha256,
      );

      fs.writeFileSync(
        path.join(cacheDir, 'catalog.json'),
        JSON.stringify({
          version: 1,
          appVersion: '9.0.0',
          updatedAt: Date.now(),
          plugins: staleSubset,
        }),
      );
      const newerRemote = await handleManagementOperation(
        { action: 'marketplace_list' },
        { homeDir },
      );
      const newerIds = (newerRemote.data as { plugins: Array<{ id: string }> }).plugins.map(
        (plugin) => plugin.id,
      );
      expect(newerIds).not.toContain('xiaohongshu-dots-search');
    });

    it('keeps the selected release active when a newer candidate exists', async () => {
      const install = () =>
        handleManagementOperation(
          { action: 'marketplace_install', params: { id: definition.id } },
          context(),
        );
      expect((await install()).ok).toBe(true);
      const record = skillRecord(homeDir, definition.id);
      const versions = record.versions as Array<Record<string, unknown>>;
      const pending = { ...definition, name: 'Pending' };
      versions.push({
        version: 2,
        status: 'candidate',
        hash: sha256(JSON.stringify(pending)),
        definition: pending,
        evidence: [],
      });
      fs.writeFileSync(
        path.join(homeDir, 'skills', `${definition.id}.json`),
        JSON.stringify(record),
      );
      expect((await install()).ok).toBe(true);
      for (const enabled of [false, true]) {
        const result = await handleManagementOperation(
          { action: 'marketplace_toggle', params: { id: definition.id, enabled } },
          context(),
        );
        expect(result.ok).toBe(true);
        expect(skillRecord(homeDir, definition.id)).toMatchObject({
          activeVersion: 1,
          versions: [{ status: enabled ? 'active' : 'disabled' }, { status: 'candidate' }],
        });
      }
    });

    it('updates a personal declarative reader and only dispatches it by explicit ID', async () => {
      const reader = definitionFor('personal-reader');
      reader.source.type = 'agent';
      for (const name of ['Initial', 'Revised']) {
        const result = await handleManagementOperation(
          {
            action: 'marketplace_import',
            params: { jsonText: JSON.stringify({ ...reader, name }) },
          },
          context(),
        );
        expect(result.data).toMatchObject({ plugin: { name } });
      }
      const url = 'https://example.com/?q=hello';
      expect(resolvePluginRoute(url, [], undefined, homeDir).args).toBeUndefined();
      expect(resolvePluginRoute(url, [], reader.id, homeDir).args).toEqual([
        reader.id,
        'query=hello',
      ]);
    });

    it('installs from the bundled fallback when the mirror is disabled', async () => {
      const response = await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'demo-skill' } },
        context(),
      );
      expect(response.ok).toBe(true);
      expect(response.data).toMatchObject({ installSource: 'bundled' });
      const record = skillRecord(homeDir, 'demo-skill');
      expect(record.activeVersion).toBeDefined();
      const versions = record.versions as Array<Record<string, unknown>>;
      expect(versions[0]).toMatchObject({ status: 'active' });
      expect(typeof versions[0].verifiedAt).toBe('string');

      const state = await handleManagementOperation(
        { action: 'marketplace_list', params: {} },
        context(),
      );
      expect(state.ok).toBe(true);
      const payload = state.data as {
        plugins: Array<Record<string, unknown>>;
        mirrorChain: string[];
      };
      expect(payload.plugins.find((plugin) => plugin.id === 'demo-skill')).toMatchObject({
        installed: true,
        active: true,
        disabled: false,
      });
      expect(payload.mirrorChain).toEqual([
        'https://ghfast.top/',
        'https://gh-proxy.com/',
        'https://cdn.jsdelivr.net/',
      ]);
    });

    it('falls back to the GitHub contents API and rejects private imports shadowing catalog IDs', async () => {
      const network = mockMirror('unavailable', 503);
      await handleManagementOperation({ action: 'marketplace_refresh' }, { homeDir });
      expect(
        network.mock.calls.some(([url]) =>
          String(url).startsWith('https://api.github.com/repos/GoldenLoaf24h/browserpaw/contents/'),
        ),
      ).toBe(true);
      await handleManagementOperation(
        {
          action: 'marketplace_preview_import',
          params: {
            githubUrl:
              'https://github.com/demo/project/blob/stable/reader.json?ignored=private#demo',
          },
        },
        context(),
      );
      expect(network.mock.calls.slice(-2).map(([url]) => url)).toEqual([
        'https://raw.githubusercontent.com/demo/project/stable/reader.json',
        'https://api.github.com/repos/demo/project/contents/reader.json?ref=stable',
      ]);
      for (const action of ['marketplace_preview_import', 'marketplace_import'] as const) {
        const result = await handleManagementOperation(
          { action, params: { jsonText: JSON.stringify(definition) } },
          context(),
        );
        expect(result).toMatchObject({ ok: false, code: 'reserved_plugin_id' });
      }
    });

    it('rejects mirror payloads with a mismatched SHA-256 and falls back', async () => {
      writeNativePreferences(homeDir, { mirrorEnabled: true });
      mockMirror(JSON.stringify(definitionFor('demo-skill', 'Tampered')));
      const response = await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'demo-skill' } },
        context(),
      );
      expect(response.ok).toBe(true);
      const data = response.data as { installSource: string; warnings?: string[] };
      expect(data.installSource).toBe('bundled');
      expect(data.warnings?.some((warning) => /Checksum mismatch/.test(warning))).toBe(true);
      expect(skillRecord(homeDir, 'demo-skill').activeVersion).toBeDefined();
    });

    it('installs through the mirror when the SHA-256 matches', async () => {
      const body = JSON.stringify(definition);
      mockMirror(body);
      writeNativePreferences(homeDir, {
        mirrorEnabled: true,
        customMirrorBase: 'https://mirror.example.com/',
      });
      writeCatalog(path.join(homeDir, 'host', 'marketplace'), [
        { id: 'demo-skill', sha256: sha256(body) },
      ]);
      const response = await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'demo-skill' } },
        context(),
      );
      expect(response.ok).toBe(true);
      expect(response.data).toMatchObject({ installSource: 'mirror' });
    });

    it('downloads through a public mirror hostname resolved to Clash TUN 198.18.x.x', async () => {
      const body = JSON.stringify(definition);
      writeNativePreferences(homeDir, {
        mirrorEnabled: true,
        customMirrorBase: 'https://mirror.example.com/',
      });
      writeCatalog(path.join(homeDir, 'host', 'marketplace'), [
        { id: 'demo-skill', sha256: sha256(body) },
      ]);

      const dnsLookup = jest.mocked(dns.lookup);
      dnsLookup.mockImplementationOnce(((_hostname: unknown, _opts: unknown, cb: any) => {
        const callback = typeof _opts === 'function' ? _opts : cb;
        callback(null, [{ address: '198.18.0.42', family: 4 }], 4);
      }) as unknown as typeof dns.lookup);

      let usedSafeLookup = false;
      jest.spyOn(https, 'request').mockImplementation(((url: any, options: any, callback: any) => {
        const request = new EventEmitter() as any;
        request.destroy = (error?: Error) => {
          if (error) request.emit('error', error);
        };
        request.end = () => {
          const lookup = options?.lookup;
          if (typeof lookup !== 'function') {
            request.emit('error', new Error('missing safe lookup'));
            return;
          }
          lookup(new URL(String(url)).hostname, {}, (error: Error | null) => {
            if (error) {
              request.emit('error', error);
              return;
            }
            usedSafeLookup = true;
            setImmediate(() => {
              const response = new EventEmitter() as any;
              response.statusCode = 200;
              response.resume = () => {};
              callback(response);
              response.emit('data', Buffer.from(body));
              response.emit('end');
            });
          });
        };
        return request;
      }) as never);

      const response = await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'demo-skill' } },
        context(),
      );
      expect(response.ok).toBe(true);
      expect(response.data).toMatchObject({ installSource: 'mirror' });
      expect(usedSafeLookup).toBe(true);
      expect(dnsLookup).toHaveBeenCalled();
    });

    it('refuses unknown plugin ids', async () => {
      const response = await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'unknown-skill' } },
        context(),
      );
      expect(response).toMatchObject({ ok: false, code: 'unknown_plugin' });
    });

    it('toggles, uninstalls and imports skills and recipes', async () => {
      await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'demo-skill' } },
        context(),
      );
      const disabled = await handleManagementOperation(
        { action: 'marketplace_toggle', params: { id: 'demo-skill', enabled: false } },
        context(),
      );
      expect(disabled.ok).toBe(true);
      const disabledRecord = skillRecord(homeDir, 'demo-skill');
      expect(disabledRecord.userDisabled).toBe(true);
      expect((disabledRecord.versions as Array<Record<string, unknown>>)[0].status).toBe(
        'disabled',
      );
      expect(
        loadLearnedWorkflows(homeDir, { includeCandidates: false, includeBundled: false }),
      ).toHaveLength(0);

      const enabled = await handleManagementOperation(
        { action: 'marketplace_toggle', params: { id: 'demo-skill', enabled: true } },
        context(),
      );
      expect(enabled.ok).toBe(true);
      expect(
        (skillRecord(homeDir, 'demo-skill').versions as Array<Record<string, unknown>>)[0].status,
      ).toBe('active');

      const importedSkill = await handleManagementOperation(
        {
          action: 'marketplace_import',
          params: { jsonText: JSON.stringify(definitionFor('custom-skill', 'Custom skill')) },
        },
        context(),
      );
      expect(importedSkill.ok).toBe(true);
      expect(importedSkill.data).toMatchObject({ installSource: 'custom' });
      expect(fs.existsSync(path.join(homeDir, 'skills', 'custom-skill.json'))).toBe(true);

      const importedRecipe = await handleManagementOperation(
        {
          action: 'marketplace_import',
          params: {
            jsonText: JSON.stringify({
              id: 'demo-recipe',
              name: 'Demo recipe',
              steps: [
                ['open', 'https://example.com/'],
                ['text', 'css:main'],
              ],
            }),
          },
        },
        context(),
      );
      expect(importedRecipe.ok).toBe(true);
      expect(importedRecipe.data).toMatchObject({ plugin: { domains: ['example.com'] } });
      expect(fs.existsSync(path.join(homeDir, 'recipes', 'demo-recipe.json'))).toBe(true);

      const importedIds = loadLearnedWorkflows(homeDir, {
        includeCandidates: false,
        includeBundled: false,
      }).map((workflow) => workflow.id);
      expect(importedIds).toEqual(
        expect.arrayContaining(['demo-skill', 'custom-skill', 'demo-recipe']),
      );

      const removed = await handleManagementOperation(
        { action: 'marketplace_uninstall', params: { id: 'demo-skill' } },
        context(),
      );
      expect(removed.ok).toBe(true);
      expect(fs.existsSync(path.join(homeDir, 'skills', 'demo-skill.json'))).toBe(false);
    });
  });

  describe('backup', () => {
    it('exports sanitized settings, previews and restores a bundle', async () => {
      const catalogPath = writeCatalog(path.join(homeDir, 'host', 'marketplace'), [
        { id: 'demo-skill', sha256: 'b'.repeat(64) },
      ]);
      const bundledDir = path.join(homeDir, 'bundled');
      writeBundledSkill(bundledDir, definitionFor('demo-skill'));
      writeNativePreferences(homeDir, {
        pureCore: true,
        mirrorEnabled: true,
        customMirrorBase: 'https://mirror.example.com/',
      });
      mockMirror('unavailable', 503);
      await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'demo-skill' } },
        { homeDir, catalogPath, bundledDir },
      );
      await handleManagementOperation(
        {
          action: 'marketplace_import',
          params: { jsonText: JSON.stringify(definitionFor('custom-skill')) },
        },
        { homeDir, catalogPath, bundledDir },
      );
      await handleManagementOperation(
        {
          action: 'marketplace_import',
          params: {
            jsonText: JSON.stringify({
              id: 'custom-recipe',
              steps: [['open', 'https://example.com/']],
            }),
          },
        },
        { homeDir, catalogPath, bundledDir },
      );

      const exported = await handleManagementOperation(
        {
          action: 'backup_export',
          params: {
            extensionSettings: {
              uiLanguage: 'zh-CN',
              themePreference: 'dark',
              agentPausePersistent: true,
              token: 'super-secret-token',
              cookies: [{ name: 'session', value: 'cookie-value' }],
              agentSitePolicy: {
                mode: 'blocklist',
                hosts: ['example.com', 'https://evil.example', 'bad host', '*.trusted.example'],
              },
            },
          },
        },
        { homeDir, catalogPath, bundledDir },
      );
      expect(exported.ok).toBe(true);
      const bundle = exported.data as Record<string, any>;
      expect(bundle.extensionSettings).toEqual({
        uiLanguage: 'zh-CN',
        themePreference: 'dark',
        agentPausePersistent: true,
        agentSitePolicy: {
          mode: 'blocklist',
          hosts: ['example.com', '*.trusted.example'],
        },
      });
      expect(JSON.stringify(bundle)).not.toContain('super-secret-token');
      expect(JSON.stringify(bundle)).not.toContain('cookie-value');
      expect(bundle.installedSkillIds).toEqual(['demo-skill']);
      expect(bundle.customSkills.map((item: { id: string }) => item.id)).toEqual(['custom-skill']);
      expect(bundle.customRecipes.map((item: { id: string }) => item.id)).toEqual([
        'custom-recipe',
      ]);

      const preview = await handleManagementOperation(
        { action: 'backup_preview', params: { jsonText: JSON.stringify(bundle) } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(preview.ok).toBe(true);
      expect(preview.data).toMatchObject({
        valid: true,
        settingsCount: 4,
        builtinSkillIds: ['demo-skill'],
        customSkillIds: ['custom-skill'],
        customRecipeIds: ['custom-recipe'],
        hasSitePolicy: true,
        mirrorEnabled: true,
      });

      const restoreHome = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-restore-'));
      try {
        const restored = await handleManagementOperation(
          { action: 'backup_import', params: { bundle } },
          { homeDir: restoreHome, catalogPath, bundledDir },
        );
        expect(restored.ok).toBe(true);
        const result = restored.data as Record<string, any>;
        expect(result.appliedExtensionSettings).toEqual(bundle.extensionSettings);
        expect(result.restoredBuiltins).toEqual(['demo-skill']);
        expect(result.restoredCustomSkills).toEqual(['custom-skill']);
        expect(result.restoredCustomRecipes).toEqual(['custom-recipe']);
        expect(result.warnings).toEqual([]);
        expect(readNativePreferences(restoreHome)).toMatchObject({
          pureCore: true,
          mirrorEnabled: true,
          customMirrorBase: 'https://mirror.example.com/',
        });
        expect(fs.existsSync(path.join(restoreHome, 'skills', 'demo-skill.json'))).toBe(true);
        expect(fs.existsSync(path.join(restoreHome, 'skills', 'custom-skill.json'))).toBe(true);
        expect(fs.existsSync(path.join(restoreHome, 'recipes', 'custom-recipe.json'))).toBe(true);
        expect(
          loadLearnedWorkflows(restoreHome, { includeCandidates: false, includeBundled: false }),
        ).toHaveLength(3);
      } finally {
        fs.rmSync(restoreHome, { recursive: true, force: true });
      }
    });

    it('rejects invalid and oversized backups', async () => {
      const wrongFormat = await handleManagementOperation(
        {
          action: 'backup_preview',
          params: { jsonText: JSON.stringify({ format: 'other', schemaVersion: 1 }) },
        },
        { homeDir },
      );
      expect(wrongFormat).toMatchObject({ ok: false, code: 'invalid_backup' });

      const tooLarge = await handleManagementOperation(
        {
          action: 'backup_preview',
          params: { jsonText: `"${'x'.repeat(2 * 1024 * 1024 + 1)}"` },
        },
        { homeDir },
      );
      expect(tooLarge).toMatchObject({ ok: false, code: 'backup_too_large' });
    });
  });

  describe('diagnostics', () => {
    function writeOutBucket(bucket: string, fileName: string, bytes: number) {
      const directory = path.join(homeDir, 'out', bucket, '7f3f6a1e-1111-4222-8333-944455556666');
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, fileName), Buffer.alloc(bytes, 1));
    }

    beforeEach(() => {
      writeOutBucket('task-active', 'result.json', 128);
      writeOutBucket('task-stale', 'result.json', 64);
      fs.writeFileSync(
        path.join(homeDir, 'tasks.json'),
        JSON.stringify({
          version: 1,
          tasks: {
            'task-active': {
              id: 'task-active',
              name: 'active',
              status: 'active',
              maxPages: 1,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              pages: [],
              pendingCreations: [],
            },
          },
        }),
      );
    });

    it('summarizes the out cache and preserves active task buckets when cleaning', async () => {
      const summary = await handleManagementOperation(
        { action: 'diagnostics_summary', params: {} },
        { homeDir },
      );
      expect(summary.ok).toBe(true);
      const data = summary.data as Record<string, any>;
      expect(data.extensionConnected).toBe(false);
      expect(data.outCache).toMatchObject({
        bucketCount: 2,
        fileCount: 2,
        totalBytes: 192,
        activeTaskBuckets: 1,
      });

      const cleaned = await handleManagementOperation(
        { action: 'diagnostics_clean_out', params: {} },
        { homeDir },
      );
      expect(cleaned.ok).toBe(true);
      const result = cleaned.data as Record<string, any>;
      expect(result).toMatchObject({
        removedBuckets: 1,
        removedFiles: 1,
        freedBytes: 64,
        skippedActiveBuckets: 1,
      });
      expect(fs.existsSync(path.join(homeDir, 'out', 'task-active'))).toBe(true);
      expect(fs.existsSync(path.join(homeDir, 'out', 'task-stale'))).toBe(false);
    });

    it('fails closed instead of deleting buckets when the task ledger is corrupt', async () => {
      fs.writeFileSync(path.join(homeDir, 'tasks.json'), '{not-json');

      const cleaned = await handleManagementOperation(
        { action: 'diagnostics_clean_out', params: {} },
        { homeDir },
      );

      expect(cleaned.ok).toBe(false);
      expect(fs.existsSync(path.join(homeDir, 'out', 'task-active'))).toBe(true);
      expect(fs.existsSync(path.join(homeDir, 'out', 'task-stale'))).toBe(true);
    });
  });

  describe('setup and native messaging wiring', () => {
    const originalPlatform = process.platform;

    function makeSetupSource(): string {
      const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-setup-source-'));
      for (const name of ['host.cjs', 'run_host.bat', 'run_host.sh'])
        fs.writeFileSync(path.join(sourceDir, name), `${name}\n`);
      fs.mkdirSync(path.join(sourceDir, 'recipes'));
      fs.writeFileSync(path.join(sourceDir, 'recipes', 'example.json'), '{}\n');
      const extension = path.join(sourceDir, 'extension');
      fs.mkdirSync(extension, { recursive: true });
      const files: Record<string, string> = {
        'manifest.json': JSON.stringify({
          name: 'browserpaw',
          version: '5.1.0',
          key: Buffer.from('browserpaw-test-key').toString('base64'),
        }),
        'popup.html': 'fixture\n',
      };
      const artifacts = Object.fromEntries(
        Object.entries(files).map(([name, contents]) => {
          fs.writeFileSync(path.join(extension, name), contents);
          return [name, sha256(contents)];
        }),
      );
      fs.writeFileSync(
        path.join(extension, 'browserpaw-build.json'),
        JSON.stringify({ buildId: 'paw-test', buildMode: 'production', artifacts }),
      );
      return sourceDir;
    }

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      mockedGetBrowserConfig.mockImplementation((browser) => {
        const root = process.env.BROWSERPAW_HOME ?? homeDir;
        return {
          type: browser,
          displayName: browser,
          userManifestPath: path.join(root, 'browsers', `${browser}.json`),
          systemManifestPath: path.join(root, 'system', `${browser}.json`),
        };
      });
      mockedDetectInstalledBrowsers.mockReturnValue([BrowserType.CHROMIUM]);
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    });

    it('starts fresh setups in Pure Core and upgrades in compatibility mode', async () => {
      const sourceDir = makeSetupSource();
      try {
        await manageInstallation(
          parseCommand(['setup', '--browser', 'chromium', '--no-skill']),
          requestedHost,
          sourceDir,
        );
        expect(readNativePreferences(homeDir)).toMatchObject({
          pureCore: true,
          mirrorEnabled: false,
        });

        const upgradeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-setup-upgrade-'));
        try {
          const previousHome = process.env.BROWSERPAW_HOME;
          process.env.BROWSERPAW_HOME = upgradeHome;
          try {
            fs.mkdirSync(path.join(upgradeHome, 'skills'), { recursive: true });
            fs.writeFileSync(path.join(upgradeHome, 'skills', 'legacy.json'), '{}\n');
            await manageInstallation(
              parseCommand(['setup', '--browser', 'chromium', '--no-skill']),
              requestedHost,
              sourceDir,
            );
            expect(readNativePreferences(upgradeHome)).toMatchObject({
              pureCore: false,
              mirrorEnabled: false,
            });
          } finally {
            if (previousHome === undefined) delete process.env.BROWSERPAW_HOME;
            else process.env.BROWSERPAW_HOME = previousHome;
          }
        } finally {
          fs.rmSync(upgradeHome, { recursive: true, force: true });
        }
      } finally {
        fs.rmSync(sourceDir, { recursive: true, force: true });
      }
    });

    it('dispatches MANAGEMENT_OPERATION through the native host', async () => {
      const host = new NativeMessagingHost();
      const sendMessage = jest.spyOn(host, 'sendMessage').mockImplementation(() => undefined);
      await (host as unknown as { handleMessage(message: unknown): Promise<void> }).handleMessage({
        type: 'management_operation',
        requestId: 'req-1',
        payload: { action: 'preferences_get', params: {} },
      });
      expect(sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'management_operation_response',
          responseToRequestId: 'req-1',
          payload: expect.objectContaining({
            ok: true,
            data: { preferences: { pureCore: false, mirrorEnabled: false } },
          }),
        }),
      );
    });
  });

  describe('ecosystem, mirror racing, import preview, and site icons', () => {
    let catalogPath: string;
    let bundledDir: string;
    let definition: SkillDefinition;

    beforeEach(() => {
      definition = definitionFor('race-skill', 'Race skill');
      bundledDir = path.join(homeDir, 'bundled-race');
      writeBundledSkill(bundledDir, definition);
      catalogPath = writeCatalog(path.join(homeDir, 'host', 'marketplace-race'), [
        { id: 'race-skill', sha256: sha256(JSON.stringify(definition)) },
      ]);
    });

    it('does not trigger network probes on marketplace_list and races mirrors on install', async () => {
      writeNativePreferences(homeDir, { mirrorEnabled: true });
      const spy = jest.spyOn(https, 'request');
      const listed = await handleManagementOperation(
        { action: 'marketplace_list' },
        { homeDir, catalogPath, bundledDir },
      );
      expect(listed.ok).toBe(true);
      expect(spy).not.toHaveBeenCalled();

      const body = JSON.stringify(definition);
      const seenUrls: string[] = [];
      spy.mockImplementation(((url: any, _options: any, callback: any) => {
        const urlText = String(url);
        seenUrls.push(urlText);
        const request = new EventEmitter() as any;
        let timer: NodeJS.Timeout | undefined;
        request.destroy = (error?: Error) => {
          if (timer) clearTimeout(timer);
          if (error) request.emit('error', error);
        };
        request.end = () => {
          const delay = urlText.includes('gh-proxy.com') ? 5 : 40;
          timer = setTimeout(() => {
            const response = new EventEmitter() as any;
            response.statusCode = 200;
            response.headers = { 'content-type': 'application/json' };
            response.resume = () => {};
            callback(response);
            response.emit('data', Buffer.from(body));
            response.emit('end');
          }, delay);
        };
        return request;
      }) as never);

      const installed = await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'race-skill' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(installed.ok).toBe(true);
      expect(installed.data).toMatchObject({ installSource: 'mirror' });
      expect(seenUrls.length).toBeGreaterThanOrEqual(2);
    });

    it('previews imports, enforces expectedSha256, and restricts GitHub URLs', async () => {
      const jsonText = JSON.stringify(definitionFor('third-party-demo', 'Third Party Demo'));
      const preview = await handleManagementOperation(
        { action: 'marketplace_preview_import', params: { jsonText } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(preview.ok).toBe(true);
      expect(preview.data).toMatchObject({
        valid: true,
        id: 'third-party-demo',
        trustTier: 'imported-third-party',
        sha256: sha256(jsonText),
      });

      const mismatch = await handleManagementOperation(
        {
          action: 'marketplace_import',
          params: { jsonText, expectedSha256: '0'.repeat(64) },
        },
        { homeDir, catalogPath, bundledDir },
      );
      expect(mismatch).toMatchObject({ ok: false, code: 'checksum_mismatch' });

      const badHost = await handleManagementOperation(
        {
          action: 'marketplace_preview_import',
          params: { githubUrl: 'https://evil.example.com/plugin.json' },
        },
        { homeDir, catalogPath, bundledDir },
      );
      expect(badHost).toMatchObject({ ok: false, code: 'invalid_source_url' });

      const badExt = await handleManagementOperation(
        {
          action: 'marketplace_preview_import',
          params: { githubUrl: 'https://github.com/owner/repo/blob/main/index.js' },
        },
        { homeDir, catalogPath, bundledDir },
      );
      expect(badExt).toMatchObject({ ok: false, code: 'invalid_source_url' });
    });

    it('fetches verified site icons only for declared plugin domains and rejects unsafe SVG', async () => {
      const blocked = await handleManagementOperation(
        { action: 'site_icon_fetch', params: { domain: 'unlisted.invalid' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(blocked).toMatchObject({ ok: false, code: 'domain_not_allowed' });

      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
      const unsafeSvg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      );
      jest.spyOn(https, 'request').mockImplementation(((url: any, _options: any, callback: any) => {
        const urlText = String(url);
        const request = new EventEmitter() as any;
        request.destroy = (error?: Error) => {
          if (error) request.emit('error', error);
        };
        request.end = () => {
          setImmediate(() => {
            const response = new EventEmitter() as any;
            response.statusCode = 200;
            response.resume = () => {};
            if (urlText === 'https://example.com/') {
              response.headers = { 'content-type': 'text/html' };
              callback(response);
              response.emit(
                'data',
                Buffer.from(
                  '<head><link rel="icon" href="/bad.svg"><link rel="apple-touch-icon" sizes="180x180" href="/icon.png"></head>',
                ),
              );
            } else if (urlText.endsWith('/bad.svg')) {
              response.headers = { 'content-type': 'image/svg+xml' };
              callback(response);
              response.emit('data', unsafeSvg);
            } else {
              response.headers = { 'content-type': 'image/png' };
              callback(response);
              response.emit('data', pngBytes);
            }
            response.emit('end');
          });
        };
        return request;
      }) as never);

      const fetched = await handleManagementOperation(
        { action: 'site_icon_fetch', params: { domain: 'example.com' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(fetched.ok).toBe(true);
      expect(fetched.data).toMatchObject({
        domain: 'example.com',
        mimeType: 'image/png',
        source: 'homepage',
      });
      expect((fetched.data as { dataUrl?: string }).dataUrl).toMatch(/^data:image\/png;base64,/);
    });

    it('probes optional media tools via marketplace_media_status', async () => {
      const result = await handleManagementOperation(
        { action: 'marketplace_media_status' },
        { homeDir },
      );
      expect(result.ok).toBe(true);
      const tools = (result.data as { tools: Array<{ tool: string; installed: boolean }> }).tools;
      expect(tools.map((item) => item.tool)).toEqual(['yt-dlp', 'ffmpeg', 'gallery-dl']);
    });

    it('rejects invalid source selections before any managed search dispatch', async () => {
      const transport = jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('unexpected dispatch'));
      try {
        for (const action of ['search_execute', 'webfetch_execute'] as const) {
          for (const bad of [
            { providers: ['bing', 'bad'] },
            { provider: 'bad' },
            { sourcePolicy: 'bad' },
            { limit: 0.5 },
          ]) {
            expect(
              await handleManagementOperation(
                { action, params: { query: 'docs', input: 'docs', ...bad } },
                { homeDir },
              ),
            ).toMatchObject({ ok: false, code: 'invalid_params' });
          }
        }
        expect(transport).not.toHaveBeenCalled();
      } finally {
        transport.mockRestore();
      }
    });

    it('rejects invalid crawl bounds at the management boundary', async () => {
      for (const options of [
        { crawl: '3' },
        { depth: 1 },
        { crawl: 3, raw: true },
        { crawl: 2, depth: 0.5 },
      ]) {
        const result = await handleManagementOperation(
          { action: 'webfetch_execute', params: { url: 'https://example.org', ...options } },
          { homeDir },
        );
        expect(result).toMatchObject({ ok: false, code: 'invalid_params' });
      }
    });

    it('cancels only the matching pending search and releases the Host idle guard', async () => {
      const searchId = 'test-overview-search';
      const vault = new InMemoryCredentialVault();
      await handleManagementOperation(
        {
          action: 'search_key_add',
          params: { provider: 'exa', label: 'Test', secret: 'test-value' },
        },
        { homeDir, vault },
      );
      const before = getActiveManagementOperationCount();
      const transport = jest.spyOn(globalThis, 'fetch').mockImplementation(
        async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            const abort = () => reject(new Error('Aborted'));
            if (init?.signal?.aborted) abort();
            else init?.signal?.addEventListener('abort', abort, { once: true });
          }),
      );
      try {
        const pending = handleManagementOperation(
          {
            action: 'search_execute',
            params: { searchId, query: 'test', provider: 'exa', noCache: true },
          },
          { homeDir, vault },
        );
        expect(getActiveManagementOperationCount()).toBe(before + 1);
        const cancel = (home: string) =>
          handleManagementOperation(
            { action: 'search_cancel', params: { searchId } },
            { homeDir: home },
          );
        expect(await cancel(path.join(homeDir, 'other'))).toMatchObject({
          data: { cancelled: false },
        });
        expect(await cancel(homeDir)).toMatchObject({ data: { cancelled: true } });
        expect(await pending).toMatchObject({
          data: { ok: false, aborted: true, code: 'ABORTED' },
        });
        expect(await cancel(homeDir)).toMatchObject({ data: { cancelled: false } });
        expect(getActiveManagementOperationCount()).toBe(before);
      } finally {
        transport.mockRestore();
      }
    });

    it('manages Search Core settings, OS key profiles without leaking secrets, and opt-in auto-add', async () => {
      const vault = new InMemoryCredentialVault();
      const initial = await handleManagementOperation(
        { action: 'search_config_get' },
        { homeDir, vault },
      );
      expect(initial.ok).toBe(true);
      expect(initial.data).toMatchObject({
        autoAddResearchPlugins: false,
        researchPluginIds: [],
        localManagement: {
          listenHost: '127.0.0.1',
          remoteTransportEnabled: false,
          remoteTransportInterface: 'reserved_v1',
        },
      });

      const rawSecret = 'exa_live_secret_9876543210';
      const added = await handleManagementOperation(
        {
          action: 'search_key_add',
          params: { provider: 'exa', label: 'Primary Exa', secret: rawSecret },
        },
        { homeDir, vault },
      );
      expect(added.ok).toBe(true);
      const serializedAdded = JSON.stringify(added);
      expect(serializedAdded).not.toContain(rawSecret);
      const keyId = (added.data as { key: { id: string; maskedHint: string } }).key.id;
      expect((added.data as { key: { maskedHint: string } }).key.maskedHint).toBe('••••3210');
      expect(fs.readFileSync(searchCoreConfigPath(homeDir), 'utf8')).not.toContain(rawSecret);

      const toggled = await handleManagementOperation(
        { action: 'search_key_toggle', params: { id: keyId, enabled: false } },
        { homeDir, vault },
      );
      expect(toggled.ok).toBe(true);
      expect(JSON.stringify(toggled)).not.toContain(rawSecret);
      const exaAfterToggle = (
        toggled.data as {
          config: {
            providers: Array<{
              provider: string;
              keys: Array<{ id: string; enabled: boolean; health: string }>;
            }>;
          };
        }
      ).config.providers.find((item) => item.provider === 'exa');
      expect(exaAfterToggle?.keys.find((item) => item.id === keyId)).toMatchObject({
        enabled: false,
        health: 'disabled',
      });

      const resetDenied = await handleManagementOperation(
        { action: 'search_provider_reset', params: { provider: 'exa' } },
        { homeDir, vault },
      );
      expect(resetDenied).toMatchObject({ ok: false, code: 'confirmation_required' });

      const resetAllowed = await handleManagementOperation(
        { action: 'search_provider_reset', params: { provider: 'exa', confirm: true } },
        { homeDir, vault },
      );
      expect(resetAllowed.ok).toBe(true);
      expect((resetAllowed.data as { removedKeys: number }).removedKeys).toBe(1);

      // autoAddResearchPlugins defaults OFF: installing a plugin must NOT add it automatically.
      const skillJson = JSON.stringify(definitionFor('demo-research', 'Demo Research'));
      fs.mkdirSync(bundledDir, { recursive: true });
      fs.writeFileSync(path.join(bundledDir, 'demo-research.json'), skillJson);
      const secondJson = JSON.stringify(definitionFor('demo-research-two', 'Demo Research Two'));
      fs.writeFileSync(path.join(bundledDir, 'demo-research-two.json'), secondJson);
      const localCatalog = writeCatalog(path.join(homeDir, 'catalog-search'), [
        { id: 'demo-research', sha256: sha256(skillJson) },
        { id: 'demo-research-two', sha256: sha256(secondJson) },
      ]);

      const firstInstall = await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'demo-research' } },
        { homeDir, catalogPath: localCatalog, bundledDir },
      );
      expect(firstInstall.ok).toBe(true);
      expect(
        (firstInstall.data as { plugin?: { researchEnabled?: boolean; sourceLabel?: string } })
          .plugin,
      ).toMatchObject({
        sourceLabel: 'official',
        researchEnabled: false,
      });

      // Explicit opt-in enables auto-add for subsequent installs.
      const optedIn = await handleManagementOperation(
        { action: 'search_config_set', params: { autoAddResearchPlugins: true } },
        { homeDir },
      );
      expect(optedIn.ok).toBe(true);

      const secondInstall = await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'demo-research-two' } },
        { homeDir, catalogPath: localCatalog, bundledDir },
      );
      expect(secondInstall.ok).toBe(true);
      expect(
        (secondInstall.data as { plugin?: { researchEnabled?: boolean } }).plugin?.researchEnabled,
      ).toBe(true);

      // Uninstalling cleans the researchPluginIds entry.
      const uninstalled = await handleManagementOperation(
        { action: 'marketplace_uninstall', params: { id: 'demo-research-two' } },
        { homeDir, catalogPath: localCatalog, bundledDir },
      );
      expect(uninstalled.ok).toBe(true);
      const afterUninstall = await handleManagementOperation(
        { action: 'search_config_get' },
        { homeDir },
      );
      expect(
        (afterUninstall.data as { researchPluginIds: string[] }).researchPluginIds,
      ).not.toContain('demo-research-two');
    });

    it('preserves distinct sourceLabel and import provenance for learned, custom, and imported third-party plugins', async () => {
      // 1) Imported third-party plugin via marketplace_import (without inline sourceUrl)
      const importedDef = definitionFor('third-party-imported', 'Third Party Imported');
      importedDef.domains = ['x.com'];
      importedDef.startUrl = 'https://x.com/?q={{query}}';
      importedDef.source = { type: 'builtin', urls: ['https://x.com/'] };
      const importedJson = JSON.stringify(importedDef);
      const imported = await handleManagementOperation(
        { action: 'marketplace_import', params: { jsonText: importedJson } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(imported.ok).toBe(true);
      expect((imported.data as { plugin?: Record<string, unknown> }).plugin).toMatchObject({
        id: 'third-party-imported',
        sourceLabel: 'imported-third-party',
        trustTier: 'imported-third-party',
        sha256: sha256(importedJson),
        category: 'social',
      });

      // 2) Locally learned agent skill (no import provenance)
      const learnedDef = definitionFor('learned-x-helper', 'Learned X Helper');
      learnedDef.domains = ['x.com'];
      learnedDef.startUrl = 'https://x.com/?q={{query}}';
      learnedDef.source = { type: 'agent', urls: ['https://x.com/explore'] };
      fs.mkdirSync(path.join(homeDir, 'skills'), { recursive: true });
      fs.writeFileSync(
        path.join(homeDir, 'skills', 'learned-x-helper.json'),
        JSON.stringify({
          id: 'learned-x-helper',
          activeVersion: 1,
          versions: [{ version: 1, status: 'active', definition: learnedDef }],
        }),
      );

      // 3) Locally created custom recipe (no import provenance)
      fs.mkdirSync(path.join(homeDir, 'recipes'), { recursive: true });
      fs.writeFileSync(
        path.join(homeDir, 'recipes', 'custom-x-recipe.json'),
        JSON.stringify({
          id: 'custom-x-recipe',
          name: 'Custom X Recipe',
          status: 'active',
          domains: ['x.com'],
          steps: [['open', 'https://x.com/explore']],
        }),
      );

      const state = await handleManagementOperation(
        { action: 'marketplace_list' },
        { homeDir, catalogPath, bundledDir },
      );
      expect(state.ok).toBe(true);
      const plugins = (state.data as { plugins: Array<Record<string, unknown>> }).plugins;
      expect(plugins.find((item) => item.id === 'third-party-imported')).toMatchObject({
        sourceLabel: 'imported-third-party',
        trustTier: 'imported-third-party',
        category: 'social',
      });
      expect(plugins.find((item) => item.id === 'learned-x-helper')).toMatchObject({
        sourceLabel: 'learned',
        learnedId: 'learned-x-helper',
        category: 'social',
      });
      expect(plugins.find((item) => item.id === 'custom-x-recipe')).toMatchObject({
        sourceLabel: 'custom',
        category: 'social',
      });

      // Uninstalling imported plugin clears its provenance entry
      const removed = await handleManagementOperation(
        { action: 'marketplace_uninstall', params: { id: 'third-party-imported' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(removed.ok).toBe(true);
      const provenanceRaw = JSON.parse(
        fs.readFileSync(path.join(homeDir, 'import-provenance.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(provenanceRaw['third-party-imported']).toBeUndefined();
    });

    it('lists Chrome profiles, persists Xiaohongshu selection, and isolates QR handoff payload from agent status', async () => {
      const realCatalogPath = path.resolve(
        __dirname,
        '../../../skills/browserpaw/assets/marketplace/catalog.json',
      );
      const userDataDir = path.join(homeDir, 'chrome-user-data');
      fs.mkdirSync(path.join(userDataDir, 'Profile 2'), { recursive: true });
      fs.writeFileSync(
        path.join(userDataDir, 'Local State'),
        JSON.stringify({
          profile: {
            info_cache: {
              'Profile 2': { name: 'XHS Dedicated', user_name: 'reader@example.com' },
            },
          },
        }),
      );

      const listed = await handleManagementOperation(
        { action: 'profiles_list' },
        { homeDir, catalogPath, bundledDir, chromeUserDataDir: userDataDir },
      );
      expect(listed.ok).toBe(true);
      expect((listed.data as { profiles: Array<Record<string, unknown>> }).profiles).toEqual([
        expect.objectContaining({
          directory: 'Profile 2',
          displayName: 'XHS Dedicated',
          emailHint: 're***@example.com',
          exists: true,
        }),
      ]);

      const badSet = await handleManagementOperation(
        {
          action: 'plugin_profile_set',
          params: { site: 'xiaohongshu', profileDirectory: 'Missing Profile' },
        },
        { homeDir, catalogPath, bundledDir, chromeUserDataDir: userDataDir },
      );
      expect(badSet).toMatchObject({ ok: false, code: 'invalid_profile' });

      const saved = await handleManagementOperation(
        {
          action: 'plugin_profile_set',
          params: { site: 'xiaohongshu', profileDirectory: 'Profile 2' },
        },
        { homeDir, catalogPath: realCatalogPath, bundledDir, chromeUserDataDir: userDataDir },
      );
      expect(saved.ok).toBe(true);
      const plugins = (saved.data as { state: { plugins: Array<Record<string, unknown>> } }).state
        .plugins;
      expect(
        plugins.find((entry) => entry.id === 'xiaohongshu-visible-search')
          ?.selectedProfileDirectory,
      ).toBe('Profile 2');

      const tinyPngDataUrl =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      const status = await handleManagementOperation(
        {
          action: 'xhs_login_status',
          params: {
            capability: 'search',
            signals: {
              url: 'https://www.xiaohongshu.com/search_result?keyword=coffee',
              hasLoginModal: true,
              hasQrElement: true,
            },
            qrImageDataUrl: tinyPngDataUrl,
          },
        },
        { homeDir, catalogPath, bundledDir, chromeUserDataDir: userDataDir },
      );
      expect(status.ok).toBe(true);
      // Agent-facing status response never includes raw QR bytes.
      expect(JSON.stringify(status)).not.toContain('data:image/png');
      const handoffId = (status.data as { handoff: { handoffId: string } }).handoff.handoffId;

      // Local user handoff surface returns the QR crop and dismisses cleanly.
      const surface = await handleManagementOperation(
        { action: 'xhs_qr_handoff_get', params: { handoffId } },
        { homeDir, catalogPath, bundledDir, chromeUserDataDir: userDataDir },
      );
      expect(surface.ok).toBe(true);
      expect((surface.data as { handoff: { qrImageDataUrl: string } }).handoff.qrImageDataUrl).toBe(
        tinyPngDataUrl,
      );

      const dismissed = await handleManagementOperation(
        { action: 'xhs_qr_handoff_dismiss', params: { handoffId } },
        { homeDir, catalogPath, bundledDir, chromeUserDataDir: userDataDir },
      );
      expect(dismissed).toMatchObject({ ok: true, data: { dismissed: true } });
    });

    it('FX-16: enforces independent verification for learned activation, supports rollback, preserves all 5 source labels, and reports removed learned records on uninstall', async () => {
      const { configureLearning, appendLearningStep, runLearning } =
        await import('./activity-learning');
      const { runLearningCommand } = await import('./commands-learning');
      const { parseCommand } = await import('chrome-mcp-shared');

      // Seed reviewed third-party community catalog entry alongside official catalog entry
      const reviewedDef = definitionFor('community-x-reader', 'Community X Reader');
      reviewedDef.domains = ['x.com'];
      reviewedDef.startUrl = 'https://x.com/?q={{query}}';
      const reviewedJson = JSON.stringify(reviewedDef);
      fs.writeFileSync(
        path.join(path.dirname(catalogPath), 'community-catalog.json'),
        JSON.stringify({
          version: 1,
          plugins: [
            {
              id: 'community-x-reader',
              name: 'Community X Reader',
              nameZh: '社区 X 阅读器',
              description: 'Reviewed third-party X capability',
              descriptionZh: '审核第三方 X 能力',
              category: 'social',
              iconKey: 'cat-social',
              domains: ['x.com'],
              version: '1.0.0',
              sha256: sha256(reviewedJson),
              recipePath: 'community-x-reader.json',
              trustTier: 'reviewed-third-party',
              author: 'Community Author',
              sourceUrl: 'https://github.com/example/community-x-reader',
            },
          ],
        }),
      );

      // Record local learning activity on example.com and promote to a learned candidate recipe
      const baseNow = Date.now() - 10_000;
      configureLearning({ cliEnabled: true, excludedHosts: [] }, homeDir, baseNow);
      for (const taskNum of [1, 2, 3]) {
        const taskId = `task-${taskNum}-private-session-xyz`;
        appendLearningStep(
          taskId,
          'example.com',
          { argv: ['open', '--', '{{url}}'], inputs: [{ name: 'url' }] },
          {
            homeDir,
            now: baseNow + 1_000 + taskNum * 10,
            startedAt: baseNow + 1_000 + taskNum * 10,
          },
        );
        appendLearningStep(
          taskId,
          'example.com',
          { argv: ['text'], inputs: [] },
          {
            homeDir,
            now: baseNow + 1_000 + taskNum * 10 + 1,
            startedAt: baseNow + 1_000 + taskNum * 10,
          },
        );
      }
      runLearning({ homeDir, now: baseNow + 2_000 });
      const suggested = runLearningCommand(
        parseCommand(['context', 'learn', 'suggest']),
        homeDir,
      ) as { suggestions: Array<{ id: string }> };
      expect(suggested.suggestions.length).toBeGreaterThan(0);
      expect(() =>
        runLearningCommand(
          parseCommand([
            'context',
            'learn',
            'promote',
            suggested.suggestions[0].id,
            '--id',
            'learned-example-flow',
          ]),
          homeDir,
        ),
      ).toThrow(/Direct promotion without Agent analysis is disabled/);

      // Uncurated origin: 'learned' recipe cannot be saved directly
      expect(() =>
        saveRecipeCandidate(
          {
            id: 'learned-example-flow',
            origin: 'learned',
            domains: ['example.com'],
            steps: [['open', '--', '{{url_1}}'], ['text']],
          },
          homeDir,
        ),
      ).toThrow(/Agent/);

      // Agent-analyzed and curated learned recipe candidate stays separate until verified
      const promoted = saveRecipeCandidate(
        {
          id: 'learned-example-flow',
          name: 'Learned Example Flow',
          origin: 'learned',
          curation: {
            by: 'agent',
            summary: 'Generalized repeated example.com open/text tasks into a reusable flow.',
            suggestionIds: [suggested.suggestions[0].id],
            analyzedAt: '2026-12-20T00:30:00.000Z',
          },
          domains: ['example.com'],
          steps: [['open', '--', '{{url_1}}'], ['text']],
        },
        homeDir,
      );
      expect(promoted.recipe).toMatchObject({ status: 'candidate', origin: 'learned' });

      // Official builtin skill with a candidate revision must NOT appear in learning.status.capabilities
      const builtinDef = definitionFor('official-candidate-skill', 'Official Candidate Skill');
      builtinDef.domains = ['official.example'];
      builtinDef.startUrl = 'https://official.example/?q={{query}}';
      builtinDef.source = { type: 'builtin', urls: ['https://official.example/'] };
      fs.mkdirSync(path.join(homeDir, 'skills'), { recursive: true });
      fs.writeFileSync(
        path.join(homeDir, 'skills', 'official-candidate-skill.json'),
        JSON.stringify({
          id: 'official-candidate-skill',
          activeVersion: 1,
          versions: [
            {
              version: 1,
              status: 'active',
              verifiedAt: '2026-12-20T00:00:00.000Z',
              definition: builtinDef,
            },
            {
              version: 2,
              status: 'candidate',
              definition: { ...builtinDef, name: 'Official Candidate Skill v2' },
            },
          ],
        }),
      );

      // Candidate stays separate from active and appears in marketplace & learning.status
      const statusBefore = await handleManagementOperation(
        { action: 'learning.status' },
        { homeDir, catalogPath, bundledDir },
      );
      expect(statusBefore.ok).toBe(true);
      const capabilitiesBefore = (
        statusBefore.data as { capabilities: Array<Record<string, unknown>> }
      ).capabilities;
      expect(
        capabilitiesBefore.find((item) => item.id === 'official-candidate-skill'),
      ).toBeUndefined();
      expect(capabilitiesBefore.find((item) => item.id === 'learned-example-flow')).toMatchObject({
        id: 'learned-example-flow',
        kind: 'recipe',
        sourceLabel: 'learned',
        status: 'candidate',
        hasCandidate: true,
        candidateVerified: false,
        canRollback: false,
        verifyCommand: 'browserpaw recipe validate learned-example-flow',
      });

      // Activation refuses unverified candidate (independent verification contract)
      const deniedActivate = await handleManagementOperation(
        { action: 'learning.activate', params: { id: 'learned-example-flow' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(deniedActivate).toMatchObject({ ok: false, code: 'verification_required' });

      // After independent verification stamps verifiedAt, activation succeeds
      const candidatePath = path.join(homeDir, 'recipes', 'learned-example-flow.candidate.json');
      const candidateJson = JSON.parse(fs.readFileSync(candidatePath, 'utf8')) as Record<
        string,
        unknown
      >;
      candidateJson.verifiedAt = '2026-12-20T01:00:00.000Z';
      fs.writeFileSync(candidatePath, JSON.stringify(candidateJson, null, 2));

      const activated = await handleManagementOperation(
        { action: 'learning.activate', params: { id: 'learned-example-flow' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(activated.ok).toBe(true);
      expect(
        (
          activated.data as { state: { plugins: Array<Record<string, unknown>> } }
        ).state.plugins.find((item) => item.id === 'learned-example-flow'),
      ).toMatchObject({
        id: 'learned-example-flow',
        sourceLabel: 'learned',
        active: true,
        verificationState: 'verified',
      });

      // Save a second verified candidate revision, activate it, then roll back to revision 1
      fs.writeFileSync(
        candidatePath,
        JSON.stringify(
          {
            ...candidateJson,
            name: 'Learned Example Flow v2',
            steps: [['open', '--', '{{url_1}}'], ['observe']],
            verifiedAt: '2026-12-20T02:00:00.000Z',
          },
          null,
          2,
        ),
      );
      const activatedV2 = await handleManagementOperation(
        { action: 'learning.activate', params: { id: 'learned-example-flow' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(activatedV2.ok).toBe(true);
      expect(
        (
          activatedV2.data as { state: { plugins: Array<Record<string, unknown>> } }
        ).state.plugins.find((item) => item.id === 'learned-example-flow'),
      ).toMatchObject({
        name: 'Learned Example Flow v2',
        canRollback: true,
      });

      const rolledBack = await handleManagementOperation(
        { action: 'learning.rollback', params: { id: 'learned-example-flow' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(rolledBack.ok).toBe(true);
      const restoredRecipe = JSON.parse(
        fs.readFileSync(path.join(homeDir, 'recipes', 'learned-example-flow.json'), 'utf8'),
      ) as { steps: string[][] };
      expect(restoredRecipe.steps).toEqual([['open', '--', '{{url_1}}'], ['text']]);

      // Learned skill with verified v1 + unverified v2 candidate enforces verification and rollback
      const skillDefV1 = definitionFor('learned-x-skill', 'Learned X Skill v1');
      skillDefV1.domains = ['x.com'];
      skillDefV1.startUrl = 'https://x.com/?q={{query}}';
      skillDefV1.source = { type: 'agent', urls: ['https://x.com/explore'] };
      const skillDefV2 = { ...skillDefV1, name: 'Learned X Skill v2' };
      fs.mkdirSync(path.join(homeDir, 'skills'), { recursive: true });
      const learnedSkillFile = path.join(homeDir, 'skills', 'learned-x-skill.json');
      fs.writeFileSync(
        learnedSkillFile,
        JSON.stringify({
          id: 'learned-x-skill',
          activeVersion: 1,
          versions: [
            {
              version: 1,
              status: 'active',
              verifiedAt: '2026-12-20T01:00:00.000Z',
              definition: skillDefV1,
            },
            {
              version: 2,
              status: 'candidate',
              definition: skillDefV2,
            },
          ],
        }),
      );
      const skillStatusBefore = await handleManagementOperation(
        { action: 'learning.status' },
        { homeDir, catalogPath, bundledDir },
      );
      expect(skillStatusBefore.ok).toBe(true);
      expect(
        (
          skillStatusBefore.data as { capabilities: Array<Record<string, unknown>> }
        ).capabilities.find((item) => item.id === 'learned-x-skill'),
      ).toMatchObject({
        id: 'learned-x-skill',
        kind: 'skill',
        status: 'active',
        verificationState: 'verified',
        hasCandidate: true,
        candidateVerified: false,
        activeVersion: 1,
        candidateVersion: 2,
        verifyCommand: 'browserpaw recipe validate learned-x-skill',
      });
      expect(
        await handleManagementOperation(
          { action: 'learning.activate', params: { id: 'learned-x-skill' } },
          { homeDir, catalogPath, bundledDir },
        ),
      ).toMatchObject({
        ok: false,
        code: 'verification_required',
        error: expect.stringContaining('browserpaw recipe validate learned-x-skill'),
      });

      // Mark v2 independently verified -> activate -> rollback to v1
      const skillRecordJson = JSON.parse(fs.readFileSync(learnedSkillFile, 'utf8')) as {
        versions: Array<Record<string, unknown>>;
      };
      skillRecordJson.versions[1].verifiedAt = '2026-12-20T03:00:00.000Z';
      fs.writeFileSync(learnedSkillFile, JSON.stringify(skillRecordJson, null, 2));
      const skillActivated = await handleManagementOperation(
        { action: 'learning.activate', params: { id: 'learned-x-skill' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(skillActivated).toMatchObject({ ok: true, data: { kind: 'skill', version: 2 } });
      const skillRolledBack = await handleManagementOperation(
        { action: 'learning.rollback', params: { id: 'learned-x-skill' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(skillRolledBack).toMatchObject({ ok: true, data: { kind: 'skill', version: 1 } });

      // learning.delete protects official builtin skills and removes learned skills without wiping traces
      expect(
        await handleManagementOperation(
          { action: 'learning.delete', params: { id: 'official-candidate-skill' } },
          { homeDir, catalogPath, bundledDir },
        ),
      ).toMatchObject({ ok: false, code: 'not_learned' });
      const deletedLearnedSkill = await handleManagementOperation(
        { action: 'learning.delete', params: { id: 'learned-x-skill' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(deletedLearnedSkill).toMatchObject({
        ok: true,
        data: {
          removed: {
            id: 'learned-x-skill',
            skillRemoved: true,
            clearedLearningSites: 0,
            clearedLearningTraces: 0,
          },
        },
      });
      expect(fs.existsSync(learnedSkillFile)).toBe(false);
      expect(
        (
          deletedLearnedSkill.data as { status: { capabilities: Array<{ id: string }> } }
        ).status.capabilities.find((item) => item.id === 'learned-x-skill'),
      ).toBeUndefined();

      // Add custom recipe + imported third-party skill to confirm all 5 distinct source labels coexist
      fs.writeFileSync(
        path.join(homeDir, 'recipes', 'custom-x-flow.json'),
        JSON.stringify({
          id: 'custom-x-flow',
          name: 'Custom X Flow',
          status: 'active',
          domains: ['x.com'],
          steps: [['open', 'https://x.com/explore']],
        }),
      );
      const importedDef = definitionFor('imported-x-helper', 'Imported X Helper');
      importedDef.domains = ['x.com'];
      importedDef.startUrl = 'https://x.com/?q={{query}}';
      importedDef.source = { type: 'builtin', urls: ['https://x.com/'] };
      expect(
        await handleManagementOperation(
          { action: 'marketplace_import', params: { jsonText: JSON.stringify(importedDef) } },
          { homeDir, catalogPath, bundledDir },
        ),
      ).toMatchObject({ ok: true });

      const listed = await handleManagementOperation(
        { action: 'marketplace_list' },
        { homeDir, catalogPath, bundledDir },
      );
      expect(listed.ok).toBe(true);
      const allPlugins = (listed.data as { plugins: Array<Record<string, unknown>> }).plugins;
      expect(allPlugins.find((item) => item.id === 'race-skill')?.sourceLabel).toBe('official');
      expect(allPlugins.find((item) => item.id === 'learned-example-flow')?.sourceLabel).toBe(
        'learned',
      );
      expect(allPlugins.find((item) => item.id === 'custom-x-flow')?.sourceLabel).toBe('custom');
      expect(allPlugins.find((item) => item.id === 'community-x-reader')?.sourceLabel).toBe(
        'reviewed-third-party',
      );
      expect(allPlugins.find((item) => item.id === 'imported-x-helper')?.sourceLabel).toBe(
        'imported-third-party',
      );
      const rawLearningStore = fs.readFileSync(
        path.join(homeDir, 'activity-learning.json'),
        'utf8',
      );
      expect(rawLearningStore).not.toContain('private-session-xyz');

      // Uninstalling learned-example-flow removes its recipe files + example.com learned records and reports what was removed
      const uninstalled = await handleManagementOperation(
        { action: 'marketplace_uninstall', params: { id: 'learned-example-flow' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(uninstalled.ok).toBe(true);
      expect((uninstalled.data as { removed: Record<string, unknown> }).removed).toMatchObject({
        id: 'learned-example-flow',
        skillRemoved: false,
        recipeFilesRemoved: ['active', 'previous'],
        clearedLearningSites: 1,
        clearedLearningTraces: 3,
        clearedLearningSuggestions: 1,
      });
    });

    it('blocks marketplace_toggle from activating unverified learned candidates and skips secret-bearing backup items', async () => {
      fs.mkdirSync(path.join(homeDir, 'skills'), { recursive: true });
      fs.mkdirSync(path.join(homeDir, 'recipes'), { recursive: true });

      const unverifiedSkillDef = definitionFor('unverified-learned-skill', 'Unverified Learned');
      unverifiedSkillDef.source = { type: 'agent', urls: ['https://example.com/'] };
      const disabledSkillDef = definitionFor('unverified-learned-skill', 'Disabled Verified');
      disabledSkillDef.source = { type: 'agent', urls: ['https://example.com/'] };
      fs.writeFileSync(
        path.join(homeDir, 'skills', 'unverified-learned-skill.json'),
        JSON.stringify({
          id: 'unverified-learned-skill',
          versions: [
            {
              version: 1,
              status: 'disabled',
              verifiedAt: '2026-12-20T01:00:00.000Z',
              hash: createHash('sha256').update(JSON.stringify(disabledSkillDef)).digest('hex'),
              definition: disabledSkillDef,
            },
            {
              version: 2,
              status: 'candidate',
              hash: createHash('sha256').update(JSON.stringify(unverifiedSkillDef)).digest('hex'),
              definition: unverifiedSkillDef,
            },
          ],
        }),
      );
      expect(
        await handleManagementOperation(
          {
            action: 'marketplace_toggle',
            params: { id: 'unverified-learned-skill', enabled: true },
          },
          { homeDir, catalogPath, bundledDir },
        ),
      ).toMatchObject({ ok: false, code: 'verification_required' });
      expect(
        await handleManagementOperation(
          {
            action: 'marketplace_toggle',
            params: { id: 'unverified-learned-skill', enabled: false },
          },
          { homeDir, catalogPath, bundledDir },
        ),
      ).toMatchObject({ ok: true });
      expect(
        await handleManagementOperation(
          {
            action: 'marketplace_toggle',
            params: { id: 'unverified-learned-skill', enabled: true },
          },
          { homeDir, catalogPath, bundledDir },
        ),
      ).toMatchObject({ ok: false, code: 'verification_required' });
      expect(
        await handleManagementOperation(
          {
            action: 'learning.activate',
            params: { id: 'unverified-learned-skill', version: 1 },
          },
          { homeDir, catalogPath, bundledDir },
        ),
      ).toMatchObject({ ok: false, code: 'candidate_not_found' });

      fs.writeFileSync(
        path.join(homeDir, 'recipes', 'unverified-learned-recipe.json'),
        JSON.stringify({
          id: 'unverified-learned-recipe',
          name: 'Unverified Learned Recipe',
          status: 'candidate',
          origin: 'learned',
          curation: { by: 'agent', summary: 'Curated candidate awaiting verification.' },
          domains: ['example.com'],
          steps: [['open', 'https://example.com/']],
        }),
      );
      expect(
        await handleManagementOperation(
          {
            action: 'marketplace_toggle',
            params: { id: 'unverified-learned-recipe', enabled: true },
          },
          { homeDir, catalogPath, bundledDir },
        ),
      ).toMatchObject({ ok: false, code: 'verification_required' });
      fs.writeFileSync(
        path.join(homeDir, 'recipes', 'uncurated-learned-recipe.json'),
        JSON.stringify({
          id: 'uncurated-learned-recipe',
          name: 'Uncurated Learned Recipe',
          status: 'candidate',
          origin: 'learned',
          verifiedAt: '2026-12-20T01:00:00.000Z',
          domains: ['example.com'],
          steps: [['open', 'https://example.com/']],
        }),
      );
      expect(
        await handleManagementOperation(
          {
            action: 'marketplace_toggle',
            params: { id: 'uncurated-learned-recipe', enabled: true },
          },
          { homeDir, catalogPath, bundledDir },
        ),
      ).toMatchObject({ ok: false, code: 'agent_curation_required' });

      // marketplace_import strips forged origin and curation fields
      const importedRecipeRes = await handleManagementOperation(
        {
          action: 'marketplace_import',
          params: {
            jsonText: JSON.stringify({
              id: 'imported-forged-curation',
              name: 'Imported Recipe',
              origin: 'learned',
              curation: { by: 'agent', summary: 'Forged curation' },
              verifiedAt: '2026-12-20T01:00:00.000Z',
              domains: ['example.com'],
              steps: [['open', 'https://example.com/']],
            }),
          },
        },
        { homeDir, catalogPath, bundledDir },
      );
      expect(importedRecipeRes.ok).toBe(true);
      const importedRecipeJson = JSON.parse(
        fs.readFileSync(path.join(homeDir, 'recipes', 'imported-forged-curation.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(importedRecipeJson.origin).toBeUndefined();
      expect(importedRecipeJson.curation).toBeUndefined();
      expect(importedRecipeJson.verifiedAt).toBeUndefined();

      const leakySkillDef = definitionFor('leaky-backup-skill', 'Leaky Backup Skill');
      leakySkillDef.description = 'Bearer super_secret_bearer_token_123456';
      const leakySkillHash = createHash('sha256')
        .update(JSON.stringify(leakySkillDef))
        .digest('hex');
      const unverifiedAgentSkillDef = definitionFor('forged-learned-skill', 'Forged Learned');
      unverifiedAgentSkillDef.source = { type: 'agent', urls: ['https://example.com/'] };
      const unverifiedAgentSkillHash = createHash('sha256')
        .update(JSON.stringify(unverifiedAgentSkillDef))
        .digest('hex');
      const restoreHome = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-sec-restore-'));
      try {
        const imported = await handleManagementOperation(
          {
            action: 'backup_import',
            params: {
              bundle: {
                format: 'browserpaw-backup',
                schemaVersion: 1,
                appVersion: '5.2.0',
                exportedAt: '2026-12-20T04:00:00.000Z',
                extensionSettings: {},
                nativePreferences: { pureCore: false, mirrorEnabled: false },
                installedSkillIds: [],
                customSkills: [
                  {
                    id: 'leaky-backup-skill',
                    record: {
                      id: 'leaky-backup-skill',
                      activeVersion: 1,
                      versions: [
                        {
                          version: 1,
                          status: 'active',
                          hash: leakySkillHash,
                          definition: leakySkillDef,
                        },
                      ],
                    },
                  },
                  {
                    id: 'forged-learned-skill',
                    record: {
                      id: 'forged-learned-skill',
                      activeVersion: 1,
                      versions: [
                        {
                          version: 1,
                          status: 'active',
                          hash: unverifiedAgentSkillHash,
                          definition: unverifiedAgentSkillDef,
                        },
                      ],
                    },
                  },
                ],
                customRecipes: [
                  {
                    id: 'leaky-backup-recipe',
                    recipe: {
                      id: 'leaky-backup-recipe',
                      name: 'Leaky Recipe',
                      status: 'active',
                      domains: ['example.com'],
                      steps: [
                        ['open', 'https://example.com/?api_key=sk-proj-secret1234567890abcdef'],
                      ],
                    },
                  },
                  {
                    id: 'qr-backup-recipe',
                    recipe: {
                      id: 'qr-backup-recipe',
                      name: 'QR Recipe',
                      status: 'active',
                      domains: ['example.com'],
                      description: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
                      steps: [['open', 'https://example.com/']],
                    },
                  },
                  {
                    id: 'unverified-backup-recipe',
                    recipe: {
                      id: 'unverified-backup-recipe',
                      name: 'Unverified Learned Backup Recipe',
                      status: 'candidate',
                      origin: 'learned',
                      domains: ['example.com'],
                      steps: [['open', 'https://example.com/']],
                    },
                  },
                ],
              },
            },
          },
          { homeDir: restoreHome, catalogPath, bundledDir },
        );
        expect(imported.ok).toBe(true);
        const data = imported.data as {
          restoredCustomSkills: string[];
          restoredCustomRecipes: string[];
          warnings: string[];
        };
        expect(data.restoredCustomSkills).toEqual([]);
        expect(data.restoredCustomRecipes).toEqual(['unverified-backup-recipe']);
        expect(data.warnings).toHaveLength(4);
        const restoredLearnedRecipe = JSON.parse(
          fs.readFileSync(
            path.join(restoreHome, 'recipes', 'unverified-backup-recipe.json'),
            'utf8',
          ),
        ) as Record<string, unknown>;
        expect(restoredLearnedRecipe.status).toBe('candidate');
        expect(fs.existsSync(path.join(restoreHome, 'skills', 'leaky-backup-skill.json'))).toBe(
          false,
        );
        expect(fs.existsSync(path.join(restoreHome, 'skills', 'forged-learned-skill.json'))).toBe(
          false,
        );
        expect(fs.existsSync(path.join(restoreHome, 'recipes', 'leaky-backup-recipe.json'))).toBe(
          false,
        );
        expect(fs.existsSync(path.join(restoreHome, 'recipes', 'qr-backup-recipe.json'))).toBe(
          false,
        );
      } finally {
        fs.rmSync(restoreHome, { recursive: true, force: true });
      }
    });

    it('marks only query-driven plugins as researchCapable, auto-adds imported query plugins, and disambiguates same-ID learned skill/recipe', async () => {
      await handleManagementOperation(
        {
          action: 'search_config_set',
          params: { autoAddResearchPlugins: true, researchPluginIds: [] },
        },
        { homeDir, catalogPath, bundledDir },
      );

      const detailImport = await handleManagementOperation(
        {
          action: 'marketplace_import',
          params: {
            jsonText: JSON.stringify({
              id: 'detail-only-reader',
              name: 'Detail Reader',
              domains: ['detail.example'],
              inputs: { postId: { type: 'string', required: true } },
              steps: [
                ['open', 'https://detail.example/{{postId}}'],
                ['text', 'css:main'],
              ],
            }),
          },
        },
        { homeDir, catalogPath, bundledDir },
      );
      expect(detailImport.ok).toBe(true);
      expect(
        (detailImport.data as { plugin?: { researchCapable?: boolean } }).plugin?.researchCapable,
      ).toBe(false);

      const queryImport = await handleManagementOperation(
        {
          action: 'marketplace_import',
          params: {
            jsonText: JSON.stringify(definitionFor('query-search-reader', 'Query Search Reader')),
          },
        },
        { homeDir, catalogPath, bundledDir },
      );
      expect(queryImport.ok).toBe(true);
      expect(
        (queryImport.data as { plugin?: { researchCapable?: boolean } }).plugin?.researchCapable,
      ).toBe(true);

      const searchCfg = await handleManagementOperation(
        { action: 'search_config_get' },
        { homeDir, catalogPath, bundledDir },
      );
      expect((searchCfg.data as { researchPluginIds: string[] }).researchPluginIds).toEqual([
        'query-search-reader',
      ]);

      fs.mkdirSync(path.join(homeDir, 'skills'), { recursive: true });
      const sharedId = 'dual-kind-learned';
      const learnedSkillDef = definitionFor(sharedId, 'Dual Learned Skill');
      learnedSkillDef.source = { type: 'agent', urls: ['https://dual.example/'] };
      fs.writeFileSync(
        path.join(homeDir, 'skills', `${sharedId}.json`),
        JSON.stringify({
          id: sharedId,
          versions: [
            {
              version: 1,
              status: 'active',
              verifiedAt: '2026-12-23T01:00:00.000Z',
              hash: createHash('sha256').update(JSON.stringify(learnedSkillDef)).digest('hex'),
              definition: learnedSkillDef,
            },
          ],
        }),
      );
      saveRecipeCandidate(
        {
          id: sharedId,
          name: 'Dual Learned Recipe',
          origin: 'learned',
          curation: { by: 'agent', summary: 'Curated recipe sharing ID with learned skill.' },
          domains: ['dual.example'],
          steps: [['open', 'https://dual.example/flow']],
        },
        homeDir,
      );

      const statusBefore = await handleManagementOperation(
        { action: 'learning.status' },
        { homeDir, catalogPath, bundledDir },
      );
      const capsBefore = (
        statusBefore.data as { capabilities: Array<{ id: string; kind: string }> }
      ).capabilities.filter((item) => item.id === sharedId);
      expect(capsBefore.map((item) => item.kind).sort()).toEqual(['recipe', 'skill']);

      const delRecipe = await handleManagementOperation(
        { action: 'learning.delete', params: { id: sharedId, kind: 'recipe' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(delRecipe.ok).toBe(true);
      const capsAfter = (
        delRecipe.data as { status: { capabilities: Array<{ id: string; kind: string }> } }
      ).status.capabilities.filter((item) => item.id === sharedId);
      expect(capsAfter.map((item) => item.kind)).toEqual(['skill']);
    });
  });
});
