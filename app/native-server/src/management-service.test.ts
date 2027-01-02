import { createHash } from 'node:crypto';
import * as dns from 'dns';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {
  parseCommand,
  type DiagnosticsTaskFilesPreviewPayload,
  type MarketplaceStatePayload,
} from 'chrome-mcp-shared';
import { profileHome } from './canvas-state';
import type { SkillDefinition } from './browser-skills';
import { appendEventLog, computeInsights, readRecentEvents } from './event-log';
import {
  getActiveManagementOperationCount,
  handleManagementOperation,
  parseInstallerProgress,
} from './management-service';
import { getGatewayTailscaleConfig } from './gateway-clients';
import { buildGatewayTailscaleStatus } from './gateway-tailscale';
import { NativeMessagingHost } from './native-messaging-host';
import { BrowserType, getBrowserConfig } from './scripts/browser-config';
import { manageInstallation } from './cli-setup';
import {
  capabilityChoicesPath,
  ensureInitialPreferences,
  getCapabilityChoice,
  setCapabilityChoice,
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
import { upsertWorkflow } from './workflow-store';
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

    it('counts distinct active days across pruning and estimates only measured text savings', () => {
      const activity = {
        type: 'command_completed',
        command: 'webfetch',
        ok: true,
        reducedTextBytes: 21,
      };
      const first = '2025-02-10T00:00:00Z';
      appendEventLog({ ...activity, ts: first });
      appendEventLog({ ...activity, ts: first, ok: false });
      appendEventLog({ ...activity, ts: first, command: 'click' });
      appendEventLog({
        ...activity,
        ts: '2025-02-14T20:03:00Z',
        command: 'observe',
        reducedTextBytes: 11,
      });
      expect(computeInsights(homeDir, 0)).toMatchObject({ usageDays: 2, estimatedTokensSaved: 8 });
      const file = path.join(homeDir, 'logs', 'telemetry-summary.json');
      const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
      delete legacy.usageDays;
      delete legacy.reducedTextBytes;
      fs.writeFileSync(file, JSON.stringify(legacy));
      expect(computeInsights(homeDir, 0)).toMatchObject({ usageDays: 2, estimatedTokensSaved: 0 });
      for (let index = 0; index < 90; index += 1) {
        appendEventLog({ ...activity, ts: new Date(Date.UTC(2025, 2, 1 + index)).toISOString() });
      }
      expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).daily)).toHaveLength(90);
      expect(computeInsights(homeDir, 0)).toMatchObject({
        usageDays: 92,
        estimatedTokensSaved: 472,
      });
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
    it('defaults to official discovery and preserves valid HTTPS mirror bases', () => {
      expect(readNativePreferences(homeDir)).toEqual({
        autoDiscoverOfficialPlugins: true,
        pureCore: false,
        mirrorEnabled: false,
      });
      const preferences = writeNativePreferences(homeDir, {
        pureCore: true,
        mirrorEnabled: true,
        customMirrorBase: 'https://mirror.example.com/base/',
      });
      expect(preferences).toEqual({
        autoDiscoverOfficialPlugins: false,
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

    it('enables official discovery on fresh setup and upgrade', () => {
      expect(ensureInitialPreferences(homeDir, false)).toEqual({
        autoDiscoverOfficialPlugins: true,
        pureCore: false,
        mirrorEnabled: false,
      });
      const upgradeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-upgrade-'));
      try {
        expect(ensureInitialPreferences(upgradeHome, true)).toEqual({
          autoDiscoverOfficialPlugins: true,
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
        { id: 'demo-skill', sha256: sha256(JSON.stringify(definition)) },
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
      official.plugins[0].sha256 = sha256('other release');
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
      const disabled = await handleManagementOperation(
        { action: 'marketplace_toggle', params: { id: 'community-reader', enabled: false } },
        { homeDir },
      );
      expect(disabled.data).toMatchObject({
        plugin: {
          disabled: true,
          trustTier: 'reviewed-third-party',
          verificationState: 'verified',
        },
      });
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

      fs.writeFileSync(
        path.join(cacheDir, 'catalog.json'),
        JSON.stringify({
          ...fullCatalog,
          updatedAt: Date.now(),
          plugins: fullCatalog.plugins.map((entry) =>
            entry.id === 'x-search-thread'
              ? { ...entry, version: '5.2.2', sha256: '2'.repeat(64) }
              : entry,
          ),
        }),
      );
      const independentUpgrade = await handleManagementOperation(
        { action: 'marketplace_list' },
        { homeDir },
      );
      const upgradedEntry = (
        independentUpgrade.data as {
          plugins: Array<{ id: string; version: string; sha256: string }>;
        }
      ).plugins.find((entry) => entry.id === 'x-search-thread');
      expect(upgradedEntry?.version).toBe('5.2.2');
      expect(upgradedEntry?.sha256).toBe('2'.repeat(64));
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
      expect(disabled.data).toMatchObject({
        plugin: { installed: true, active: false, disabled: true, verificationState: 'verified' },
      });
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
        { id: 'demo-skill', sha256: sha256(JSON.stringify(definitionFor('demo-skill'))) },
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

    it.each(['valid', 'missing', 'corrupt'])(
      'disables legacy clean-out without modifying any file with a %s ledger',
      async (ledger) => {
        const file = path.join(homeDir, 'tasks.json');
        if (ledger === 'missing') fs.unlinkSync(file);
        if (ledger === 'corrupt') fs.writeFileSync(file, '{not-json');
        writeOutBucket('unknown', 'export.pdf', 45);
        fs.writeFileSync(path.join(homeDir, 'out', 'loose.txt'), 'keep');
        const snapshot = () =>
          fs
            .readdirSync(homeDir, { recursive: true, encoding: 'utf8' })
            .sort()
            .map((name) => {
              const target = path.join(homeDir, name);
              const stat = fs.lstatSync(target);
              return [
                name,
                stat.ino,
                stat.mtimeMs,
                stat.isFile() && sha256(fs.readFileSync(target)),
              ];
            });
        const before = snapshot();
        const result = await handleManagementOperation(
          { action: 'diagnostics_clean_out', params: { confirmed: true } },
          { homeDir },
        );
        expect(result).toEqual({
          ok: false,
          code: 'legacy_clean_out_disabled',
          error: 'Legacy clean-out is disabled. Update to split cache and task-file cleanup.',
        });
        expect(snapshot()).toEqual(before);
      },
    );

    function scoped(profileScope: string) {
      return {
        homeDir,
        host: { getCanvasIdentity: () => ({ profileScope }) } as NativeMessagingHost,
      };
    }

    function setTask(id: string, status: string) {
      const file = path.join(homeDir, 'tasks.json');
      const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
      ledger.tasks[id] = { ...ledger.tasks['task-active'], id, status };
      fs.writeFileSync(file, JSON.stringify(ledger));
    }

    async function taskPreview(profile = 'one') {
      const response = await handleManagementOperation(
        { action: 'diagnostics_task_files_preview' },
        scoped(profile),
      );
      expect(response.ok).toBe(true);
      return response.data as DiagnosticsTaskFilesPreviewPayload;
    }

    function deleteTasks(preview: DiagnosticsTaskFilesPreviewPayload, profile = 'one', extra = {}) {
      return handleManagementOperation(
        {
          action: 'diagnostics_task_files_delete',
          params: {
            previewId: preview.previewId,
            opaqueIds: preview.items.filter((item) => item.deletable).map((item) => item.opaqueId),
            confirmed: true,
            ...extra,
          },
        },
        scoped(profile),
      );
    }

    it('counts only allowlisted cache files and clears the current profile without network or task access', async () => {
      const network = jest.spyOn(https, 'request');
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      const cache = path.join(homeDir, 'marketplace-cache');
      fs.mkdirSync(cache);
      for (const name of ['catalog.json', 'community-catalog.json', 'unrelated.json'])
        fs.writeFileSync(path.join(cache, name), 'abc');
      const icon = JSON.stringify({
        version: 1,
        entries: {
          'example.com': { at: Date.now(), payload: { domain: 'example.com', source: 'none' } },
        },
      });
      for (const scope of ['one', 'two']) {
        fs.mkdirSync(profileHome(homeDir, scope), { recursive: true });
        fs.writeFileSync(path.join(profileHome(homeDir, scope), 'site-icons.json'), icon);
      }
      const result = await handleManagementOperation(
        { action: 'diagnostics_cache_preview' },
        scoped('one'),
      );
      expect(result.data).toMatchObject({
        profileScope: 'one',
        totalDiskBytes: icon.length + 6,
        categories: [
          {
            id: 'site_icons',
            scope: 'profile',
            countUnit: 'entries',
            count: 1,
            diskBytes: icon.length,
          },
          {
            id: 'marketplace_catalog',
            scope: 'global',
            countUnit: 'files',
            count: 2,
            diskBytes: 6,
          },
        ],
        memoryCache: { entries: 0, excludedFromDisk: true },
      });
      for (const params of [
        {},
        { categories: [] },
        { categories: ['site_icons', 'out'] },
        { categories: ['../out'] },
        { categories: ['site_icons'], path: '/out' },
      ]) {
        expect(
          await handleManagementOperation(
            { action: 'diagnostics_cache_clear', params },
            scoped('one'),
          ),
        ).toMatchObject({ ok: false, code: 'invalid_params' });
      }
      const reads = jest.spyOn(fs, 'readdirSync');
      const cleared = await handleManagementOperation(
        {
          action: 'diagnostics_cache_clear',
          params: { categories: ['site_icons', 'marketplace_catalog'] },
        },
        scoped('one'),
      );
      expect(cleared.data).toMatchObject({
        freedBytes: icon.length + 6,
        removedFiles: 3,
        preview: { totalDiskBytes: 0 },
      });
      expect(
        reads.mock.calls.some(([dir]) => String(dir).includes(path.join(homeDir, 'out'))),
      ).toBe(false);
      expect(fs.readdirSync(cache)).toEqual(['unrelated.json']);
      expect(
        fs.readFileSync(path.join(profileHome(homeDir, 'two'), 'site-icons.json'), 'utf8'),
      ).toBe(icon);
      expect(fs.readdirSync(path.join(homeDir, 'out')).sort()).toEqual([
        'task-active',
        'task-stale',
      ]);
      expect(network).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('reports partial unlink failures and skips cache links without inflating reclaimed bytes', async () => {
      const icon = path.join(homeDir, 'site-icons.json');
      const cache = path.join(homeDir, 'marketplace-cache');
      fs.mkdirSync(cache);
      fs.writeFileSync(icon, 'blocked');
      fs.writeFileSync(path.join(cache, 'catalog.json'), 'ok');
      fs.symlinkSync(
        path.join(homeDir, 'out'),
        path.join(cache, 'community-catalog.json'),
        'junction',
      );
      const unlink = fs.unlinkSync;
      jest.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
        if (file === icon) throw Object.assign(new Error('File busy'), { code: 'EBUSY' });
        unlink(file);
      });
      const cleared = await handleManagementOperation(
        {
          action: 'diagnostics_cache_clear',
          params: { categories: ['site_icons', 'marketplace_catalog'] },
        },
        { homeDir },
      );
      expect(cleared.data).toMatchObject({
        freedBytes: 2,
        removedFiles: 1,
        categories: [
          {
            id: 'site_icons',
            freedBytes: 0,
            removedFiles: 0,
            error: expect.stringContaining('site-icons.json'),
          },
          { id: 'marketplace_catalog', freedBytes: 2, removedFiles: 1 },
        ],
        preview: { totalDiskBytes: 7 },
      });
      expect(fs.lstatSync(path.join(cache, 'community-catalog.json')).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(icon, 'utf8')).toBe('blocked');
    });

    it('skips in-flight catalog and icon writes and counts resident entries separately', async () => {
      mockMirror('unavailable', 503);
      const icon = handleManagementOperation(
        { action: 'site_icon_fetch', params: { domain: 'example.com' } },
        scoped('one'),
      );
      const catalog = handleManagementOperation({ action: 'marketplace_refresh' }, scoped('one'));
      const clear = () =>
        handleManagementOperation(
          {
            action: 'diagnostics_cache_clear',
            params: { categories: ['site_icons', 'marketplace_catalog'] },
          },
          scoped('one'),
        );
      const busy = await clear();
      await Promise.all([icon, catalog]);
      expect(busy.data).toMatchObject({
        freedBytes: 0,
        categories: [
          { id: 'site_icons', skippedReason: expect.any(String) },
          { id: 'marketplace_catalog', skippedReason: expect.any(String) },
        ],
      });
      const preview = await handleManagementOperation(
        { action: 'diagnostics_cache_preview' },
        scoped('one'),
      );
      expect(preview.data).toMatchObject({ memoryCache: { entries: 1, excludedFromDisk: true } });
      expect((await clear()).data).toMatchObject({ preview: { memoryCache: { entries: 0 } } });
    });

    it('protects active, paused, unowned, loose, linked and workflow-referenced outputs across profiles', async () => {
      setTask('task-stale', 'finished');
      for (const id of ['cancelled-task', 'paused-task', 'linked-task', 'referenced-task']) {
        setTask(id, id === 'paused-task' ? 'paused' : 'cancelled');
        writeOutBucket(id, 'screenshot.png', 10);
      }
      const out = path.join(homeDir, 'out');
      fs.symlinkSync(out, path.join(out, 'linked-task', 'loop'), 'junction');
      writeOutBucket('unknown', 'result.json', 12);
      fs.writeFileSync(path.join(out, 'loose.txt'), 'keep');
      const other = profileHome(homeDir, 'two');
      fs.mkdirSync(other, { recursive: true });
      fs.writeFileSync(
        path.join(other, 'workflows.json'),
        JSON.stringify({
          workflows: [{ steps: [{ receipt: { taskId: 'referenced-task' } }] }],
        }),
      );
      const preview = await taskPreview();
      expect(preview.deletableBytes).toBe(74);
      expect(
        preview.items
          .filter((item) => item.deletable)
          .map((item) => item.taskId)
          .sort(),
      ).toEqual(['cancelled-task', 'task-stale']);
      expect(preview.items).toHaveLength(8);
      expect(
        preview.items.find((item) => item.taskId === 'referenced-task')?.protectedReason,
      ).toMatch(/workflow/);
      expect(JSON.stringify(preview)).not.toContain(homeDir);
      expect((await deleteTasks(preview)).data).toMatchObject({
        freedBytes: 74,
        removedFiles: 2,
        skipped: [],
        failed: [],
        preview: { deletableBytes: 0 },
      });
      expect(fs.readdirSync(out).sort()).toEqual([
        'linked-task',
        'loose.txt',
        'paused-task',
        'referenced-task',
        'task-active',
        'unknown',
      ]);
      expect((await deleteTasks(preview)).ok).toBe(false);
    });

    it.each(['missing', 'corrupt', 'unknown-status', 'unreadable'])(
      'fails closed with a %s task ledger without quarantine',
      async (mode) => {
        const file = path.join(homeDir, 'tasks.json');
        if (mode === 'unknown-status') setTask('task-stale', 'archived');
        else if (mode === 'corrupt') fs.writeFileSync(file, '{bad');
        else {
          fs.unlinkSync(file);
          if (mode === 'unreadable') fs.mkdirSync(file);
        }
        const preview = await taskPreview();
        expect(preview).toMatchObject({
          ledgerUnavailable: true,
          deletableBytes: 0,
          protectedBytes: 192,
        });
        expect(
          preview.items.every(
            (item) => !item.deletable && item.protectedReason === 'ledger_unavailable',
          ),
        ).toBe(true);
        expect(fs.readdirSync(homeDir).some((name) => name.includes('.corrupt.'))).toBe(false);
        if (mode === 'corrupt') expect(fs.readFileSync(file, 'utf8')).toBe('{bad');
      },
    );

    it('requires explicit confirmation and a valid single-use selection scoped to home, profile and time', async () => {
      setTask('task-stale', 'finished');
      const preview = await taskPreview();
      for (const extra of [
        { confirmed: false },
        { opaqueIds: [] },
        { opaqueIds: ['task-stale'] },
        { path: '../out' },
      ])
        expect((await deleteTasks(preview, 'one', extra)).ok).toBe(false);
      expect((await deleteTasks(preview, 'two')).ok).toBe(false);
      const now = Date.now();
      jest.spyOn(Date, 'now').mockReturnValue(now + 16 * 60_000);
      expect((await deleteTasks(preview)).ok).toBe(false);
      expect(fs.existsSync(path.join(homeDir, 'out', 'task-stale'))).toBe(true);
    });

    it.each(['active', 'cancelled', 'workflow', 'corrupt-workflow', 'replaced', 'link'])(
      'rechecks %s changes before deleting each selected task',
      async (change) => {
        setTask('task-stale', 'finished');
        const preview = await taskPreview();
        const dir = path.join(homeDir, 'out', 'task-stale');
        const request = path.join(dir, fs.readdirSync(dir)[0]);
        if (change === 'active' || change === 'cancelled') setTask('task-stale', change);
        if (change === 'workflow')
          fs.writeFileSync(
            path.join(homeDir, 'workflows.json'),
            JSON.stringify({ workflows: [{ outputs: [path.join(request, 'result.json')] }] }),
          );
        if (change === 'corrupt-workflow')
          fs.writeFileSync(path.join(homeDir, 'workflows.json'), '{bad');
        if (change === 'replaced') {
          fs.renameSync(path.join(request, 'result.json'), path.join(homeDir, 'old.json'));
          writeOutBucket('task-stale', 'result.json', 64);
        }
        if (change === 'link') {
          fs.renameSync(request, path.join(homeDir, 'old'));
          fs.symlinkSync(path.join(homeDir, 'old'), request, 'junction');
        }
        expect((await deleteTasks(preview)).data).toMatchObject({
          freedBytes: 0,
          removedFiles: 0,
          deleted: [],
          failed: [],
          skipped: [{ reason: expect.any(String) }],
        });
        expect(fs.statSync(path.join(request, 'result.json')).size).toBe(64);
      },
    );

    it('keeps connection diagnostics independent of corrupt ledgers and output directories', async () => {
      fs.writeFileSync(path.join(homeDir, 'tasks.json'), '{not-json');
      const reads = jest.spyOn(fs, 'readdirSync');
      const summary = await handleManagementOperation(
        { action: 'diagnostics_summary' },
        { homeDir },
      );
      expect(summary).toMatchObject({
        ok: true,
        data: {
          extensionConnected: false,
          serverStatusMeasured: false,
          checkedAt: expect.any(String),
          nodes: [
            { id: 'extension', status: 'failed' },
            { id: 'nativeHost', evidenceSource: 'fallback' },
            { id: 'cli', status: 'unchecked', evidenceSource: 'unchecked' },
          ],
        },
      });
      expect(summary.data).not.toHaveProperty('outCache');
      expect(reads.mock.calls.some(([dir]) => dir === path.join(homeDir, 'out'))).toBe(false);
    });

    it('distinguishes disconnect, unreachable port, build mismatch, intentional pause, and healthy doctor states', async () => {
      const previousSyncDir = process.env.BROWSERPAW_EXTENSION_SYNC_DIR;
      delete process.env.BROWSERPAW_EXTENSION_SYNC_DIR;
      try {
        const disconnected = await handleManagementOperation(
          { action: 'diagnostics_doctor', params: {} },
          { homeDir },
        );
        expect(disconnected.ok).toBe(false);
        expect(disconnected.code).toBe('extension_disconnected');

        const mockServer = { port: 12307, isRunning: true, instanceId: 'inst-1' } as any;
        const makeHost = (doctorPayload: Record<string, unknown>) =>
          ({
            isConnected: true,
            sendRequestToExtensionAndWait: jest.fn().mockResolvedValue({
              status: 'success',
              data: {
                content: [{ type: 'text', text: JSON.stringify(doctorPayload) }],
              },
            }),
          }) as any;

        // Port unreachable / doctor healthy: false MUST NOT return healthy: true
        const unreachable = await handleManagementOperation(
          { action: 'diagnostics_doctor', params: {} },
          {
            homeDir,
            server: mockServer,
            host: makeHost({
              success: true,
              healthy: false,
              serverStatus: 'unreachable',
              buildId: 'paw-same',
              checks: [{ name: 'Native Server Port (12307)', status: 'fail', detail: 'offline' }],
            }),
          },
        );
        expect(unreachable.ok).toBe(true);
        expect(unreachable.data).toMatchObject({
          connectionOk: false,
          checksPassed: false,
          healthy: false,
          serverStatus: 'unreachable',
          serverStatusMeasured: true,
          checkedAt: expect.any(String),
          nodes: [
            { id: 'extension', evidenceSource: 'measured' },
            { id: 'nativeHost', status: 'failed', evidenceSource: 'measured' },
            { id: 'cli', status: 'unchecked', evidenceSource: 'unchecked' },
          ],
          failedChecks: ['Native Server Port (12307)'],
        });

        // Build mismatch MUST fail healthy even if extension checks passed
        const extDir = path.join(homeDir, 'extension');
        fs.mkdirSync(extDir, { recursive: true });
        fs.writeFileSync(
          path.join(extDir, 'browserpaw-build.json'),
          JSON.stringify({ buildId: 'paw-expected' }),
        );
        const mismatch = await handleManagementOperation(
          { action: 'diagnostics_doctor', params: {} },
          {
            homeDir,
            server: mockServer,
            host: makeHost({
              success: true,
              healthy: true,
              serverStatus: 'connected',
              buildId: 'paw-stale',
              checks: [{ name: 'Native Server Port (12307)', status: 'pass' }],
            }),
          },
        );
        expect(mismatch.ok).toBe(true);
        expect(mismatch.data).toMatchObject({
          connectionOk: true,
          buildMismatch: true,
          buildComparison: 'mismatch',
          nodes: [
            { id: 'extension', status: 'degraded' },
            { id: 'nativeHost', status: 'ok' },
            { id: 'cli', status: 'unchecked' },
          ],
          expectedBuildId: 'paw-expected',
          checksPassed: false,
          healthy: false,
        });

        const fallback = await handleManagementOperation(
          { action: 'diagnostics_doctor' },
          { homeDir, server: mockServer, host: makeHost({ healthy: true }) },
        );
        expect(fallback.data).toMatchObject({
          serverStatusMeasured: false,
          diagnostics: { serverStatusMeasured: false },
          nodes: [
            { id: 'extension', evidenceSource: 'measured' },
            { id: 'nativeHost', evidenceSource: 'fallback' },
            { id: 'cli', status: 'unchecked', evidenceSource: 'unchecked' },
          ],
        });

        // Intentional user pause / cursor off with matching build MUST stay healthy
        const intentionalOff = await handleManagementOperation(
          { action: 'diagnostics_doctor', params: {} },
          {
            homeDir,
            server: mockServer,
            host: makeHost({
              success: true,
              healthy: true,
              serverStatus: 'connected',
              buildId: 'paw-expected',
              controlState: 'persistent_paused',
              cursorMode: 'off',
              checks: [
                { name: 'Native Server Port (12307)', status: 'pass' },
                { name: 'Agent Automation Switch', status: 'info' },
                { name: 'Virtual Cursor Engine', status: 'info' },
              ],
            }),
          },
        );
        expect(intentionalOff.ok).toBe(true);
        expect(intentionalOff.data).toMatchObject({
          connectionOk: true,
          buildMismatch: false,
          buildComparison: 'match',
          checksPassed: true,
          healthy: true,
          failedChecks: [],
        });
      } finally {
        if (previousSyncDir !== undefined) {
          process.env.BROWSERPAW_EXTENSION_SYNC_DIR = previousSyncDir;
        }
      }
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

    it('starts fresh setups and upgrades with official discovery enabled', async () => {
      const sourceDir = makeSetupSource();
      try {
        await manageInstallation(
          parseCommand(['setup', '--browser', 'chromium', '--no-skill']),
          requestedHost,
          sourceDir,
        );
        expect(readNativePreferences(homeDir)).toMatchObject({
          autoDiscoverOfficialPlugins: true,
          pureCore: false,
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
              autoDiscoverOfficialPlugins: true,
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
            data: {
              preferences: {
                autoDiscoverOfficialPlugins: true,
                pureCore: false,
                mirrorEnabled: false,
              },
            },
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

    it('fetches verified site icons for permitted public domains, enforces sitePolicy & redirects, caches per profile, and rejects unsafe SVG', async () => {
      const invalidHost = await handleManagementOperation(
        { action: 'site_icon_fetch', params: { domain: 'unlisted.invalid' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(invalidHost).toMatchObject({ ok: false, code: 'invalid_domain' });

      const blockedByPolicy = await handleManagementOperation(
        {
          action: 'site_icon_fetch',
          params: {
            domain: 'docs.python.org',
            sitePolicy: { mode: 'blocklist', hosts: ['python.org'] },
          },
        },
        { homeDir, catalogPath, bundledDir },
      );
      expect(blockedByPolicy).toMatchObject({ ok: false, code: 'domain_not_allowed' });

      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
      const unsafeSvg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      );
      const httpsSpy = jest.spyOn(https, 'request').mockImplementation(((
        url: any,
        _options: any,
        callback: any,
      ) => {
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
            if (urlText === 'https://redirect.example.org/') {
              response.statusCode = 302;
              response.headers = { location: 'https://blocked.example.net/icon.png' };
              callback(response);
              response.emit('end');
              return;
            }
            if (urlText === 'https://docs.python.org/') {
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

      const redirectDenied = await handleManagementOperation(
        {
          action: 'site_icon_fetch',
          params: {
            domain: 'redirect.example.org',
            sitePolicy: { mode: 'blocklist', hosts: ['blocked.example.net'] },
          },
        },
        { homeDir, catalogPath, bundledDir },
      );
      expect(redirectDenied).toMatchObject({ ok: false, code: 'domain_not_allowed' });

      const fetched = await handleManagementOperation(
        { action: 'site_icon_fetch', params: { domain: 'docs.python.org' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(fetched.ok).toBe(true);
      expect(fetched.data).toMatchObject({
        domain: 'docs.python.org',
        mimeType: 'image/png',
        source: 'homepage',
      });
      expect((fetched.data as { dataUrl?: string }).dataUrl).toMatch(/^data:image\/png;base64,/);
      const callsAfterFirst = httpsSpy.mock.calls.length;
      const cached = await handleManagementOperation(
        { action: 'site_icon_fetch', params: { domain: 'docs.python.org' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(cached.ok).toBe(true);
      expect(httpsSpy.mock.calls.length).toBe(callsAfterFirst);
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
      const importedJson = JSON.stringify({
        ...importedDef,
        curation: { by: 'agent', summary: 'Forged review' },
      });
      const imported = await handleManagementOperation(
        { action: 'marketplace_import', params: { jsonText: importedJson } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(imported.ok).toBe(true);
      expect(
        fs.readFileSync(path.join(homeDir, 'skills', 'third-party-imported.json'), 'utf8'),
      ).not.toContain('Forged review');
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
      expect((saved.data as { profileStatuses?: Record<string, unknown> }).profileStatuses).toEqual(
        {
          xiaohongshu: { ok: true },
        },
      );

      const scopedSave = await handleManagementOperation(
        {
          action: 'plugin_profile_set',
          params: { site: 'xiaohongshu', profileDirectory: 'Profile 2' },
        },
        {
          homeDir,
          catalogPath: realCatalogPath,
          bundledDir,
          chromeUserDataDir: userDataDir,
          host: {
            getCanvasIdentity: () => ({
              profileScope: 'scope-a',
              connected: true,
              browserInstanceId: 'inst-1',
            }),
          } as unknown as NativeMessagingHost,
        },
      );
      expect(scopedSave.ok).toBe(true);
      expect(JSON.stringify(scopedSave.data)).not.toContain('scopeDigest');
      const mismatchedList = await handleManagementOperation(
        { action: 'profiles_list' },
        {
          homeDir,
          catalogPath: realCatalogPath,
          bundledDir,
          chromeUserDataDir: userDataDir,
          host: {
            getCanvasIdentity: () => ({
              profileScope: 'scope-b',
              connected: true,
              browserInstanceId: 'inst-2',
            }),
          } as unknown as NativeMessagingHost,
        },
      );
      expect(mismatchedList.ok).toBe(true);
      expect(
        (
          mismatchedList.data as {
            profileStatuses?: Record<string, { ok: boolean; code?: string }>;
          }
        ).profileStatuses?.xiaohongshu,
      ).toMatchObject({ ok: false, code: 'profile_unavailable' });
      expect(JSON.stringify(mismatchedList.data)).not.toContain('scopeDigest');
      const rebound = await handleManagementOperation(
        {
          action: 'plugin_profile_set',
          params: { site: 'xiaohongshu', profileDirectory: 'Profile 2' },
        },
        {
          homeDir,
          catalogPath: realCatalogPath,
          bundledDir,
          chromeUserDataDir: userDataDir,
          host: {
            getCanvasIdentity: () => ({
              profileScope: 'scope-b',
              connected: true,
              browserInstanceId: 'inst-2',
            }),
          } as unknown as NativeMessagingHost,
        },
      );
      expect(
        (rebound.data as { profileStatuses?: Record<string, { ok: boolean }> }).profileStatuses
          ?.xiaohongshu,
      ).toEqual({ ok: true });

      const tinyPngDataUrl =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      const missingScopeStatus = await handleManagementOperation(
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
      expect(missingScopeStatus.ok).toBe(true);
      expect(
        (missingScopeStatus.data as { outcome: { ok: boolean; code?: string }; handoff: unknown })
          .outcome,
      ).toMatchObject({ ok: false, code: 'profile_unavailable' });
      expect((missingScopeStatus.data as { handoff: unknown }).handoff).toBeNull();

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
        {
          homeDir,
          catalogPath,
          bundledDir,
          chromeUserDataDir: userDataDir,
          host: {
            getCanvasIdentity: () => ({
              profileScope: 'scope-b',
              connected: true,
              browserInstanceId: 'inst-2',
            }),
          } as unknown as NativeMessagingHost,
        },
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
      // Record a workflow referencing the learned skill so status & delete report it
      upsertWorkflow(homeDir, {
        id: 'wf-using-learned',
        name: 'Research Using Learned Skill',
        steps: [
          {
            id: 's1',
            label: 'Collect',
            pluginId: 'learned-x-skill',
            kind: 'skill',
            status: 'pending',
          },
        ],
      });
      const configuredHandoff = await handleManagementOperation(
        { action: 'learning.configure', params: { handoffMode: 'idle_auto' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(configuredHandoff).toMatchObject({
        ok: true,
        data: { settings: { handoffMode: 'idle_auto' } },
      });
      expect(configuredHandoff.data).not.toHaveProperty('claimSummary.idleAutoAuthorized', true);
      const statusWithWorkflow = await handleManagementOperation(
        { action: 'learning.status', params: {} },
        { homeDir, catalogPath, bundledDir },
      );
      expect(
        (
          statusWithWorkflow.data as {
            capabilities: Array<{ id: string; affectedWorkflows?: Array<{ id: string }> }>;
          }
        ).capabilities.find((item) => item.id === 'learned-x-skill')?.affectedWorkflows,
      ).toEqual([{ id: 'wf-using-learned', title: 'Research Using Learned Skill' }]);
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
            affectedWorkflowIds: ['wf-using-learned'],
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
      const sharedRecipe = {
        id: sharedId,
        name: 'Dual Learned Recipe',
        origin: 'learned',
        status: 'candidate',
        curation: { by: 'agent', summary: 'Curated recipe sharing ID with learned skill.' },
        domains: ['dual.example'],
        steps: [['open', 'https://dual.example/flow']],
      };
      expect(() => saveRecipeCandidate(sharedRecipe, homeDir)).toThrow(/distinct ID/);
      fs.mkdirSync(path.join(homeDir, 'recipes'), { recursive: true });
      const candidateFile = path.join(homeDir, 'recipes', `${sharedId}.candidate.json`);
      fs.writeFileSync(candidateFile, JSON.stringify(sharedRecipe));
      const statusBefore = await handleManagementOperation(
        { action: 'learning.status' },
        { homeDir, catalogPath, bundledDir },
      );
      const capsBefore = (
        statusBefore.data as { capabilities: Array<{ id: string; kind: string }> }
      ).capabilities.filter((item) => item.id === sharedId);
      expect(capsBefore.map((item) => item.kind).sort()).toEqual(['recipe', 'skill']);

      expect(capsBefore.find((item) => item.kind === 'recipe')).toMatchObject({
        verifyCommand: `browserpaw recipe validate ${sharedId} --kind recipe`,
      });
      for (const action of [
        'learning.activate',
        'learning.rollback',
        'learning.delete',
        'marketplace_uninstall',
        'marketplace_toggle',
      ] as const) {
        for (const kind of [undefined, 'invalid']) {
          expect(
            await handleManagementOperation(
              { action, params: { id: sharedId, kind, enabled: false } },
              { homeDir, catalogPath, bundledDir },
            ),
          ).toMatchObject({ ok: false, code: kind ? 'invalid_params' : 'ambiguous_capability' });
        }
      }
      expect(fs.existsSync(candidateFile)).toBe(true);
      expect(fs.existsSync(path.join(homeDir, 'skills', `${sharedId}.json`))).toBe(true);
      const delRecipe = await handleManagementOperation(
        { action: 'learning.delete', params: { id: sharedId, kind: 'recipe' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(delRecipe.ok).toBe(true);
      const capsAfter = (
        delRecipe.data as { status: { capabilities: Array<{ id: string; kind: string }> } }
      ).status.capabilities.filter((item) => item.id === sharedId);
      expect(capsAfter.map((item) => item.kind)).toEqual(['skill']);
      expect(
        await handleManagementOperation(
          {
            action: 'marketplace_toggle',
            params: { id: sharedId, kind: 'recipe', enabled: false },
          },
          { homeDir, catalogPath, bundledDir },
        ),
      ).toMatchObject({ ok: false, code: 'not_installed' });
      expect(fs.existsSync(candidateFile)).toBe(false);
    });
  });

  it('4B: search_provider_verify separates unconfigured, verified, auth/rate/network failures without echoing secrets', async () => {
    const vault = new InMemoryCredentialVault();
    const secret = 'exa-verify-secret-9988';
    let calls = 0;
    const noLookup = () => ({ status: 'missing' as const });

    const unconfigured = await handleManagementOperation(
      { action: 'search_provider_verify', params: { provider: 'exa' } },
      {
        homeDir,
        vault,
        envLookup: noLookup,
        searchFetchImpl: (async () => {
          calls += 1;
          throw new Error('should not fetch');
        }) as typeof fetch,
      },
    );
    expect(unconfigured).toMatchObject({
      ok: true,
      data: { verified: false, status: 'unconfigured' },
    });
    expect(calls).toBe(0);

    const unknownLookup = () => ({ status: 'unknown' as const });
    const unknownEnv = await handleManagementOperation(
      { action: 'search_provider_verify', params: { provider: 'exa' } },
      {
        homeDir,
        vault,
        envLookup: unknownLookup,
        searchFetchImpl: (async () => {
          calls += 1;
          throw new Error('should not fetch');
        }) as typeof fetch,
      },
    );
    expect(unknownEnv).toMatchObject({
      ok: true,
      data: { verified: false, status: 'unknown' },
    });
    expect(calls).toBe(0);

    await handleManagementOperation(
      { action: 'search_key_add', params: { provider: 'exa', label: 'Verify Key', secret } },
      { homeDir, vault, envLookup: noLookup },
    );

    const authFail = await handleManagementOperation(
      { action: 'search_provider_verify', params: { provider: 'exa' } },
      {
        homeDir,
        vault,
        envLookup: noLookup,
        searchFetchImpl: (async () =>
          new Response(`bad key ${secret}`, { status: 401 })) as typeof fetch,
      },
    );
    expect(authFail).toMatchObject({
      ok: true,
      data: { verified: false, status: 'auth_failed' },
    });
    expect(JSON.stringify(authFail)).not.toContain(secret);

    const rateLimited = await handleManagementOperation(
      { action: 'search_provider_verify', params: { provider: 'exa' } },
      {
        homeDir,
        vault,
        envLookup: noLookup,
        searchFetchImpl: (async () =>
          new Response(`rate limited ${secret}`, {
            status: 429,
            headers: { 'retry-after': '30' },
          })) as typeof fetch,
      },
    );
    expect(rateLimited).toMatchObject({
      ok: true,
      data: { verified: false, status: 'rate_limited' },
    });
    expect(JSON.stringify(rateLimited)).not.toContain(secret);

    const networkFail = await handleManagementOperation(
      { action: 'search_provider_verify', params: { provider: 'exa' } },
      {
        homeDir,
        vault,
        envLookup: noLookup,
        searchFetchImpl: (async () => {
          throw new Error(`ECONNRESET ${secret}`);
        }) as typeof fetch,
      },
    );
    expect(networkFail).toMatchObject({
      ok: true,
      data: { verified: false, status: 'network_error' },
    });
    expect(JSON.stringify(networkFail)).not.toContain(secret);

    const verified = await handleManagementOperation(
      { action: 'search_provider_verify', params: { provider: 'exa' } },
      {
        homeDir,
        vault,
        envLookup: noLookup,
        searchFetchImpl: (async () =>
          new Response(
            JSON.stringify({
              results: [{ title: 'OpenAI', url: 'https://openai.com/docs', text: 'ok' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof fetch,
      },
    );
    expect(verified).toMatchObject({
      ok: true,
      data: { verified: true, status: 'verified' },
    });

    const afterKeyChange = await handleManagementOperation(
      {
        action: 'search_key_add',
        params: { provider: 'exa', label: 'Second', secret: 'exa-verify-second-1122' },
      },
      { homeDir, vault, envLookup: noLookup },
    );
    const exaAfter = (
      afterKeyChange.data as {
        config: { providers: Array<{ provider: string; verificationStatus?: string }> };
      }
    ).config.providers.find((item) => item.provider === 'exa');
    expect(exaAfter?.verificationStatus).toBe('unverified');
  });

  it('blocks enabling unverified APIs, requires parseable results on verify, and manages custom APIs', async () => {
    const vault = new InMemoryCredentialVault();
    const noLookup = () => ({ status: 'missing' as const });
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
    const blockedEnable = await handleManagementOperation(
      { action: 'search_provider_set', params: { provider: 'brave', enabled: true } },
      { homeDir, vault, envLookup: noLookup },
    );
    expect(blockedEnable).toMatchObject({ ok: false, code: 'verification_required' });

    const saved = await handleManagementOperation(
      {
        action: 'search_custom_api_save',
        params: {
          name: 'My Custom Engine',
          endpointUrl: 'https://api.custom-search.example/search',
          method: 'GET',
          authMode: 'header',
          authHeaderName: 'X-Api-Key',
          queryParamName: 'q',
          limitParamName: 'count',
          secret: 'custom-secret-5566',
          mapping: {
            resultsPath: 'items',
            titlePath: 'title',
            urlPath: 'link',
            snippetPath: 'desc',
          },
        },
      },
      { homeDir, vault, envLookup: noLookup },
    );
    const customId = (saved.data as { provider: { id: string } }).provider.id;
    expect(customId).toMatch(/^custom_/);

    // Empty results must fail verification.
    const emptyVerify = await handleManagementOperation(
      { action: 'search_provider_verify', params: { provider: customId } },
      {
        homeDir,
        vault,
        envLookup: noLookup,
        searchLookupImpl: publicDns,
        searchFetchImpl: (async () =>
          new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as typeof fetch,
      },
    );
    expect(emptyVerify).toMatchObject({
      ok: true,
      data: { verified: false, status: 'no_results' },
    });

    // Valid parseable result verifies and unlocks enabling.
    const okVerify = await handleManagementOperation(
      { action: 'search_provider_verify', params: { provider: customId } },
      {
        homeDir,
        vault,
        envLookup: noLookup,
        searchLookupImpl: publicDns,
        searchFetchImpl: (async () =>
          new Response(
            JSON.stringify({
              items: [{ title: 'Result 1', link: 'https://example.org/r1', desc: 'valid' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof fetch,
      },
    );
    expect(okVerify).toMatchObject({
      ok: true,
      data: { verified: true, status: 'verified', resultCount: 1 },
    });

    const enabledRes = await handleManagementOperation(
      { action: 'search_provider_set', params: { provider: customId, enabled: true } },
      { homeDir, vault, envLookup: noLookup },
    );
    const enabledCustom = (
      enabledRes.data as {
        providers: Array<{ provider: string; enabled: boolean; canEnable?: boolean }>;
      }
    ).providers.find((item) => item.provider === customId);
    expect(enabledCustom).toMatchObject({ enabled: true, canEnable: true });

    const deleted = await handleManagementOperation(
      { action: 'search_custom_api_delete', params: { provider: customId } },
      { homeDir, vault, envLookup: noLookup },
    );
    expect(deleted).toMatchObject({ ok: true, data: { deleted: true } });
  });

  it('distinguishes exact official catalog candidates from drifted, forged, and disabled candidates', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-official-cand-'));
    try {
      const bundledDir = path.join(homeDir, 'bundled');
      fs.mkdirSync(bundledDir, { recursive: true });
      fs.mkdirSync(path.join(homeDir, 'skills'), { recursive: true });
      fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ mirrorEnabled: false }));

      const exactDef = definitionFor('official-exact', 'Official Exact');
      const driftedDef = definitionFor('official-drifted', 'Official Drifted');
      const disabledDef = definitionFor('official-disabled', 'Official Disabled');
      const forgedDef = {
        ...exactDef,
        id: 'official-forged',
        name: 'Official Forged',
      };
      const tamperedDef = {
        ...driftedDef,
        description: 'Drifted local copy',
      };
      const forgedTamperedDef = {
        ...forgedDef,
        description: 'Forged builtin copy',
      };

      const writeBundled = (id: string, def: unknown) => {
        const content = JSON.stringify(def, null, 2);
        fs.writeFileSync(path.join(bundledDir, `${id}.json`), content);
        return { id, sha256: sha256(content) };
      };
      const catalogPath = writeCatalog(path.join(homeDir, 'catalog'), [
        writeBundled('official-exact', exactDef),
        writeBundled('official-drifted', driftedDef),
        writeBundled('official-disabled', disabledDef),
        writeBundled('official-forged', forgedDef),
      ]);

      const writeCandidate = (id: string, def: unknown, extra: Record<string, unknown> = {}) => {
        fs.writeFileSync(
          path.join(homeDir, 'skills', `${id}.json`),
          JSON.stringify({
            id,
            versions: [
              {
                version: 1,
                status: 'candidate',
                hash: sha256(JSON.stringify(def)),
                definition: def,
                ...extra,
              },
            ],
            ...(extra.recordUserDisabled ? { userDisabled: true } : {}),
          }),
        );
      };
      writeCandidate('official-exact', exactDef);
      writeCandidate('official-drifted', tamperedDef);
      writeCandidate('official-disabled', disabledDef, { status: 'disabled', userDisabled: true });
      writeCandidate('official-forged', forgedTamperedDef);

      const listed = await handleManagementOperation(
        { action: 'marketplace_list' },
        { homeDir, catalogPath, bundledDir },
      );
      expect(listed.ok).toBe(true);
      const plugins = (listed.data as { plugins: Array<Record<string, unknown>> }).plugins;
      const byId = (id: string) => plugins.find((item) => item.id === id);

      expect(byId('official-exact')).toMatchObject({
        installed: true,
        active: false,
        hasCandidate: true,
        verificationState: 'candidate',
        officialCatalogMatch: true,
      });
      expect(byId('official-drifted')).toMatchObject({
        installed: true,
        active: false,
        hasCandidate: true,
        verificationState: 'candidate',
      });
      expect(byId('official-drifted')?.officialCatalogMatch).toBeUndefined();
      expect(byId('official-disabled')?.officialCatalogMatch).toBeUndefined();
      expect(byId('official-forged')?.officialCatalogMatch).toBeUndefined();
      expect(byId('official-forged')).toMatchObject({
        installed: true,
        active: false,
        hasCandidate: true,
        verificationState: 'candidate',
      });

      // Strict verification guard remains intact for marketplace_toggle on unverified candidates
      const toggleExact = await handleManagementOperation(
        { action: 'marketplace_toggle', params: { id: 'official-exact', enabled: true } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(toggleExact).toMatchObject({ ok: false, code: 'verification_required' });
      const toggleForged = await handleManagementOperation(
        { action: 'marketplace_toggle', params: { id: 'official-forged', enabled: true } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(toggleForged).toMatchObject({ ok: false, code: 'verification_required' });
      const forgedAfter = JSON.parse(
        fs.readFileSync(path.join(homeDir, 'skills', 'official-forged.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(forgedAfter.activeVersion).toBeUndefined();

      // Existing official install flow activates the exact catalog-matched candidate
      const installExact = await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'official-exact' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(installExact.ok).toBe(true);
      const exactPlugin = (installExact.data as { plugin?: Record<string, unknown> }).plugin;
      expect(exactPlugin).toMatchObject({
        installed: true,
        active: true,
        verificationState: 'verified',
      });
      expect(exactPlugin?.officialCatalogMatch).toBeUndefined();

      // Failed learning.activate leaves drifted candidate untouched
      const activateDrifted = await handleManagementOperation(
        { action: 'learning.activate', params: { id: 'official-drifted', kind: 'skill' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(activateDrifted).toMatchObject({ ok: false, code: 'verification_required' });
      const driftedAfter = JSON.parse(
        fs.readFileSync(path.join(homeDir, 'skills', 'official-drifted.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(driftedAfter.activeVersion).toBeUndefined();

      // Explicit official reinstall activates verified catalog version v2 while keeping v1 candidate
      const reinstallDrifted = await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'official-drifted' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(reinstallDrifted.ok).toBe(true);
      const driftedPlugin = (reinstallDrifted.data as { plugin?: Record<string, unknown> }).plugin;
      expect(driftedPlugin).toMatchObject({
        installed: true,
        active: true,
        verificationState: 'verified',
      });
      const driftedInstalled = JSON.parse(
        fs.readFileSync(path.join(homeDir, 'skills', 'official-drifted.json'), 'utf8'),
      ) as {
        activeVersion?: number;
        versions: Array<{ version: number; status: string; definition: { description?: string } }>;
      };
      expect(driftedInstalled.activeVersion).toBe(2);
      expect(driftedInstalled.versions).toHaveLength(2);
      expect(driftedInstalled.versions[0]).toMatchObject({
        version: 1,
        status: 'candidate',
        definition: { description: 'Drifted local copy' },
      });
      expect(driftedInstalled.versions[1]).toMatchObject({
        version: 2,
        status: 'active',
      });
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('ignores historical candidates below the active revision and updates exact official revisions', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-active-cand-'));
    try {
      const bundledDir = path.join(homeDir, 'bundled');
      fs.mkdirSync(bundledDir, { recursive: true });
      fs.mkdirSync(path.join(homeDir, 'skills'), { recursive: true });
      fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ mirrorEnabled: false }));
      const officialDef = definitionFor('official-update', 'Official Update');
      const oldDef = definitionFor('official-update', 'Official Old');
      const officialHash = sha256(JSON.stringify(officialDef));
      const oldHash = sha256(JSON.stringify(oldDef));
      const content = JSON.stringify(officialDef, null, 2);
      fs.writeFileSync(path.join(bundledDir, 'official-update.json'), content);
      const catalogPath = writeCatalog(path.join(homeDir, 'catalog'), [
        { id: 'official-update', sha256: sha256(content) },
      ]);
      fs.writeFileSync(
        path.join(homeDir, 'skills', 'official-update.json'),
        JSON.stringify({
          id: 'official-update',
          activeVersion: 2,
          versions: [
            { version: 1, status: 'candidate', hash: oldHash, definition: oldDef },
            {
              version: 2,
              status: 'active',
              hash: oldHash,
              verifiedAt: new Date().toISOString(),
              definition: oldDef,
            },
            { version: 3, status: 'candidate', hash: officialHash, definition: officialDef },
          ],
        }),
      );
      fs.writeFileSync(
        path.join(homeDir, 'skills', 'old-candidate-only.json'),
        JSON.stringify({
          id: 'old-candidate-only',
          activeVersion: 2,
          versions: [
            { version: 1, status: 'candidate', hash: oldHash, definition: oldDef },
            {
              version: 2,
              status: 'active',
              hash: oldHash,
              verifiedAt: new Date().toISOString(),
              definition: oldDef,
            },
          ],
        }),
      );

      const listed = await handleManagementOperation(
        { action: 'marketplace_list' },
        { homeDir, catalogPath, bundledDir },
      );
      const plugins = (listed.data as { plugins: Array<Record<string, unknown>> }).plugins;
      expect(plugins.find((item) => item.id === 'official-update')).toMatchObject({
        installed: true,
        active: true,
        hasCandidate: true,
        officialCatalogMatch: true,
      });
      expect(
        plugins.find((item) => item.id === 'official-update')?.activeOfficialCatalogMatch,
      ).toBeUndefined();
      expect(plugins.find((item) => item.id === 'official-update')?.canRollback).toBeUndefined();
      expect(plugins.find((item) => item.id === 'old-candidate-only')).toMatchObject({
        installed: true,
        active: true,
      });
      expect(
        plugins.find((item) => item.id === 'old-candidate-only')?.hasCandidate,
      ).toBeUndefined();
      expect(plugins.find((item) => item.id === 'old-candidate-only')?.canRollback).toBeUndefined();
      expect(
        plugins.find((item) => item.id === 'old-candidate-only')?.officialCatalogMatch,
      ).toBeUndefined();

      const activateOld = await handleManagementOperation(
        { action: 'learning.activate', params: { id: 'old-candidate-only', kind: 'skill' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(activateOld).toMatchObject({ ok: false, code: 'candidate_not_found' });

      const installed = await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'official-update' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(installed.ok).toBe(true);
      expect((installed.data as { plugin?: Record<string, unknown> }).plugin).toMatchObject({
        installed: true,
        active: true,
        verificationState: 'verified',
        activeOfficialCatalogMatch: true,
      });
      expect(
        (installed.data as { plugin?: Record<string, unknown> }).plugin?.hasCandidate,
      ).toBeUndefined();
      const record = JSON.parse(
        fs.readFileSync(path.join(homeDir, 'skills', 'official-update.json'), 'utf8'),
      ) as { activeVersion: number; versions: Array<{ version: number; status: string }> };
      expect(record.activeVersion).toBe(3);
      expect(record.versions.find((item) => item.version === 3)?.status).toBe('active');
      expect(record.versions.filter((item) => item.status === 'active')).toHaveLength(1);
      expect(record.versions.find((item) => item.version === 2)?.status).toBe('verified');
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('marks active official definitions that drifted without a candidate for reinstall', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-active-drift-'));
    try {
      const bundledDir = path.join(homeDir, 'bundled');
      fs.mkdirSync(bundledDir, { recursive: true });
      fs.mkdirSync(path.join(homeDir, 'skills'), { recursive: true });
      fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ mirrorEnabled: false }));
      const officialDef = definitionFor('official-drift-only', 'Official Drift Only');
      const oldDef = definitionFor('official-drift-only', 'Drifted Active Only');
      const content = JSON.stringify(officialDef, null, 2);
      fs.writeFileSync(path.join(bundledDir, 'official-drift-only.json'), content);
      const catalogPath = writeCatalog(path.join(homeDir, 'catalog'), [
        { id: 'official-drift-only', sha256: sha256(content) },
      ]);
      fs.writeFileSync(
        path.join(homeDir, 'skills', 'official-drift-only.json'),
        JSON.stringify({
          id: 'official-drift-only',
          activeVersion: 1,
          versions: [
            {
              version: 1,
              status: 'active',
              hash: sha256(JSON.stringify(oldDef)),
              verifiedAt: new Date().toISOString(),
              definition: oldDef,
            },
          ],
        }),
      );
      const listed = await handleManagementOperation(
        { action: 'marketplace_list' },
        { homeDir, catalogPath, bundledDir },
      );
      const before = (listed.data as { plugins: Array<Record<string, unknown>> }).plugins.find(
        (item) => item.id === 'official-drift-only',
      );
      expect(before).toMatchObject({ installed: true, active: true });
      expect(before?.hasCandidate).toBeUndefined();
      expect(before?.officialCatalogMatch).toBeUndefined();
      expect(before?.activeOfficialCatalogMatch).toBeUndefined();

      const reinstalled = await handleManagementOperation(
        { action: 'marketplace_install', params: { id: 'official-drift-only' } },
        { homeDir, catalogPath, bundledDir },
      );
      expect(reinstalled.ok).toBe(true);
      expect((reinstalled.data as { plugin?: Record<string, unknown> }).plugin).toMatchObject({
        installed: true,
        active: true,
        verificationState: 'verified',
        activeOfficialCatalogMatch: true,
      });
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('configures Tailscale gateway modes, validates serve ports, and reports status', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-tailscale-mgmt-'));
    try {
      const mockProbe = (port: number) => ({
        cliAvailable: true,
        connected: true,
        backendState: 'Running',
        tailscaleIp: '100.64.0.10',
        dnsName: 'desktop.example.ts.net',
        serveHttpsUrl: port > 0 ? 'https://desktop.example.ts.net:8443' : undefined,
        servePort: 8443,
      });
      const resolveStatus = (probeImpl = mockProbe) =>
        buildGatewayTailscaleStatus({
          config: getGatewayTailscaleConfig(homeDir),
          port: 12307,
          running: true,
          probe: probeImpl(12307),
        });
      const fakeServer = {
        port: 12307,
        getTailscaleStatus: (_dir?: string, opts?: { probeImpl?: typeof mockProbe }) =>
          resolveStatus(opts?.probeImpl),
        syncTailscaleListener: async (_dir?: string, opts?: { probeImpl?: typeof mockProbe }) =>
          resolveStatus(opts?.probeImpl),
        abortGatewayClientRequests: () => 0,
      };
      const context = {
        homeDir,
        tailscaleProbe: mockProbe,
        nativeOptions: true,
        server: fakeServer as never,
      };

      const untrusted = await handleManagementOperation(
        { action: 'gateway_tailscale_configure', params: { mode: 'serve', servePort: 8443 } },
        { homeDir, tailscaleProbe: mockProbe, server: fakeServer as never },
      );
      expect(untrusted.ok).toBe(false);
      expect(untrusted.code).toBe('forbidden');

      const badMode = await handleManagementOperation(
        { action: 'gateway_tailscale_configure', params: { mode: 'funnel' } },
        context,
      );
      expect(badMode.ok).toBe(false);
      expect(badMode.code).toBe('invalid_params');

      for (const servePort of [70000, '443x', '443.5', [443]]) {
        const badPort = await handleManagementOperation(
          { action: 'gateway_tailscale_configure', params: { mode: 'serve', servePort } },
          context,
        );
        expect(badPort.ok).toBe(false);
        expect(badPort.code).toBe('invalid_params');
      }

      const serveRes = await handleManagementOperation(
        { action: 'gateway_tailscale_configure', params: { mode: 'serve', servePort: '8443' } },
        context,
      );
      expect(serveRes.ok).toBe(true);
      expect(serveRes.data).toMatchObject({
        remoteTransportEnabled: true,
        remoteTransportInterface: 'tailscale_v1',
        tailscale: {
          enabled: true,
          mode: 'serve',
          connected: true,
          remoteApiBaseUrl: 'https://desktop.example.ts.net:8443/v1',
          remoteMcpEndpointUrl: 'https://desktop.example.ts.net:8443/mcp',
        },
      });

      const disabledRes = await handleManagementOperation(
        { action: 'gateway_tailscale_configure', params: { mode: 'disabled' } },
        context,
      );
      expect(disabledRes.ok).toBe(true);
      expect(disabledRes.data).toMatchObject({
        remoteTransportEnabled: false,
        remoteTransportInterface: 'reserved_v1',
        tailscale: {
          enabled: false,
          mode: 'disabled',
        },
      });
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
