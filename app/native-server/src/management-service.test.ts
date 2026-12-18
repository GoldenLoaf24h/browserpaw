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
import { handleManagementOperation } from './management-service';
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
import { loadLearnedWorkflows, syncLearnedRouting } from './learned-recipes';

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

function mockMirror(body: string | Buffer, statusCode = 200) {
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
        if (statusCode === 200) response.emit('data', Buffer.from(body));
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
});
