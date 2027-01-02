import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it, jest } from '@jest/globals';
import { validator } from './schema-validation';
import { BrowserSkillStore, type SkillBrowser, type SkillDefinition } from './browser-skills';
import { PUBLISHED_READ_ONLY_PROGRAMS, programHash } from './skill-read-program';
import { resolveBundledStartUrl, resolvePlaceTimeZone } from './bundled-recipe-context';
import { sanitizeAndLimitOutput } from '../../chrome-extension/utils/output-sanitizer';

type JsonObject = Record<string, any>;

const recipeRoot = path.resolve(__dirname, '../../../skills/browserpaw/assets/recipes');
const rootVersion = (
  JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8')) as {
    version: string;
  }
).version;
const recipe = (id: string): SkillDefinition =>
  JSON.parse(fs.readFileSync(path.join(recipeRoot, `${id}.json`), 'utf8')) as SkillDefinition;

const expandTemplateUrl = (template: string, inputs: JsonObject): string =>
  template.replace(/\{\{([a-zA-Z][a-zA-Z0-9_]*)\}\}/g, (_match, key) => {
    const value = inputs[key];
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw new Error(`URL input ${key} must be a string or number`);
    }
    return encodeURIComponent(String(value));
  });

const assertValidExpandedRecipeUrl = (
  rawTemplate: string,
  inputs: JsonObject,
  domains: string[],
): void => {
  const expanded = expandTemplateUrl(rawTemplate, inputs);
  expect(expanded).not.toMatch(/\{\{|\}\}/);
  const parsed = new URL(expanded);
  expect(parsed.protocol).toBe('https:');
  expect(domains).toContain(parsed.hostname);
};

const toolResult = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  isError: false,
});

const decodeInput = (code: string): { input: JsonObject; body: string } => {
  const firstLine = code.slice(0, code.indexOf('\n'));
  const match = /^const input = (.*);$/.exec(firstLine);
  if (!match) throw new Error('BrowserSkillStore did not provide serialized input');
  return { input: JSON.parse(match[1]) as JsonObject, body: code.slice(firstLine.length + 1) };
};

interface FakePage {
  location: JsonObject;
  fetch: (url: string, init?: unknown) => Promise<JsonObject>;
  document?: JsonObject;
  DOMParser?: new () => JsonObject;
  globalThis?: JsonObject;
  setTimeout?: (callback: () => void, delay?: number) => unknown;
  clearTimeout?: (timer: unknown) => void;
}

const pageLocation = (href: string): JsonObject => {
  const url = new URL(href);
  return { origin: url.origin, href: url.href, pathname: url.pathname };
};

const response = (url: string, body: unknown, ok = true, status = 200): JsonObject => ({
  ok,
  status,
  url,
  json: async () => body,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

const runPageCode = async (code: string, page: FakePage): Promise<JsonObject> => {
  const { input, body } = decodeInput(code);
  const fn = new Function(
    'input',
    'location',
    'fetch',
    'document',
    'DOMParser',
    'URL',
    'setTimeout',
    'clearTimeout',
    'globalThis',
    `return (async () => {${body}})();`,
  ) as (...args: unknown[]) => Promise<unknown>;
  const value = await fn(
    input,
    page.location,
    page.fetch,
    page.document,
    page.DOMParser,
    URL,
    page.setTimeout || setTimeout,
    page.clearTimeout || clearTimeout,
    page.globalThis ?? globalThis,
  );
  const sanitized = sanitizeAndLimitOutput(value);
  return JSON.parse(sanitized.text) as JsonObject;
};

const atomDocument = (xml: string): JsonObject => {
  const entry = (body: string): JsonObject => {
    const tag = (name: string): string =>
      body.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1] ?? '';
    const link = body.match(/<link\b[^>]*\bhref="([^"]*)"/)?.[1] ?? '';
    return {
      querySelector: (selector: string) => {
        if (selector === 'title') return { textContent: tag('title') };
        if (selector === 'updated') return { textContent: tag('updated') };
        if (selector === 'link') return { getAttribute: () => link };
        return null;
      },
    };
  };
  return {
    querySelector: (selector: string) => (selector === 'parsererror' ? null : null),
    querySelectorAll: (selector: string) =>
      selector === 'entry'
        ? Array.from(xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g), (match) => entry(match[1]))
        : [],
  };
};

const arxivAtomDocument = (xml: string): JsonObject => {
  const entry = (body: string): JsonObject => {
    const tag = (name: string): string =>
      body.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1] ?? '';
    const link = body.match(/<link\b[^>]*\bhref="([^"]*)"/)?.[1] ?? '';
    return {
      querySelector: (selector: string) => {
        if (selector === 'id') return { textContent: tag('id') };
        if (selector === 'title') return { textContent: tag('title') };
        if (selector === 'summary') return { textContent: tag('summary') };
        if (selector === 'published') return { textContent: tag('published') };
        if (selector === 'updated') return { textContent: tag('updated') };
        if (selector.startsWith('link')) return { getAttribute: () => link };
        return null;
      },
      querySelectorAll: (selector: string) =>
        selector === 'author'
          ? Array.from(body.matchAll(/<author>([\s\S]*?)<\/author>/g), (match) => ({
              querySelector: (name: string) =>
                name === 'name'
                  ? {
                      textContent: match[1].match(/<name>([\s\S]*?)<\/name>/)?.[1] ?? '',
                    }
                  : null,
            }))
          : [],
    };
  };
  return {
    querySelector: (selector: string) => (selector === 'parsererror' ? null : null),
    querySelectorAll: (selector: string) =>
      selector === 'entry'
        ? Array.from(xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g), (match) => entry(match[1]))
        : [],
  };
};

const xArticle = (author: string, postId: string, text: string, parentId?: string): JsonObject => {
  const article: JsonObject = {
    __reactFiberFixture: {
      memoizedProps: { tweet: { id_str: postId, in_reply_to_status_id_str: parentId } },
    },
    getBoundingClientRect: () => ({ width: 600, height: 200 }),
    querySelector: (selector: string) => {
      if (selector === '[data-testid="tweetText"]') return { innerText: text };
      if (selector === '[data-testid="User-Name"]') return { innerText: `${author}\n@${author}` };
      return null;
    },
    querySelectorAll: (selector: string) =>
      selector === 'a:has(time)'
        ? [
            {
              getAttribute: () => `/${author}/status/${postId}`,
              querySelector: () => ({
                getAttribute: () => '2026-10-27T00:00:00.000Z',
              }),
            },
          ]
        : [],
    closest: (selector: string) => (selector === 'section' ? article.__section || null : null),
  };
  return article;
};

const xPage = (articles: JsonObject[], href: string): FakePage => {
  const section: JsonObject = {
    querySelectorAll: (selector: string) => (selector === 'article' ? articles : []),
  };
  for (const article of articles) article.__section = section;
  return {
    location: pageLocation(href),
    fetch: async () => response('', ''),
    document: {
      querySelectorAll: (selector: string) => {
        if (selector === 'article') return articles;
        if (selector === 'form') return [];
        return [];
      },
    },
    setTimeout: (callback) => {
      callback();
      return 1;
    },
    clearTimeout: () => {},
  };
};

const xEmptyStatePage = (text: string, href: string, hidden = false): FakePage => {
  const page = xPage([], href);
  page.document = {
    ...page.document,
    querySelector: (selector: string) =>
      selector === 'main [data-testid="emptyState"]'
        ? {
            hidden,
            getAttribute: () => null,
            getBoundingClientRect: () =>
              hidden ? { width: 0, height: 0 } : { width: 500, height: 120 },
            innerText: text,
          }
        : null,
  };
  return page;
};

const searchQuery = 'browserpaw';
const xSearchUrl = 'https://x.com/search?q=browserpaw&src=typed_query&f=live';
const youtubeSearchUrl = 'https://www.youtube.com/results?search_query=browserpaw';
const githubSearchUrl = 'https://github.com/search?q=browserpaw&type=repositories';
const mdnSearchUrl = 'https://developer.mozilla.org/en-US/search?q=browserpaw';

const youtubeSearchPage = (entries: JsonObject[], queryUrl = youtubeSearchUrl): FakePage => ({
  location: pageLocation(youtubeSearchUrl),
  fetch: async () => response('', ''),
  globalThis: {
    ytInitialData: {
      currentUrl: queryUrl,
      contents: {
        twoColumnSearchResultsRenderer: {
          primaryContents: {
            sectionListRenderer: {
              contents: [{ itemSectionRenderer: { contents: entries } }],
            },
          },
        },
      },
    },
  },
  setTimeout: (callback) => {
    callback();
    return 1;
  },
});

const apiSearchPage = (href: string, payload: unknown): FakePage => ({
  location: pageLocation(href),
  fetch: async (url) => response(url, payload),
});

const searchFixtures = [
  {
    id: 'x-search-thread',
    resultKey: 'posts',
    coverage: 'visible_only',
    defaultLimit: 30,
    maxLimit: 100,
    page: (count: number) =>
      xPage(
        Array.from({ length: count }, (_, index) =>
          xArticle('test', String(index), `Fixture post ${index}`),
        ),
        xSearchUrl,
      ),
  },
  {
    id: 'youtube-search-videos',
    resultKey: 'videos',
    coverage: 'loaded_results',
    defaultLimit: 30,
    maxLimit: 100,
    page: (count: number) =>
      youtubeSearchPage(
        Array.from({ length: count }, (_, index) => ({
          videoRenderer: {
            videoId: String(index).padStart(11, '0'),
            title: { simpleText: `Fixture video ${index}` },
          },
        })),
      ),
  },
  {
    id: 'github-repo-search',
    resultKey: 'repositories',
    coverage: 'api_page',
    defaultLimit: 30,
    maxLimit: 100,
    page: (count: number) =>
      apiSearchPage(githubSearchUrl, {
        total_count: count,
        items: Array.from({ length: count }, (_, index) => ({
          full_name: `fixture/repo-${index}`,
        })),
      }),
  },
  {
    id: 'mdn-search',
    resultKey: 'documents',
    coverage: 'api_page',
    defaultLimit: 30,
    maxLimit: 100,
    page: (count: number) =>
      apiSearchPage(mdnSearchUrl, {
        metadata: { total: { value: count } },
        documents: Array.from({ length: count }, (_, index) => ({
          mdn_url: `/en-US/docs/Fixture_${index}`,
          title: `Fixture document ${index}`,
        })),
      }),
  },
];

const runSearchFixture = async (
  definition: SkillDefinition,
  page: FakePage,
  limit?: number,
): Promise<JsonObject> => {
  const input = { query: searchQuery, ...(limit === undefined ? {} : { limit }) };
  expect(validator.getDefaultingValidator(definition.inputSchema)(input).valid).toBe(true);
  return runPageCode(
    `const input = ${JSON.stringify(input)};\n${definition.steps[0].args.code}`,
    page,
  );
};

const validateWithFixture = async (
  definition: SkillDefinition,
  pageFor: (url: string) => FakePage,
  observeFor: (input: JsonObject) => unknown,
): Promise<{ definitions: SkillDefinition[]; outputs: JsonObject[]; browser: SkillBrowser }> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-recipe-contract-'));
  let taskNumber = 0;
  const pages = new Map<string, FakePage>();
  const inputs = new Map<string, JsonObject>();
  const outputs: JsonObject[] = [];
  const browser: SkillBrowser = {
    start: jest.fn(async () => ({ taskId: `task-${++taskNumber}` })),
    open: jest.fn(async (taskId: string, url: string) => {
      pages.set(taskId, pageFor(url));
      return { tabId: taskNumber };
    }),
    call: jest.fn(async (taskId: string, tool: string, args: Record<string, unknown>) => {
      if (tool === 'chrome_javascript') {
        const current = pages.get(taskId);
        if (!current) throw new Error('Missing fake page');
        const { input } = decodeInput(String(args.code));
        inputs.set(taskId, input);
        const output = await runPageCode(String(args.code), current);
        outputs.push(output);
        return toolResult({ success: true, result: JSON.stringify(output) });
      }
      if (tool === 'chrome_read_dom') {
        return toolResult({ treeString: observeFor(inputs.get(taskId) || {}) });
      }
      if (tool === 'chrome_network_request') {
        const requestUrl = String(args.url || '');
        expect(requestUrl).not.toMatch(/\{\{|\}\}/);
        const parsedUrl = new URL(requestUrl);
        expect(parsedUrl.protocol).toBe('https:');
        expect(definition.domains).toContain(parsedUrl.hostname);
        return toolResult({ response: { body: observeFor(inputs.get(taskId) || {}) } });
      }
      throw new Error(`Unexpected recipe tool: ${tool}`);
    }),
    finish: jest.fn(async () => {}),
  };
  const store = new BrowserSkillStore({ root, browser });
  try {
    await store.loadBundledSkills(recipeRoot);
    await store.propose(definition);
    await store.validate(definition.id);
    return { definitions: [definition], outputs, browser };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

describe('bundled recipe production contracts', () => {
  it.each(searchFixtures)(
    '$id applies the declared limit and reports results returned and coverage',
    async ({ id, resultKey, coverage, defaultLimit, maxLimit, page }) => {
      const definition = recipe(id);
      const checkInput = validator.getDefaultingValidator(definition.inputSchema);
      const checkOutput = validator.getValidator(definition.outputSchema);
      for (const invalid of [0, maxLimit + 1, 1.5]) {
        expect(checkInput({ query: searchQuery, limit: invalid }).valid).toBe(false);
      }
      for (const [inputLimit, available, limit, returnedCount] of [
        [undefined, maxLimit + 1, defaultLimit, defaultLimit],
        [1, maxLimit + 1, 1, 1],
        [maxLimit, maxLimit + 1, maxLimit, maxLimit],
        [maxLimit, 1, maxLimit, 1],
      ] as const) {
        const output = await runSearchFixture(definition, page(available), inputLimit);
        expect(checkOutput(output).valid).toBe(true);
        expect(output).toMatchObject({ status: 'ok', coverage, limit, returnedCount });
        expect(output[resultKey]).toHaveLength(returnedCount);
      }
    },
  );

  it('returns zero API results only when the response confirms the result set is empty', async () => {
    const github = recipe('github-repo-search');
    const mdn = recipe('mdn-search');
    const emptyGitHub = await runSearchFixture(
      github,
      apiSearchPage(githubSearchUrl, { items: [], total_count: 0 }),
    );
    const emptyMdn = await runSearchFixture(
      mdn,
      apiSearchPage(mdnSearchUrl, {
        documents: [],
        metadata: { total: { value: 0, relation: 'eq' } },
      }),
    );
    expect(emptyGitHub).toMatchObject({
      success: true,
      status: 'empty',
      coverage: 'api_page',
      limit: 30,
      returnedCount: 0,
      repositories: [],
    });
    expect(emptyMdn).toMatchObject({
      success: true,
      status: 'empty',
      coverage: 'api_page',
      limit: 30,
      returnedCount: 0,
      documents: [],
    });
    expect(validator.getValidator(github.outputSchema)(emptyGitHub).valid).toBe(true);
    expect(validator.getValidator(mdn.outputSchema)(emptyMdn).valid).toBe(true);

    const incomplete = await runSearchFixture(
      github,
      apiSearchPage(githubSearchUrl, { items: [], total_count: 0, incomplete_results: true }),
    );
    expect(incomplete).toMatchObject({ success: false, status: 'incomplete_results', limit: 30 });
    expect(incomplete).not.toHaveProperty('returnedCount');

    const failures = [
      await runSearchFixture(
        github,
        apiSearchPage(githubSearchUrl, { items: [], total_count: 10 }),
      ),
      await runSearchFixture(mdn, apiSearchPage(mdnSearchUrl, { documents: [] })),
      await runSearchFixture(
        mdn,
        apiSearchPage(mdnSearchUrl, {
          documents: [],
          metadata: { total: { value: 0, relation: 'gte' } },
        }),
      ),
      await runSearchFixture(
        mdn,
        apiSearchPage(mdnSearchUrl, {
          documents: [{ mdn_url: '//invalid.example/test', title: 'Invalid evidence' }],
          metadata: { total: { value: 1 } },
        }),
      ),
    ];
    for (const failure of failures) {
      expect(failure).toMatchObject({ success: false, status: 'schema_changed', limit: 30 });
      expect(failure).not.toHaveProperty('returnedCount');
    }
  });

  it('distinguishes a query-bound YouTube empty state from promotions, stale data, and unreadable videos', async () => {
    const definition = recipe('youtube-search-videos');
    const emptyState = { backgroundPromoRenderer: { title: { simpleText: 'No results found' } } };
    const empty = await runSearchFixture(definition, youtubeSearchPage([emptyState]));
    expect(empty).toMatchObject({
      success: true,
      status: 'empty',
      coverage: 'loaded_results',
      returnedCount: 0,
      videos: [],
    });
    expect(validator.getValidator(definition.outputSchema)(empty).valid).toBe(true);

    for (const fixture of [
      youtubeSearchPage([
        { backgroundPromoRenderer: { title: { simpleText: 'Discover new videos' } } },
      ]),
      youtubeSearchPage([emptyState], 'https://www.youtube.com/results?search_query=previous'),
    ]) {
      const pending = await runSearchFixture(definition, fixture);
      expect(pending).toMatchObject({ success: false, status: 'loading_timeout', limit: 30 });
      expect(pending).not.toHaveProperty('returnedCount');
    }
    const unreadable = await runSearchFixture(
      definition,
      youtubeSearchPage([{ videoRenderer: { videoId: 'invalid' } }]),
    );
    expect(unreadable).toMatchObject({ success: false, status: 'unreadable', limit: 30 });
    expect(unreadable).not.toHaveProperty('returnedCount');
  });

  it('keeps wrong-query X data and explicit login outside successful results', async () => {
    const definition = recipe('x-search-thread');
    const mismatched = await runSearchFixture(
      definition,
      xPage([xArticle('test', '42', 'Stale result')], 'https://x.com/search?q=previous'),
    );
    expect(mismatched).toMatchObject({ success: false, status: 'page_not_ready', limit: 30 });
    expect(mismatched).not.toHaveProperty('returnedCount');

    const login = await runSearchFixture(definition, xPage([], 'https://x.com/i/flow/login'));
    expect(login).toMatchObject({
      success: false,
      status: 'requires_auth',
      requiresLogin: true,
      limit: 30,
    });
    expect(login).not.toHaveProperty('returnedCount');
  });

  it('enforces meta-contract across all bundled recipes (published hash, test inputs, and required-only default expansion)', () => {
    const files = fs
      .readdirSync(recipeRoot)
      .filter((name) => name.endsWith('.json'))
      .sort();
    expect(files.length).toBe(35);

    for (const file of files) {
      const def = JSON.parse(
        fs.readFileSync(path.join(recipeRoot, file), 'utf8'),
      ) as SkillDefinition;
      expect(def.id).toBe(file.slice(0, -5));
      const code = String(def.steps[0]?.args?.code || '');
      expect(programHash(code)).toBe(PUBLISHED_READ_ONLY_PROGRAMS[def.id]);
      expect(def.tests.length).toBeGreaterThanOrEqual(2);

      const validateWithDefaults = validator.getDefaultingValidator(def.inputSchema);
      const verifications = Array.isArray(def.verification) ? def.verification : [def.verification];

      for (const testCase of def.tests) {
        const clonedInputs = structuredClone(testCase.inputs) as JsonObject;
        expect(validateWithDefaults(clonedInputs).valid).toBe(true);
        assertValidExpandedRecipeUrl(def.startUrl, clonedInputs, def.domains);
        for (const verify of verifications) {
          if (verify.tool === 'chrome_network_request') {
            assertValidExpandedRecipeUrl(String(verify.args.url), clonedInputs, def.domains);
          }
        }
      }

      const requiredKeys = Array.isArray(def.inputSchema.required)
        ? (def.inputSchema.required as string[])
        : [];
      const minimalInputs: JsonObject = {};
      for (const key of requiredKeys) {
        minimalInputs[key] = structuredClone(def.tests[0].inputs[key]);
      }
      expect(validateWithDefaults(minimalInputs).valid).toBe(true);
      assertValidExpandedRecipeUrl(def.startUrl, minimalInputs, def.domains);
      for (const verify of verifications) {
        if (verify.tool === 'chrome_network_request') {
          assertValidExpandedRecipeUrl(String(verify.args.url), minimalInputs, def.domains);
        }
      }
    }
  });

  it('keeps the MDN API source verifiable after runtime output sanitization', async () => {
    const definition = recipe('mdn-search');
    const fetch = async (url: string) => {
      const query = new URL(url).searchParams.get('q');
      const document =
        query === 'AbortController'
          ? {
              mdn_url: '/en-US/docs/Web/API/AbortController',
              title: 'AbortController',
              summary: 'The AbortController interface represents a controller object.',
            }
          : {
              mdn_url: '/en-US/docs/Web/API/Fetch_API',
              title: 'Fetch API',
              summary: 'The Fetch API provides an interface for fetching resources.',
            };
      return response(url, {
        documents: [document],
        metadata: { total: { value: 1 } },
      });
    };
    const pageFor = (url: string): FakePage => ({ location: pageLocation(url), fetch });
    const result = await validateWithFixture(definition, pageFor, (input) =>
      String(input.query || '').includes('Abort') ? 'AbortController' : 'Fetch API',
    );
    expect(result.outputs[0].sources).toEqual({
      api: 'https://developer.mozilla.org/api/v1/search?q=fetch&locale=en-US',
      page: 'https://developer.mozilla.org/en-US/search?q=fetch',
    });
    expect(result.outputs[0].documents[0].url).toBe(
      'https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API',
    );
  });

  it('pairs MDN translations by path and only anchors a verified document heading', async () => {
    const def = recipe('mdn-search');
    const read = async (samePath: boolean) =>
      runPageCode(
        'const input = {"query":"Array","locale":"zh-CN","heading":"#examples"};\n' +
          def.steps[0].args.code,
        {
          location: pageLocation('https://developer.mozilla.org/zh-CN/search?q=Array'),
          fetch: async (url) => {
            if (url.endsWith('/index.json')) {
              return response(url, {
                doc: {
                  mdn_url: samePath
                    ? '/zh-CN/docs/Web/JavaScript/Array'
                    : '/zh-CN/docs/Web/JavaScript/ArrayBuffer',
                  toc: [{ id: 'examples', text: '示例' }],
                },
              });
            }
            const locale = new URL(url).searchParams.get('locale');
            return response(url, {
              documents: [
                { title: 'Array', mdn_url: '/' + locale + '/docs/Web/JavaScript/Array' },
                {
                  title: 'untrusted',
                  mdn_url: '//outside.example/zh-CN/docs/Web/JavaScript/Array',
                },
              ],
            });
          },
        },
      );
    const result = await read(true);
    expect(result.dedupedCount).toBe(1);
    expect(result.documents).toHaveLength(1);
    expect(result.documents[0]).toMatchObject({
      locale: 'zh-CN',
      section: 'javascript',
      heading: '示例',
      url: 'https://developer.mozilla.org/zh-CN/docs/Web/JavaScript/Array#examples',
      alternateUrls: ['https://developer.mozilla.org/en-US/docs/Web/JavaScript/Array'],
    });
    expect((await read(false)).documents[0].url).toBe(
      'https://developer.mozilla.org/zh-CN/docs/Web/JavaScript/Array',
    );
  });

  it('follows GitHub canonical repository redirects and keeps the page source canonical', async () => {
    const definition = recipe('github-releases');
    const xml = (owner: string, repo: string, title: string) => `
      <feed>
        <entry>
          <title>${title}</title>
          <link href="https://github.com/${owner}/${repo}/releases/tag/v1.0.0" />
          <updated>2026-10-14T17:06:15Z</updated>
        </entry>
      </feed>`;
    const fetch = async (url: string) => {
      if (url.includes('/facebook/react/')) {
        return response(
          url.replace('/facebook/react/', '/react/react/'),
          xml('react', 'react', 'React release'),
        );
      }
      return response(url, xml('microsoft', new URL(url).pathname.split('/')[2], 'Release'));
    };
    const pageFor = (url: string): FakePage => {
      const canonical = url.replace('/facebook/react/', '/react/react/');
      return {
        location: pageLocation(canonical),
        fetch,
        DOMParser: class {
          parseFromString(value: string) {
            return atomDocument(value);
          }
        },
      };
    };
    const result = await validateWithFixture(
      definition,
      pageFor,
      (input) => `Releases: ${String(input.owner || 'react')}/${String(input.repo || 'react')}`,
    );
    expect(result.outputs[0]).toMatchObject({
      repository: 'react/react',
      sources: {
        atom: 'https://github.com/react/react/releases.atom',
        page: 'https://github.com/react/react/releases',
      },
    });
    const extra = await runPageCode(
      `const input = ${JSON.stringify({ owner: 'microsoft', repo: 'TypeScript' })};\n${definition.steps[0].args.code}`,
      pageFor('https://github.com/microsoft/TypeScript/releases'),
    );
    expect(extra.repository).toBe('microsoft/TypeScript');
    expect(extra.releases[0].url).toBe(
      'https://github.com/microsoft/TypeScript/releases/tag/v1.0.0',
    );
  });

  describe('npm-compare', () => {
    const npmMetadata = (
      name: string,
      version: string,
      description: string,
      repository: JsonObject = { url: `git+https://github.com/${name}.git` },
    ) => ({
      name,
      version,
      description,
      license: 'MIT',
      repository,
      engines: { node: '>=18' },
    });

    const metadataByName: Record<string, JsonObject> = {
      react: npmMetadata('react', '19.2.0', 'React is a JavaScript library for web UIs.'),
      vue: npmMetadata('vue', '3.5.22', 'Vue is a progressive JavaScript framework.'),
      express: npmMetadata('express', '5.1.0', 'Fast, unopinionated web framework.'),
      fastify: npmMetadata('fastify', '5.6.1', 'Fast and low overhead web framework.'),
    };

    const npmResponse = (url: string): JsonObject => {
      const parsed = new URL(url);
      const segments = parsed.pathname.split('/').filter(Boolean);
      const encodedName =
        parsed.hostname === 'registry.npmjs.org'
          ? segments[segments.length - 2] || ''
          : segments[segments.length - 1] || '';
      const name = decodeURIComponent(encodedName);
      if (parsed.hostname === 'registry.npmjs.org') {
        return JSON.parse(JSON.stringify(metadataByName[name])) as JsonObject;
      }
      return {
        package: name,
        downloads: name === 'react' ? 100 : name === 'vue' ? 50 : 25,
        start: '2026-06-25',
        end: '2026-07-01',
      };
    };

    it('maps latest metadata and declares independent left and right registry GETs', async () => {
      const definition = recipe('npm-compare');
      const fetch = async (url: string) => response(url, npmResponse(url));
      const run = (inputs: JsonObject) =>
        runPageCode(`const input = ${JSON.stringify(inputs)};\n${definition.steps[0].args.code}`, {
          location: pageLocation(definition.startUrl),
          fetch,
        });
      const reactVue = await run({ left: 'react', right: 'vue' });
      const expressFastify = await run({ left: 'express', right: 'fastify' });

      expect(reactVue).toMatchObject({
        left: {
          package: 'react',
          downloads: 100,
          latestVersion: '19.2.0',
          description: 'React is a JavaScript library for web UIs.',
          license: 'MIT',
          repository: 'https://github.com/react',
          engines: { node: '>=18' },
        },
        right: {
          package: 'vue',
          downloads: 50,
          latestVersion: '3.5.22',
          description: 'Vue is a progressive JavaScript framework.',
        },
        sources: {
          left: 'https://api.npmjs.org/downloads/point/last-week/react',
          right: 'https://api.npmjs.org/downloads/point/last-week/vue',
          metadata: {
            left: 'https://registry.npmjs.org/react/latest',
            right: 'https://registry.npmjs.org/vue/latest',
          },
        },
      });
      expect(expressFastify).toMatchObject({
        left: { package: 'express', latestVersion: '5.1.0' },
        right: { package: 'fastify', latestVersion: '5.6.1' },
      });

      const verifications = definition.verification as unknown as JsonObject[];
      expect(verifications).toMatchObject([
        {
          tool: 'chrome_network_request',
          args: {
            url: 'https://registry.npmjs.org/{{left}}/latest',
            method: 'GET',
          },
          resultPath: '/response/body',
        },
        {
          tool: 'chrome_network_request',
          args: {
            url: 'https://registry.npmjs.org/{{right}}/latest',
            method: 'GET',
          },
          resultPath: '/response/body',
        },
      ]);
      expect(
        definition.tests.map((test) =>
          (test.observe as unknown as JsonObject[]).map((schema) => schema.properties?.name?.const),
        ),
      ).toEqual([
        ['react', 'vue'],
        ['express', 'fastify'],
      ]);
      expect(
        definition.tests.every(
          (test) => (test.observe as unknown as JsonObject[]).length === verifications.length,
        ),
      ).toBe(true);
      expect(definition.tests[0].expect).toMatchObject({
        properties: {
          left: {
            required: ['package', 'downloads', 'latestVersion', 'description'],
          },
          right: {
            required: ['package', 'downloads', 'latestVersion', 'description'],
          },
        },
      });
      expect(
        ((definition.outputSchema as JsonObject).definitions as JsonObject).packageMetric.required,
      ).toEqual(
        expect.arrayContaining([
          'latestVersion',
          'description',
          'license',
          'repository',
          'engines',
        ]),
      );
    });

    it('starts the registry and downloads requests for both packages concurrently', async () => {
      const definition = recipe('npm-compare');
      const calls: string[] = [];
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fetch = async (url: string) => {
        calls.push(url);
        await blocked;
        return response(url, npmResponse(url));
      };
      const page: FakePage = { location: pageLocation('https://registry.npmjs.org/react'), fetch };
      const running = runPageCode(
        `const input = ${JSON.stringify({ left: 'react', right: 'vue' })};\n${definition.steps[0].args.code}`,
        page,
      );

      expect(calls.sort()).toEqual(
        [
          'https://registry.npmjs.org/react/latest',
          'https://registry.npmjs.org/vue/latest',
          'https://api.npmjs.org/downloads/point/last-week/react',
          'https://api.npmjs.org/downloads/point/last-week/vue',
        ].sort(),
      );
      release();
      await expect(running).resolves.toMatchObject({
        success: true,
        status: 'ok',
        left: { latestVersion: '19.2.0' },
        right: { latestVersion: '3.5.22' },
      });
    });

    it('encodes scoped package names for registry metadata and downloads', async () => {
      const definition = recipe('npm-compare');
      const runtime = npmMetadata('@vue/runtime-dom', '3.5.22', 'Vue DOM runtime.') as JsonObject;
      delete runtime.license;
      delete runtime.repository;
      delete runtime.engines;
      const scoped = {
        '@types/node': npmMetadata('@types/node', '24.10.0', 'TypeScript definitions for Node.js.'),
        '@vue/runtime-dom': runtime,
      };
      const calls: string[] = [];
      const fetch = async (url: string) => {
        calls.push(url);
        const parsed = new URL(url);
        const segments = parsed.pathname.split('/').filter(Boolean);
        const encodedName =
          parsed.hostname === 'registry.npmjs.org'
            ? segments[segments.length - 2] || ''
            : segments[segments.length - 1] || '';
        const name = decodeURIComponent(encodedName);
        return response(
          url,
          parsed.hostname === 'registry.npmjs.org'
            ? scoped[name as keyof typeof scoped]
            : {
                package: name,
                downloads: 10,
                start: '2026-06-25',
                end: '2026-07-01',
              },
        );
      };
      const page: FakePage = {
        location: pageLocation('https://registry.npmjs.org/%40types%2Fnode'),
        fetch,
      };
      const output = await runPageCode(
        `const input = ${JSON.stringify({ left: '@types/node', right: '@vue/runtime-dom' })};\n${definition.steps[0].args.code}`,
        page,
      );

      expect(calls.sort()).toEqual(
        [
          'https://registry.npmjs.org/%40types%2Fnode/latest',
          'https://registry.npmjs.org/%40vue%2Fruntime-dom/latest',
          'https://api.npmjs.org/downloads/point/last-week/%40types%2Fnode',
          'https://api.npmjs.org/downloads/point/last-week/%40vue%2Fruntime-dom',
        ].sort(),
      );
      expect(output).toMatchObject({
        success: true,
        left: {
          package: '@types/node',
          latestVersion: '24.10.0',
        },
        right: {
          package: '@vue/runtime-dom',
          latestVersion: '3.5.22',
          license: null,
          repository: null,
          engines: {},
        },
        sources: {
          metadata: {
            left: 'https://registry.npmjs.org/%40types%2Fnode/latest',
            right: 'https://registry.npmjs.org/%40vue%2Fruntime-dom/latest',
          },
        },
      });
      const inputProperties = (definition.inputSchema as JsonObject).properties as JsonObject;
      expect(new RegExp(inputProperties.left.pattern as string).test('@types/node')).toBe(true);
    });

    it('fails explicitly without retries or guessed metadata for bad names and API failures', async () => {
      const definition = recipe('npm-compare');
      const run = (fetch: FakePage['fetch']) =>
        runPageCode(
          `const input = ${JSON.stringify({ left: 'react', right: 'vue' })};\n${definition.steps[0].args.code}`,
          { location: pageLocation('https://registry.npmjs.org/react'), fetch },
        );

      let calls = 0;
      const mismatched = await run(async (url) => {
        calls += 1;
        const body = npmResponse(url);
        if (url === 'https://registry.npmjs.org/react/latest') body.name = 'not-react';
        return response(url, body);
      });
      expect(calls).toBe(4);
      expect(mismatched).toMatchObject({
        success: false,
        status: 'api_error',
        left: 'react',
        right: 'vue',
      });
      expect(String(mismatched.message)).toMatch(/metadata.*name/i);
      expect(mismatched).not.toHaveProperty('left.latestVersion');

      calls = 0;
      const missingVersion = await run(async (url) => {
        calls += 1;
        const body = npmResponse(url);
        if (url === 'https://registry.npmjs.org/react/latest') {
          body.version = '';
        }
        return response(url, body);
      });
      expect(calls).toBe(4);
      expect(missingVersion).toMatchObject({
        success: false,
        status: 'api_error',
        left: 'react',
        right: 'vue',
      });
      expect(String(missingVersion.message)).toMatch(/version/i);

      calls = 0;
      const unavailable = await run(async (url) => {
        calls += 1;
        if (url.includes('/downloads/')) return response(url, {}, false, 503);
        return response(url, npmResponse(url));
      });
      expect(calls).toBe(4);
      expect(unavailable).toMatchObject({
        success: false,
        status: 'api_error',
        left: 'react',
        right: 'vue',
      });
      expect(String(unavailable.message)).toMatch(/downloads.*503/i);

      calls = 0;
      const offline = await run(async () => {
        calls += 1;
        throw new Error('ECONNRESET');
      });
      expect(calls).toBe(4);
      expect(offline).toMatchObject({
        success: false,
        status: 'api_error',
        left: 'react',
        right: 'vue',
      });
      expect(String(offline.message)).toMatch(/ECONNRESET/);
    });
  });

  it('reads current X DOM and Relay replies while excluding nested, external and unlinked posts', async () => {
    const { JSDOM } = createRequire(path.resolve(__dirname, '../../chrome-extension/package.json'))(
      'jsdom',
    );
    const row = (id: string, text: string) =>
      `<article role="none"><div id="row-${id}-author">Alice</div><a href="/alice/status/${id}" id="row-${id}-time">7分钟</a><span id="row-${id}-text">${text}</span></article>`;
    const fixture = new JSDOM(
      `<main><section>
      <article><div dir="auto" lang="zh">Focal post</div><a href="/alice/status/100">19:26 · 2026年12月23日</a><a href="/alice/status/100/analytics">15</a>${row('111', 'Quote')}</article>
      ${row('101', 'Continuation')}${row('102', 'Recommendation')}
      <article><a id="fake-time" href="https://other.example/alice/status/444">1h</a><span id="fake-text">External</span></article>
    </section></main>`,
      { url: 'https://x.com/alice/status/100' },
    );
    const document = fixture.window.document;
    fixture.window.HTMLElement.prototype.getBoundingClientRect = () => ({
      width: 400,
      height: 120,
    });
    document.querySelector('#row-101-text').closest('article').__reactFiberFixture = {
      memoizedProps: {
        timelineTweet: {
          tweet_results: {
            rest_id: '101',
            result: { rest_id: '101', reply_to_results: { rest_id: '100' } },
          },
        },
      },
    };
    const run = async (id: string, input: JsonObject, url: string) => {
      const definition = recipe(id);
      const page = { ...xPage([], url), document };
      const output = await runPageCode(
        `const input = ${JSON.stringify(input)};\n${definition.steps[0].args.code}`,
        page,
      );
      expect(validator.getValidator(definition.outputSchema)(output).valid).toBe(true);
      return output;
    };
    const focal = { author: 'alice', postId: '100' };
    const url = 'https://x.com/alice/status/100';
    expect(await run('x-post-detail', focal, url)).toMatchObject({
      text: 'Focal post',
      publishedAt: '19:26 · 2026年12月23日',
    });
    const thread = await run('x-visible-thread', focal, url);
    expect(thread.posts.map((post: JsonObject) => post.postId)).toEqual(['100', '101']);
    expect(thread.posts[1].parentId).toBe('100');
    const search = await run('x-search-thread', { query: 'browserpaw' }, xSearchUrl);
    expect(search.posts.map((post: JsonObject) => post.text)).toEqual([
      'Continuation',
      'Recommendation',
    ]);
    expect(search.posts[0].publishedAt).toBe('7分钟');
    const profile = await run('x-profile-posts', { username: 'alice' }, 'https://x.com/alice');
    expect(profile.posts).toHaveLength(2);
    document.querySelector('main').textContent = '没有找到 “browserpaw” 的结果';
    expect(await run('x-search-thread', { query: 'browserpaw' }, xSearchUrl)).toMatchObject({
      status: 'empty',
      posts: [],
    });
    fixture.window.close();
  });

  it('waits for X search articles instead of treating SPA login text as authentication failure', async () => {
    const definition = recipe('x-search-thread');
    let polls = 0;
    const page: FakePage = {
      location: pageLocation('https://x.com/search?q=fetch&src=typed_query&f=live'),
      fetch: async () => response('', ''),
      document: {
        body: { innerText: 'Log in Sign up Search' },
        querySelector: () => null,
        querySelectorAll: () => {
          polls += 1;
          if (polls === 1) return [];
          return [
            {
              querySelector: (selector: string) => {
                if (selector === '[data-testid="tweetText"]') return { innerText: 'Loaded post' };
                if (selector === '[data-testid="User-Name"]')
                  return { innerText: 'Loaded Author\n@loaded' };
                return null;
              },
              querySelectorAll: (selector: string) =>
                selector === 'a:has(time)'
                  ? [
                      {
                        getAttribute: () => '/loaded/status/123',
                        querySelector: () => ({
                          getAttribute: () => '2026-10-27T00:00:00.000Z',
                        }),
                      },
                    ]
                  : [],
            },
          ];
        },
      },
      setTimeout: (callback) => {
        callback();
        return 1;
      },
      clearTimeout: () => {},
    };
    const output = await runPageCode(
      `const input = ${JSON.stringify({ query: 'fetch', limit: 8 })};\n${definition.steps[0].args.code}`,
      page,
    );
    expect(output).toMatchObject({
      success: true,
      status: 'ok',
      query: 'fetch',
      sources: { page: 'https://x.com/search?q=fetch&src=typed_query&f=live' },
    });
    expect(output.posts[0].url).toBe('https://x.com/loaded/status/123');
    expect(definition.inputSchema).not.toHaveProperty('properties.thread');
  });

  for (const [language, emptyText] of [
    [
      'Chinese',
      '没有关于“from:MDNWebDocs”的结果尝试搜索其他内容，或者检查你的搜索设置，看看它们是否在保护你不受潜在敏感内容的影响。',
    ],
    ['English', 'No results for "from:MDNWebDocs" Try searching for something else.'],
  ] as const) {
    it(`returns an explicit X empty result instead of timing out (${language})`, async () => {
      const definition = recipe('x-search-thread');
      const href = 'https://x.com/search?q=from%3AMDNWebDocs&src=typed_query&f=live';
      const output = await runPageCode(
        `const input = ${JSON.stringify({ query: 'from:MDNWebDocs', limit: 8 })};\n${definition.steps[0].args.code}`,
        xEmptyStatePage(emptyText, href),
      );
      expect(output).toEqual({
        success: true,
        status: 'empty',
        coverage: 'visible_only',
        query: 'from:MDNWebDocs',
        limit: 8,
        requestedCount: 8,
        returnedCount: 0,
        hasMore: false,
        stopReason: 'end_of_results',
        posts: [],
        sources: { page: href },
      });
    });
  }

  it('does not treat hidden, unknown, or mismatched X empty states as empty results', async () => {
    const definition = recipe('x-search-thread');
    const href = 'https://x.com/search?q=from%3AMDNWebDocs&src=typed_query&f=live';
    for (const { text, hidden } of [
      { text: '没有关于“from:MDNWebDocs”的结果', hidden: true },
      { text: 'Keine Ergebnisse für "from:MDNWebDocs"', hidden: false },
      { text: 'No results for "another query"', hidden: false },
    ]) {
      const output = await runPageCode(
        `const input = ${JSON.stringify({ query: 'from:MDNWebDocs', limit: 8 })};\n${definition.steps[0].args.code}`,
        xEmptyStatePage(text, href, hidden),
      );
      expect(output).toMatchObject({
        success: false,
        status: 'loading_timeout',
        requiresLogin: false,
        query: 'from:MDNWebDocs',
        source: href,
      });
      expect(output).not.toHaveProperty('sources');
    }
  });

  it('does not match a longer X query with the requested query as its prefix', async () => {
    const definition = recipe('x-search-thread');
    const href = 'https://x.com/search?q=foo&src=typed_query&f=live';
    const output = await runPageCode(
      `const input = ${JSON.stringify({ query: 'foo', limit: 8 })};\n${definition.steps[0].args.code}`,
      xEmptyStatePage('No results for "foobar"', href),
    );
    expect(output).toMatchObject({
      success: false,
      status: 'loading_timeout',
      requiresLogin: false,
      query: 'foo',
      source: href,
    });
    expect(output).not.toHaveProperty('sources');
  });

  it('does not infer an X empty result from a failed load', async () => {
    const definition = recipe('x-search-thread');
    const href = 'https://x.com/search?q=from%3AMDNWebDocs&src=typed_query&f=live';
    const page = xPage([], href);
    page.fetch = async () => {
      throw new Error('ECONNRESET');
    };
    const output = await runPageCode(
      `const input = ${JSON.stringify({ query: 'from:MDNWebDocs', limit: 8 })};\n${definition.steps[0].args.code}`,
      page,
    );
    expect(output).toMatchObject({
      success: false,
      status: 'loading_timeout',
      requiresLogin: false,
      query: 'from:MDNWebDocs',
      source: href,
    });
    expect(output).not.toHaveProperty('sources');
  });

  it('keeps X ok and empty success schemas mutually exclusive', () => {
    const definition = recipe('x-search-thread');
    const validate = validator.getValidator(definition.outputSchema);
    const query = 'from:MDNWebDocs';
    const sources = { page: 'https://x.com/search?q=from%3AMDNWebDocs&src=typed_query&f=live' };
    const post = {
      text: 'A visible post',
      author: 'Example',
      url: 'https://x.com/example/status/123',
      publishedAt: '2026-10-27T00:00:00.000Z',
    };
    const base = {
      success: true,
      query,
      sources,
      limit: 8,
      requestedCount: 8,
      hasMore: false,
      stopReason: 'end_of_results',
      coverage: 'visible_only',
    };
    expect(validate({ ...base, status: 'ok', posts: [post], returnedCount: 1 }).valid).toBe(true);
    expect(validate({ ...base, status: 'empty', posts: [], returnedCount: 0 }).valid).toBe(true);
    expect(validate({ ...base, status: 'ok', posts: [], returnedCount: 0 }).valid).toBe(false);
    expect(validate({ ...base, status: 'empty', posts: [post], returnedCount: 1 }).valid).toBe(
      false,
    );
  });

  it('requires a real login page or visible login form for X requires_auth', async () => {
    const definition = recipe('x-search-thread');
    const page: FakePage = {
      location: pageLocation('https://x.com/search?q=fetch&src=typed_query&f=live'),
      fetch: async () => response('', ''),
      document: {
        body: { innerText: 'Log in Sign up Search' },
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      setTimeout: (callback) => {
        callback();
        return 1;
      },
      clearTimeout: () => {},
    };
    const output = await runPageCode(
      `const input = ${JSON.stringify({ query: 'fetch', limit: 8 })};\n${definition.steps[0].args.code}`,
      page,
    );
    expect(output).toMatchObject({
      success: false,
      status: 'loading_timeout',
      requiresLogin: false,
      query: 'fetch',
      source: 'https://x.com/search?q=fetch&src=typed_query&f=live',
    });
    expect(output).not.toHaveProperty('sources');
  });

  it('reports requires_auth only when X exposes a visible login form', async () => {
    const definition = recipe('x-search-thread');
    const visibleField = {
      getBoundingClientRect: () => ({ width: 200, height: 32 }),
    };
    const form = {
      ...visibleField,
      querySelectorAll: () => [visibleField, visibleField],
    };
    const page: FakePage = {
      location: pageLocation('https://x.com/search?q=fetch&src=typed_query&f=live'),
      fetch: async () => response('', ''),
      document: {
        querySelector: (selector: string) =>
          selector === 'main [data-testid="emptyState"]'
            ? {
                getAttribute: () => null,
                getBoundingClientRect: () => ({ width: 500, height: 120 }),
                innerText: '没有关于“fetch”的结果',
              }
            : null,
        querySelectorAll: (selector: string) => (selector === 'form' ? [form] : []),
      },
    };
    const output = await runPageCode(
      `const input = ${JSON.stringify({ query: 'fetch', limit: 8 })};\n${definition.steps[0].args.code}`,
      page,
    );
    expect(output).toMatchObject({
      success: false,
      status: 'requires_auth',
      requiresLogin: true,
      query: 'fetch',
      source: 'https://x.com/search?q=fetch&src=typed_query&f=live',
    });
  });

  it('binds articles and media to the requested X status, not a recommendation', async () => {
    const definition = recipe('x-post-detail');
    const input = { author: 'example', postId: '123' };
    const post = (id: string) => {
      const link = new URL(`https://x.com/example/status/${id}`);
      const article: JsonObject = {
        getClientRects: () => [{}],
        querySelectorAll: (selector: string) => [
          {
            getClientRects: () => [{}],
            closest: (query: string) =>
              query === 'article' ? article : query === 'a[href]' ? link : null,
            innerText: selector.includes('RichText') ? `Full article ${id}` : `Post ${id}`,
            localName: 'img',
            getAttribute: () => 'A photo',
          },
        ],
      };
      return article;
    };
    const page = xPage([], 'https://x.com/example/status/123');
    page.document = {
      querySelectorAll: (selector: string) =>
        selector === 'article' ? [post('999'), post('123')] : [],
    };
    const code = `const input = ${JSON.stringify(input)};\n${definition.steps[0].args.code}`;
    const output = await runPageCode(code, page);
    expect(output).toMatchObject({
      article: 'Full article 123',
      media: [{ kind: 'image', description: 'A photo' }],
    });
    expect(validator.getValidator(definition.outputSchema)(output).valid).toBe(true);
    page.location = pageLocation('https://x.com/i/flow/login');
    expect(await runPageCode(code, page)).toMatchObject({
      success: false,
      status: 'requires_auth',
    });
  });

  it('deduplicates visible notes, omits tracking parameters and rejects stale queries', async () => {
    const definition = recipe('xiaohongshu-visible-search');
    const card = {
      getClientRects: () => [{}],
      querySelector: (selector: string) =>
        selector.startsWith('a[')
          ? new URL('https://www.xiaohongshu.com/explore/0123456789abcdef01234567?tracking=omit')
          : { innerText: 'Coffee' },
    };
    const page: FakePage = {
      ...apiSearchPage('https://www.xiaohongshu.com/search_result?keyword=coffee', {}),
      document: { querySelector: () => null, querySelectorAll: () => [card, card] },
    };
    const code = `const input = {"query":"coffee"};\n${definition.steps[0].args.code}`;
    const output = await runPageCode(code, page);
    expect(output.notes).toEqual([
      {
        noteId: '0123456789abcdef01234567',
        title: 'Coffee',
        url: 'https://www.xiaohongshu.com/explore/0123456789abcdef01234567',
      },
    ]);
    expect(validator.getValidator(definition.outputSchema)(output).valid).toBe(true);
    page.location = pageLocation('https://www.xiaohongshu.com/search_result?keyword=travel');
    expect(await runPageCode(code, page)).toMatchObject({ success: false, status: 'wrong_search' });
  });

  it('classifies Xiaohongshu login redirects without leaking query strings', async () => {
    const definition = recipe('xiaohongshu-visible-search');
    const code = `const input = {"query":"coffee"};\n${definition.steps[0].args.code}`;
    const blocked = await runPageCode(code, {
      ...apiSearchPage('https://www.xiaohongshu.com/website-login/error?redirectPath=secret', {}),
      document: {
        querySelector: () => null,
        querySelectorAll: () => [],
        body: { innerText: '当前网络环境存在安全限制，请稍后重试' },
      },
    });
    expect(blocked).toEqual({
      success: false,
      status: 'blocked',
      requiresLogin: true,
      source: 'https://www.xiaohongshu.com/website-login/error',
    });

    const loginRedirect = await runPageCode(code, {
      ...apiSearchPage('https://www.xiaohongshu.com/website-login?redirectPath=secret', {}),
      document: {
        querySelector: () => null,
        querySelectorAll: () => [],
        body: { innerText: '登录后继续浏览' },
      },
    });
    expect(loginRedirect).toEqual({
      success: false,
      status: 'requires_auth',
      requiresLogin: true,
      source: 'https://www.xiaohongshu.com/website-login',
    });
  });

  it('reads only the focal and later same-author visible articles from the same X section', async () => {
    const definition = recipe('x-visible-thread');
    const ytaoArticles = [
      xArticle('Ytautomation6', '2115063891591921877', '6/8'),
      xArticle('Ytautomation6', '2115063895245156744', '7/8', '2115063891591921877'),
      xArticle(
        'Ytautomation6',
        '2115063899267478012',
        '8/8 - Try Octo Browser',
        '2115063895245156744',
      ),
      xArticle('other_author', '2115063899999999999', 'other author'),
    ];
    const cryptoArticle = xArticle(
      'crypto_vazima',
      '2115072668210803107',
      'QA Automation Engineer',
    );
    const pageFor = (url: string): FakePage => {
      const pathname = new URL(url).pathname;
      const articles = pathname.includes('Ytautomation6') ? ytaoArticles : [cryptoArticle];
      return xPage(articles, url);
    };
    const result = await validateWithFixture(definition, pageFor, (input) =>
      input.author === 'Ytautomation6' ? '6/8 - Team Management' : 'QA Automation Engineer',
    );
    expect(result.outputs[0]).toMatchObject({
      coverage: 'visible_only',
      focal: { postId: '2115063891591921877' },
    });
    expect(result.outputs[0].posts.map((post: JsonObject) => post.postId)).toEqual([
      '2115063891591921877',
      '2115063895245156744',
      '2115063899267478012',
    ]);
    expect(result.outputs[1].focal.postId).toBe('2115072668210803107');
    expect(result.outputs[0].posts[1].parentId).toBe('2115063891591921877');
  });

  it('excludes X ancestors, other authors and duplicate focal articles when focal is last', async () => {
    const definition = recipe('x-visible-thread');
    const articles = [
      xArticle('Ytautomation6', '2115063891591921877', '6/8'),
      xArticle('Ytautomation6', '2115063895245156744', '7/8'),
      xArticle('Ytautomation6', '2115063899267478012', '8/8 - Try Octo Browser'),
      xArticle('other_author', '2115063899999999999', 'other author'),
      xArticle('Ytautomation6', '2115063899267478012', '8/8 - Try Octo Browser'),
      xArticle('Ytautomation6', '2115063900000000000', 'unrelated recommendation', '999'),
    ];
    const page = xPage(articles, 'https://x.com/Ytautomation6/status/2115063899267478012');
    const output = await runPageCode(
      `const input = ${JSON.stringify({
        author: 'Ytautomation6',
        postId: '2115063899267478012',
        limit: 8,
      })};\n${definition.steps[0].args.code}`,
      page,
    );
    expect(output.posts.map((post: JsonObject) => post.postId)).toEqual(['2115063899267478012']);
    expect(output.coverage).toBe('visible_only');
  });

  it('waits for progressively rendered X replies with date-only timestamps', async () => {
    const definition = recipe('x-visible-thread');
    const section: JsonObject = {};
    const modernArticle = (postId: string, text: string, parentId?: string): JsonObject => {
      const timeLink = {
        id: `_R_${postId}-time`,
        href: `/Ytautomation6/status/${postId}`,
        innerText: '10月27日',
        textContent: '10月27日',
        getAttribute: (name: string) =>
          name === 'href' ? `/Ytautomation6/status/${postId}` : null,
        closest: () => null,
      };
      return {
        __reactFiberFixture: {
          memoizedProps: { tweet: { id_str: postId, in_reply_to_status_id_str: parentId } },
        },
        getBoundingClientRect: () => ({ width: 600, height: 200 }),
        querySelector: (selector: string) =>
          selector === '[id$="-text"]' ? { innerText: text } : null,
        querySelectorAll: (selector: string) =>
          selector === 'a[id$="-time"][href]' || selector === 'a[href*="/status/"]'
            ? [timeLink]
            : [],
        closest: (selector: string) => (selector === 'section' ? section : null),
      };
    };
    const focal = modernArticle('2115063891591921877', '6/8 — Team Management');
    const replyOne = modernArticle(
      '2115063895245156744',
      '7/8 — Mobile Options',
      '2115063891591921877',
    );
    const replyTwo = modernArticle(
      '2115063899267478012',
      '8/8 — Try Octo Browser',
      '2115063895245156744',
    );
    section.querySelectorAll = (selector: string) =>
      selector === 'article' ? [focal, replyOne, replyTwo] : [];
    const page = xPage([], 'https://x.com/Ytautomation6/status/2115063891591921877');
    let polls = 0;
    page.document = {
      querySelectorAll: (selector: string) => {
        if (selector === 'form') return [];
        if (selector !== 'article') return [];
        polls += 1;
        return polls < 4 ? [focal] : [focal, replyOne, replyTwo];
      },
    };
    const output = await runPageCode(
      `const input = ${JSON.stringify({
        author: 'Ytautomation6',
        postId: '2115063891591921877',
        limit: 3,
      })};\n${definition.steps[0].args.code}`,
      page,
    );
    expect(output.posts.map((post: JsonObject) => post.postId)).toEqual([
      '2115063891591921877',
      '2115063895245156744',
      '2115063899267478012',
    ]);
    expect(output.posts[1].parentId).toBe('2115063891591921877');
  });

  it('does not accept an arbitrary X article when the exact focal post is absent', async () => {
    const definition = recipe('x-visible-thread');
    const page = xPage(
      [xArticle('Ytautomation6', '2115063891591921877', '6/8')],
      'https://x.com/Ytautomation6/status/2115063899267478012',
    );
    const output = await runPageCode(
      `const input = ${JSON.stringify({
        author: 'Ytautomation6',
        postId: '2115063899267478012',
        limit: 8,
      })};\n${definition.steps[0].args.code}`,
      page,
    );
    expect(output).toMatchObject({
      success: false,
      status: 'loading_timeout',
      requiresLogin: false,
      author: 'Ytautomation6',
      postId: '2115063899267478012',
    });
  });

  it('paginates x-visible-thread with cursor while keeping the focal post and ending cleanly', async () => {
    const definition = recipe('x-visible-thread');
    const url = 'https://x.com/Ytautomation6/status/2115063899267478012';
    const page = xPage(
      [
        xArticle('Ytautomation6', '2115063899267478012', '1/3 root'),
        xArticle('Ytautomation6', '2115063899267478013', '2/3 second', '2115063899267478012'),
        xArticle('Ytautomation6', '2115063899267478014', '3/3 third', '2115063899267478013'),
      ],
      url,
    );
    const first = await runPageCode(
      `const input = ${JSON.stringify({ author: 'Ytautomation6', postId: '2115063899267478012', limit: 2 })};\n${definition.steps[0].args.code}`,
      page,
    );
    expect(first).toMatchObject({
      success: true,
      requestedCount: 2,
      returnedCount: 2,
      hasMore: true,
      stopReason: 'limit',
    });
    expect(first.focal.postId).toBe('2115063899267478012');
    expect(first.posts.map((p: { postId: string }) => p.postId)).toEqual([
      '2115063899267478012',
      '2115063899267478013',
    ]);
    const second = await runPageCode(
      `const input = ${JSON.stringify({ author: 'Ytautomation6', postId: '2115063899267478012', limit: 2, cursor: first.nextCursor })};\n${definition.steps[0].args.code}`,
      page,
    );
    expect(second).toMatchObject({
      success: true,
      requestedCount: 2,
      returnedCount: 1,
      hasMore: false,
    });
    expect(second.focal.postId).toBe('2115063899267478012');
    expect(second.posts.map((p: { postId: string }) => p.postId)).toEqual(['2115063899267478014']);
    const endCursor = `${first.nextCursor},2115063899267478014`;
    const third = await runPageCode(
      `const input = ${JSON.stringify({ author: 'Ytautomation6', postId: '2115063899267478012', limit: 2, cursor: endCursor })};\n${definition.steps[0].args.code}`,
      page,
    );
    expect(third).toMatchObject({
      success: true,
      requestedCount: 2,
      returnedCount: 0,
      hasMore: false,
      stopReason: 'end_of_results',
      posts: [],
    });
    expect(third.focal.postId).toBe('2115063899267478012');
  });

  it('paginates youtube-video-read DOM fallback comments with comma cursor and reports empty API ok', async () => {
    const ytDef = recipe('youtube-video-read');
    const mkThread = (cid: string, text: string) => ({
      querySelector: (sel: string) => {
        if (sel === '#author-text') return { innerText: 'User', textContent: 'User' };
        if (sel === '#content-text') return { innerText: text, textContent: text };
        if (sel.includes('published-time-text'))
          return {
            innerText: '1 day ago',
            textContent: '1 day ago',
            getAttribute: () => `/watch?v=dQw4w9WgXcQ&lc=${cid}`,
          };
        if (sel === '#vote-count-middle') return { innerText: '2', textContent: '2' };
        return null;
      },
      querySelectorAll: () => [],
      scrollIntoView: () => {},
    });
    const threads = [mkThread('c1', 'First'), mkThread('c2', 'Second')];
    const basePage = {
      location: pageLocation('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
      document: {
        querySelector: () => null,
        querySelectorAll: (sel: string) =>
          sel.includes('ytd-comment-thread-renderer') ? threads : [],
        defaultView: { scrollBy: () => {} },
      },
      globalThis: {
        ytInitialPlayerResponse: {
          playabilityStatus: { status: 'OK' },
          videoDetails: {
            videoId: 'dQw4w9WgXcQ',
            title: 'Track',
            author: 'Ch',
            lengthSeconds: '10',
          },
        },
      },
      setTimeout: (cb: () => void) => {
        cb();
        return 1;
      },
      clearTimeout: () => {},
    };
    const page1 = await runPageCode(
      `const input = ${JSON.stringify({ videoId: 'dQw4w9WgXcQ', includeComments: true, commentLimit: 1 })};\n${ytDef.steps[0].args.code}`,
      {
        ...basePage,
        fetch: async () => {
          throw new Error('offline');
        },
      },
    );
    expect(page1).toMatchObject({ commentsState: 'ok', hasMore: true, nextCursor: 'c1' });
    expect(page1.comments.map((c: { id: string }) => c.id)).toEqual(['c1']);

    const page2 = await runPageCode(
      `const input = ${JSON.stringify({ videoId: 'dQw4w9WgXcQ', includeComments: true, commentLimit: 1, cursor: page1.nextCursor })};\n${ytDef.steps[0].args.code}`,
      {
        ...basePage,
        fetch: async () => {
          throw new Error('offline');
        },
      },
    );
    expect(page2).toMatchObject({ commentsState: 'ok', hasMore: false });
    expect(page2.comments.map((c: { id: string }) => c.id)).toEqual(['c2']);
  });

  it('validates GitHub search, README, and issue recipes including microsoft/TypeScript sanitization and /repositories/ redirects', async () => {
    const searchDef = recipe('github-repo-search');
    const searchResult = await validateWithFixture(
      searchDef,
      (url) => ({
        location: pageLocation(url),
        fetch: async (target) => {
          const q = new URL(target).searchParams.get('q') || '';
          const items =
            q === 'typescript'
              ? [
                  {
                    full_name: 'microsoft/TypeScript',
                    owner: { login: 'microsoft' },
                    name: 'TypeScript',
                    html_url: 'https://github.com/microsoft/TypeScript',
                    description: 'TypeScript is a superset of JavaScript.',
                    language: 'TypeScript',
                    stargazers_count: 100000,
                    forks_count: 13000,
                    updated_at: '2026-11-20T00:00:00Z',
                    topics: ['typescript'],
                  },
                ]
              : [
                  {
                    full_name: 'react/react',
                    owner: { login: 'react' },
                    name: 'react',
                    html_url: 'https://github.com/react/react',
                    description: 'The library for web and native user interfaces.',
                    language: 'JavaScript',
                    stargazers_count: 230000,
                    forks_count: 47000,
                    updated_at: '2026-11-20T00:00:00Z',
                    topics: ['react'],
                  },
                ];
          return response(target, { total_count: 10, items });
        },
      }),
      (input) =>
        String(input.query) === 'typescript'
          ? 'link "microsoft/TypeScript" href="/microsoft/TypeScript"'
          : 'link "react/react" href="/react/react"',
    );
    expect(searchResult.outputs[1].repositories[0]).toMatchObject({
      owner: 'microsoft',
      repo: 'TypeScript',
      url: 'https://github.com/microsoft/TypeScript',
    });

    const readmeDef = recipe('github-repo-readme');
    const readmeResult = await validateWithFixture(
      readmeDef,
      (url) => ({
        location: pageLocation(url),
        fetch: async (target) => {
          if (target.endsWith('/readme')) {
            return response(target, '# Repository README\n\nDetailed documentation text.');
          }
          const parts = new URL(target).pathname.split('/').filter(Boolean);
          const full = `${parts[1]}/${parts[2]}`;
          return response(target, {
            full_name: full,
            owner: { login: parts[1] },
            name: parts[2],
            html_url: `https://github.com/${full}`,
            description: 'Repo description',
            default_branch: 'main',
            language: 'TypeScript',
            stargazers_count: 50000,
            forks_count: 8000,
            open_issues_count: 100,
            license: { spdx_id: 'MIT', name: 'MIT License' },
            topics: ['web'],
            updated_at: '2026-11-20T00:00:00Z',
          });
        },
      }),
      (input) =>
        `link "${String(input.repo)}" href="/${String(input.owner)}/${String(input.repo)}"`,
    );
    expect(readmeResult.outputs[0].repository).toMatchObject({ owner: 'react', repo: 'react' });

    const redirectedReadme = await runPageCode(
      `const input = ${JSON.stringify({ owner: 'facebook', repo: 'react' })};\n${readmeDef.steps[0].args.code}`,
      {
        location: pageLocation('https://github.com/facebook/react'),
        fetch: async (target) =>
          target.endsWith('/readme')
            ? response(
                'https://api.github.com/repositories/10270250/readme',
                '# React\n\nRedirected README body.',
              )
            : response('https://api.github.com/repositories/10270250', {
                full_name: 'microsoft/TypeScript',
                owner: { login: 'microsoft' },
                name: 'TypeScript',
                html_url: 'https://github.com/microsoft/TypeScript',
                description: 'Redirected repo test',
                default_branch: 'main',
                language: 'TypeScript',
                stargazers_count: 100,
                forks_count: 10,
                open_issues_count: 1,
                license: { spdx_id: 'Apache-2.0' },
                topics: [],
                updated_at: '2026-11-20T00:00:00Z',
              }),
      },
    );
    expect(validator.getValidator(readmeDef.outputSchema)(redirectedReadme).valid).toBe(true);
    expect(redirectedReadme.repository).toMatchObject({ owner: 'microsoft', repo: 'TypeScript' });

    const issueDef = recipe('github-issue-thread');
    const issueResult = await validateWithFixture(
      issueDef,
      (url) => ({
        location: pageLocation(url),
        fetch: async (target) => {
          if (target.includes('/comments')) {
            return response('https://api.github.com/repositories/10270250/issues/1/comments', [
              {
                user: { login: 'alice' },
                created_at: '2026-11-20T00:00:00Z',
                html_url: 'https://github.com/react/react/issues/1#issuecomment-1',
                body: 'First comment',
              },
            ]);
          }
          return response('https://api.github.com/repositories/10270250/issues/1', {
            number: 1,
            title: 'Initial issue',
            state: 'closed',
            user: { login: 'bob' },
            html_url: 'https://github.com/react/react/issues/1',
            created_at: '2026-11-19T00:00:00Z',
            updated_at: '2026-11-20T00:00:00Z',
            labels: [{ name: 'bug' }],
            body: 'Issue body',
            comments: 1,
          });
        },
      }),
      (input) =>
        `h1 "Initial issue - #${String(input.number)}"\nlink "repo" href="/${String(input.owner)}/${String(input.repo)}/issues/${String(input.number)}"`,
    );
    expect(issueResult.outputs[0].issue.number).toBe(1);
    expect(issueResult.outputs[0].sources.api).toBe(
      'https://api.github.com/repositories/10270250/issues/1',
    );
  });

  it('validates V2EX node and topic recipes', async () => {
    const nodeDef = recipe('v2ex-node-topics');
    const nodeResult = await validateWithFixture(
      nodeDef,
      (url) => ({
        location: pageLocation(url),
        fetch: async (target) => {
          const nodeName = new URL(target).searchParams.get('node_name') || 'python';
          return response(target, [
            {
              id: 1001,
              title: 'Python 3.14 notes',
              url: 'https://www.v2ex.com/t/1001',
              node: { name: nodeName, title: nodeName },
              member: { username: 'dev1' },
              replies: 12,
              created: 1700000000,
              content: 'Topic summary text',
            },
          ]);
        },
      }),
      () => [{ id: 1001, title: 'Python 3.14 notes' }],
    );
    expect(nodeResult.outputs[0].topics[0].id).toBe(1001);

    const topicDef = recipe('v2ex-topic-read');
    const topicResult = await validateWithFixture(
      topicDef,
      (url) => ({
        location: pageLocation(url),
        fetch: async (target) => {
          const parsed = new URL(target);
          if (parsed.pathname.includes('/replies/')) {
            return response(target, [
              { id: 501, member: { username: 'replier' }, created: 1700000010, content: 'Nice!' },
            ]);
          }
          const id = Number(parsed.searchParams.get('id') || 1);
          return response(target, [
            {
              id,
              title: `Topic ${id}`,
              url: `https://www.v2ex.com/t/${id}`,
              node: { name: 'babel', title: 'Project Babel' },
              member: { username: 'livid' },
              replies: 1,
              created: 1700000000,
              content: 'Welcome to V2EX',
            },
          ]);
        },
      }),
      (input) => (input.topicId === 1 ? 'Introducing Project Babel 2.0' : '访问速度？'),
    );
    expect(topicResult.outputs[0].topic.id).toBe(1);
    expect(topicResult.outputs[1].topic.id).toBe(2);
  });

  it('validates Bilibili popular and video detail recipes including risk control and bvid-checked fallback', async () => {
    const popularDef = recipe('bilibili-popular-videos');
    const popularResult = await validateWithFixture(
      popularDef,
      (url) => ({
        location: pageLocation(url),
        fetch: async (target) =>
          response(target, {
            code: 0,
            data: {
              list: Array.from({ length: 10 }, (_, index) => ({
                bvid: 'BV1xx411c7m' + index,
                title: 'Popular Video',
                owner: { name: 'Uploader' },
                tname: 'Tech',
                duration: 120,
                pubdate: 1700000000,
                stat: { view: 5000, like: 300, danmaku: 40 },
              })),
            },
          }),
      }),
      () => ({ code: 0, data: { list: [{ bvid: 'BV1xx411c7mD' }] } }),
    );
    expect(popularResult.outputs[0].videos[0].bvid).toBe('BV1xx411c7m0');
    expect(popularResult.outputs[1].videos[0].bvid).toBe('BV1xx411c7m5');
    const cursor = popularResult.outputs[0].nextCursor;
    const continued = await runPageCode(
      `const input = ${JSON.stringify({ limit: 3, cursor })};\n${popularDef.steps[0].args.code}`,
      {
        location: pageLocation('https://www.bilibili.com/v/popular/all'),
        fetch: async (target) =>
          response(target, {
            code: 0,
            data: {
              list: [2, 3, 0, 4, 5].map((i) => ({ bvid: 'BV1xx411c7m' + i, title: 'Video' })),
            },
          }),
      },
    );
    expect(continued.videos.map((video: JsonObject) => video.bvid)).toEqual([
      'BV1xx411c7m3',
      'BV1xx411c7m4',
      'BV1xx411c7m5',
    ]);

    const rateLimited = await runPageCode(
      `const input = ${JSON.stringify({ limit: 3, page: 1 })};\n${popularDef.steps[0].args.code}`,
      {
        location: pageLocation('https://www.bilibili.com/v/popular/all'),
        fetch: async (target) => response(target, { code: -352, message: 'risk control' }),
      },
    );
    expect(rateLimited).toMatchObject({ success: false, status: 'rate_limited', code: -352 });

    const detailDef = recipe('bilibili-video-detail');
    const detailResult = await validateWithFixture(
      detailDef,
      (url) => ({
        location: pageLocation(url),
        fetch: async (target) => {
          const bvid = new URL(target).searchParams.get('bvid') || 'BV1xx411c7mD';
          return response(target, {
            code: 0,
            data: {
              bvid,
              aid: 2,
              title: `Video ${bvid}`,
              owner: { name: 'Author', mid: 10 },
              tname: 'Music',
              desc: 'Description',
              duration: 180,
              pubdate: 1700000000,
              stat: {
                view: 1000,
                like: 50,
                coin: 10,
                favorite: 20,
                share: 5,
                danmaku: 12,
                reply: 8,
              },
              pages: [{ page: 1, cid: 99, part: 'P1', duration: 180 }],
              subtitle: {
                list: [
                  { lan: 'zh-CN', lan_doc: '中文', subtitle_url: '//aisubtitle.hdslb.com/a.json' },
                ],
              },
            },
          });
        },
      }),
      (input) => ({ code: 0, data: { bvid: input.bvid } }),
    );
    expect(detailResult.outputs[0].video.bvid).toBe('BV1xx411c7mD');
    expect(detailResult.outputs[0].video.subtitles[0].url).toBe(
      'https://aisubtitle.hdslb.com/a.json',
    );

    // Stale __INITIAL_STATE__ from another bvid must NOT be returned on fetch error
    const staleFallback = await runPageCode(
      `const input = ${JSON.stringify({ bvid: 'BV1xx411c7mD' })};\n${detailDef.steps[0].args.code}`,
      {
        location: pageLocation('https://www.bilibili.com/video/BV1xx411c7mD'),
        fetch: async () => {
          throw new Error('network down');
        },
        globalThis: { __INITIAL_STATE__: { videoData: { bvid: 'BV1OTHER00000', title: 'Wrong' } } },
      },
    );
    expect(staleFallback).toMatchObject({ success: false, status: 'fetch_error' });
  });

  it('validates YouTube video reader and search recipes including stale SPA player recovery and DOM fallback', async () => {
    const videoDef = recipe('youtube-video-read');
    const videoResult = await validateWithFixture(
      videoDef,
      (url) => {
        const videoId = new URL(url).searchParams.get('v') || 'dQw4w9WgXcQ';
        return {
          location: pageLocation(url),
          fetch: async (target) =>
            response(target, {
              events: [{ segs: [{ utf8: 'Hello ' }, { utf8: 'world' }] }],
            }),
          globalThis: {
            ytInitialPlayerResponse: {
              playabilityStatus: { status: 'OK' },
              videoDetails: {
                videoId,
                title: `Video ${videoId}`,
                author: 'Channel',
                channelId: 'UC123',
                lengthSeconds: '212',
                viewCount: '1000',
                shortDescription: 'Desc',
              },
              microformat: { playerMicroformatRenderer: { publishDate: '2026-01-01' } },
              captions: {
                playerCaptionsTracklistRenderer: {
                  captionTracks: [
                    {
                      languageCode: 'en',
                      name: { simpleText: 'English' },
                      baseUrl: 'https://www.youtube.com/api/timedtext?v=' + videoId + '&lang=en',
                    },
                  ],
                },
              },
            },
          },
          setTimeout: (cb) => {
            cb();
            return 1;
          },
          clearTimeout: () => {},
        };
      },
      (input) => ({ title: `Video ${input.videoId}`, author_name: 'Channel' }),
    );
    expect(videoResult.outputs[0].video.videoId).toBe('dQw4w9WgXcQ');

    // Stale globalThis.ytInitialPlayerResponse must fall through to #movie_player.getPlayerResponse() and fetch subtitles
    const recoveredVideo = await runPageCode(
      `const input = ${JSON.stringify({ videoId: 'jNQXAC9IVRw', includeSubtitles: true, lang: 'en' })};\n${videoDef.steps[0].args.code}`,
      {
        location: pageLocation('https://www.youtube.com/watch?v=jNQXAC9IVRw'),
        fetch: async (target) =>
          response(target, {
            events: [{ segs: [{ utf8: 'Me at the zoo' }] }],
          }),
        globalThis: {
          ytInitialPlayerResponse: {
            playabilityStatus: { status: 'OK' },
            videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Stale Previous Video' },
          },
        },
        document: {
          getElementById: (id: string) =>
            id === 'movie_player'
              ? {
                  getPlayerResponse: () => ({
                    playabilityStatus: { status: 'OK' },
                    videoDetails: {
                      videoId: 'jNQXAC9IVRw',
                      title: 'Me at the zoo',
                      author: 'jawed',
                      channelId: 'UC4QobU6STFB0P71PMvOGN5A',
                      lengthSeconds: '19',
                      viewCount: '300000000',
                      shortDescription: 'First YouTube video',
                    },
                    captions: {
                      playerCaptionsTracklistRenderer: {
                        captionTracks: [
                          {
                            languageCode: 'en',
                            name: { simpleText: 'English' },
                            baseUrl: 'https://www.youtube.com/api/timedtext?v=jNQXAC9IVRw&lang=en',
                          },
                        ],
                      },
                    },
                  }),
                }
              : null,
        },
        setTimeout: (cb) => {
          cb();
          return 1;
        },
        clearTimeout: () => {},
      },
    );
    expect(validator.getValidator(videoDef.outputSchema)(recoveredVideo).valid).toBe(true);
    expect(recoveredVideo.video.title).toBe('Me at the zoo');
    expect(recoveredVideo.subtitle).toMatchObject({ languageCode: 'en', text: 'Me at the zoo' });

    const ytSearchDef = recipe('youtube-search-videos');
    const ytSearchResult = await validateWithFixture(
      ytSearchDef,
      (url) => ({
        location: pageLocation(url),
        fetch: async () => response('', ''),
        globalThis: {
          ytInitialData: {
            contents: {
              twoColumnSearchResultsRenderer: {
                primaryContents: {
                  sectionListRenderer: {
                    contents: [
                      {
                        itemSectionRenderer: {
                          contents: [
                            {
                              videoRenderer: {
                                videoId: 'dQw4w9WgXcQ',
                                title: { runs: [{ text: 'TypeScript JavaScript async guide' }] },
                                ownerText: { runs: [{ text: 'Dev Channel' }] },
                                shortViewCountText: { simpleText: '12K views' },
                                publishedTimeText: { simpleText: '2 days ago' },
                                lengthText: { simpleText: '10:00' },
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        },
        setTimeout: (cb) => {
          cb();
          return 1;
        },
        clearTimeout: () => {},
      }),
      () => 'TypeScript JavaScript async YouTube',
    );
    expect(ytSearchResult.outputs[0].videos[0].videoId).toBe('dQw4w9WgXcQ');

    // Modern YouTube lockupViewModel with channel and views/date split across separate metadataRows
    const lockupSearch = await runPageCode(
      `const input = ${JSON.stringify({ query: 'typescript tutorial', limit: 3 })};\n${ytSearchDef.steps[0].args.code}`,
      {
        location: pageLocation('https://www.youtube.com/results?search_query=typescript+tutorial'),
        fetch: async () => response('', ''),
        globalThis: {
          ytInitialData: {
            contents: {
              twoColumnSearchResultsRenderer: {
                primaryContents: {
                  sectionListRenderer: {
                    contents: [
                      {
                        itemSectionRenderer: {
                          contents: [
                            {
                              lockupViewModel: {
                                contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
                                contentId: 'd56mG7DezGs',
                                metadata: {
                                  lockupMetadataViewModel: {
                                    title: { content: 'TypeScript Tutorial for Beginners' },
                                    metadata: {
                                      contentMetadataViewModel: {
                                        metadataRows: [
                                          {
                                            metadataParts: [
                                              {
                                                avatarStack: {
                                                  avatarStackViewModel: {
                                                    text: { content: 'Programming with Mosh' },
                                                  },
                                                },
                                              },
                                            ],
                                          },
                                          {
                                            metadataParts: [
                                              { text: { content: '2.2M views' } },
                                              { text: { content: '4 years ago' } },
                                            ],
                                          },
                                          {
                                            isSpacerRow: true,
                                            lockupContentMetadataRowExtension: {
                                              contentType: 'METADATA_ROW_CONTENT_TYPE_SPACER',
                                            },
                                          },
                                          {
                                            lockupContentMetadataRowExtension: {
                                              contentType: 'METADATA_ROW_CONTENT_TYPE_DESCRIPTION',
                                            },
                                            metadataParts: [
                                              { text: { content: 'Should not override views' } },
                                            ],
                                          },
                                        ],
                                      },
                                    },
                                  },
                                },
                                contentImage: {
                                  thumbnailViewModel: {
                                    overlays: [
                                      {
                                        thumbnailBottomOverlayViewModel: {
                                          badges: [
                                            { thumbnailBadgeViewModel: { text: '1:04:28' } },
                                          ],
                                        },
                                      },
                                    ],
                                  },
                                },
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        },
        setTimeout: (cb) => {
          cb();
          return 1;
        },
        clearTimeout: () => {},
      },
    );
    expect(validator.getValidator(ytSearchDef.outputSchema)(lockupSearch).valid).toBe(true);
    expect(lockupSearch.videos[0]).toEqual({
      videoId: 'd56mG7DezGs',
      title: 'TypeScript Tutorial for Beginners',
      url: 'https://www.youtube.com/watch?v=d56mG7DezGs',
      channel: 'Programming with Mosh',
      viewsText: '2.2M views',
      publishedText: '4 years ago',
      durationText: '1:04:28',
    });
  });

  it('validates Reddit subreddit/post recipes and X profile posts recipe', async () => {
    const subDef = recipe('reddit-subreddit-posts');
    const subResult = await validateWithFixture(
      subDef,
      (url) => ({
        location: pageLocation(url),
        fetch: jest.fn<FakePage['fetch']>(),
        document: {
          querySelector: () => null,
          querySelectorAll: (selector: string) =>
            selector.includes('#siteTable')
              ? ['abc123', 'abc123', 'second', 'third', 'fourth'].map((id) => ({
                  querySelector: () => ({ textContent: 'Programming systems discussion' }),
                  getAttribute: (name: string) => {
                    const values: Record<string, string> = {
                      'data-fullname': 't3_' + id,
                      'data-permalink': '/r/programming/comments/' + id + '/discussion/',
                      'data-author': 'coder',
                      'data-score': '420',
                      'data-comments-count': '35',
                    };
                    return values[name] ?? null;
                  },
                }))
              : [],
        },
      }),
      () => 'r/programming Reddit',
    );
    expect(subResult.outputs[0]).toMatchObject({
      sourceType: 'dom',
      returnedCount: 3,
      nextCursor: 't3_third',
    });
    expect(subResult.outputs[0].posts[0].id).toBe('abc123');

    const postDef = recipe('reddit-post-read');
    expect(
      resolveBundledStartUrl(
        postDef,
        'https://old.reddit.com/r/programming/comments/f9ut5f/?limit=500',
        {
          sort: 'new',
          commentId: 'fiufpgf',
        },
      ),
    ).toBe(
      'https://old.reddit.com/r/programming/comments/f9ut5f/_/fiufpgf/?limit=500&sort=new&context=0',
    );
    const postResult = await validateWithFixture(
      postDef,
      (url) => ({
        location: pageLocation(url),
        fetch: async (target) => {
          const postId = target.includes('f9ut5f') ? 'f9ut5f' : '226xun';
          return response(target, [
            {
              data: {
                children: [
                  {
                    data: {
                      id: postId,
                      subreddit: 'programming',
                      title: `Post ${postId}`,
                      author: 'op',
                      score: 99,
                      num_comments: 1,
                      permalink: `/r/programming/comments/${postId}/post/`,
                      selftext: 'Post body',
                    },
                  },
                ],
              },
            },
            {
              data: {
                children: [
                  {
                    kind: 't1',
                    data: { id: 'c1', author: 'commenter', score: 12, body: 'Great post' },
                  },
                ],
              },
            },
          ]);
        },
      }),
      () => 'r/programming comments Reddit',
    );
    expect(postResult.outputs[0].post.id).toBe('f9ut5f');
    expect(postResult.outputs[0].comments[0].id).toBe('c1');

    const readTreePage = (treeCursor?: string) =>
      runPageCode(
        `const input = ${JSON.stringify({ subreddit: 'programming', postId: 'f9ut5f', treeCursor })};\n${postDef.steps[0].args.code}`,
        {
          location: pageLocation('https://old.reddit.com/r/programming/comments/f9ut5f/'),
          fetch: async (target) =>
            response(target, [
              {
                data: {
                  children: [
                    { data: { id: 'f9ut5f', title: 'Many replies', subreddit: 'programming' } },
                  ],
                },
              },
              {
                data: {
                  children: [
                    {
                      kind: 't1',
                      data: {
                        id: 'root',
                        body: 'Root',
                        replies: {
                          data: {
                            children: Array.from({ length: 205 }, (_, i) => ({
                              kind: 't1',
                              data: { id: 'r' + i, body: 'Reply' },
                            })),
                          },
                        },
                      },
                    },
                  ],
                },
              },
            ]),
        },
      );
    const firstTree = await readTreePage();
    expect(firstTree).toMatchObject({
      hasMore: false,
      nextTreeCursor: '200',
      omittedTreeNodes: 6,
      hasMoreBranches: true,
    });
    const lastTree = await readTreePage(firstTree.nextTreeCursor);
    expect(lastTree).toMatchObject({ omittedTreeNodes: 0, hasMoreBranches: false });
    expect(lastTree.nextTreeCursor).toBeUndefined();
    expect(lastTree.commentTree).toHaveLength(6);
    expect(
      new Set([...firstTree.commentTree, ...lastTree.commentTree].map((node) => node.id)).size,
    ).toBe(206);

    const profileDef = recipe('x-profile-posts');
    const profileResult = await validateWithFixture(
      profileDef,
      (url) => {
        const username = new URL(url).pathname.replace(/^\/+/, '').split('/')[0] || 'github';
        const page = xPage(
          [xArticle(username, '1234567890123456789', `Hello from ${username}`)],
          url,
        );
        page.document = {
          ...page.document,
          querySelector: (selector: string) => {
            if (selector === '[data-testid="UserName"]')
              return { innerText: `${username}\n@${username}` };
            if (selector === '[data-testid="UserDescription"]')
              return { innerText: `Bio for ${username}` };
            return null;
          },
        };
        return page;
      },
      (input) => `${String(input.username)} @${String(input.username)}`,
    );
    expect(profileResult.outputs[0].profile.username).toBe('github');
    expect(profileResult.outputs[0].posts[0].url).toBe(
      'https://x.com/github/status/1234567890123456789',
    );

    // Unready/opaque origins must return page_not_ready without throwing or issuing credentialed fetches
    const redditFetchOnNullOrigin = jest.fn(async () => response('', ''));
    const redditNotReady = await runPageCode(
      `const input = ${JSON.stringify({ subreddit: 'programming', postId: 'f9ut5f', limit: 5 })};\n${postDef.steps[0].args.code}`,
      {
        location: { origin: 'null', href: 'about:blank', pathname: '' },
        fetch: redditFetchOnNullOrigin,
      },
    );
    expect(redditNotReady).toMatchObject({
      success: false,
      status: 'page_not_ready',
      subreddit: 'programming',
      postId: 'f9ut5f',
    });
    expect(redditFetchOnNullOrigin).not.toHaveBeenCalled();

    const xNotReady = await runPageCode(
      `const input = ${JSON.stringify({ username: 'github', limit: 5 })};\n${profileDef.steps[0].args.code}`,
      {
        location: { origin: 'null', href: 'about:blank', pathname: '' },
        fetch: async () => response('', ''),
      },
    );
    expect(xNotReady).toMatchObject({
      success: false,
      status: 'page_not_ready',
      requiresLogin: false,
      username: 'github',
    });

    // old.reddit.com DOM fallback when .json API is unavailable
    const oldPostLinkEl = {
      getAttribute: (name: string) =>
        ({
          'data-fullname': 't3_f9ut5f',
          'data-subreddit': 'programming',
          'data-permalink':
            '/r/programming/comments/f9ut5f/the_most_recommended_programming_books/',
          'data-author': 'owenxl',
          'data-score': '2664',
          'data-comments-count': '339',
        })[name] ?? null,
      querySelector: (selector: string) => {
        if (selector === 'a.title') {
          return { innerText: 'The most recommended programming books' };
        }
        if (selector.includes('usertext-body')) {
          return { innerText: 'Curated programming books list.' };
        }
        return null;
      },
    };
    const oldDeletedCommentEl = {
      getAttribute: () => null,
      querySelector: (selector: string) =>
        selector.includes('usertext-body') ? { innerText: '[deleted]' } : null,
    };
    const oldCommentEl = {
      getAttribute: (name: string) =>
        ({
          'data-fullname': 't1_fiufpgf',
          'data-author': 'JessieArr',
        })[name] ?? null,
      querySelector: (selector: string) => {
        if (selector.includes('.score.unvoted')) {
          return {
            getAttribute: (attr: string) => (attr === 'title' ? '688' : null),
            textContent: '688 points',
          };
        }
        if (selector.includes('usertext-body')) {
          return { innerText: 'Working Effectively with Legacy Code' };
        }
        return null;
      },
    };
    const oldNestedChildCommentEl = {
      getAttribute: (name: string) =>
        ({
          'data-fullname': 't1_child99',
          'data-author': 'NestedReplyAuthor',
        })[name] ?? null,
      querySelector: (selector: string) => {
        if (selector.includes('.score.unvoted')) {
          return {
            getAttribute: (attr: string) => (attr === 'title' ? '12' : null),
            textContent: '12 points',
          };
        }
        if (selector.includes('usertext-body')) {
          return { innerText: 'Nested reply that should not be flattened into top-level comments' };
        }
        return null;
      },
    };
    const oldRedditFallback = await runPageCode(
      `const input = ${JSON.stringify({ subreddit: 'programming', postId: 'f9ut5f', limit: 5 })};\n${postDef.steps[0].args.code}`,
      {
        location: pageLocation(
          'https://old.reddit.com/r/programming/comments/f9ut5f/the_most_recommended_programming_books/',
        ),
        fetch: async (target) => response(target, { error: 'rate_limited' }, false, 429),
        document: {
          querySelector: (selector: string) =>
            selector.includes('.thing.link') ? oldPostLinkEl : null,
          querySelectorAll: (selector: string) => {
            if (selector === '.commentarea > .sitetable > .thing.comment') {
              return [oldDeletedCommentEl, oldCommentEl, oldCommentEl];
            }
            if (selector === '.commentarea .thing.comment, .commentarea .morechildren a') {
              return [oldDeletedCommentEl, oldCommentEl, oldCommentEl, oldNestedChildCommentEl];
            }
            if (selector === '.commentarea .thing.comment') {
              return [oldDeletedCommentEl, oldCommentEl, oldNestedChildCommentEl];
            }
            return [];
          },
        },
      },
    );
    expect(validator.getValidator(postDef.outputSchema)(oldRedditFallback).valid).toBe(true);
    expect(oldRedditFallback.commentTree).toEqual([expect.objectContaining({ id: 'fiufpgf' })]);
    expect(oldRedditFallback.omittedTreeNodes).toBe(0);
    expect(oldRedditFallback).toMatchObject({
      success: true,
      status: 'ok',
      post: {
        id: 'f9ut5f',
        subreddit: 'programming',
        title: 'The most recommended programming books',
        author: 'owenxl',
        score: 2664,
        commentsCount: 339,
        body: 'Curated programming books list.',
      },
      comments: [
        {
          id: 'fiufpgf',
          author: 'JessieArr',
          score: 688,
          body: 'Working Effectively with Legacy Code',
        },
      ],
      sources: {
        api: null,
        page: 'https://old.reddit.com/r/programming/comments/f9ut5f/the_most_recommended_programming_books/',
      },
    });

    const oldRedditFlatDomFallback = await runPageCode(
      `const input = ${JSON.stringify({ subreddit: 'programming', postId: 'f9ut5f', limit: 5 })};\n${postDef.steps[0].args.code}`,
      {
        location: pageLocation(
          'https://old.reddit.com/r/programming/comments/f9ut5f/the_most_recommended_programming_books/',
        ),
        fetch: async (target) => response(target, { error: 'rate_limited' }, false, 429),
        document: {
          querySelector: (selector: string) =>
            selector.includes('.thing.link') ? oldPostLinkEl : null,
          querySelectorAll: (selector: string) =>
            selector === '.commentarea .thing.comment' ? [oldDeletedCommentEl, oldCommentEl] : [],
        },
      },
    );
    expect(oldRedditFlatDomFallback.comments).toEqual([
      {
        id: 'fiufpgf',
        author: 'JessieArr',
        score: 688,
        body: 'Working Effectively with Legacy Code',
      },
    ]);
  });

  it('classifies GitHub HTTP 403 rate limits separately from non-rate-limit forbidden responses', async () => {
    const readmeDef = recipe('github-repo-readme');
    const issueDef = recipe('github-issue-thread');
    const searchDef = recipe('github-repo-search');

    const withHeaders = (
      url: string,
      body: unknown,
      status: number,
      headers: Record<string, string>,
    ) => ({
      ...response(url, body, false, status),
      headers: new Headers(headers),
    });

    const readmeRateLimited = await runPageCode(
      `const input = ${JSON.stringify({ owner: 'react', repo: 'react' })};\n${readmeDef.steps[0].args.code}`,
      {
        location: pageLocation('https://github.com/react/react'),
        fetch: async (target) =>
          withHeaders(target, { message: 'API rate limit exceeded for 1.2.3.4.' }, 403, {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': '1795319179',
          }),
      },
    );
    expect(readmeRateLimited).toMatchObject({
      success: false,
      status: 'rate_limited',
      httpStatus: 403,
      rateLimitReset: '1795319179',
    });

    const readmeForbidden = await runPageCode(
      `const input = ${JSON.stringify({ owner: 'org', repo: 'private-repo' })};\n${readmeDef.steps[0].args.code}`,
      {
        location: pageLocation('https://github.com/org/private-repo'),
        fetch: async (target) =>
          withHeaders(target, { message: 'Repository access blocked' }, 403, {
            'x-ratelimit-remaining': '42',
          }),
      },
    );
    expect(readmeForbidden).toMatchObject({
      success: false,
      status: 'forbidden',
      httpStatus: 403,
      message: 'Repository access blocked',
    });

    const issueForbidden = await runPageCode(
      `const input = ${JSON.stringify({ owner: 'org', repo: 'private-repo', number: 1 })};\n${issueDef.steps[0].args.code}`,
      {
        location: pageLocation('https://github.com/org/private-repo/issues/1'),
        fetch: async (target) =>
          withHeaders(target, { message: 'Resource not accessible by integration' }, 403, {
            'x-ratelimit-remaining': '50',
          }),
      },
    );
    expect(issueForbidden).toMatchObject({
      success: false,
      status: 'forbidden',
      httpStatus: 403,
    });

    const searchForbidden = await runPageCode(
      `const input = ${JSON.stringify({ query: 'react' })};\n${searchDef.steps[0].args.code}`,
      {
        location: pageLocation('https://github.com/search?q=react&type=repositories'),
        fetch: async (target) =>
          withHeaders(target, { message: 'Forbidden' }, 403, { 'x-ratelimit-remaining': '9' }),
      },
    );
    expect(searchForbidden).toMatchObject({
      success: false,
      status: 'forbidden',
      httpStatus: 403,
    });
  });

  it('enforces X origin guards, promoted/repost filtering before limit, quote isolation, and media-reply chain continuity', async () => {
    const searchDef = recipe('x-search-thread');
    const searchNotReady = await runPageCode(
      `const input = ${JSON.stringify({ query: 'browserpaw', limit: 2 })};\n${searchDef.steps[0].args.code}`,
      {
        location: pageLocation('https://example.com/search?q=browserpaw'),
        fetch: async () => response('', ''),
      },
    );
    expect(searchNotReady).toMatchObject({ success: false, status: 'page_not_ready' });

    const makeRichArticle = (opts: {
      author: string;
      postId: string;
      text?: string;
      quoteText?: string;
      promoted?: boolean;
      repostedBy?: string;
      pinned?: boolean;
      displayName?: string;
    }): JsonObject => {
      const quoteWrap: JsonObject = {
        closest: (selector: string) => (selector.includes('quoteTweet') ? quoteWrap : null),
      };
      const primaryTextEl = opts.text ? { innerText: opts.text, closest: () => null } : null;
      const quoteTextEl = opts.quoteText
        ? {
            innerText: opts.quoteText,
            closest: (selector: string) => (selector.includes('quoteTweet') ? quoteWrap : null),
          }
        : null;
      const tweetTexts = [primaryTextEl, quoteTextEl].filter(Boolean);
      const userEl = {
        innerText: `${opts.displayName ?? opts.author}\n@${opts.author}`,
        closest: () => null,
      };
      const socialText = opts.promoted
        ? 'Promoted'
        : opts.repostedBy
          ? `${opts.repostedBy} reposted`
          : opts.pinned
            ? 'Pinned'
            : '';
      const socialEl = socialText ? { innerText: socialText, closest: () => null } : null;
      const article: JsonObject = {
        getBoundingClientRect: () => ({ width: 600, height: 200 }),
        contains: (node: unknown) => node === quoteWrap,
        closest: (selector: string) => {
          if (selector === 'section') return article.__section || null;
          if (opts.promoted && selector.includes('placementTracking')) return {};
          return null;
        },
        querySelector: (selector: string) => {
          if (selector === '[data-testid="tweetText"]') return primaryTextEl || quoteTextEl;
          if (selector === '[data-testid="User-Name"]') return userEl;
          if (selector.includes('socialContext') || selector.includes('SocialContext')) {
            return socialEl;
          }
          return null;
        },
        querySelectorAll: (selector: string) => {
          if (selector === '[data-testid="tweetText"]') return tweetTexts;
          if (selector === '[data-testid="User-Name"]') return [userEl];
          if (selector === 'a:has(time)') {
            return [
              {
                getAttribute: () => `/${opts.author}/status/${opts.postId}`,
                closest: () => null,
                querySelector: () => ({ getAttribute: () => '2026-11-22T00:00:00.000Z' }),
              },
            ];
          }
          if (selector === 'span') {
            return [
              {
                innerText: opts.displayName ?? opts.author,
                closest: (sel: string) => (sel.includes('User-Name') ? userEl : null),
              },
            ];
          }
          return [];
        },
      };
      return article;
    };

    const searchResult = await runPageCode(
      `const input = ${JSON.stringify({ query: 'browserpaw', limit: 2 })};\n${searchDef.steps[0].args.code}`,
      xPage(
        [
          makeRichArticle({ author: 'sponsor', postId: '1', text: 'Buy now', promoted: true }),
          makeRichArticle({ author: 'quoter', postId: '2', quoteText: 'Quoted only body' }),
          makeRichArticle({
            author: 'ad_author',
            displayName: 'Ad',
            postId: '3',
            text: 'Real post 1',
          }),
          makeRichArticle({ author: 'alice', postId: '4', text: 'Real post 2' }),
        ],
        'https://mobile.x.com/search?q=browserpaw&src=typed_query&f=live',
      ),
    );
    expect(searchResult).toMatchObject({
      success: true,
      status: 'ok',
      coverage: 'visible_only',
    });
    expect((searchResult.posts as JsonObject[]).map((post) => post.url)).toEqual([
      'https://x.com/ad_author/status/3',
      'https://x.com/alice/status/4',
    ]);
    expect((searchResult.posts as JsonObject[])[0].author).toBe('@ad_author');

    const profileDef = recipe('x-profile-posts');
    const profilePage = xPage(
      [
        makeRichArticle({ author: 'sponsor', postId: '10', text: 'Ad text', promoted: true }),
        makeRichArticle({
          author: 'other',
          postId: '11',
          text: 'Reposted item',
          repostedBy: 'github',
        }),
        makeRichArticle({ author: 'github', postId: '12', text: 'Pinned release', pinned: true }),
        makeRichArticle({ author: 'github', postId: '13', text: 'Second post' }),
      ],
      'https://x.com/github',
    );
    const profileResult = await runPageCode(
      `const input = ${JSON.stringify({ username: 'github', limit: 2 })};\n${profileDef.steps[0].args.code}`,
      profilePage,
    );
    expect(profileResult).toMatchObject({ success: true, status: 'ok', coverage: 'visible_only' });
    expect((profileResult.posts as JsonObject[]).map((post) => post.url)).toEqual([
      'https://x.com/github/status/12',
      'https://x.com/github/status/13',
    ]);

    const threadDef = recipe('x-visible-thread');
    const threadNotReady = await runPageCode(
      `const input = ${JSON.stringify({ author: 'alice', postId: '100', limit: 5 })};\n${threadDef.steps[0].args.code}`,
      {
        location: pageLocation('https://example.com/alice/status/100'),
        fetch: async () => response('', ''),
      },
    );
    expect(threadNotReady).toMatchObject({ success: false, status: 'page_not_ready' });

    const threadResult = await runPageCode(
      `const input = ${JSON.stringify({ author: 'alice', postId: '100', limit: 5 })};\n${threadDef.steps[0].args.code}`,
      xPage(
        [
          xArticle('alice', '100', 'Focal tweet'),
          xArticle('alice', '101', '', '100'),
          xArticle('alice', '102', 'Follow-up after media-only reply', '101'),
        ],
        'https://x.com/alice/status/100',
      ),
    );
    expect(threadResult).toMatchObject({ success: true, status: 'ok', coverage: 'visible_only' });
    expect((threadResult.posts as JsonObject[]).map((post) => post.postId)).toEqual(['100', '102']);
  });

  it('hardens Reddit, V2EX, Bilibili, and YouTube edge cases (defaults, 403/412, fallbacks, consent/bot walls)', async () => {
    const subDef = recipe('reddit-subreddit-posts');
    const quarantined = await runPageCode(
      `const input = {"subreddit":"nsfw_sub"};\n${subDef.steps[0].args.code}`,
      {
        location: pageLocation('https://www.reddit.com/r/nsfw_sub/hot/'),
        fetch: jest.fn<FakePage['fetch']>(),
        document: { querySelector: (selector: string) => selector.includes('.quarantine-notice') },
      },
    );
    expect(quarantined).toMatchObject({ success: false, status: 'over18_or_quarantined' });

    const subFiltered = await runPageCode(
      `const input = {"subreddit":"typescript","limit":1};\n${subDef.steps[0].args.code}`,
      {
        location: pageLocation('https://sh.reddit.com/r/typescript/hot/'),
        fetch: jest.fn<FakePage['fetch']>(),
        document: {
          querySelectorAll: () =>
            ['ad1', 'p1'].map((id) => ({
              hasAttribute: (name: string) => name === 'promoted' && id === 'ad1',
              getAttribute: (name: string) => {
                const values: Record<string, string> = {
                  id: 't3_' + id,
                  'post-title': 'TS 6.0',
                  permalink: '/r/typescript/comments/' + id + '/ts/',
                };
                return values[name] ?? null;
              },
            })),
        },
      },
    );
    expect(subFiltered).toMatchObject({ success: true, status: 'ok', sort: 'hot' });
    expect((subFiltered.posts as JsonObject[]).map((post) => post.id)).toEqual(['p1']);

    const v2exDef = recipe('v2ex-node-topics');
    const v2exHot = await runPageCode(
      `const input = ${JSON.stringify({})};\n${v2exDef.steps[0].args.code}`,
      {
        location: pageLocation('https://www.v2ex.com/api/topics/hot.json'),
        fetch: async (target) => {
          expect(target).toBe('https://www.v2ex.com/api/topics/hot.json');
          return response(target, [
            {
              id: 2026,
              title: 'Hot V2EX topic',
              url: 'https://www.v2ex.com/t/2026',
              node: { name: 'share', title: 'Share' },
              member: { username: 'alice' },
              replies: 4,
              created: 1700000000,
              content: 'Summary',
            },
          ]);
        },
      },
    );
    expect(v2exHot).toMatchObject({ success: true, status: 'ok', node: 'hot' });

    const biliDef = recipe('bilibili-popular-videos');
    const bili412 = await runPageCode(
      `const input = ${JSON.stringify({ limit: 3, page: 1 })};\n${biliDef.steps[0].args.code}`,
      {
        location: pageLocation('https://www.bilibili.com/v/popular/all'),
        fetch: async (target) =>
          response(target, { code: -412, message: 'precondition failed' }, false, 412),
      },
    );
    expect(bili412).toMatchObject({ success: false, status: 'rate_limited', httpStatus: 412 });

    const biliDomFallback = await runPageCode(
      `const input = ${JSON.stringify({ limit: 2, page: 1 })};\n${biliDef.steps[0].args.code}`,
      {
        location: pageLocation('https://www.bilibili.com/v/popular/all'),
        fetch: async (target) => response(target, { code: -412 }, false, 412),
        document: {
          querySelectorAll: (selector: string) => {
            const card = {
              querySelector: (sub: string) => {
                if (sub.includes('/video/BV')) {
                  return { getAttribute: () => '/video/BV1Ab411c7mD' };
                }
                if (sub.includes('.video-name')) return { innerText: 'Fallback Video' };
                if (sub.includes('.up-name')) return { innerText: 'Creator' };
                return null;
              },
            };
            if (selector.includes('.popular-video-list')) {
              return [
                {
                  hidden: false,
                  getAttribute: () => null,
                  querySelectorAll: (sub: string) => (sub.includes('.video-card') ? [card] : []),
                },
              ];
            }
            return [];
          },
        },
      },
    );
    expect(biliDomFallback).toMatchObject({
      success: true,
      status: 'ok',
      sources: { api: null, page: 'https://www.bilibili.com/v/popular/all' },
    });

    const ytSearchDef = recipe('youtube-search-videos');
    const ytConsent = await runPageCode(
      `const input = ${JSON.stringify({ query: 'browserpaw' })};\n${ytSearchDef.steps[0].args.code}`,
      {
        location: pageLocation('https://consent.youtube.com/m?continue=https://www.youtube.com/'),
        fetch: async () => response('', ''),
      },
    );
    expect(ytConsent).toMatchObject({ success: false, status: 'consent_required' });

    const ytBot = await runPageCode(
      `const input = ${JSON.stringify({ query: 'browserpaw' })};\n${ytSearchDef.steps[0].args.code}`,
      {
        location: pageLocation('https://www.youtube.com/sorry/index'),
        fetch: async () => response('', ''),
      },
    );
    expect(ytBot).toMatchObject({ success: false, status: 'bot_check', requiresLogin: true });
  });

  it('binds fallback results to the requested query, node, container, and response shape', async () => {
    const ytSearchDef = recipe('youtube-search-videos');
    const staleCard = {
      closest: () => null,
      getAttribute: () => null,
      querySelector: (selector: string) =>
        selector === 'a#video-title'
          ? {
              getAttribute: (name: string) => (name === 'href' ? '/watch?v=dQw4w9WgXcQ' : null),
              innerText: 'Stale previous result',
            }
          : null,
      querySelectorAll: () => [],
    };
    const youtubeDom = (href: string) =>
      runPageCode(
        `const input = ${JSON.stringify({ query: 'typescript tutorial', limit: 3 })};\n${ytSearchDef.steps[0].args.code}`,
        {
          location: pageLocation(href),
          fetch: async () => response('', ''),
          globalThis: {},
          document: {
            querySelector: () => null,
            querySelectorAll: (selector: string) =>
              selector === 'ytd-video-renderer' ? [staleCard] : [],
          },
          setTimeout: (callback) => {
            callback();
            return 1;
          },
          clearTimeout: () => {},
        },
      );

    expect(
      await youtubeDom('https://www.youtube.com/results?search_query=javascript+async'),
    ).toMatchObject({ success: false, status: 'loading_timeout' });
    expect(
      await youtubeDom('https://www.youtube.com/results?search_query=typescript+tutorial'),
    ).toMatchObject({
      success: true,
      status: 'ok',
      coverage: 'visible_only',
      limit: 3,
      returnedCount: 1,
      videos: [{ videoId: 'dQw4w9WgXcQ' }],
    });

    const mdnDef = recipe('mdn-search');
    const mdnStructure = await runPageCode(
      `const input = ${JSON.stringify({ query: 'fetch', limit: 3 })};\n${mdnDef.steps[0].args.code}`,
      {
        location: pageLocation('https://developer.mozilla.org/en-US/search?q=fetch'),
        fetch: async (target) => response(target, { metadata: { total: { value: 0 } } }),
      },
    );
    expect(mdnStructure).toMatchObject({ success: false, status: 'schema_changed' });

    const biliDef = recipe('bilibili-popular-videos');
    const unrelatedLink = {
      matches: (selector: string) => selector === 'a[href]',
      getAttribute: (name: string) =>
        name === 'href' ? '/video/BV1xx411c7mD' : name === 'title' ? 'Unrelated link' : null,
      innerText: 'Unrelated link',
    };
    const biliWholePage = await runPageCode(
      `const input = ${JSON.stringify({ limit: 3, page: 1 })};\n${biliDef.steps[0].args.code}`,
      {
        location: pageLocation('https://www.bilibili.com/v/popular/all'),
        fetch: async () => {
          throw new Error('network down');
        },
        document: {
          querySelectorAll: (selector: string) =>
            selector.includes('a[href*="/video/BV"]') ? [unrelatedLink] : [],
        },
      },
    );
    expect(biliWholePage).toMatchObject({ success: false, status: 'fetch_error' });

    const v2exDef = recipe('v2ex-node-topics');
    const topic = (nodeName: string) => ({
      id: 1001,
      title: 'Topic',
      url: 'https://www.v2ex.com/t/1001',
      node: { name: nodeName },
      member: { username: 'dev' },
      replies: 1,
      created: 1700000000,
      content: 'Body',
    });
    const v2ex = (nodeName: string) =>
      runPageCode(
        `const input = ${JSON.stringify({ node: 'python', limit: 3 })};\n${v2exDef.steps[0].args.code}`,
        {
          location: pageLocation('https://www.v2ex.com/go/python'),
          fetch: async (target) => response(target, [topic(nodeName)]),
        },
      );
    expect(await v2ex('share')).toMatchObject({ success: false, status: 'schema_changed' });
    expect(await v2ex('python')).toMatchObject({
      success: true,
      status: 'ok',
      node: 'python',
    });
  });
});

describe('expanded read-only marketplace recipes', () => {
  const siteLocation = (href: string): JsonObject => {
    const url = new URL(href);
    return { ...pageLocation(href), hostname: url.hostname };
  };

  it('reads ranked Hacker News pages and skips stories already returned after a reorder', async () => {
    const definition = recipe('hackernews-top-stories');
    const page = siteLocation('https://news.ycombinator.com/news');
    const read = (ids: number[], cursor?: string) =>
      runPageCode(
        `const input = ${JSON.stringify({ feed: 'top', limit: 2, cursor })};\n${definition.steps[0].args.code}`,
        {
          location: page,
          fetch: jest.fn<FakePage['fetch']>(),
          document: {
            querySelectorAll: () =>
              ids.map((id) => ({
                getAttribute: () => String(id),
                querySelector: (selector: string) =>
                  selector === '.titleline a' ? { innerText: 'Story ' + id } : null,
              })),
          },
        },
      );
    const output = await read([101, 102, 103]);
    expect(validator.getValidator(definition.outputSchema)(output).valid).toBe(true);
    expect(output).toMatchObject({
      status: 'ok',
      stories: [{ id: 101 }, { id: 102 }],
      sources: { api: null, page: page.href },
      hasMore: true,
    });
    expect(await read([103, 101, 102, 104], output.nextCursor)).toMatchObject({
      stories: [{ id: 103 }, { id: 104 }],
      hasMore: false,
    });
    const empty = await runPageCode(
      `const input = ${JSON.stringify({ feed: 'new', limit: 5 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://news.ycombinator.com/newest'),
        fetch: jest.fn<FakePage['fetch']>(),
        document: { querySelectorAll: () => [], body: { innerText: 'No stories' } },
      },
    );
    expect(empty).toMatchObject({
      success: true,
      status: 'empty',
      feed: 'new',
      stories: [],
    });
    expect(validator.getValidator(definition.outputSchema)(empty).valid).toBe(true);

    const titleLink = {
      innerText: 'Fallback story',
      getAttribute: () => 'https://example.com/fallback',
    };
    const subtext = {
      querySelector: (selector: string) => {
        if (selector === '.hnuser') return { innerText: 'carol' };
        if (selector === '.score') return { innerText: '88 points' };
        return null;
      },
      querySelectorAll: (selector: string) =>
        selector.includes('item?id=') ? [{ innerText: '12 comments' }] : [],
    };
    const row = {
      getAttribute: (name: string) => (name === 'id' ? '202' : null),
      querySelector: (selector: string) => {
        if (selector === '.titleline a') return titleLink;
        if (selector === '.subtext') return subtext;
        return null;
      },
    };
    const fallback = await runPageCode(
      `const input = ${JSON.stringify({ feed: 'top', limit: 1 })};\n${definition.steps[0].args.code}`,
      {
        location: page,
        fetch: async () => {
          throw new Error('network down');
        },
        document: {
          querySelectorAll: (selector: string) => (selector === '.athing' ? [row] : []),
        },
      },
    );
    expect(validator.getValidator(definition.outputSchema)(fallback).valid).toBe(true);
    expect(fallback).toMatchObject({
      success: true,
      status: 'ok',
      sources: { api: null, page: 'https://news.ycombinator.com/news' },
      stories: [
        {
          id: 202,
          title: 'Fallback story',
          url: 'https://example.com/fallback',
          author: 'carol',
          score: 88,
          comments: 12,
        },
      ],
    });
  });

  it('fetches the matching Hacker News feed page and reports HTTP errors', async () => {
    const definition = recipe('hackernews-top-stories');
    const makeRow = (id: string, title: string) => ({
      getAttribute: (name: string) => (name === 'id' ? id : null),
      querySelector: (selector: string) =>
        selector === '.titleline a'
          ? { innerText: title, getAttribute: () => `https://example.com/${id}` }
          : null,
    });
    const requested: string[] = [];
    const page = siteLocation('https://news.ycombinator.com/news');
    const parserFor = (rowsByToken: Record<string, unknown[]>) =>
      class {
        parseFromString(html: string) {
          return {
            querySelectorAll: (selector: string) =>
              selector === '.athing' ? rowsByToken[html] || [] : [],
            body: { innerText: '' },
          };
        }
      };
    const newsRow = makeRow('100', 'Top page story');
    const doc = {
      querySelectorAll: (selector: string) => (selector === '.athing' ? [newsRow] : []),
    };
    const fetchedNew = await runPageCode(
      `const input = ${JSON.stringify({ feed: 'new', limit: 2 })};\n${definition.steps[0].args.code}`,
      {
        location: page,
        document: doc,
        DOMParser: parserFor({ NEW_HTML: [makeRow('301', 'Newest story')] }),
        fetch: async (target) => {
          requested.push(target);
          return response(target, 'NEW_HTML');
        },
      },
    );
    expect(requested).toContain('https://news.ycombinator.com/newest');
    expect(fetchedNew).toMatchObject({
      success: true,
      status: 'ok',
      feed: 'new',
      sources: { api: null, page: 'https://news.ycombinator.com/newest' },
      stories: [{ id: 301, title: 'Newest story' }],
    });

    const fetchedBest = await runPageCode(
      `const input = ${JSON.stringify({ feed: 'best', limit: 2 })};\n${definition.steps[0].args.code}`,
      {
        location: page,
        document: doc,
        DOMParser: parserFor({ BEST_HTML: [makeRow('401', 'Best story')] }),
        fetch: async (target) => {
          return response(target, 'BEST_HTML');
        },
      },
    );
    expect(fetchedBest).toMatchObject({
      success: true,
      status: 'ok',
      feed: 'best',
      sources: { api: null, page: 'https://news.ycombinator.com/best' },
      stories: [{ id: 401, title: 'Best story' }],
    });

    const rateLimited = await runPageCode(
      `const input = ${JSON.stringify({ feed: 'new', limit: 1 })};\n${definition.steps[0].args.code}`,
      {
        location: page,
        document: doc,
        DOMParser: parserFor({}),
        fetch: async (target) => {
          return response(target, 'too many', false, 429);
        },
      },
    );
    expect(rateLimited).toMatchObject({ success: false, status: 'rate_limited', httpStatus: 429 });

    const httpErr = await runPageCode(
      `const input = ${JSON.stringify({ feed: 'best', limit: 1 })};\n${definition.steps[0].args.code}`,
      {
        location: page,
        document: doc,
        DOMParser: parserFor({}),
        fetch: async (target) => {
          return response(target, 'unavailable', false, 503);
        },
      },
    );
    expect(httpErr).toMatchObject({ success: false, status: 'http_error', httpStatus: 503 });

    const fetchErr = await runPageCode(
      `const input = ${JSON.stringify({ feed: 'best', limit: 1 })};\n${definition.steps[0].args.code}`,
      {
        location: page,
        document: doc,
        DOMParser: parserFor({}),
        fetch: async () => {
          throw new Error('offline');
        },
      },
    );
    expect(fetchErr).toMatchObject({ success: false, status: 'fetch_error' });
  });

  it('parses arXiv Atom entries, empty feeds, and rate limits without inventing papers', async () => {
    const definition = recipe('arxiv-paper-search');
    const xml = `
      <feed>
        <entry>
          <id>http://arxiv.org/abs/2401.00001v1</id>
          <title>Browser   automation for everyone</title>
          <summary>A practical study of browser automation.</summary>
          <author><name>Alice</name></author>
          <author><name>Bob</name></author>
          <published>2026-01-02T03:04:05Z</published>
          <link rel="alternate" href="http://arxiv.org/abs/2401.00001v1" />
        </entry>
      </feed>`;
    const parser = class {
      parseFromString(value: string) {
        return arxivAtomDocument(value);
      }
    };
    const output = await runPageCode(
      `const input = ${JSON.stringify({ query: 'browser automation', limit: 3 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://arxiv.org/search/?query=browser+automation&searchtype=all'),
        fetch: async (target) => {
          expect(new URL(target).searchParams.get('search_query')).toBe('all:browser automation');
          return response(target, xml);
        },
        DOMParser: parser,
      },
    );
    expect(validator.getValidator(definition.outputSchema)(output).valid).toBe(true);
    expect(output).toMatchObject({
      success: true,
      status: 'ok',
      query: 'browser automation',
      papers: [
        {
          id: '2401.00001v1',
          title: 'Browser automation for everyone',
          summary: 'A practical study of browser automation.',
          authors: ['Alice', 'Bob'],
          published: '2026-01-02T03:04:05Z',
          url: 'https://arxiv.org/abs/2401.00001v1',
        },
      ],
      sources: { page: 'https://arxiv.org/search/?query=browser+automation&searchtype=all' },
    });

    const empty = await runPageCode(
      `const input = ${JSON.stringify({ query: 'no such paper', limit: 2 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://arxiv.org/search/?query=no+such+paper&searchtype=all'),
        fetch: async (target) => response(target, '<feed></feed>'),
        DOMParser: parser,
      },
    );
    expect(empty).toMatchObject({ success: true, status: 'empty', papers: [] });
    expect(validator.getValidator(definition.outputSchema)(empty).valid).toBe(true);

    const limited = await runPageCode(
      `const input = ${JSON.stringify({ query: 'browser automation', limit: 2 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://arxiv.org/search/?query=browser+automation&searchtype=all'),
        fetch: async (target) => response(target, {}, false, 429),
        DOMParser: parser,
      },
    );
    expect(limited).toMatchObject({ success: false, status: 'rate_limited', httpStatus: 429 });
  });

  it('falls back to arXiv DOM cards and accepts produced-no-results copy', async () => {
    const definition = recipe('arxiv-paper-search');
    const domCard = {
      querySelector: (selector: string) => {
        if (selector.includes('arxiv.org/abs/')) {
          return { getAttribute: () => 'https://arxiv.org/abs/2501.00001v2' };
        }
        if (selector.includes('arxiv.org/pdf/')) {
          return { getAttribute: () => 'https://arxiv.org/pdf/2501.00001v2' };
        }
        if (selector === 'p.title') return { textContent: 'DOM fallback paper' };
        if (selector === '.abstract-full') return { textContent: 'Abstract text Less' };
        if (selector === 'p.is-size-7') return { textContent: 'Submitted 1 January, 2026; v2' };
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector === 'p.authors a') return [{ textContent: 'Carol' }];
        if (selector === '.tags .tag') return [{ textContent: 'cs.AI' }];
        return [];
      },
    };
    const domOk = await runPageCode(
      `const input = ${JSON.stringify({ query: 'browser', limit: 2 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://arxiv.org/search/?query=browser&searchtype=all'),
        fetch: async () => {
          throw new Error('api unavailable');
        },
        document: {
          querySelectorAll: (selector: string) => (selector === 'li.arxiv-result' ? [domCard] : []),
          body: { innerText: '' },
        },
      },
    );
    expect(domOk).toMatchObject({
      success: true,
      status: 'ok',
      sourceType: 'dom',
      papers: [
        {
          id: '2501.00001v2',
          version: 'v2',
          title: 'DOM fallback paper',
          summary: 'Abstract text',
          authors: ['Carol'],
          categories: ['cs.AI'],
        },
      ],
    });

    const domEmpty = await runPageCode(
      `const input = ${JSON.stringify({ query: 'zzqx', limit: 2 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://arxiv.org/search/?query=zzqx&searchtype=all'),
        fetch: async () => {
          throw new Error('api unavailable');
        },
        document: {
          querySelectorAll: () => [],
          body: { innerText: 'Sorry, your query for all: zzqx produced no results.' },
        },
      },
    );
    expect(domEmpty).toMatchObject({
      success: true,
      status: 'empty',
      sourceType: 'dom',
      papers: [],
    });
  });

  it('reads visible Zhihu cards and reports login or captcha walls cleanly', async () => {
    const definition = recipe('zhihu-public-search');
    const card = {
      className: 'SearchResult-Card',
      querySelector: (selector: string) => {
        if (selector === 'h2.ContentItem-title a') {
          return {
            innerText: 'How does browser automation work?',
            getAttribute: () => 'https://www.zhihu.com/question/100/answer/200',
          };
        }
        if (selector === '.RichText') return { innerText: 'A detailed public answer.' };
        if (selector === '.ContentItem-type, .SearchItem-type') return { innerText: '回答' };
        return null;
      },
    };
    const output = await runPageCode(
      `const input = ${JSON.stringify({ query: '浏览器自动化', limit: 3 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation(
          'https://www.zhihu.com/search?type=content&q=%E6%B5%8F%E8%A7%88%E5%99%A8%E8%87%AA%E5%8A%A8%E5%8C%96',
        ),
        fetch: async () => response('', ''),
        document: {
          querySelectorAll: (selector: string) =>
            selector === 'div.SearchResult-Card' ? [card] : [],
          querySelector: () => null,
          body: { innerText: '知乎搜索' },
        },
      },
    );
    expect(validator.getValidator(definition.outputSchema)(output).valid).toBe(true);
    expect(output).toMatchObject({
      success: true,
      status: 'ok',
      items: [
        {
          title: 'How does browser automation work?',
          url: 'https://www.zhihu.com/question/100/answer/200',
          excerpt: 'A detailed public answer.',
          type: 'answer',
        },
      ],
    });

    const empty = await runPageCode(
      `const input = ${JSON.stringify({ query: 'missing', limit: 3 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://www.zhihu.com/search?type=content&q=missing'),
        fetch: async () => response('', ''),
        document: {
          querySelectorAll: () => [],
          querySelector: () => null,
          body: { innerText: '没有找到相关结果' },
        },
      },
    );
    expect(empty).toMatchObject({ success: true, status: 'empty', items: [] });

    const login = await runPageCode(
      `const input = ${JSON.stringify({ query: 'missing', limit: 3 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://www.zhihu.com/search?type=content&q=missing'),
        fetch: async () => response('', ''),
        document: {
          querySelectorAll: () => [],
          querySelector: () => null,
          body: { innerText: '登录/注册\n未搜索到相关内容' },
        },
      },
    );
    expect(login).toMatchObject({ success: false, status: 'requires_auth', requiresLogin: true });

    const captcha = await runPageCode(
      `const input = ${JSON.stringify({ query: 'missing', limit: 3 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://www.zhihu.com/search?type=content&q=missing'),
        fetch: async () => response('', ''),
        document: {
          querySelectorAll: () => [],
          querySelector: (selector: string) => (selector.includes('Captcha') ? {} : null),
          body: { innerText: '安全验证' },
        },
      },
    );
    expect(captcha).toMatchObject({ success: false, status: 'blocked' });
  });

  it('reads Douban results, unwraps link2 targets, and reports rate limiting cleanly', async () => {
    const definition = recipe('douban-subject-search');
    const card = {
      querySelector: (selector: string) => {
        if (selector === 'h3 a') {
          return {
            innerText: '三体',
            getAttribute: () =>
              'https://www.douban.com/link2/?url=https%3A%2F%2Fbook.douban.com%2Fsubject%2F1084336%2F&query=%E4%B8%89%E4%BD%93',
          };
        }
        if (selector === '.rating_nums') return { innerText: '9.3' };
        if (selector === '.subject-cast') return { innerText: '刘慈欣 / 重庆出版社 / 2008' };
        return null;
      },
    };
    const output = await runPageCode(
      `const input = ${JSON.stringify({ query: '三体', limit: 2 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://www.douban.com/search?q=%E4%B8%89%E4%BD%93'),
        fetch: async () => response('', ''),
        document: {
          querySelectorAll: (selector: string) =>
            selector === '.result-list .result' ? [card] : [],
          querySelector: () => null,
          body: { innerText: '豆瓣搜索' },
        },
      },
    );
    expect(validator.getValidator(definition.outputSchema)(output).valid).toBe(true);
    expect(output).toMatchObject({
      success: true,
      status: 'ok',
      subjects: [
        {
          title: '三体',
          url: 'https://book.douban.com/subject/1084336/',
          rating: '9.3',
          meta: '刘慈欣 / 重庆出版社 / 2008',
        },
      ],
    });

    const empty = await runPageCode(
      `const input = ${JSON.stringify({ query: 'missing', limit: 2 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://www.douban.com/search?q=missing'),
        fetch: async () => response('', ''),
        document: {
          querySelectorAll: () => [],
          querySelector: () => null,
          body: { innerText: '没有找到相关条目' },
        },
      },
    );
    expect(empty).toMatchObject({ success: true, status: 'empty', subjects: [] });

    const limited = await runPageCode(
      `const input = ${JSON.stringify({ query: 'missing', limit: 2 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://www.douban.com/search?q=missing'),
        fetch: async () => response('', ''),
        document: {
          querySelectorAll: () => [],
          querySelector: () => null,
          body: { innerText: '检测到有异常请求' },
        },
      },
    );
    expect(limited).toMatchObject({ success: false, status: 'rate_limited' });
  });

  it('does not swallow Douban category fetch errors and handles nullable ratings and forbidden copy', async () => {
    const definition = recipe('douban-subject-search');
    const unfilteredDoc = {
      querySelectorAll: () => [],
      querySelector: () => null,
      body: { innerText: '没有找到相关条目' },
    };
    const parserClass = (doc: JsonObject) =>
      class {
        parseFromString() {
          return doc;
        }
      };
    for (const [status, httpStatus, expectedStatus] of [
      [403, 403, 'blocked'],
      [429, 429, 'rate_limited'],
    ] as const) {
      const res = await runPageCode(
        `const input = ${JSON.stringify({ query: 'Inception', category: 'movie', limit: 2 })};\n${definition.steps[0].args.code}`,
        {
          location: siteLocation('https://www.douban.com/search?q=Inception'),
          document: unfilteredDoc,
          DOMParser: parserClass(unfilteredDoc),
          fetch: async (target) => response(target, 'err', false, status),
        },
      );
      expect(res).toMatchObject({ success: false, status: expectedStatus, httpStatus });
    }
    const netErr = await runPageCode(
      `const input = ${JSON.stringify({ query: 'Inception', category: 'movie', limit: 2 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://www.douban.com/search?q=Inception'),
        document: unfilteredDoc,
        DOMParser: parserClass(unfilteredDoc),
        fetch: async () => {
          throw new Error('reset');
        },
      },
    );
    expect(netErr).toMatchObject({ success: false, status: 'fetch_error' });

    const musicCard = {
      querySelector: (selector: string) => {
        if (selector === 'h3 a') {
          return {
            innerText: 'Abbey Road',
            getAttribute: () => 'https://music.douban.com/subject/1394648/',
          };
        }
        if (selector === 'h3 span') return { innerText: '[音乐]' };
        if (selector === '.rating_nums') return null;
        if (selector === '.subject-cast') return { innerText: 'The Beatles / 1969' };
        return null;
      },
    };
    const musicOk = await runPageCode(
      `const input = ${JSON.stringify({ query: 'Beatles', category: 'music', limit: 2 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://www.douban.com/search?cat=1003&q=Beatles'),
        fetch: async () => response('', ''),
        document: {
          querySelectorAll: (selector: string) =>
            selector === '.result-list .result' ? [musicCard] : [],
          querySelector: () => null,
          body: { innerText: '豆瓣音乐' },
        },
      },
    );
    expect(musicOk).toMatchObject({
      success: true,
      status: 'ok',
      subjects: [{ title: 'Abbey Road', type: '音乐', rating: null }],
    });

    const forbidden = await runPageCode(
      `const input = ${JSON.stringify({ query: 'Beatles', category: 'music', limit: 2 })};\n${definition.steps[0].args.code}`,
      {
        location: siteLocation('https://www.douban.com/search?cat=1003&q=Beatles'),
        fetch: async () => response('', ''),
        document: {
          querySelectorAll: () => [],
          querySelector: () => null,
          body: { innerText: 'Access to the requested resource was not permitted.' },
        },
      },
    );
    expect(forbidden).toMatchObject({ success: false, status: 'blocked', httpStatus: 403 });
  });

  it('polls Google Maps detail heading and reports unavailable reviews cleanly', async () => {
    const detailDef = recipe('google-maps-place-detail');
    const reviewsDef = recipe('google-maps-place-reviews');
    let ticks = 0;
    const loc: JsonObject = { hostname: 'about.invalid', pathname: '/', href: 'about:blank' };
    const detail = await runPageCode(
      `const input = ${JSON.stringify({ query: 'Golden Gate Bridge' })};\n${detailDef.steps[0].args.code}`,
      {
        location: loc,
        fetch: async () => response('', ''),
        setTimeout: (cb) => {
          ticks += 1;
          if (ticks === 2) {
            loc.hostname = 'www.google.com';
            loc.pathname = '/maps/place/Golden+Gate+Bridge/@37.8199,-122.4783';
            loc.href = 'https://www.google.com/maps/place/Golden+Gate+Bridge/@37.8199,-122.4783';
          }
          cb();
          return ticks;
        },
        clearTimeout: () => {},
        document: {
          querySelector: (selector: string) => {
            if (selector === 'h1.DUwDvf, h1' && ticks >= 4)
              return { innerText: 'Golden Gate Bridge' };
            if (selector === '.F7nice') return { innerText: '4.8 (1,234)' };
            if (selector === '[data-item-id="address"]')
              return { innerText: 'Golden Gate Bridge, SF' };
            return null;
          },
        },
      },
    );
    expect(detail).toMatchObject({
      success: true,
      status: 'ok',
      place: {
        name: 'Golden Gate Bridge',
        address: 'Golden Gate Bridge, SF',
        rating: 4.8,
        reviewCount: 1234,
      },
    });
    expect(validator.getValidator(detailDef.outputSchema)(detail).valid).toBe(true);

    const missingHeading = await runPageCode(
      `const input = ${JSON.stringify({ query: 'Missing Place' })};\n${detailDef.steps[0].args.code}`,
      {
        location: siteLocation('https://www.google.com/maps/search/Missing+Place/'),
        fetch: async () => response('', ''),
        setTimeout: (cb) => {
          cb();
          return 1;
        },
        clearTimeout: () => {},
        document: { querySelector: () => null },
      },
    );
    expect(missingHeading).toMatchObject({ success: false, status: 'schema_changed' });

    const noReviews = await runPageCode(
      `const input = ${JSON.stringify({ query: 'Golden Gate Bridge' })};\n${reviewsDef.steps[0].args.code}`,
      {
        location: siteLocation('https://www.google.com/maps/place/Golden+Gate+Bridge/'),
        fetch: async () => response('', ''),
        document: { querySelectorAll: () => [] },
      },
    );
    expect(noReviews).toMatchObject({ success: false, status: 'reviews_unavailable' });
  });

  it('opens bundled job and place readers with the actual constraints and never changes custom URLs', () => {
    const job = recipe('linkedin-job-search');
    const expanded = 'https://www.linkedin.com/jobs/search/?keywords=typescript';
    const inputs = { location: 'New York & Remote', timeWindow: 'week', start: 25 };
    const url = new URL(resolveBundledStartUrl(job, expanded, inputs));
    expect(Object.fromEntries(url.searchParams)).toEqual({
      keywords: 'typescript',
      location: 'New York & Remote',
      f_TPR: 'r604800',
      start: '25',
    });
    expect(
      resolveBundledStartUrl({ id: job.id, source: { type: 'agent' } }, expanded, inputs),
    ).toBe(expanded);
    const search = recipe('google-maps-place-search');
    expect(
      resolveBundledStartUrl(search, 'https://www.google.com/maps/search/Cafe/', {
        query: 'Cafe',
        city: 'San Francisco',
      }),
    ).toBe('https://www.google.com/maps/search/Cafe%20San%20Francisco/');
    for (const id of ['google-maps-place-detail', 'google-maps-place-reviews']) {
      const target = new URL(
        resolveBundledStartUrl(recipe(id), 'https://www.google.com/maps/search/Cafe/', {
          query: 'Cafe & gifts',
          placeId: 'ChIJw____96GhYARCVVwg5cT7c0',
        }),
      );
      expect(target.searchParams.get('query')).toBe('Cafe & gifts');
      expect(target.searchParams.get('query_place_id')).toBe('ChIJw____96GhYARCVVwg5cT7c0');
    }
  });

  it('rejects unrelated and redirected LinkedIn pages, including plausible recommendation cards', async () => {
    const run = (id: string, inputs: JsonObject, url: string) =>
      runPageCode(
        'const input = ' + JSON.stringify(inputs) + ';\n' + recipe(id).steps[0].args.code,
        {
          location: siteLocation(url),
          fetch: async () => {
            throw new Error('Unexpected request');
          },
          document: {
            readyState: 'complete',
            querySelector: () => ({ textContent: 'Recommendation' }),
            querySelectorAll: () => [],
          },
        },
      );
    await expect(
      run(
        'linkedin-job-search',
        { keywords: 'typescript', location: 'Remote' },
        'https://www.linkedin.com/jobs/search/?keywords=typescript',
      ),
    ).resolves.toMatchObject({ success: false, status: 'filters_not_applied' });
    await expect(
      run('linkedin-job-search', { keywords: 'typescript' }, 'https://www.linkedin.com/authwall/'),
    ).resolves.toMatchObject({ success: false, status: 'requires_auth' });
    await expect(
      run(
        'linkedin-job-detail',
        { jobId: '123456' },
        'https://www.linkedin.com/jobs/view/another-role-123457/',
      ),
    ).resolves.toMatchObject({ success: false, status: 'not_found' });
  });

  it('distinguishes unreadable LinkedIn cards from visible jobs filtered by an exact phrase', async () => {
    const def = recipe('linkedin-job-search');
    const read = (title: string) => {
      const card = {
        getAttribute: () => 'urn:li:jobPosting:123456',
        querySelector: (selector: string) =>
          selector.includes('base-search-card__title') ? { innerText: title } : null,
      };
      return runPageCode(
        'const input = ' +
          JSON.stringify({ keywords: '"Rust Developer"' }) +
          ';\n' +
          def.steps[0].args.code,
        {
          location: siteLocation(
            'https://www.linkedin.com/jobs/search/?keywords=%22Rust%20Developer%22',
          ),
          fetch: async () => response('', ''),
          setTimeout: (callback) => callback(),
          document: {
            readyState: 'complete',
            body: { innerText: 'Job search' },
            querySelector: (selector: string) => (selector.includes('.base-card') ? card : null),
            querySelectorAll: () => [card],
          },
        },
      );
    };
    await expect(read('')).resolves.toMatchObject({ success: false, status: 'schema_changed' });
    await expect(read('Software Developer')).resolves.toMatchObject({
      success: true,
      status: 'empty',
      coverage: 'visible_cards',
    });
    await expect(read('Rust Developer')).resolves.toMatchObject({
      success: true,
      status: 'ok',
      jobs: [{ jobId: '123456' }],
    });
  });

  it('ignores a generic LinkedIn heading and skips a blank company link', async () => {
    const def = recipe('linkedin-job-detail');
    const read = (jobHeading: boolean) =>
      runPageCode('const input = {"jobId":"123456"};\n' + def.steps[0].args.code, {
        location: siteLocation('https://www.linkedin.com/jobs/view/example-123456/'),
        fetch: async () => response('', ''),
        document: {
          body: { innerText: 'LinkedIn jobs' },
          querySelector: (selector: string) => {
            if (selector.includes('main h1')) return { innerText: 'Recommended roles' };
            if (selector.includes('h1.top-card-layout__title') && jobHeading)
              return { innerText: 'Engineer' };
            if (selector === '.topcard__org-name-link') return { innerText: ' ' };
            if (selector.includes('.sub-nav-cta__optional-url'))
              return {
                innerText: 'Example Corp',
                getAttribute: () => '/company/example/?tracking=discard',
              };
            return null;
          },
        },
      });
    await expect(read(false)).resolves.toMatchObject({ success: false, status: 'schema_changed' });
    await expect(read(true)).resolves.toMatchObject({
      success: true,
      job: {
        title: 'Engineer',
        company: 'Example Corp',
        companyUrl: 'https://www.linkedin.com/company/example/',
      },
    });
  });

  it('reads the matching place panel and never uses viewport coordinates or other places for missing values', async () => {
    const def = recipe('google-maps-place-detail');
    const read = (path: string, placeId?: string, hasTable = false, ratingText = '4,8') =>
      runPageCode(
        'const input = ' +
          JSON.stringify({ query: 'Bridge', placeId }) +
          ';\n' +
          def.steps[0].args.code,
        {
          location: siteLocation('https://www.google.com/maps/' + path),
          fetch: async () => response('', ''),
          setTimeout: (callback) => callback(),
          document: {
            body: { innerText: 'Nearby cafe temporarily closed 102 reviews' },
            querySelector: (selector: string) => {
              if (selector === 'h1.DUwDvf') return { innerText: 'Bridge' };
              if (selector === '[data-item-id="address"]')
                return { innerText: 'Address: Waterfront' };
              if (selector === '.F7nice') return { innerText: ratingText };
              return null;
            },
            querySelectorAll: (selector: string) =>
              hasTable && selector === 'table tr'
                ? [{ cells: [{ innerText: 'Monday' }, { innerText: '10:00–17:00' }] }]
                : [],
          },
        },
      );
    const missing = await read('place/Bridge/@38.123,-10.456');
    resolvePlaceTimeZone(def, missing);
    expect(missing).toMatchObject({
      success: true,
      place: {
        address: 'Waterfront',
        rating: 4.8,
        reviewCount: null,
        timeZone: null,
        lat: null,
        lng: null,
        hoursStatus: 'unknown',
        closureStatus: 'unknown',
      },
    });
    for (const ratingText of [
      '4.8 1,234 reviews',
      '4.8 星级 1,234条评价',
      '4,8 (1 234)',
      '4.8 stars 1,234 Google reviews',
    ]) {
      await expect(read('place/Bridge/', undefined, false, ratingText)).resolves.toMatchObject({
        place: { rating: 4.8, reviewCount: 1234 },
      });
    }
    await expect(
      read('place/Bridge/', undefined, false, '4.8 stars 1.2K reviews'),
    ).resolves.toMatchObject({ place: { rating: 4.8, reviewCount: null } });
    const target =
      'place/Bridge/@38.123,-10.456/data=!1s0x808586deffffffc3:0xcded139783705509!8m2!3d37.8199109!4d-122.4785598';
    const actual = await read(target, 'ChIJw____96GhYARCVVwg5cT7c0', true);
    resolvePlaceTimeZone(def, actual);
    expect(actual).toMatchObject({
      success: true,
      place: {
        timeZone: 'America/Los_Angeles',
        timeZoneSource: 'coordinate_estimate',
        hoursText: 'Monday 10:00–17:00',
        hoursStatus: 'listed',
      },
    });
    expect(validator.getValidator(def.outputSchema)(actual).valid).toBe(true);
    await expect(read(target, 'ChIJw____96GhYARCVVwg5cT7c1F')).resolves.toMatchObject({
      success: false,
      status: 'place_unverified',
    });
    await expect(read('search/Bridge/')).resolves.toMatchObject({ success: false });
  });

  it('keeps arXiv versioned IDs tied to their own abstract and PDF', async () => {
    const def = recipe('arxiv-paper-search');
    const code = 'const input = {"query":"generics"};\n' + def.steps[0].args.code;
    const location = siteLocation('https://arxiv.org/search/?query=generics');
    const read = (abstract: string) =>
      runPageCode(code, {
        location,
        fetch: async () => {
          throw new Error('offline');
        },
        document: {
          querySelectorAll: () => [
            {
              querySelector: (selector: string) => {
                if (selector.includes('arxiv.org/abs/'))
                  return { getAttribute: () => '/abs/2401.00033' };
                if (selector === 'p.title') return { innerText: 'Generics' };
                if (selector === '.abstract-full') return { id: abstract, textContent: 'Summary' };
                return null;
              },
            },
          ],
        },
      });
    await expect(read('2401.00033v12-abstract-full')).resolves.toMatchObject({
      papers: [
        { id: '2401.00033v12', version: 'v12', pdfUrl: 'https://arxiv.org/pdf/2401.00033v12' },
      ],
    });
    await expect(read('2401.00034v12-abstract-full')).resolves.toMatchObject({
      papers: [{ id: '2401.00033', version: null }],
    });
    const atom = await runPageCode(code, {
      location,
      fetch: async (target) =>
        response(
          target,
          '<feed><entry><id>http://arxiv.org/abs/2401.00033v2</id><title>Generics</title><link href="https://arxiv.org/abs/2401.00033" /></entry></feed>',
        ),
      DOMParser: class {
        parseFromString(xml: string) {
          return arxivAtomDocument(xml);
        }
      },
    });
    expect(atom).toMatchObject({
      papers: [{ id: '2401.00033v2', version: 'v2', pdfUrl: 'https://arxiv.org/pdf/2401.00033v2' }],
    });
  });

  it('uses matching YouTube metadata, and distinguishes unavailable duration from zero', async () => {
    const videoId = 'jNQXAC9IVRw';
    const def = recipe('youtube-video-read');
    const read = (canonical: string, player: JsonObject) =>
      runPageCode(
        'const input = ' +
          JSON.stringify({ videoId, includeSubtitles: false }) +
          ';\n' +
          def.steps[0].args.code,
        {
          location: pageLocation('https://www.youtube.com/watch?v=' + videoId),
          fetch: async () => response('', ''),
          globalThis: {},
          setTimeout: (callback) => callback(),
          document: {
            scripts: [
              { textContent: 'var ytInitialPlayerResponse = ' + JSON.stringify(player) + ';' },
            ],
            querySelector: (selector: string) => {
              if (selector === 'link[rel="canonical"]')
                return { href: 'https://www.youtube.com/watch?v=' + canonical };
              if (selector === 'meta[itemprop="duration"]') return { content: 'PT1H2M3S' };
              return null;
            },
          },
        },
      );
    const player = {
      videoDetails: { videoId, title: 'First upload', author: 'Author' },
      playabilityStatus: { status: 'OK' },
    };
    const fromMeta = await read(videoId, player);
    expect(fromMeta).toMatchObject({ video: { durationSeconds: 3723 }, subtitleState: 'disabled' });
    expect(validator.getValidator(def.outputSchema)(fromMeta).valid).toBe(true);
    await expect(read('differentId', player)).resolves.toMatchObject({
      video: { durationSeconds: null },
    });
    await expect(
      read(videoId, { playabilityStatus: { status: 'LOGIN_REQUIRED' } }),
    ).resolves.toMatchObject({ success: false, status: 'requires_auth' });
  });

  it('paginates YouTube comments with continuation cursors across mid-page splits and stops DOM fallback on cursor errors', async () => {
    const videoId = 'jNQXAC9IVRw';
    const def = recipe('youtube-video-read');
    const makePage = (ids: string[], nextToken?: string) => ({
      onResponseReceivedEndpoints: [
        {
          appendContinuationItemsAction: {
            continuationItems: [
              ...ids.map((id) => ({
                commentThreadRenderer: {
                  commentViewModel: { commentViewModel: { commentId: id } },
                },
              })),
              ...(nextToken
                ? [
                    {
                      continuationItemRenderer: {
                        continuationEndpoint: { continuationCommand: { token: nextToken } },
                      },
                    },
                  ]
                : []),
            ],
          },
        },
      ],
      frameworkUpdates: {
        entityBatchUpdate: {
          mutations: ids.map((id) => ({
            payload: {
              commentEntityPayload: {
                properties: {
                  commentId: id,
                  content: { content: 'comment ' + id },
                  publishedTime: '1 day ago',
                },
                author: { displayName: 'User ' + id },
                toolbar: { likeCountNotliked: '1', replyCount: '0' },
              },
            },
          })),
        },
      },
    });
    const pages: Record<string, ReturnType<typeof makePage>> = {
      TOK_PAGE_1: makePage(['c1', 'c2', 'c3'], 'TOK_PAGE_2'),
      TOK_PAGE_2: makePage(['c4']),
    };
    const runRead = (extra: JsonObject, failApi = false) =>
      runPageCode(
        'const input = ' +
          JSON.stringify({
            videoId,
            includeSubtitles: false,
            includeComments: true,
            commentLimit: 2,
            ...extra,
          }) +
          ';\n' +
          def.steps[0].args.code,
        {
          location: pageLocation('https://www.youtube.com/watch?v=' + videoId),
          fetch: async (_url, init) => {
            if (failApi) throw new Error('network error');
            const body = JSON.parse(String((init as { body?: string } | undefined)?.body || '{}'));
            const data = pages[body.continuation];
            if (!data) throw new Error('unexpected token: ' + body.continuation);
            return response('https://www.youtube.com/youtubei/v1/next', data);
          },
          globalThis: {
            ytcfg: { get: (k: string) => (k === 'INNERTUBE_CONTEXT' ? { client: {} } : undefined) },
            ytInitialData: {
              contents: {
                twoColumnWatchNextResults: {
                  results: {
                    results: {
                      contents: [
                        {
                          itemSectionRenderer: {
                            targetId: 'comments-section',
                            contents: [
                              {
                                continuationItemRenderer: {
                                  continuationEndpoint: {
                                    continuationCommand: { token: 'TOK_PAGE_1' },
                                  },
                                },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
          setTimeout: (cb) => {
            cb();
            return 1;
          },
          clearTimeout: () => {},
          document: {
            scripts: [
              {
                textContent:
                  'var ytInitialPlayerResponse = ' +
                  JSON.stringify({
                    videoDetails: { videoId, title: 'Video', author: 'Author' },
                    playabilityStatus: { status: 'OK' },
                  }) +
                  ';',
              },
            ],
            querySelector: () => null,
            querySelectorAll: () => [],
          },
        },
      );

    const p1 = await runRead({});
    expect(p1.commentsState).toBe('ok');
    expect(p1.comments.map((c: { id: string }) => c.id)).toEqual(['c1', 'c2']);
    expect(p1.hasMore).toBe(true);
    expect(String(p1.nextCursor)).toMatch(/^ytc1_[A-Za-z0-9_-]+$/);
    expect(validator.getValidator(def.outputSchema)(p1).valid).toBe(true);

    const p2 = await runRead({ cursor: p1.nextCursor });
    expect(p2.commentsState).toBe('ok');
    expect(p2.comments.map((c: { id: string }) => c.id)).toEqual(['c3', 'c4']);
    expect(p2.hasMore).toBe(false);
    expect(validator.getValidator(def.outputSchema)(p2).valid).toBe(true);

    const failed = await runRead({ cursor: p1.nextCursor }, true);
    expect(failed.commentsState).toBe('unavailable');
    expect(failed.comments).toEqual([]);
    expect(failed.hasMore).toBe(false);
  });

  it('spot-checks npm 404, sanitized YouTube subtitle sources, LinkedIn auth gate, GitHub REST releases, and Reddit search', async () => {
    const npmDef = recipe('npm-compare');
    const npmMissing = await runPageCode(
      `const input = ${JSON.stringify({ left: 'react', right: 'missing-pkg' })};\n${npmDef.steps[0].args.code}`,
      {
        location: pageLocation('https://registry.npmjs.org/react'),
        fetch: async (target) => {
          if (target.includes('/missing-pkg/'))
            return response(target, { error: 'Not found' }, false, 404);
          if (target.includes('api.npmjs.org'))
            return response(target, {
              downloads: 120,
              start: '2026-01-01',
              end: '2026-01-07',
              package: 'react',
            });
          return response(target, { name: 'react', version: '19.0.0' });
        },
      },
    );
    expect(npmMissing).toMatchObject({
      success: false,
      status: 'not_found',
      missing: ['missing-pkg'],
    });

    const ytDef = recipe('youtube-video-read');
    const ytOut = await runPageCode(
      `const input = ${JSON.stringify({ videoId: 'dQw4w9WgXcQ', includeSubtitles: true, lang: 'en' })};\n${ytDef.steps[0].args.code}`,
      {
        location: pageLocation('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
        fetch: async (target) =>
          response(target, { events: [{ segs: [{ utf8: 'Hello world' }] }] }),
        globalThis: {
          ytInitialPlayerResponse: {
            playabilityStatus: { status: 'OK' },
            videoDetails: {
              videoId: 'dQw4w9WgXcQ',
              title: 'Track',
              author: 'Ch',
              lengthSeconds: '10',
            },
            captions: {
              playerCaptionsTracklistRenderer: {
                captionTracks: [
                  {
                    languageCode: 'en',
                    baseUrl:
                      'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&signature=SECRET#frag',
                  },
                ],
              },
            },
          },
        },
        setTimeout: (cb) => {
          cb();
          return 1;
        },
        clearTimeout: () => {},
      },
    );
    expect(ytOut.sources.subtitles).toBe('https://www.youtube.com/api/timedtext');
    expect(ytOut.sources.subtitles).not.toContain('SECRET');

    const liDef = recipe('linkedin-profile-read');
    const liUnauth = await runPageCode(
      `const input = ${JSON.stringify({ profileHandle: 'satyanadella' })};\n${liDef.steps[0].args.code}`,
      {
        location: siteLocation('https://www.linkedin.com/in/satyanadella/'),
        fetch: async () => response('', ''),
      },
    );
    expect(liUnauth).toMatchObject({
      success: false,
      status: 'requires_authorization',
      requiresAuthorization: true,
    });

    const ghDef = recipe('github-releases');
    const ghRest = await runPageCode(
      `const input = ${JSON.stringify({ owner: 'microsoft', repo: 'TypeScript', limit: 2 })};\n${ghDef.steps[0].args.code}`,
      {
        location: pageLocation('https://github.com/microsoft/TypeScript/releases'),
        fetch: async (target) =>
          response(target, [
            {
              tag_name: 'v5.9.0',
              name: 'TypeScript 5.9',
              html_url: 'https://github.com/microsoft/TypeScript/releases/tag/v5.9.0',
              published_at: '2026-01-01T00:00:00Z',
              prerelease: false,
              draft: false,
            },
          ]),
      },
    );
    expect(ghRest).toMatchObject({
      success: true,
      status: 'ok',
      sourceType: 'api',
      releases: [{ tagName: 'v5.9.0', prerelease: false, draft: false }],
    });

    const redditDef = recipe('reddit-search');
    const redditOk = await runPageCode(
      `const input = ${JSON.stringify({ query: 'typescript', limit: 2 })};\n${redditDef.steps[0].args.code}`,
      {
        location: siteLocation('https://www.reddit.com/search/?q=typescript'),
        fetch: async (target) =>
          response(target, {
            data: {
              after: 't3_next',
              children: [
                {
                  data: {
                    id: 'abc123',
                    subreddit: 'typescript',
                    title: 'TS release notes',
                    author: 'alice',
                    score: 15,
                    num_comments: 4,
                    permalink: '/r/typescript/comments/abc123/ts_release_notes/',
                  },
                },
              ],
            },
          }),
      },
    );
    expect(redditOk).toMatchObject({
      success: true,
      status: 'ok',
      sourceType: 'api',
      posts: [{ id: 'abc123', subreddit: 'typescript', title: 'TS release notes' }],
    });
    const reddit403 = await runPageCode(
      `const input = ${JSON.stringify({ query: 'typescript', limit: 2 })};\n${redditDef.steps[0].args.code}`,
      {
        location: siteLocation('https://www.reddit.com/search/?q=typescript'),
        fetch: async (target) => response(target, 'forbidden', false, 403),
      },
    );
    expect(reddit403).toMatchObject({ success: false, status: 'blocked', httpStatus: 403 });
  });

  it('publishes a catalog whose SHA-256 values match the recipe bytes', () => {
    const catalogPath = path.resolve(
      __dirname,
      '../../../skills/browserpaw/assets/marketplace/catalog.json',
    );
    const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as JsonObject;
    expect(catalog.version).toBe(1);
    expect(catalog.appVersion).toBe(rootVersion);
    expect(Array.isArray(catalog.plugins)).toBe(true);
    expect(catalog.plugins).toHaveLength(35);

    const expectedCategories: Record<string, string> = {
      'x-search-thread': 'social',
      'x-visible-thread': 'social',
      'x-profile-posts': 'social',
      'x-post-detail': 'social',
      'xiaohongshu-visible-search': 'social',
      'xiaohongshu-dots-search': 'social',
      'xiaohongshu-note-detail': 'social',
      'xiaohongshu-author-summary': 'social',
      'xiaohongshu-media-discovery': 'social',
      'zhihu-public-search': 'social',
      'linkedin-profile-read': 'social',
      'linkedin-company-read': 'social',
      'linkedin-job-search': 'social',
      'linkedin-job-detail': 'social',
      'github-repo-search': 'code',
      'github-repo-readme': 'code',
      'github-releases': 'code',
      'github-issue-thread': 'code',
      'npm-compare': 'code',
      'bilibili-popular-videos': 'video',
      'bilibili-video-detail': 'video',
      'youtube-search-videos': 'video',
      'youtube-video-read': 'video',
      'douban-subject-search': 'community',
      'reddit-search': 'community',
      'reddit-subreddit-posts': 'community',
      'reddit-post-read': 'community',
      'v2ex-node-topics': 'community',
      'v2ex-topic-read': 'community',
      'hackernews-top-stories': 'community',
      'mdn-search': 'research',
      'arxiv-paper-search': 'research',
      'google-maps-place-search': 'research',
      'google-maps-place-detail': 'research',
      'google-maps-place-reviews': 'research',
    };
    const ids = (catalog.plugins as JsonObject[]).map((entry) => String(entry.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual(Object.keys(expectedCategories).sort());

    const expectedKeys = [
      'category',
      'description',
      'descriptionZh',
      'domains',
      'iconKey',
      'id',
      'name',
      'nameZh',
      'recipePath',
      'sha256',
      'version',
    ];
    for (const entry of catalog.plugins as JsonObject[]) {
      expect(Object.keys(entry).sort()).toEqual(expectedKeys);
      expect(entry.category).toBe(expectedCategories[String(entry.id)]);
      expect(entry.iconKey).toBe(`cat-${entry.category}`);
      expect(entry.version).toBe('5.2.1');
      expect(entry.recipePath).toBe(`skills/browserpaw/assets/recipes/${entry.id}.json`);
      expect(String(entry.nameZh || '')).not.toBe('');
      expect(String(entry.descriptionZh || '')).not.toBe('');

      const definition = recipe(String(entry.id));
      expect(entry.name).toBe(definition.name);
      expect(entry.description).toBe(definition.description);
      expect(entry.domains).toEqual(definition.domains);
      const bytes = fs.readFileSync(path.join(recipeRoot, `${entry.id}.json`));
      expect(entry.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    }
    expect(Object.keys(PUBLISHED_READ_ONLY_PROGRAMS).sort()).toEqual(ids);
  });
});
