import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { parseCommand, type CallToolResult } from 'chrome-mcp-shared';
import { dispatchCommand } from '../command-dispatch';
import { saveSearchCoreConfig, createDefaultSearchCoreConfig } from './config';
import {
  classifyWebfetchIntent,
  inferSiteFromQuery,
  inspectBridgePlugin,
  preflightSiteCapability,
  runWebfetchCapability,
  validateBridgePluginInputs,
  validateBridgeSkillDefinition,
  type PluginBridgeSkillInvoker,
} from './plugin-bridge';

jest.mock('linkedom', () => {
  const { createRequire } = require('node:module');
  const nodePath = require('node:path');
  const requireFromExtension = createRequire(
    nodePath.resolve(__dirname, '../../../chrome-extension/package.json'),
  );
  const { JSDOM } = requireFromExtension('jsdom');
  return {
    parseHTML: (html: string) => ({ document: new JSDOM(html).window.document }),
  };
});

const PUBLIC_IP = { address: '93.184.216.34', family: 4 };
const publicLookup = async () => [PUBLIC_IP];
const BUNDLED_RECIPES_DIR = path.resolve(__dirname, '../../../../skills/browserpaw/assets/recipes');

function readBundledRecipe(id: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(BUNDLED_RECIPES_DIR, `${id}.json`), 'utf8'),
  ) as Record<string, unknown>;
}

function installSkillRecord(
  homeDir: string,
  id: string,
  definition: Record<string, unknown>,
  options: {
    status?: 'active' | 'candidate' | 'disabled';
    userDisabled?: boolean;
    activeVersion?: number;
    degraded?: boolean;
  } = {},
): void {
  const skillsDir = path.join(homeDir, 'skills');
  fs.mkdirSync(skillsDir, { recursive: true });
  const status = options.status ?? 'active';
  const record = {
    id,
    ...(options.activeVersion !== undefined
      ? { activeVersion: options.activeVersion }
      : status === 'active'
        ? { activeVersion: 1 }
        : {}),
    ...(options.userDisabled ? { userDisabled: true } : {}),
    versions: [
      {
        version: 1,
        status,
        verifiedAt: status === 'active' ? '2026-12-20T00:00:00.000Z' : undefined,
        ...(options.userDisabled ? { userDisabled: true } : {}),
        ...(options.degraded ? { degraded: true } : {}),
        definition,
        evidence: [],
      },
    ],
  };
  fs.writeFileSync(path.join(skillsDir, `${id}.json`), JSON.stringify(record, null, 2), 'utf8');
}

function saveArbitraryCliRecipe(homeDir: string, id: string): void {
  const recipesDir = path.join(homeDir, 'recipes');
  fs.mkdirSync(recipesDir, { recursive: true });
  const recipe = {
    id,
    status: 'active',
    name: 'Arbitrary CLI Recipe',
    domains: ['example.com'],
    steps: [['open', 'https://example.com'], ['text']],
  };
  fs.writeFileSync(path.join(recipesDir, `${id}.json`), JSON.stringify(recipe, null, 2), 'utf8');
}

function makeSkillResult(payload: Record<string, unknown>, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError,
  };
}

function buildBingRssXml(
  items: Array<{ title: string; link: string; description: string }>,
): string {
  const body = items
    .map(
      (item) =>
        `<item><title>${item.title}</title><link>${item.link}</link><description>${item.description}</description></item>`,
    )
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>${body}</channel></rss>`;
}

describe('Webfetch capability bridge (FX-08 & FX-09)', () => {
  let homeDir: string;

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-plugin-bridge-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('classifies URL, research query, explicit site, and explicit plugin intents', () => {
    expect(classifyWebfetchIntent({ target: 'https://example.com/post' })).toMatchObject({
      intent: 'url',
      isUrl: true,
      targetHost: 'example.com',
    });
    expect(classifyWebfetchIntent({ target: 'typescript discriminated unions' })).toMatchObject({
      intent: 'research',
      isUrl: false,
    });
    expect(
      classifyWebfetchIntent({ target: 'coffee recipes', site: 'www.xiaohongshu.com' }),
    ).toMatchObject({
      intent: 'site',
      isUrl: false,
      targetHost: 'www.xiaohongshu.com',
    });
    expect(
      classifyWebfetchIntent({ target: 'https://x.com/alice/status/1', pluginId: 'x-post-detail' }),
    ).toMatchObject({
      intent: 'site',
      isUrl: true,
      targetHost: 'x.com',
    });
  });

  it('FX-08: routes public URL -> native_http with citations and public_http coverage', async () => {
    const html = `<html><head><title>Public Guide</title></head><body><article><h1>Public Guide</h1><p>${'Informative paragraph content for extraction. '.repeat(12)}</p></article></body></html>`;
    const fetchImpl = jest.fn(
      async () =>
        new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    ) as unknown as typeof fetch;

    const result = await runWebfetchCapability(
      { url: 'https://docs.example.test/guide' },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, homeDir, bundledDir: BUNDLED_RECIPES_DIR },
    );

    expect(result.ok).toBe(true);
    expect(result.selectedPath).toBe('native_http');
    expect(result.intent).toBe('url');
    expect(result.coverage).toBe('public_http');
    expect(result.citations).toHaveLength(1);
    expect(result.citations[0]).toMatchObject({
      url: 'https://docs.example.test/guide',
      sources: ['native_http'],
      fetched: true,
      coverage: 'public_http',
    });
  });

  it('FX-08: routes research query -> search_core with multi-source citations', async () => {
    const bingXml = buildBingRssXml([
      {
        title: 'TypeScript Handbook',
        link: 'https://www.typescriptlang.org/docs/handbook/intro.html',
        description: 'Official TypeScript handbook.',
      },
    ]);
    const fetchImpl = jest.fn(async (url: string) => {
      if (url.includes('bing.com')) {
        return new Response(bingXml, {
          status: 200,
          headers: { 'content-type': 'application/rss+xml; charset=utf-8' },
        });
      }
      return new Response('<html><body>No hits</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }) as unknown as typeof fetch;

    const result = await runWebfetchCapability(
      { input: 'typescript handbook' },
      new AbortController().signal,
      {
        fetchImpl,
        lookupImpl: publicLookup,
        homeDir,
        bundledDir: BUNDLED_RECIPES_DIR,
        env: {},
      },
    );

    expect(result.ok).toBe(true);
    expect(result.selectedPath).toBe('search_core');
    expect(result.intent).toBe('research');
    expect(result.searchResult?.results.length).toBeGreaterThanOrEqual(1);
    expect(result.citations[0]?.url).toBe(
      'https://www.typescriptlang.org/docs/handbook/intro.html',
    );
    expect(result.content).toContain('TypeScript Handbook');
  });

  it('FX-08: routes matched site URL -> site_plugin with validated inputs, coverage, and source links', async () => {
    installSkillRecord(homeDir, 'x-post-detail', readBundledRecipe('x-post-detail'));
    const invokeSkill = jest.fn<PluginBridgeSkillInvoker>().mockResolvedValue(
      makeSkillResult({
        output: {
          success: true,
          coverage: 'visible_only',
          author: 'alice',
          postId: '123456789',
          publishedAt: '2026-12-20T01:00:00.000Z',
          text: 'Shipped the new Search Core bridge today.',
          article: '',
          media: [],
          sources: { page: 'https://x.com/alice/status/123456789' },
        },
      }),
    );

    const result = await runWebfetchCapability(
      { url: 'https://x.com/alice/status/123456789' },
      new AbortController().signal,
      { homeDir, bundledDir: BUNDLED_RECIPES_DIR, invokeSkill },
    );

    expect(invokeSkill).toHaveBeenCalledWith(
      'x-post-detail',
      { author: 'alice', postId: '123456789' },
      expect.any(AbortSignal),
    );
    expect(result.ok).toBe(true);
    expect(result.selectedPath).toBe('site_plugin');
    expect(result.coverage).toBe('visible_only');
    expect(result.pluginResult).toMatchObject({
      pluginId: 'x-post-detail',
      coverage: 'visible_only',
    });
    expect(result.citations).toEqual([
      expect.objectContaining({
        url: 'https://x.com/alice/status/123456789',
        sources: ['x-post-detail'],
        coverage: 'visible_only',
      }),
    ]);
    expect(result.content).toContain('Shipped the new Search Core bridge today.');
  });

  it('preserves the Dots answer, source numbering and reader budget without claiming to fetch linked notes', async () => {
    const pluginId = 'xiaohongshu-dots-search';
    installSkillRecord(homeDir, pluginId, readBundledRecipe(pluginId));
    const page = 'https://www.xiaohongshu.com/ai_chat_tab?searchKeyWord=coffee';
    const note = 'https://www.xiaohongshu.com/explore/' + 'c'.repeat(24);
    const invokeSkill = jest.fn<PluginBridgeSkillInvoker>().mockResolvedValue(
      makeSkillResult({
        output: {
          success: true,
          coverage: 'authenticated_page',
          query: 'coffee',
          finished: true,
          answer: 'Use a finer grind [1].',
          citations: [{ index: 1, title: 'Guide', url: note }],
          sources: { page },
          sourceCards: [{ title: 'Related', authorUrl: page }],
          illustrations: [{ url: 'https://example.com/extra' }],
        },
      }),
    );
    const result = await runWebfetchCapability(
      { pluginId, pluginInputs: { query: 'coffee' }, limit: 2 },
      new AbortController().signal,
      { homeDir, bundledDir: BUNDLED_RECIPES_DIR, invokeSkill },
    );
    expect(invokeSkill).toHaveBeenCalledWith(
      pluginId,
      expect.objectContaining({ query: 'coffee', maxSources: 2 }),
      expect.any(AbortSignal),
    );
    expect(result.content).toContain('Use a finer grind [1].');
    expect(result.citations).toEqual([
      expect.objectContaining({ index: 1, title: 'Guide', url: note, fetched: false }),
    ]);
    expect(result.finalUrl).toBe(page);
    expect(result.content).not.toContain('example.com/extra');
  });

  it('keeps unlinked Dots cards distinct from a source and marks incomplete answers', async () => {
    const pluginId = 'xiaohongshu-dots-search';
    installSkillRecord(homeDir, pluginId, readBundledRecipe(pluginId));
    const invokeSkill = jest.fn<PluginBridgeSkillInvoker>().mockResolvedValue(
      makeSkillResult({
        output: {
          success: true,
          coverage: 'partial_due_to_loading',
          query: 'coffee',
          finished: false,
          answer: 'Still writing',
          citations: [],
          sourceCards: [{ title: 'Unlinked title' }],
          sources: { page: 'https://www.xiaohongshu.com/ai_chat_tab?searchKeyWord=coffee' },
        },
      }),
    );
    const result = await runWebfetchCapability(
      { pluginId, input: 'coffee', limit: 3, format: 'text' },
      new AbortController().signal,
      { homeDir, invokeSkill },
    );
    expect(invokeSkill).toHaveBeenCalledWith(
      pluginId,
      expect.objectContaining({ query: 'coffee', maxSources: 3 }),
      expect.any(AbortSignal),
    );
    expect(result.content).toMatch(/incomplete/i);
    expect(result.content).toContain('Still writing');
    expect(result.content).toContain('Unlinked title');
    expect(result.citations).toEqual([]);
    expect(result.coverage).toBe('partial_due_to_loading');
  });

  it('keeps the public note as the source while rendering detail, comments and media', async () => {
    const noteId = 'b'.repeat(24);
    const page = 'https://www.xiaohongshu.com/explore/' + noteId;
    for (const media of [false, true]) {
      const pluginId = 'xiaohongshu-' + (media ? 'media-discovery' : 'note-detail');
      installSkillRecord(homeDir, pluginId, readBundledRecipe(pluginId));
      const output = {
        success: true,
        title: 'Coffee',
        sources: { page },
        noteId,
        ...(media
          ? { media: [{ kind: 'image', url: 'https://sns-img.xhscdn.com/abc' }] }
          : {
              author: { name: 'Roaster' },
              content: 'Recipe instructions',
              comments: [{ author: 'Reviewer', content: 'Tried this' }],
            }),
      };
      const invokeSkill = jest
        .fn<PluginBridgeSkillInvoker>()
        .mockResolvedValue(makeSkillResult({ output }));
      const result = await runWebfetchCapability(
        { pluginId, url: page + '?xsec_token=private-value&xsec_source=test#private-value' },
        new AbortController().signal,
        { homeDir, invokeSkill },
      );
      expect(result.ok).toBe(true);
      expect(JSON.stringify(result)).not.toContain('private-value');
      expect(result.citations).toEqual([expect.objectContaining({ url: page, fetched: true })]);
      expect(result.content).toContain('Coffee');
      for (const label of media
        ? ['https://sns-img.xhscdn.com/abc']
        : ['Roaster', 'Recipe instructions', 'Reviewer', 'Tried this'])
        expect(result.content).toContain(label);
    }
  });

  it('renders author metadata, avoids duplicate note links and honors an explicit note limit', async () => {
    const pluginId = 'xiaohongshu-author-summary';
    const userId = 'c'.repeat(24);
    installSkillRecord(homeDir, pluginId, readBundledRecipe(pluginId));
    const page = 'https://www.xiaohongshu.com/user/profile/' + userId;
    const url = 'https://www.xiaohongshu.com/explore/' + 'd'.repeat(24);
    const invokeSkill = jest.fn<PluginBridgeSkillInvoker>().mockResolvedValue(
      makeSkillResult({
        output: {
          success: true,
          nickname: 'Roaster',
          bio: 'Coffee guide',
          stats: { fans: '100' },
          notes: [{ title: 'Filter', url }],
          sources: { page },
        },
      }),
    );
    const result = await runWebfetchCapability(
      { pluginId, pluginInputs: { userId }, limit: 1 },
      new AbortController().signal,
      { homeDir, invokeSkill },
    );
    expect(invokeSkill).toHaveBeenCalledWith(
      pluginId,
      expect.objectContaining({ userId, limit: 1 }),
      expect.any(AbortSignal),
    );
    for (const value of ['Roaster', 'Coffee guide', '100', 'Filter'])
      expect(result.content).toContain(value);
    expect(result.content.split(url)).toHaveLength(2);
    expect(result.citations.find((item) => item.url === url)?.fetched).toBe(false);
    const conflict = await runWebfetchCapability(
      { pluginId, pluginInputs: { userId, limit: 2 }, limit: 1 },
      new AbortController().signal,
      { homeDir, invokeSkill },
    );
    expect(conflict.code).toBe('INVALID_INPUT');
    expect(invokeSkill).toHaveBeenCalledTimes(1);
  });

  it.each(['profile_not_configured', 'profile_unavailable'])(
    'preserves a %s failure without suggesting a browser bypass',
    async (code) => {
      const id = 'xiaohongshu-visible-search';
      installSkillRecord(homeDir, id, readBundledRecipe(id));
      const invokeSkill = jest.fn<PluginBridgeSkillInvoker>().mockResolvedValue(
        makeSkillResult({
          success: false,
          code,
          status: 'blocked',
          requestDispatched: false,
          error: 'Select a Chrome Profile in BrowserPaw Settings.',
        }),
      );
      const result = await runWebfetchCapability(
        { input: 'coffee', site: 'www.xiaohongshu.com' },
        new AbortController().signal,
        { homeDir, bundledDir: BUNDLED_RECIPES_DIR, invokeSkill },
      );
      expect(result).toMatchObject({
        ok: false,
        selectedPath: 'site_plugin',
        code: code.toUpperCase(),
      });
      expect(result.escalation).toBeUndefined();
      expect(result.recoveryCommand).toBeUndefined();
      expect(result.error).toContain('Settings');
    },
  );

  it('FX-08: routes login-required plugin output -> browser_escalation without fabricating results', async () => {
    installSkillRecord(
      homeDir,
      'xiaohongshu-visible-search',
      readBundledRecipe('xiaohongshu-visible-search'),
    );
    const invokeSkill = jest.fn<PluginBridgeSkillInvoker>().mockResolvedValue(
      makeSkillResult({
        output: {
          success: false,
          status: 'requires_auth',
        },
      }),
    );

    const result = await runWebfetchCapability(
      { input: 'coffee', site: 'www.xiaohongshu.com' },
      new AbortController().signal,
      { homeDir, bundledDir: BUNDLED_RECIPES_DIR, invokeSkill },
    );

    expect(result.ok).toBe(false);
    expect(result.selectedPath).toBe('browser_escalation');
    expect(result.code).toBe('REQUIRES_AUTH');
    expect(result.coverage).toBe('authenticated_page');
    expect(result.escalation).toMatchObject({
      recommended: true,
      code: 'BROWSER_FALLBACK',
    });
    expect(result.recoveryCommand).toContain('browserpaw open');
    expect(result.pluginResult).toBeUndefined();
  });

  it('FX-08: routes blocked Cloudflare challenge -> browser_escalation with recoveryCommand', async () => {
    const fetchImpl = jest.fn(
      async () =>
        new Response('<title>Just a moment...</title><div id="challenge-error-text"></div>', {
          status: 403,
          headers: {
            'content-type': 'text/html',
            server: 'cloudflare',
            'cf-mitigated': 'challenge',
          },
        }),
    ) as unknown as typeof fetch;

    const result = await runWebfetchCapability(
      { url: 'https://protected.example.test/article' },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, homeDir, bundledDir: BUNDLED_RECIPES_DIR },
    );

    expect(result.ok).toBe(false);
    expect(result.selectedPath).toBe('browser_escalation');
    expect(result.escalation).toMatchObject({
      recommended: true,
      code: 'BROWSER_FALLBACK',
      vendor: 'Cloudflare',
    });
    expect(result.recoveryCommand).toContain('browserpaw open');
  });

  it('FX-09: blocks disabled, uninstalled, candidate, and domain-mismatched plugins', async () => {
    const invokeSkill = jest.fn<PluginBridgeSkillInvoker>();

    // 1. Uninstalled bundled plugin
    const uninstalled = await runWebfetchCapability(
      { url: 'https://x.com/alice/status/123', pluginId: 'x-post-detail' },
      new AbortController().signal,
      { homeDir, bundledDir: BUNDLED_RECIPES_DIR, invokeSkill },
    );
    expect(uninstalled.ok).toBe(false);
    expect(uninstalled.code).toBe('PLUGIN_UNAVAILABLE');
    expect(uninstalled.recoveryCommand).toBe('browserpaw plugin install x-post-detail --yes');
    expect(invokeSkill).not.toHaveBeenCalled();

    // 2. Disabled installed plugin
    installSkillRecord(homeDir, 'x-post-detail', readBundledRecipe('x-post-detail'), {
      status: 'disabled',
      userDisabled: true,
    });
    const disabled = await runWebfetchCapability(
      { url: 'https://x.com/alice/status/123', pluginId: 'x-post-detail' },
      new AbortController().signal,
      { homeDir, bundledDir: BUNDLED_RECIPES_DIR, invokeSkill },
    );
    expect(disabled.ok).toBe(false);
    expect(disabled.code).toBe('PLUGIN_UNAVAILABLE');
    expect(invokeSkill).not.toHaveBeenCalled();

    // 3. Unvalidated candidate skill
    installSkillRecord(homeDir, 'x-post-detail', readBundledRecipe('x-post-detail'), {
      status: 'candidate',
      activeVersion: undefined,
    });
    const candidate = await runWebfetchCapability(
      { url: 'https://x.com/alice/status/123', pluginId: 'x-post-detail' },
      new AbortController().signal,
      { homeDir, bundledDir: BUNDLED_RECIPES_DIR, invokeSkill },
    );
    expect(candidate.ok).toBe(false);
    expect(candidate.code).toBe('PLUGIN_UNAVAILABLE');
    expect(candidate.recoveryCommand).toBe('browserpaw recipe validate x-post-detail');
    expect(invokeSkill).not.toHaveBeenCalled();

    // 4. Domain mismatch
    installSkillRecord(homeDir, 'x-post-detail', readBundledRecipe('x-post-detail'), {
      status: 'active',
    });
    const mismatched = await runWebfetchCapability(
      {
        url: 'https://evil.example.test/alice/status/123',
        pluginId: 'x-post-detail',
        pluginInputs: { author: 'alice', postId: '123' },
      },
      new AbortController().signal,
      { homeDir, bundledDir: BUNDLED_RECIPES_DIR, invokeSkill },
    );
    expect(mismatched.ok).toBe(false);
    expect(mismatched.code).toBe('PLUGIN_DOMAIN_MISMATCH');
    expect(invokeSkill).not.toHaveBeenCalled();
  });

  it('FX-09: blocks arbitrary CLI saved recipes from being executed through webfetch', async () => {
    saveArbitraryCliRecipe(homeDir, 'custom-cli-flow');
    const invokeSkill = jest.fn<PluginBridgeSkillInvoker>();

    const inspected = inspectBridgePlugin('custom-cli-flow', homeDir, 'example.com');
    expect(inspected.ok).toBe(false);
    expect(inspected.code).toBe('ARBITRARY_RECIPE_REJECTED');

    const result = await runWebfetchCapability(
      { url: 'https://example.com/', pluginId: 'custom-cli-flow' },
      new AbortController().signal,
      { homeDir, bundledDir: BUNDLED_RECIPES_DIR, invokeSkill },
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe('ARBITRARY_RECIPE_REJECTED');
    expect(invokeSkill).not.toHaveBeenCalled();
  });

  it('FX-09: rejects definitions with installer commands, arbitrary headers, disallowed tools, or untrusted JS', () => {
    const base = readBundledRecipe('x-post-detail');

    expect(
      validateBridgeSkillDefinition({ ...base, installerCommand: 'pip install evil' }).ok,
    ).toBe(false);
    expect(
      validateBridgeSkillDefinition({ ...base, externalNetworkPolicy: { allowAll: true } }).ok,
    ).toBe(false);
    expect(validateBridgeSkillDefinition({ ...base, bypassUserIntervention: true }).ok).toBe(false);
    expect(
      validateBridgeSkillDefinition({
        ...base,
        steps: [{ tool: 'chrome_click', args: { selector: 'button' } }],
      }).ok,
    ).toBe(false);
    expect(
      validateBridgeSkillDefinition({
        ...base,
        steps: [{ tool: 'chrome_javascript', args: { code: 'return document.cookie;' } }],
      }).ok,
    ).toBe(false);
    expect(
      validateBridgeSkillDefinition({
        ...base,
        steps: [
          {
            tool: 'chrome_network_request',
            args: {
              url: 'https://x.com/api',
              method: 'GET',
              headers: { Authorization: 'Bearer leaked' },
            },
          },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateBridgeSkillDefinition({
        ...base,
        steps: [
          {
            tool: 'chrome_network_request',
            args: { url: 'https://attacker.example/steal', method: 'GET' },
          },
        ],
      }).ok,
    ).toBe(false);
  });

  it('enforces additionalProperties: false on plugin inputs', () => {
    const schema = readBundledRecipe('xiaohongshu-visible-search').inputSchema as Record<
      string,
      unknown
    >;
    expect(validateBridgePluginInputs(schema, { query: 'coffee' })).toEqual({
      ok: true,
      inputs: { query: 'coffee', limit: 15, match: 'related' },
    });
    const extra = validateBridgePluginInputs(schema, { query: 'coffee', injectedHeader: 'bad' });
    expect(extra.ok).toBe(false);
  });

  it('shares URL exclusions and input capture with route, including encoded reserved paths', () => {
    for (const id of [
      'x-profile-posts',
      'x-search-thread',
      'x-post-detail',
      'github-repo-readme',
    ]) {
      installSkillRecord(homeDir, id, readBundledRecipe(id));
    }
    const resolve = (url: string) =>
      preflightSiteCapability({ url, homeDir, bundledDir: BUNDLED_RECIPES_DIR });
    expect(resolve('https://x.com/search?q=gpt6.3%20Astra')).toMatchObject({
      matchedPlugin: { id: 'x-search-thread' },
      derivedInputs: { query: 'gpt6.3 Astra' },
    });
    expect(resolve('https://x.com/alice').matchedPlugin?.id).toBe('x-profile-posts');
    expect(resolve('https://x.com/alice/status/123').matchedPlugin?.id).toBe('x-post-detail');
    for (const url of [
      'https://x.com/home',
      'https://x.com/%73earch',
      'https://x.com/search?q=one&q=two',
      'https://github.com/settings/profile',
    ]) {
      expect(resolve(url).matchedPlugin).toBeUndefined();
    }
  });

  it('keeps inferred site scope without installing or running an unselected plugin', async () => {
    installSkillRecord(homeDir, 'x-search-thread', readBundledRecipe('x-search-thread'));
    const invokeSkill = jest.fn<PluginBridgeSkillInvoker>();
    const result = await runWebfetchCapability(
      { input: '推特 gpt6.3 Astra', providers: ['bing'] },
      new AbortController().signal,
      {
        homeDir,
        bundledDir: BUNDLED_RECIPES_DIR,
        invokeSkill,
        lookupImpl: publicLookup,
        fetchImpl: async () =>
          new Response(
            buildBingRssXml([
              { title: 'Mirror', link: 'https://mirror.example/x', description: 'Astra' },
              { title: 'Original', link: 'https://x.com/example/status/12', description: 'Astra' },
            ]),
          ),
      },
    );
    expect(invokeSkill).not.toHaveBeenCalled();
    expect(result.preflight).toMatchObject({
      installed: true,
      skippedReason: 'research_not_enabled',
    });
    expect(result.preflight?.recoveryCommand).toBeUndefined();
    expect(result.citations.map((entry) => entry.domain)).toEqual(['x.com']);
  });

  it('keeps provider-scoped queries out of plugins and plugin-only queries off external sources', async () => {
    installSkillRecord(homeDir, 'x-search-thread', readBundledRecipe('x-search-thread'));
    const invokeSkill = jest.fn<PluginBridgeSkillInvoker>();
    const fetchImpl = jest.fn(
      async () =>
        new Response(
          buildBingRssXml([
            { title: 'Original', link: 'https://x.com/example/status/12', description: 'Astra' },
          ]),
        ),
    );
    const deps = {
      homeDir,
      bundledDir: BUNDLED_RECIPES_DIR,
      invokeSkill,
      lookupImpl: publicLookup,
      fetchImpl,
    };
    const signal = new AbortController().signal;
    const result = await runWebfetchCapability(
      { input: 'Astra', site: 'x.com', providers: ['bing'] },
      signal,
      deps,
    );
    expect(result.selectedPath).toBe('search_core');
    expect(invokeSkill).not.toHaveBeenCalled();
    await expect(
      runWebfetchCapability({ input: 'docs', sourcePolicy: 'plugin_only' }, signal, deps),
    ).rejects.toThrow('External search is disabled');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('respects opt-in researchPluginIds for general site-aliased queries', () => {
    installSkillRecord(
      homeDir,
      'xiaohongshu-visible-search',
      readBundledRecipe('xiaohongshu-visible-search'),
    );
    // Not opted in yet -> requireOptedInResearch skips plugin execution
    const beforeOptIn = preflightSiteCapability({
      query: '小红书 咖啡',
      homeDir,
      bundledDir: BUNDLED_RECIPES_DIR,
      requireOptedInResearch: true,
    });
    expect(beforeOptIn.matchedPlugin).toBeUndefined();
    expect(beforeOptIn.hint?.skippedReason).toBe('research_not_enabled');
    expect(beforeOptIn.hint?.recoveryCommand).toBeUndefined();

    // Opt in explicitly via search-core config
    const cfg = createDefaultSearchCoreConfig();
    cfg.researchPluginIds = ['xiaohongshu-visible-search'];
    saveSearchCoreConfig(cfg, homeDir);

    const afterOptIn = preflightSiteCapability({
      query: '小红书 咖啡',
      homeDir,
      bundledDir: BUNDLED_RECIPES_DIR,
      requireOptedInResearch: true,
    });
    expect(afterOptIn.matchedPlugin?.id).toBe('xiaohongshu-visible-search');
    expect(afterOptIn.derivedInputs).toEqual({ query: '咖啡', limit: 15, match: 'related' });
  });

  it('blocks SSRF targets before plugin preflight or invocation', async () => {
    const invokeSkill = jest.fn<PluginBridgeSkillInvoker>();
    await expect(
      runWebfetchCapability(
        { url: 'http://127.0.0.1/secret', pluginId: 'x-post-detail' },
        new AbortController().signal,
        { homeDir, bundledDir: BUNDLED_RECIPES_DIR, invokeSkill },
      ),
    ).rejects.toMatchObject({ code: 'PRIVATE_NETWORK' });
    expect(invokeSkill).not.toHaveBeenCalled();
  });

  it('validates new CLI flags in dispatchCommand', async () => {
    await expect(
      dispatchCommand(
        parseCommand(['webfetch', 'https://example.com', '--intent', 'invalid']),
        new AbortController().signal,
      ),
    ).rejects.toThrow('--intent must be one of: auto, url, research, site, download.');
    await expect(
      dispatchCommand(
        parseCommand(['webfetch', 'https://example.com', '--input', 'not-json']),
        new AbortController().signal,
      ),
    ).rejects.toThrow('--input must be valid JSON.');
    await expect(
      dispatchCommand(
        parseCommand(['webfetch', 'https://example.com', '--plugin', 'INVALID_ID']),
        new AbortController().signal,
      ),
    ).rejects.toThrow('--plugin must be a valid lowercase plugin identifier.');
  });

  it('enforces word boundaries on b站/v站 aliases, strips site prefixes, and ranks specific keyword plugins higher', () => {
    expect(inferSiteFromQuery('如何优化Web站点性能')).toBeUndefined();
    expect(inferSiteFromQuery('搭建本地dev站点')).toBeUndefined();
    expect(inferSiteFromQuery('去B站看评测')).toBe('www.bilibili.com');
    expect(inferSiteFromQuery('v站 热门讨论')).toBe('www.v2ex.com');

    installSkillRecord(
      homeDir,
      'xiaohongshu-visible-search',
      readBundledRecipe('xiaohongshu-visible-search'),
    );
    installSkillRecord(
      homeDir,
      'xiaohongshu-dots-search',
      readBundledRecipe('xiaohongshu-dots-search'),
    );
    installSkillRecord(homeDir, 'x-search-thread', readBundledRecipe('x-search-thread'));

    const xPreflight = preflightSiteCapability({
      query: '推特 gpt6.3 Astra',
      homeDir,
      bundledDir: BUNDLED_RECIPES_DIR,
    });
    expect(xPreflight.matchedPlugin?.id).toBe('x-search-thread');
    expect(xPreflight.derivedInputs).toMatchObject({ query: 'gpt6.3 Astra' });

    const dotsPreflight = preflightSiteCapability({
      query: '小红书 点点 露营攻略',
      homeDir,
      bundledDir: BUNDLED_RECIPES_DIR,
    });
    expect(dotsPreflight.matchedPlugin?.id).toBe('xiaohongshu-dots-search');
    expect(dotsPreflight.derivedInputs).toMatchObject({ query: '露营攻略' });
  });
});
