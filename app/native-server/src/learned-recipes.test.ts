import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { parseCommand, type CallToolResult } from 'chrome-mcp-shared';
import { installSkill } from './skill-install';
import {
  assertSafeRegexPattern,
  briefSearchResults,
  coerceWorkflowInputs,
  expandRecipeSteps,
  findLearnedWorkflows,
  indexedRouteHints,
  loadLearnedWorkflows,
  matchLearnedWorkflows,
  resolvePluginRoute,
  resolveBundledRecipesDirectory,
  serializeSavedRecipe,
  showLearnedWorkflow,
  syncLearnedRouting,
  validateSavedRecipe,
  type LearnedWorkflowSummary,
  type RecipeInputSpec,
} from './learned-recipes';
import { handleBrowserCall } from './browser-dispatch';
import { dispatchCommand } from './command-dispatch';

jest.mock('./browser-dispatch', () => ({
  handleBrowserCall: jest.fn(),
}));

const mockedBrowserCall = jest.mocked(handleBrowserCall);

function result(data: unknown, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    isError,
  };
}

function writeActiveSkill(homeDir: string, id: string, definition: Record<string, unknown>) {
  const skillsDir = path.join(homeDir, 'skills');
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillsDir, `${id}.json`),
    JSON.stringify({
      id,
      activeVersion: 1,
      versions: [{ version: 1, status: 'active', hash: 'test-hash', definition, evidence: [] }],
    }),
  );
}

function writeSavedRecipe(homeDir: string, id: string, steps: string[][]) {
  const recipesDir = path.join(homeDir, 'recipes');
  fs.mkdirSync(recipesDir, { recursive: true });
  fs.writeFileSync(path.join(recipesDir, `${id}.json`), JSON.stringify({ id, name: id, steps }));
}

function createSkillFixture() {
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-learned-skill-src-'));
  fs.writeFileSync(
    path.join(sourceDir, 'SKILL.md'),
    '---\nname: browserpaw\ndescription: Base BrowserPaw skill.\n---\n\n# BrowserPaw\n',
  );
  return sourceDir;
}

describe('~/.browserpaw self-learning, CLI execution, and auto-routing', () => {
  let homeDir: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env.BROWSERPAW_HOME;
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-learned-home-'));
    process.env.BROWSERPAW_HOME = homeDir;
    mockedBrowserCall.mockReset();
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.BROWSERPAW_HOME;
    else process.env.BROWSERPAW_HOME = previousHome;
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('binds declared path and query inputs without echoing URL parameters or interpolating a shell command', () => {
    const readme = resolvePluginRoute('https://github.com/vuejs/core/?unrelated=ignored', []);
    expect(readme.args).toEqual(['github-repo-readme', 'owner=vuejs', 'repo=core']);
    expect(resolvePluginRoute('https://www.reddit.com/r/vuejs/new/', []).args).toEqual([
      'reddit-subreddit-posts',
      'subreddit=vuejs',
      'sort=new',
    ]);
    const search = resolvePluginRoute(
      'https://www.youtube.com/results?search_query=Vue+%26+TS&ignored=secret',
      ['limit=3'],
    );
    expect(search.args).toEqual(['youtube-search-videos', 'query=Vue & TS', 'limit=3']);
    expect(JSON.stringify(search.preview)).not.toContain('secret');
    expect(() => resolvePluginRoute('https://github.com/vuejs/core', ['repo=other'])).toThrow(
      'conflict',
    );
    expect(() => resolvePluginRoute('https://www.youtube.com/watch?v=one&v=two', [])).toThrow(
      'Ambiguous',
    );
    expect(() => resolvePluginRoute('file:///example', [])).toThrow('HTTP');
  });

  it.each([
    ['https://www.npmjs.com/package/react', 'react'],
    ['https://npmjs.com/package/@types/node', '@types/node'],
    ['https://registry.npmjs.org/react/latest', 'react'],
    ['https://registry.npmjs.org/@types%2fnode/latest', '@types/node'],
    ['https://api.npmjs.org/downloads/point/last-week/@types/node', '@types/node'],
  ])('only requests the missing comparison package for %s', (url, name) => {
    const result = resolvePluginRoute(url, []);
    expect(result.args).toBeUndefined();
    expect(result.preview).toMatchObject({
      id: 'npm-compare',
      inputs: ['left'],
      missing: ['right'],
    });
    expect(resolvePluginRoute(url, ['right=vue']).args).toEqual([
      'npm-compare',
      'left=' + name,
      'right=vue',
    ]);
    expect(() => resolvePluginRoute(url, ['left=other'])).toThrow('conflict');
    syncLearnedRouting(homeDir);
    expect(indexedRouteHints(url)[0]?.command).toContain('right=<right>');
  });

  it('does not turn arbitrary path segments into scoped npm packages', () => {
    for (const suffix of [
      'foo/bar',
      '@types/node/other',
      '@types%2Fnode%2Fother',
      '%40bad%5Cpath',
    ]) {
      expect(
        resolvePluginRoute('https://npmjs.com/package/' + suffix, ['right=vue']).args,
      ).toBeUndefined();
    }
  });

  it('requires an explicit choice for tied readers and never auto-runs a partial or untrusted match', () => {
    const url = 'https://x.com/example/status/123';
    expect(resolvePluginRoute(url, []).args).toBeUndefined();
    expect(resolvePluginRoute(url, [], 'x-post-detail').args).toEqual([
      'x-post-detail',
      'author=example',
      'postId=123',
    ]);
    expect(resolvePluginRoute('https://x.com/home', []).args).toBeUndefined();
    expect(resolvePluginRoute('https://unexpected.github.com/vuejs/core', []).args).toBeUndefined();
    expect(resolvePluginRoute('https://www.npmjs.com/package/vue', []).args).toBeUndefined();
    writeSavedRecipe(homeDir, 'local-only', [['open', 'https://example.org/public']]);
    expect(resolvePluginRoute('https://example.org/public', []).args).toBeUndefined();
    syncLearnedRouting(homeDir);
    expect(indexedRouteHints(url).map((item) => item.id)).toEqual([
      'x-post-detail',
      'x-visible-thread',
    ]);
    fs.writeFileSync(path.join(homeDir, 'preferences.json'), '{"pureCore":true}');
    syncLearnedRouting(homeDir);
    expect(indexedRouteHints(url)).toEqual([]);
    expect(resolvePluginRoute(url, [], 'x-post-detail').args).toBeUndefined();
  });

  it('keeps native media actions discoverable alongside site readers', () => {
    const suggestions = briefSearchResults('下载YouTube视频');
    expect(suggestions.slice(0, 3)).toEqual([
      'browserpaw text --media',
      expect.stringMatching(/^browserpaw download /),
      expect.stringContaining('youtube-video-read'),
    ]);
  });

  it('validates URL-bound inputs before showing a runnable shortcut', () => {
    syncLearnedRouting(homeDir);
    expect(indexedRouteHints('https://www.youtube.com/watch?v=abc')).toEqual([]);
    expect(indexedRouteHints('https://x.com/i/web/status/123')).toEqual([]);
    expect(indexedRouteHints('https://www.youtube.com/watch?v=abc123xyz45')).toEqual([
      { id: 'youtube-video-read', command: 'browserpaw route URL --id youtube-video-read --run' },
    ]);
  });

  it('restores query bindings from legacy indexes without rewriting them or relaxing literal filters', () => {
    const { indexPath } = syncLearnedRouting(homeDir);
    const legacy = JSON.stringify(JSON.parse(fs.readFileSync(indexPath, 'utf8')), (key, value) =>
      key === 'queryTemplates' || key === 'queryValues' ? undefined : value,
    );
    fs.writeFileSync(indexPath, legacy);
    expect(indexedRouteHints('https://developer.mozilla.org/en-US/search?q=css')[0]?.id).toBe(
      'mdn-search',
    );
    expect(indexedRouteHints('https://www.youtube.com/watch?v=abc123xyz45')[0]?.id).toBe(
      'youtube-video-read',
    );
    expect(indexedRouteHints('https://github.com/search?q=test&type=issues')).toEqual([]);
    expect(fs.readFileSync(indexPath, 'utf8')).toBe(legacy);
  });

  it('recommends readers for the page actually observed after a redirect', async () => {
    mockedBrowserCall
      .mockResolvedValueOnce({ content: [], structuredContent: { success: true, tabId: 42 } })
      .mockResolvedValueOnce({
        content: [],
        structuredContent: { url: 'https://github.com/vuejs/core/releases' },
      });
    const opened = await dispatchCommand(
      parseCommand(['open', 'https://github.com/vuejs/core', '--observe']),
      new AbortController().signal,
    );
    expect(opened.structuredContent?.matchedRecipes).toEqual([
      expect.objectContaining({ id: 'github-releases' }),
    ]);
  });

  it('keeps list and detail URLs distinct and preserves the requested feed', () => {
    for (const url of [
      'https://news.ycombinator.com/item?id=123',
      'https://github.com/vuejs/core/releases/tag/v1.0',
      'https://github.com/search?q=vue&type=repositories&type=issues',
      'https://export.arxiv.org/api/query?search_query=au:Alice',
    ]) {
      expect(resolvePluginRoute(url, []).args).toBeUndefined();
      expect(indexedRouteHints(url)).toEqual([]);
    }
    expect(resolvePluginRoute('https://www.v2ex.com/api/topics/latest.json', []).args).toEqual([
      'v2ex-node-topics',
      'node=latest',
    ]);
    expect(
      resolvePluginRoute('https://export.arxiv.org/api/query?search_query=all:Vue', []).args,
    ).toEqual(['arxiv-paper-search', 'query=Vue']);
  });

  it.each([
    ['X 帖子', 'x-'],
    ['推特 搜索', 'x-search-thread'],
    ['YouTube 字幕', 'youtube-video-read'],
    ['B站字幕', 'bilibili-video-detail'],
    ['Reddit 帖子', 'reddit-'],
  ])('prioritizes the named site in %s', (query, prefix) => {
    expect(findLearnedWorkflows(homeDir, { query }).matches[0]?.id.startsWith(prefix)).toBe(true);
  });

  it('matches active skills and saved recipes across subdomains and bilingual queries', () => {
    writeActiveSkill(homeDir, 'x-search-thread', {
      id: 'x-search-thread',
      name: 'X search results reader',
      description: 'Read visible X search results and return source-linked posts.',
      domains: ['x.com', 'twitter.com'],
      keywords: ['x', 'twitter', 'search', 'posts'],
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'integer', default: 8 },
        },
        required: ['query'],
      },
    });

    const workflows = loadLearnedWorkflows(homeDir, {
      includeCandidates: false,
      includeBundled: false,
    });
    expect(workflows).toHaveLength(1);
    expect(workflows[0].command).toBe('browserpaw recipe run x-search-thread query=<query>');

    const zhMatch = matchLearnedWorkflows(workflows, { query: '推特搜索' });
    expect(zhMatch[0]?.id).toBe('x-search-thread');

    const subdomainMatch = matchLearnedWorkflows(workflows, {
      url: 'https://mobile.twitter.com/search?q=ai',
    });
    expect(subdomainMatch[0]?.id).toBe('x-search-thread');

    const spoofed = matchLearnedWorkflows(workflows, {
      url: 'https://x.com.attacker.test/search?q=ai',
    });
    expect(spoofed).toEqual([]);
  });

  it('ranks a matching bundled URL over an active host-only hint and isolates a corrupt index entry', () => {
    const skillsDir = path.join(homeDir, 'skills');
    writeActiveSkill(homeDir, 'local-generic-x', {
      id: 'local-generic-x',
      domains: ['x.com'],
      keywords: ['search'],
    });
    fs.writeFileSync(
      path.join(skillsDir, 'broken-index.json'),
      JSON.stringify({ id: 'broken-index', activeVersion: 1, versions: [null, 'bad'] }),
    );
    expect(
      findLearnedWorkflows(homeDir, { url: 'https://mobile.x.com/search?q=example' }).matches[0]
        ?.id,
    ).toBe('x-search-thread');
    expect(
      findLearnedWorkflows(homeDir, { url: 'https://www.npmjs.com/package/react' }).matches[0]?.id,
    ).toBe('npm-compare');
    expect(
      findLearnedWorkflows(homeDir, { url: 'https://developer.mozilla.org/en-US/search?q=fetch' })
        .matches[0]?.id,
    ).toBe('mdn-search');
    expect(
      findLearnedWorkflows(homeDir, {
        url: 'https://github.com/search?q=typescript&type=issues',
      }).matches.map(({ id }) => id),
    ).not.toContain('github-repo-search');
  });

  it('validates saved recipes, rejects secrets, coerces typed inputs, and URL-encodes URL placeholders', () => {
    expect(() =>
      validateSavedRecipe({
        id: 'bad-secret',
        steps: [['open', 'https://example.com/?token=secret123']],
      }),
    ).toThrow(/credential/i);

    expect(() =>
      validateSavedRecipe({
        id: 'bad-header',
        notes: 'Bearer supersecrettokenvalue1234',
        steps: [['text', 'css:h1']],
      }),
    ).toThrow(/credential/i);

    const coerced = coerceWorkflowInputs(
      { query: 'gpt 6', limit: '5', strict: 'true' },
      {
        query: { type: 'string', required: true },
        limit: { type: 'integer', default: 8 },
        strict: { type: 'boolean' },
        lang: { type: 'string', default: 'en' },
      },
    );
    expect(coerced).toEqual({ query: 'gpt 6', limit: 5, strict: true, lang: 'en' });
    expect(() => coerceWorkflowInputs({ limit: 'five' }, { limit: { type: 'integer' } })).toThrow(
      /integer/,
    );

    const expanded = expandRecipeSteps(
      [
        ['open', 'https://x.com/search?q={{query}}&f=live'],
        ['fill', 'css:input', '{{query}}'],
        ['open', '{{target}}'],
      ],
      { query: 'AI agent', target: 'https://example.com/a?b=1' },
    );
    expect(expanded).toEqual([
      ['open', 'https://x.com/search?q=AI%20agent&f=live'],
      ['fill', 'css:input', 'AI agent'],
      ['open', 'https://example.com/a?b=1'],
    ]);
  });

  it('rejects recipe inputs that inject CLI options or the option terminator', () => {
    for (const [target, value] of [
      ['--out', 'escape.png'],
      ['--tab', '12'],
      ['--full', 'ignored'],
    ]) {
      expect(() =>
        expandRecipeSteps([['screenshot', '{{target}}', '{{value}}']], { target, value }),
      ).toThrow(/introduced (?:undeclared )?CLI option --(?:out|tab|full)/i);
    }
    expect(() =>
      expandRecipeSteps([['open', 'https://example.com', '{{flag}}']], {
        flag: '--foreground',
      }),
    ).toThrow(/introduced (?:undeclared )?CLI option --foreground/i);
    expect(() =>
      expandRecipeSteps([['screenshot', '{{target}}', '--full']], { target: '--' }),
    ).toThrow(/option terminator/i);
  });

  it('does not reject option values, negative numbers, or hyphenated text', () => {
    expect(expandRecipeSteps([['screenshot', '--out', '{{file}}']], { file: '-f' })).toEqual([
      ['screenshot', '--out', '-f'],
    ]);
    expect(
      expandRecipeSteps([['fill', 'css:input', '{{text}}']], { text: '-123 well-known' }),
    ).toEqual([['fill', 'css:input', '-123 well-known']]);
  });

  it('rejects non-HTTP(S) URLs in full-placeholder open and nav steps', () => {
    for (const command of ['open', 'nav']) {
      for (const url of [
        'javascript:alert(1)',
        'file:///etc/passwd',
        'data:text/html,hello',
        'chrome://settings',
      ]) {
        expect(() => expandRecipeSteps([[command, '{{url}}']], { url })).toThrow(
          /protocol|absolute HTTP\(S\) URL/i,
        );
      }
      expect(
        expandRecipeSteps([[command, '{{url}}']], { url: 'https://example.com/path' }),
      ).toEqual([[command, 'https://example.com/path']]);
    }
  });

  it('rejects catastrophic backtracking patterns but allows normal validation regexes', () => {
    const unsafe = [
      '(a+)+',
      '(.*)*',
      '(\\w+){2,}',
      '([a-z]+)*',
      '(a?)+',
      '(a|b+)+',
      '(a|a)+',
      '(ab|a)+',
      '(\\w|\\d)+',
      '([a-z]|[a-m])+',
      '(.*|a)+',
      '(\\w+)\\1+',
    ];
    for (const pattern of unsafe) {
      expect(() => assertSafeRegexPattern(pattern)).toThrow(/unsafe regular expression/i);
      expect(() =>
        coerceWorkflowInputs({ value: 'aaaa' }, { value: { type: 'string', pattern } }),
      ).toThrow(/unsafe regular expression/i);
      expect(() =>
        validateSavedRecipe({
          id: 'unsafe-pattern',
          inputs: { value: { type: 'string', pattern } },
          steps: [['fill', 'css:input', '{{value}}']],
        }),
      ).toThrow(/unsafe regular expression/i);
    }

    const safe = [
      { pattern: '^[a-zA-Z0-9._-]+$', value: 'safe-value' },
      { pattern: '^\\d{4}-\\d{2}-\\d{2}$', value: '2026-12-08' },
      { pattern: '^https?://.+', value: 'https://example.com' },
      { pattern: '^[a-z]+(\\.[a-z]+)*$', value: 'example.com' },
      { pattern: '^(a|b)+$', value: 'abba' },
      { pattern: '^(\\w|\\W)+$', value: 'a-_' },
      { pattern: '^([a-z]|[0-9])+$', value: 'a1b2' },
    ];
    for (const { pattern, value } of safe) {
      expect(() => assertSafeRegexPattern(pattern)).not.toThrow();
      expect(() =>
        coerceWorkflowInputs({ value }, { value: { type: 'string', pattern } }),
      ).not.toThrow();
      expect(() =>
        validateSavedRecipe({
          id: 'safe-pattern',
          inputs: { value: { type: 'string', pattern } },
          steps: [['fill', 'css:input', '{{value}}']],
        }),
      ).not.toThrow();
    }
  });

  it('rejects input patterns longer than 256 characters', () => {
    const pattern = `^${'a'.repeat(256)}$`;
    expect(() =>
      coerceWorkflowInputs({ value: 'a' }, { value: { type: 'string', pattern } }),
    ).toThrow(/at most 256 characters/i);
    expect(() =>
      validateSavedRecipe({
        id: 'oversized-pattern',
        inputs: { value: { type: 'string', pattern } },
        steps: [['fill', 'css:input', '{{value}}']],
      }),
    ).toThrow(/at most 256 characters/i);
  });

  it('rejects volatile targeting options and observed element refs in saved recipes', () => {
    for (const args of [
      ['click', 'css:#go', '--tab', '12'],
      ['click', 'css:#go', '--task', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      ['click', 'css:#go', '--session', 'persistent'],
      ['click', 'css:#go', '--recipe', 'nested'],
    ]) {
      expect(() => validateSavedRecipe({ id: 'volatile-context', steps: [args] })).toThrow(
        /volatile targeting option/,
      );
    }
    for (const args of [
      ['click', '12'],
      ['fill', '3', 'text'],
      ['press', 'Control+A', '4'],
    ]) {
      expect(() => validateSavedRecipe({ id: 'volatile-target', steps: [args] })).toThrow(
        /volatile observed ref.*durable css:/,
      );
    }
  });

  it('uses one canonical Skill-before-recipe resolution for list, show, run, and save', async () => {
    writeSavedRecipe(homeDir, 'shared-workflow', [['text', 'css:.recipe']]);
    writeActiveSkill(homeDir, 'shared-workflow', {
      id: 'shared-workflow',
      name: 'Canonical Skill',
      domains: ['example.com'],
      inputSchema: { type: 'object', properties: {} },
    });

    expect(
      loadLearnedWorkflows(homeDir, { includeCandidates: false, includeBundled: false })[0],
    ).toMatchObject({
      id: 'shared-workflow',
      kind: 'skill',
    });
    expect(showLearnedWorkflow('shared-workflow', homeDir)).toMatchObject({
      summary: { id: 'shared-workflow', kind: 'skill' },
    });

    const listed = loadLearnedWorkflows(homeDir, {
      includeCandidates: false,
      includeBundled: false,
    });
    expect(listed).toEqual([expect.objectContaining({ id: 'shared-workflow', kind: 'skill' })]);

    mockedBrowserCall
      .mockResolvedValueOnce(
        result({
          id: 'shared-workflow',
          status: 'active',
          definition: { inputSchema: { type: 'object', properties: {} } },
        }),
      )
      .mockResolvedValueOnce(result({ success: true, kind: 'skill' }));
    const ran = await dispatchCommand(
      parseCommand(['recipe', 'run', 'shared-workflow']),
      new AbortController().signal,
    );
    expect(ran.isError).toBe(false);
    expect(mockedBrowserCall.mock.calls[0][0]).toBe('chrome_skill');
    expect(mockedBrowserCall.mock.calls[0][1]).toMatchObject({ action: 'get' });

    await expect(
      dispatchCommand(
        parseCommand(['recipe', 'save', 'placeholder.json']),
        new AbortController().signal,
        { id: 'shared-workflow', steps: [['text', 'css:h1']] },
      ),
    ).rejects.toThrow(/already used by a built-in or active Skill.*distinct ID/);
  });

  it('requires explicit kinds for ambiguous mutations and only changes the chosen capability', async () => {
    const id = 'shared-legacy';
    writeActiveSkill(homeDir, id, { id, name: 'Old reader', domains: ['legacy.test'] });
    writeSavedRecipe(homeDir, id, [['text', 'css:.legacy']]);
    expect(showLearnedWorkflow(id, homeDir, undefined, 'recipe')?.summary.kind).toBe('recipe');
    expect(showLearnedWorkflow(id, homeDir, undefined, 'skill')?.summary.kind).toBe('skill');
    const signal = new AbortController().signal;
    for (const action of ['validate', 'rm']) {
      await expect(
        dispatchCommand(parseCommand(['recipe', action, id]), signal),
      ).rejects.toMatchObject({ code: 'ambiguous_capability' });
      expect(() => parseCommand(['recipe', action, id, '--kind', 'invalid'])).toThrow(/--kind/);
    }
    await dispatchCommand(parseCommand(['recipe', 'rm', id, '--kind', 'recipe']), signal);
    expect(mockedBrowserCall).not.toHaveBeenCalled();
    expect(showLearnedWorkflow(id, homeDir, undefined, 'recipe')).toBeUndefined();
    expect(showLearnedWorkflow(id, homeDir)?.summary.kind).toBe('skill');
  });

  it.each(['run', 'validate'])(
    'rejects --tab before dispatching verified skill %s',
    async (action) => {
      writeActiveSkill(homeDir, 'tabbed-skill', {
        id: 'tabbed-skill',
        name: 'Tabbed skill',
        domains: ['example.com'],
        inputSchema: { type: 'object', properties: {} },
      });
      await expect(
        dispatchCommand(
          parseCommand(['recipe', action, 'tabbed-skill', '--tab', '7']),
          new AbortController().signal,
        ),
      ).rejects.toThrow(/omit .*--tab/i);
      expect(mockedBrowserCall).not.toHaveBeenCalled();
    },
  );

  it('supports typed replay without violating legacy reader precedence and rejects cross-kind overwrites', async () => {
    const id = 'shared-replay';
    writeSavedRecipe(homeDir, id, [['click', 'css:#go']]);
    const signal = new AbortController().signal;
    await expect(
      dispatchCommand(parseCommand(['recipe', 'save', 'reader.json']), signal, {
        id,
        startUrl: 'https://example.com/',
        inputSchema: {},
        outputSchema: {},
        tests: [],
      }),
    ).rejects.toMatchObject({ code: 'recipe_id_conflict' });
    expect(mockedBrowserCall).not.toHaveBeenCalled();
    writeActiveSkill(homeDir, id, { id, name: 'Old reader', domains: ['example.com'] });
    expect(() => parseCommand(['recipe', 'run', id, '--kind', 'wrong'])).toThrow(/--kind/);
    mockedBrowserCall.mockResolvedValueOnce(result({ success: true }));
    await dispatchCommand(
      parseCommand(['recipe', 'run', id, '--kind', 'recipe', '--tab', '7']),
      signal,
    );
    expect(mockedBrowserCall).toHaveBeenCalledWith(
      'chrome_batch_actions',
      { actions: [{ type: 'click', selector: '#go' }], tabId: 7 },
      'cli-tab:7',
      expect.any(AbortSignal),
    );
  });

  it('keeps caller context authoritative over legacy recipe step options', async () => {
    writeSavedRecipe(homeDir, 'legacy-context', [['click', 'css:#go', '--tab', '99']]);
    mockedBrowserCall.mockResolvedValueOnce(result({ success: true }));

    await dispatchCommand(
      parseCommand(['recipe', 'run', 'legacy-context', '--tab', '7']),
      new AbortController().signal,
    );

    expect(mockedBrowserCall).toHaveBeenCalledWith(
      'chrome_batch_actions',
      { actions: [{ type: 'click', selector: '#go' }], tabId: 7 },
      'cli-tab:7',
      expect.any(AbortSignal),
    );
  });

  it('reports auto-task IDs and surfaces cleanup failures after a successful recipe', async () => {
    writeSavedRecipe(homeDir, 'cleanup-failure', [
      ['open', 'https://example.com'],
      ['text', 'css:h1'],
    ]);
    const autoTaskId = '22222222-2222-4222-8222-222222222222';
    mockedBrowserCall
      .mockResolvedValueOnce(result({ ok: true, task: { id: autoTaskId } }))
      .mockResolvedValueOnce(result({ ok: true, tabId: 77 }))
      .mockResolvedValueOnce(result({ success: true, text: 'heading' }))
      .mockResolvedValueOnce(
        result({ success: false, status: 'failed', error: 'close denied' }, true),
      );

    const ran = await dispatchCommand(
      parseCommand(['recipe', 'run', 'cleanup-failure']),
      new AbortController().signal,
    );

    expect(ran.isError).toBe(true);
    expect(ran.structuredContent).toMatchObject({
      taskId: autoTaskId,
      success: false,
      status: 'cleanup_pending',
      cleanupPending: true,
      cleanupError: 'close denied',
      recovery: `browserpaw task finish --task ${autoTaskId}`,
    });
  });

  it('saves recipes into ~/.browserpaw, syncs global and project skills, and dispatches auto-routed commands', async () => {
    const sourceDir = createSkillFixture();
    const userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-user-skills-'));
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-proj-skills-'));
    try {
      const userSkill = installSkill({ sourceDir, targetRoot: userRoot, version: '5.0.0' });
      const projectSkill = installSkill({
        sourceDir,
        scope: 'project',
        cwd: projectRoot,
        version: '5.0.0',
      });
      fs.writeFileSync(
        path.join(homeDir, 'installation.json'),
        JSON.stringify({
          version: '5.0.0',
          browsers: ['chrome'],
          skillPath: projectSkill.installedPath,
          skillPaths: [userSkill.installedPath, projectSkill.installedPath],
          extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        }),
      );

      const saveRes = await dispatchCommand(
        parseCommand(['recipe', 'save', 'x-hot.json']),
        new AbortController().signal,
        {
          id: 'x-hot',
          name: 'Twitter Quick Search',
          description: 'Search Twitter posts by query',
          keywords: ['twitter', 'x', 'search', '推特'],
          steps: [
            ['open', 'https://x.com/search?q={{query}}&f=live'],
            ['text', 'css:main'],
          ],
        },
      );
      expect(saveRes.isError).toBeFalsy();
      expect(fs.existsSync(path.join(homeDir, 'recipes', 'x-hot.candidate.json'))).toBe(true);
      expect(fs.existsSync(path.join(homeDir, 'learned-index.json'))).toBe(true);

      for (const skillDir of [userSkill.installedPath, projectSkill.installedPath]) {
        const content = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
        expect(content).not.toContain('x-hot (x.com)');
      }

      // A home page without a matching route gets no workflow hint.
      mockedBrowserCall.mockResolvedValueOnce({
        content: [{ type: 'text', text: JSON.stringify({ success: true, tabId: 42 }) }],
        isError: false,
      });
      const opened = await dispatchCommand(
        parseCommand(['open', 'https://x.com/home']),
        new AbortController().signal,
      );
      const matchedIds = (
        (opened.structuredContent?.matchedRecipes as Array<{ id: string }> | undefined) ?? []
      ).map((item) => item.id);
      expect(matchedIds).toEqual([]);

      // Candidate recipes remain explicitly runnable without entering automatic routing.
      mockedBrowserCall.mockClear();
      const autoTaskId = '11111111-1111-4111-8111-111111111111';
      mockedBrowserCall
        .mockResolvedValueOnce({
          content: [{ type: 'text', text: JSON.stringify({ ok: true, task: { id: autoTaskId } }) }],
          isError: false,
        })
        .mockResolvedValueOnce({
          content: [{ type: 'text', text: JSON.stringify({ ok: true, tabId: 77 }) }],
          isError: false,
        })
        .mockResolvedValueOnce({
          content: [{ type: 'text', text: JSON.stringify({ success: true, text: 'posts' }) }],
          isError: false,
        })
        .mockResolvedValueOnce({
          content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
          isError: false,
        });
      const ran = await dispatchCommand(
        parseCommand(['recipe', 'run', 'x-hot', 'query=ai agent']),
        new AbortController().signal,
      );
      expect(ran.isError).toBe(false);
      expect(ran.structuredContent?.taskId).toBe(autoTaskId);
      expect(mockedBrowserCall.mock.calls[0][0]).toBe('chrome_task');
      expect(mockedBrowserCall.mock.calls[0][1]).toMatchObject({ action: 'start' });
      expect(mockedBrowserCall.mock.calls[1][1]).toMatchObject({
        action: 'open',
        url: 'https://x.com/search?q=ai%20agent&f=live',
      });
      expect(mockedBrowserCall.mock.calls[3][1]).toMatchObject({
        action: 'finish',
        taskId: autoTaskId,
      });

      // Verified skill execution coerces integer inputs before calling chrome_skill
      mockedBrowserCall
        .mockResolvedValueOnce({
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                id: 'x-search-thread',
                status: 'active',
                definition: {
                  inputSchema: {
                    type: 'object',
                    properties: {
                      query: { type: 'string' },
                      limit: { type: 'integer', default: 8 },
                    },
                    required: ['query'],
                  },
                },
              }),
            },
          ],
          isError: false,
        })
        .mockResolvedValueOnce({
          content: [{ type: 'text', text: JSON.stringify({ success: true, posts: [] }) }],
          isError: false,
        });
      await dispatchCommand(
        parseCommand(['recipe', 'run', 'x-search-thread', 'query=codex', 'limit=5']),
        new AbortController().signal,
      );
      expect(mockedBrowserCall).toHaveBeenLastCalledWith(
        'chrome_skill',
        { action: 'run', id: 'x-search-thread', inputs: { query: 'codex', limit: 5 } },
        undefined,
        expect.any(AbortSignal),
      );

      // Candidate skill returns an actionable validation hint instead of opaque failure
      mockedBrowserCall.mockResolvedValueOnce({
        content: [
          { type: 'text', text: JSON.stringify({ id: 'mdn-search', status: 'candidate' }) },
        ],
        isError: false,
      });
      const candidateRun = await dispatchCommand(
        parseCommand(['recipe', 'run', 'mdn-search', 'query=fetch']),
        new AbortController().signal,
      );
      expect(candidateRun.isError).toBe(true);
      expect(candidateRun.structuredContent).toMatchObject({
        code: 'skill_unvalidated',
      });

      // Removing the recipe clears it from ~/.browserpaw and synced skills
      await dispatchCommand(parseCommand(['recipe', 'rm', 'x-hot']), new AbortController().signal);
      expect(fs.existsSync(path.join(homeDir, 'recipes', 'x-hot.candidate.json'))).toBe(false);
      const afterRemove = fs.readFileSync(path.join(userSkill.installedPath, 'SKILL.md'), 'utf8');
      expect(afterRemove).not.toContain('x-hot');
      const synced = syncLearnedRouting(homeDir);
      expect(synced.workflowCount).toBe(
        loadLearnedWorkflows(homeDir, { includeCandidates: false }).length,
      );
      expect(
        loadLearnedWorkflows(homeDir, { includeCandidates: false, includeBundled: false }),
      ).toHaveLength(0);
    } finally {
      fs.rmSync(sourceDir, { recursive: true, force: true });
      fs.rmSync(userRoot, { recursive: true, force: true });
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('patches a candidate without replacing the active revision and promotes only a verified read-only candidate', async () => {
    writeSavedRecipe(homeDir, 'x-search', [
      ['open', 'https://x.com/search?q={{query}}'],
      ['text', 'css:main'],
    ]);
    const activePath = path.join(homeDir, 'recipes', 'x-search.json');
    const candidatePath = path.join(homeDir, 'recipes', 'x-search.candidate.json');
    const activeBefore = fs.readFileSync(activePath, 'utf8');

    const patched = await dispatchCommand(
      parseCommand(['recipe', 'patch', 'x-search', '--step', '1', '--', 'text', 'css:article']),
      new AbortController().signal,
    );
    expect(patched.structuredContent).toMatchObject({ status: 'candidate', stepIndex: 1 });
    expect(fs.readFileSync(activePath, 'utf8')).toBe(activeBefore);
    expect(JSON.parse(fs.readFileSync(candidatePath, 'utf8'))).toMatchObject({
      id: 'x-search',
      status: 'candidate',
      steps: [
        ['open', 'https://x.com/search?q={{query}}'],
        ['text', 'css:article'],
      ],
    });
    expect(
      loadLearnedWorkflows(homeDir, { includeCandidates: false, includeBundled: false }),
    ).toHaveLength(1);
    expect(
      loadLearnedWorkflows(homeDir, { includeCandidates: true, bundledDir: homeDir }).find(
        (workflow) => workflow.id === 'x-search',
      ),
    ).toMatchObject({ id: 'x-search', status: 'candidate' });

    mockedBrowserCall
      .mockResolvedValueOnce(result({ ok: true, tabId: 7 }))
      .mockResolvedValueOnce(result({ success: true, text: 'active' }));
    await dispatchCommand(
      parseCommand(['recipe', 'run', 'x-search', 'query=codex', '--tab', '7']),
      new AbortController().signal,
    );
    expect(mockedBrowserCall).toHaveBeenCalledTimes(2);
    expect(mockedBrowserCall.mock.calls[0]).toEqual([
      'chrome_navigate',
      { tabId: 7, url: 'https://x.com/search?q=codex' },
      'cli-tab:7',
      expect.any(AbortSignal),
    ]);
    expect(JSON.stringify(mockedBrowserCall.mock.calls[1])).toContain('main');
    mockedBrowserCall.mockClear();

    const autoTaskId = '33333333-3333-4333-8333-333333333333';
    mockedBrowserCall
      .mockResolvedValueOnce(result({ ok: true, task: { id: autoTaskId } }))
      .mockResolvedValueOnce(result({ ok: true, tabId: 77 }))
      .mockResolvedValueOnce(result({ success: true, text: 'results' }))
      .mockResolvedValueOnce(result({ ok: true }));

    const validated = await dispatchCommand(
      parseCommand(['recipe', 'validate', 'x-search', 'query=codex']),
      new AbortController().signal,
    );
    expect(validated.structuredContent).toMatchObject({ status: 'active', taskId: autoTaskId });
    expect(validated.isError).toBeFalsy();
    expect(fs.existsSync(candidatePath)).toBe(false);
    expect(JSON.parse(fs.readFileSync(activePath, 'utf8'))).toMatchObject({
      status: 'active',
      steps: [
        ['open', 'https://x.com/search?q={{query}}'],
        ['text', 'css:article'],
      ],
    });
  });

  it('allows patching a zero-argument step and reports a missing recipe on removal', async () => {
    writeSavedRecipe(homeDir, 'flow-zero', [['open', 'https://x.com/home']]);
    const patched = await dispatchCommand(
      parseCommand(['recipe', 'patch', 'flow-zero', '--step', '0', '--', 'observe']),
      new AbortController().signal,
    );
    expect(patched.structuredContent).toMatchObject({ status: 'candidate', stepIndex: 0 });
    expect(
      JSON.parse(fs.readFileSync(path.join(homeDir, 'recipes', 'flow-zero.candidate.json'), 'utf8'))
        .steps,
    ).toEqual([['observe']]);

    await expect(
      dispatchCommand(parseCommand(['recipe', 'rm', 'never-saved']), new AbortController().signal),
    ).rejects.toThrow(/was not found/i);
  });

  it('keeps write-capable candidates manual and returns failed-step context without page text', async () => {
    writeSavedRecipe(homeDir, 'write-candidate', [
      ['open', 'https://example.com'],
      ['click', 'css:button'],
    ]);
    fs.writeFileSync(
      path.join(homeDir, 'recipes', 'write-candidate.candidate.json'),
      JSON.stringify({
        id: 'write-candidate',
        status: 'candidate',
        steps: [
          ['open', 'https://example.com'],
          ['click', 'css:button'],
        ],
      }),
    );
    const manual = await dispatchCommand(
      parseCommand(['recipe', 'validate', 'write-candidate']),
      new AbortController().signal,
    );
    expect(manual.isError).toBe(true);
    expect(manual.structuredContent).toMatchObject({ code: 'manual_validation_required' });
    expect(mockedBrowserCall).not.toHaveBeenCalled();

    const autoTaskId = '44444444-4444-4444-8444-444444444444';
    mockedBrowserCall
      .mockResolvedValueOnce(result({ ok: true, task: { id: autoTaskId } }))
      .mockResolvedValueOnce(result({ ok: true, tabId: 77 }))
      .mockResolvedValueOnce(result({ success: false, error: 'button missing' }, true))
      .mockResolvedValueOnce(
        result({ tabUrl: 'https://example.com', tabTitle: 'Example', interactiveCount: 3 }),
      )
      .mockResolvedValueOnce(result({ ok: true }));
    const failed = await dispatchCommand(
      parseCommand(['recipe', 'run', 'write-candidate']),
      new AbortController().signal,
    );
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toMatchObject({
      recipeId: 'write-candidate',
      failedStepIndex: 1,
      failedStep: { index: 1, command: 'click', template: ['click', 'css:button'] },
      completedSteps: 1,
      pageSummary: { url: 'https://example.com', title: 'Example', interactiveElements: 3 },
    });
    expect(JSON.stringify(failed.structuredContent)).not.toContain('button missing'.repeat(100));
  });

  it('validates expanded inputs on an existing tab and preserves a candidate edited mid-run', async () => {
    const directory = path.join(homeDir, 'recipes');
    const candidatePath = path.join(directory, 'lookup.candidate.json');
    const candidate = {
      id: 'lookup',
      status: 'candidate',
      inputs: { query: { type: 'string' } },
      steps: [['find', '{{query}}']],
    };
    fs.mkdirSync(directory);
    fs.writeFileSync(candidatePath, JSON.stringify(candidate));
    mockedBrowserCall.mockImplementationOnce(async (_, fields) => {
      expect(fields).toMatchObject({ query: 'actual input' });
      fs.writeFileSync(candidatePath, JSON.stringify({ ...candidate, name: 'New draft' }));
      return result({ success: true, totalMatches: 1, matches: [{ text: 'actual input' }] });
    });
    const validateCommand = parseCommand(['recipe', 'validate', 'lookup', 'query=actual input']);
    validateCommand.options.tab = '7';
    const validation = await dispatchCommand(validateCommand, new AbortController().signal);
    expect(validation.structuredContent).toMatchObject({ code: 'recipe_candidate_changed' });
    expect(fs.existsSync(path.join(directory, 'lookup.json'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(candidatePath, 'utf8')).name).toBe('New draft');
  });

  it('discovers trusted canonical bundled skills by default and matches Chinese queries without --all', () => {
    const canonicalBundledDir = path.resolve(
      __dirname,
      '../../../skills/browserpaw/assets/recipes',
    );
    const defaults = loadLearnedWorkflows(homeDir, { bundledDir: canonicalBundledDir });
    expect(defaults.length).toBeGreaterThan(0);
    expect(defaults.every((item) => item.kind === 'skill' && item.status === 'bundled')).toBe(true);
    expect(defaults.map((item) => item.id)).toEqual(
      expect.arrayContaining(['x-search-thread', 'reddit-subreddit-posts']),
    );

    const canonicalMatch = matchLearnedWorkflows(defaults, { query: '推特搜索' });
    expect(canonicalMatch[0]).toMatchObject({ id: 'x-search-thread', status: 'bundled' });

    const found = findLearnedWorkflows(homeDir, { query: '推特搜索' });
    expect(found.matches[0]).toMatchObject({ id: 'x-search-thread', status: 'bundled' });
  });

  it.each([
    ['x-search-thread', 30, 100],
    ['youtube-search-videos', 30, 100],
    ['github-repo-search', 30, 100],
    ['mdn-search', 30, 100],
  ])('shows bounds for the bundled %s search limit', (id, defaultLimit, maximum) => {
    const bundledDir = path.resolve(__dirname, '../../../skills/browserpaw/assets/recipes');
    expect(showLearnedWorkflow(id, homeDir, bundledDir)?.summary.inputs.limit).toMatchObject({
      type: 'integer',
      required: false,
      default: defaultLimit,
      minimum: 1,
      maximum,
    });
  });

  it('suppresses bundled entries when a skill is disabled, rolled back/pinned, or user-owned', () => {
    const canonicalBundledDir = path.resolve(
      __dirname,
      '../../../skills/browserpaw/assets/recipes',
    );
    const skillsDir = path.join(homeDir, 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });
    const skillPath = path.join(skillsDir, 'x-search-thread.json');

    // 1. Disabled skill suppresses bundled entry
    fs.writeFileSync(
      skillPath,
      JSON.stringify({
        id: 'x-search-thread',
        autoUpdatePolicy: 'disabled',
        versions: [
          {
            version: 1,
            status: 'disabled',
            hash: 'disabled-hash',
            definition: { id: 'x-search-thread', source: { type: 'builtin', urls: [] } },
            evidence: [],
          },
        ],
      }),
    );
    expect(
      loadLearnedWorkflows(homeDir, { bundledDir: canonicalBundledDir }).some(
        (item) => item.id === 'x-search-thread',
      ),
    ).toBe(false);

    // 2. Rolled-back / pinned active skill exposes only the active version without a duplicate bundled entry
    fs.writeFileSync(
      skillPath,
      JSON.stringify({
        id: 'x-search-thread',
        activeVersion: 1,
        autoUpdatePolicy: 'pinned',
        versions: [
          {
            version: 1,
            status: 'active',
            hash: 'pinned-v1',
            definition: {
              id: 'x-search-thread',
              name: 'Pinned v1 X search',
              domains: ['x.com'],
              source: { type: 'builtin', urls: ['https://x.com/'] },
              inputSchema: { type: 'object', properties: {} },
            },
            evidence: [],
          },
          {
            version: 2,
            status: 'verified',
            hash: 'newer-v2',
            definition: {
              id: 'x-search-thread',
              name: 'Newer v2 X search',
              domains: ['x.com'],
              source: { type: 'builtin', urls: ['https://x.com/'] },
              inputSchema: { type: 'object', properties: {} },
            },
            evidence: [],
          },
        ],
      }),
    );
    const pinnedMatches = loadLearnedWorkflows(homeDir, {
      bundledDir: canonicalBundledDir,
    }).filter((item) => item.id === 'x-search-thread');
    expect(pinnedMatches).toHaveLength(1);
    expect(pinnedMatches[0]).toMatchObject({ status: 'active', name: 'Pinned v1 X search' });

    // 3a. User-owned candidate suppresses bundled entry by default
    fs.writeFileSync(
      skillPath,
      JSON.stringify({
        id: 'x-search-thread',
        versions: [
          {
            version: 1,
            status: 'candidate',
            hash: 'user-candidate',
            definition: {
              id: 'x-search-thread',
              name: 'User candidate X search',
              domains: ['x.com'],
              source: { type: 'agent', urls: ['https://x.com/'] },
              inputSchema: { type: 'object', properties: {} },
            },
            evidence: [],
          },
        ],
      }),
    );
    expect(
      loadLearnedWorkflows(homeDir, { bundledDir: canonicalBundledDir }).some(
        (item) => item.id === 'x-search-thread',
      ),
    ).toBe(false);

    // 3b. Active user-owned skill exposes only the user-owned entry without a duplicate bundled entry
    writeActiveSkill(homeDir, 'x-search-thread', {
      id: 'x-search-thread',
      name: 'User active X search',
      domains: ['x.com'],
      source: { type: 'agent', urls: ['https://x.com/'] },
      inputSchema: { type: 'object', properties: {} },
    });
    const userActiveMatches = loadLearnedWorkflows(homeDir, {
      bundledDir: canonicalBundledDir,
    }).filter((item) => item.id === 'x-search-thread');
    expect(userActiveMatches).toHaveLength(1);
    expect(userActiveMatches[0]).toMatchObject({ status: 'active', name: 'User active X search' });
  });

  it('hides forged builtin skills with unapproved JavaScript hashes unless includeCandidates is true', () => {
    const forgedBundledDir = path.join(homeDir, 'forged-bundled');
    fs.mkdirSync(forgedBundledDir, { recursive: true });
    const forgedCode = 'return { success: true, sources: { page: location.href } };';

    fs.writeFileSync(
      path.join(forgedBundledDir, 'forged-builtin.json'),
      JSON.stringify({
        id: 'forged-builtin',
        name: 'Forged builtin',
        description: 'Untrusted custom JS pretending to be builtin',
        source: { type: 'builtin', urls: ['https://example.com/'] },
        domains: ['example.com'],
        steps: [{ tool: 'chrome_javascript', args: { code: forgedCode }, resultPath: '/result' }],
      }),
    );
    fs.writeFileSync(
      path.join(forgedBundledDir, 'x-search-thread.json'),
      JSON.stringify({
        id: 'x-search-thread',
        name: 'Tampered X search',
        description: 'Tampered JS with a valid builtin id',
        source: { type: 'builtin', urls: ['https://x.com/'] },
        domains: ['x.com'],
        steps: [{ tool: 'chrome_javascript', args: { code: forgedCode }, resultPath: '/result' }],
      }),
    );

    expect(
      loadLearnedWorkflows(homeDir, { includeCandidates: false, bundledDir: forgedBundledDir }),
    ).toEqual([]);

    const withCandidates = loadLearnedWorkflows(homeDir, {
      includeCandidates: true,
      bundledDir: forgedBundledDir,
    });
    expect(withCandidates).toHaveLength(2);
    expect(withCandidates.every((item) => item.status === 'candidate')).toBe(true);
  });

  it('uses word boundaries for short aliases so profile does not match pr', () => {
    const summary = (id: string, keywords: string[]): LearnedWorkflowSummary => ({
      id,
      kind: 'skill',
      status: 'bundled',
      name: id,
      description: id,
      domains: ['x.com', 'github.com'],
      keywords,
      routes: [],
      inputs: {},
      command: `browserpaw recipe run ${id}`,
      sourcePath: `/tmp/${id}.json`,
    });
    const entries = [
      {
        ...summary('github-issue-thread', ['issue', 'issues', 'pr', 'comments']),
        description: 'Read discussion responses.',
      },
      summary('x-profile-posts', ['profile', 'user', 'posts']),
    ];
    const ranked = matchLearnedWorkflows(entries, { query: 'profile' });
    expect(ranked[0]?.id).toBe('x-profile-posts');
    expect(ranked.find((entry) => entry.id === 'github-issue-thread')).toBeUndefined();
    expect(matchLearnedWorkflows(entries, { query: 'paper tissues' })).toEqual([]);
    expect(matchLearnedWorkflows(entries, { query: 'unavailable-issue-recipe' })).toEqual([]);
    expect(matchLearnedWorkflows(entries, { query: 'discussion' })).toEqual([]);
    expect(matchLearnedWorkflows(entries, { query: 'Read issues.' })[0]?.id).toBe(
      'github-issue-thread',
    );
    expect(matchLearnedWorkflows(entries, { query: '查profile资料' })[0]?.id).toBe(
      'x-profile-posts',
    );
  });

  it('requires URL route evidence before attaching an automatic hint', async () => {
    const domain = 'example.net';
    for (const [id, startUrl] of [
      ['host-only-hint', undefined],
      ['matching-route-hint', `https://${domain}/catalog`],
    ] as const) {
      writeActiveSkill(homeDir, id, { id, name: id, domains: [domain], startUrl });
    }
    const runOpen = async (pathname: string) => {
      mockedBrowserCall.mockResolvedValueOnce({
        content: [],
        structuredContent: { success: true, tabId: 42 },
      });
      return dispatchCommand(
        parseCommand(['open', `https://${domain}${pathname}`]),
        new AbortController().signal,
      );
    };
    const unmatched = await runOpen('/unrelated');
    expect(unmatched.structuredContent?.matchedRecipes).toBeUndefined();
    const matched = await runOpen('/catalog');
    expect(matched.structuredContent?.matchedRecipes).toEqual([
      expect.objectContaining({ id: 'matching-route-hint' }),
    ]);
  });

  it('matches structured URL paths and query keys without suggesting unrelated bundled workflows', () => {
    const summary = (
      id: string,
      routes: LearnedWorkflowSummary['routes'],
    ): LearnedWorkflowSummary => ({
      id,
      kind: 'skill',
      status: 'bundled',
      name: id,
      description: id,
      domains: ['www.youtube.com'],
      keywords: ['youtube', 'video'],
      routes,
      inputs: {},
      command: `browserpaw recipe run ${id}`,
      sourcePath: `/tmp/${id}.json`,
    });
    const entries = [
      summary('youtube-video-read', [
        { host: 'www.youtube.com', pathname: '/watch', queryKeys: ['v'] },
      ]),
      summary('youtube-search-videos', [
        { host: 'www.youtube.com', pathname: '/results', queryKeys: ['search_query'] },
      ]),
      summary('youtube-host-only', []),
    ];

    const watch = matchLearnedWorkflows(entries, {
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });
    expect(watch.map((entry) => entry.id)).toEqual(['youtube-video-read']);
    expect(watch[0].urlMatch).toEqual({ specificity: 'query', matchedQueryKeys: ['v'] });

    const results = matchLearnedWorkflows(entries, {
      url: 'https://www.youtube.com/results?search_query=typescript',
    });
    expect(results[0]?.id).toBe('youtube-search-videos');
    expect(results[0].urlMatch?.specificity).toBe('query');
  });

  it('enforces declared required inputs and rejects empty numeric values', () => {
    expect(() =>
      coerceWorkflowInputs({}, { fixedPageId: { type: 'string', required: true } }),
    ).toThrow(/required/i);
    expect(() => coerceWorkflowInputs({ limit: '' }, { limit: { type: 'number' } })).toThrow(
      /number/i,
    );
    expect(() => coerceWorkflowInputs({ limit: '   ' }, { limit: { type: 'number' } })).toThrow(
      /number/i,
    );
    expect(coerceWorkflowInputs({}, { lang: { type: 'string', default: 'en' } })).toEqual({
      lang: 'en',
    });
  });

  it('validates enum, numeric range, string length, and pattern constraints from input specs', () => {
    const specs: Record<string, RecipeInputSpec> = {
      feed: { type: 'string', enum: ['top', 'new', 'best'] },
      limit: { type: 'integer', minimum: 1, maximum: 20 },
      query: { type: 'string', minLength: 2, maxLength: 5 },
      bvid: { type: 'string', pattern: '^BV[0-9A-Za-z]{6,20}$' },
    };
    expect(
      coerceWorkflowInputs({ feed: 'new', limit: '5', query: 'abc', bvid: 'BV1xx411c7mD' }, specs),
    ).toEqual({ feed: 'new', limit: 5, query: 'abc', bvid: 'BV1xx411c7mD' });
    expect(() => coerceWorkflowInputs({ feed: 'weekly' }, specs)).toThrow(/one of/i);
    expect(() => coerceWorkflowInputs({ limit: '0' }, specs)).toThrow(/at least 1/i);
    expect(() => coerceWorkflowInputs({ limit: '21' }, specs)).toThrow(/at most 20/i);
    expect(() => coerceWorkflowInputs({ query: 'a' }, specs)).toThrow(/at least 2 character/i);
    expect(() => coerceWorkflowInputs({ query: 'abcdef' }, specs)).toThrow(/at most 5 character/i);
    expect(() => coerceWorkflowInputs({ bvid: 'XXbad' }, specs)).toThrow(/pattern/i);
    expect(() => coerceWorkflowInputs({ x: 'y' }, { x: { type: 'string', pattern: '[' } })).toThrow(
      /invalid pattern/i,
    );
  });

  it('rejects undeclared input keys only when the spec declares inputs', () => {
    expect(() =>
      coerceWorkflowInputs({ query: 'ok', extra: 'nope' }, { query: { type: 'string' } }),
    ).toThrow(/not declared/i);
    expect(coerceWorkflowInputs({ anything: 'value' }, {})).toEqual({ anything: 'value' });
    expect(coerceWorkflowInputs({}, { limit: { type: 'integer', default: 8 } })).toEqual({
      limit: 8,
    });
  });

  it('allows public keyword and author params while rejecting credential params', () => {
    expect(() =>
      validateSavedRecipe({
        id: 'public-params',
        steps: [['open', 'https://example.com/search?keyword=books&author=ada']],
      }),
    ).not.toThrow();
    for (const url of [
      'https://example.com/?token=abc',
      'https://example.com/?access_token=abc',
      'https://example.com/?api_key=abc',
      'https://example.com/?session_id=abc',
    ]) {
      expect(() => validateSavedRecipe({ id: 'credential-param', steps: [['open', url]] })).toThrow(
        /credential/i,
      );
    }
  });

  it('rejects recipes that would exceed the readable 256 KiB budget', () => {
    const oversized = validateSavedRecipe({
      id: 'oversized-recipe',
      steps: Array.from({ length: 100 }, () => ['text', `css:${'a'.repeat(3000)}`]),
    });
    expect(() => serializeSavedRecipe(oversized)).toThrow(/256 KiB/i);
  });

  it('prefers the active host slot recipes directory over legacy host/recipes and ignores staged-only slots', () => {
    const legacyRecipes = path.join(homeDir, 'host', 'recipes');
    fs.mkdirSync(legacyRecipes, { recursive: true });
    fs.writeFileSync(path.join(homeDir, 'host', 'host.cjs'), '// legacy host\n');
    fs.writeFileSync(path.join(homeDir, 'host', 'host-version.txt'), '5.0.0\n');
    fs.writeFileSync(
      path.join(legacyRecipes, 'legacy-only.json'),
      JSON.stringify({ id: 'legacy-only', name: 'Legacy', domains: ['example.com'], steps: [] }),
    );

    const candidateDist = path.join(homeDir, 'candidate-dist');
    fs.mkdirSync(path.join(candidateDist, 'recipes'), { recursive: true });
    fs.writeFileSync(path.join(candidateDist, 'host.cjs'), '// candidate host\n');
    fs.writeFileSync(
      path.join(candidateDist, 'recipes', 'candidate-only.json'),
      JSON.stringify({
        id: 'candidate-only',
        name: 'Candidate',
        domains: ['example.com'],
        steps: [],
      }),
    );

    const staged = stageHostCandidate(homeDir, candidateDist, '5.2.0');
    expect(staged.staged).toBe(true);
    const state = readHostUpdaterState(homeDir);
    // Active slot is the snapshotted legacy host, NOT the staged candidate
    expect(resolveBundledRecipesDirectory(homeDir)).toBe(
      path.join(homeDir, 'host', 'versions', state.activeSlotId!, 'recipes'),
    );

    // Once activated, active slot's recipes directory takes priority over legacy host/recipes
    writeHostUpdaterState(homeDir, {
      ...state,
      phase: 'committed',
      activeSlotId: staged.slot!.slotId,
      stagedSlotId: undefined,
    });
    expect(resolveBundledRecipesDirectory(homeDir)).toBe(
      path.join(homeDir, 'host', 'versions', staged.slot!.slotId, 'recipes'),
    );
  });

  it('routes Xiaohongshu detail links without mistaking invalid paths or missing queries for ready searches', () => {
    const route = (part: string, id?: string, values: string[] = []) =>
      resolvePluginRoute('https://www.xiaohongshu.com' + part, values, id, homeDir);
    const noteId = 'a'.repeat(24);
    const authorId = 'b'.repeat(24);
    for (const path of ['/search_result', '/search_result?keyword=%20', '/ai_chat_tab']) {
      const found = route(path);
      expect(found.preview).toMatchObject({
        missing: ['query'],
        reason: 'supply missing KEY=VALUE inputs',
      });
      expect(found.args).toBeUndefined();
    }
    expect(route('/search_result', undefined, ['query=coffee', 'limit=36']).args).toEqual([
      'xiaohongshu-visible-search',
      'query=coffee',
      'limit=36',
    ]);
    for (const part of [
      '/website-login',
      '/explore/bad',
      '/user/profile/comment',
      '/search_result?keyword=coffee&keyword=tea',
    ]) {
      expect(route(part).preview).toEqual({
        reason: 'no match',
        choices: [],
        fallback: 'browserpaw open URL --observe',
      });
    }
    expect(route('/explore/bad', 'xiaohongshu-note-detail').preview).not.toHaveProperty(
      'preflight',
    );
    for (const part of [
      '/explore/',
      '/discovery/item/',
      '/search_result/',
      '/user/profile/' + authorId + '/',
    ]) {
      const rawPath = part + noteId + '?xsec_token=PRIVATE';
      expect(route(rawPath).preview).toMatchObject({ reason: 'choose --id' });
      for (const name of ['xiaohongshu-note-detail', 'xiaohongshu-media-discovery']) {
        const found = route(rawPath, name);
        expect(found.args).toContain('noteId=' + noteId);
        if (part.includes('profile')) expect(found.args).toContain('authorId=' + authorId);
        expect(JSON.stringify(found)).not.toContain('PRIVATE');
      }
    }
  });

  it('FX-15: emits concise <= 1 KB preflight hints for X and Xiaohongshu without fabricating unavailable routes', () => {
    // 1. Installed active X capability wins over bundled tie and includes concise preflight
    const xSkillDef = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../../skills/browserpaw/assets/recipes/x-post-detail.json'),
        'utf8',
      ),
    );
    fs.mkdirSync(path.join(homeDir, 'skills'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, 'skills', 'x-post-detail.json'),
      JSON.stringify({
        id: 'x-post-detail',
        activeVersion: 1,
        versions: [
          {
            version: 1,
            status: 'active',
            verifiedAt: '2026-12-20T00:00:00.000Z',
            definition: xSkillDef,
          },
        ],
      }),
    );

    const xMatched = resolvePluginRoute(
      'https://x.com/alice/status/19876543210',
      [],
      undefined,
      homeDir,
    );
    expect(xMatched.args).toEqual(['x-post-detail', 'author=alice', 'postId=19876543210']);
    const xPreflight = (xMatched.preview as { preflight?: Record<string, unknown> }).preflight;
    expect(xPreflight).toMatchObject({
      site: 'x.com',
      capabilityId: 'x-post-detail',
      installed: true,
      active: true,
      verified: true,
      loginRequired: true,
      mediaToolsRequired: ['yt-dlp', 'gallery-dl'],
      suggestedCommand: 'browserpaw route URL --id x-post-detail --run',
    });
    const xSerialized = JSON.stringify(xPreflight);
    expect(Buffer.byteLength(xSerialized, 'utf8')).toBeLessThanOrEqual(1024);
    expect(xSerialized).not.toContain(xSkillDef.description);

    // 2. Xiaohongshu capability reports profileConfigured=false until configured, then true
    const xhsSkillDef = JSON.parse(
      fs.readFileSync(
        path.resolve(
          __dirname,
          '../../../skills/browserpaw/assets/recipes/xiaohongshu-visible-search.json',
        ),
        'utf8',
      ),
    );
    fs.writeFileSync(
      path.join(homeDir, 'skills', 'xiaohongshu-visible-search.json'),
      JSON.stringify({
        id: 'xiaohongshu-visible-search',
        activeVersion: 1,
        versions: [
          {
            version: 1,
            status: 'active',
            verifiedAt: '2026-12-20T00:00:00.000Z',
            definition: xhsSkillDef,
          },
        ],
      }),
    );
    const xhsNoProfile = resolvePluginRoute(
      'https://www.xiaohongshu.com/search_result?keyword=coffee',
      [],
      undefined,
      homeDir,
    );
    expect(xhsNoProfile.args).toEqual(['xiaohongshu-visible-search', 'query=coffee']);
    const xhsHintBefore = (xhsNoProfile.preview as { preflight?: Record<string, unknown> })
      .preflight;
    expect(xhsHintBefore).toMatchObject({
      site: 'xiaohongshu.com',
      capabilityId: 'xiaohongshu-visible-search',
      installed: true,
      active: true,
      verified: true,
      loginRequired: true,
      profileConfigured: false,
    });
    expect(xhsHintBefore).not.toHaveProperty('mediaToolsRequired');
    expect(Buffer.byteLength(JSON.stringify(xhsHintBefore), 'utf8')).toBeLessThanOrEqual(1024);

    fs.writeFileSync(
      path.join(homeDir, 'plugin-profiles.json'),
      JSON.stringify({
        xiaohongshu: {
          profileDirectory: 'Profile 1',
          profileName: 'Research',
          updatedAt: '2026-12-20T00:00:00.000Z',
        },
      }),
    );
    const xhsWithProfile = resolvePluginRoute(
      'https://www.xiaohongshu.com/search_result?keyword=coffee',
      [],
      undefined,
      homeDir,
    );
    expect(
      (xhsWithProfile.preview as { preflight?: { profileConfigured?: boolean } }).preflight
        ?.profileConfigured,
    ).toBe(true);

    // 3. Unavailable capability under pureCore returns recovery command without fabricating args
    fs.rmSync(path.join(homeDir, 'skills', 'x-post-detail.json'));
    fs.writeFileSync(path.join(homeDir, 'preferences.json'), JSON.stringify({ pureCore: true }));
    const unavailable = resolvePluginRoute(
      'https://x.com/alice/status/19876543210',
      [],
      undefined,
      homeDir,
    );
    expect(unavailable.args).toBeUndefined();
    const unavailablePreflight = (unavailable.preview as { preflight?: Record<string, unknown> })
      .preflight;
    expect(unavailablePreflight).toMatchObject({
      site: 'x.com',
      capabilityId: 'x-post-detail',
      installed: false,
      active: false,
      recoveryCommand: 'browserpaw plugin install x-post-detail --yes',
    });
    expect(Buffer.byteLength(JSON.stringify(unavailablePreflight), 'utf8')).toBeLessThanOrEqual(
      1024,
    );
  });
});
import { readHostUpdaterState, stageHostCandidate, writeHostUpdaterState } from './host-updater';
