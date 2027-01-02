import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BrowserSkillStore,
  matchesDeclaredDomain,
  type SkillBrowser,
  type SkillDefinition,
} from './browser-skills';
import { DOM_EXTRACTION_OUTPUT_SCHEMA, createDomExtractionStep } from './skill-read-program';
import { NoteOrigins } from './xiaohongshu/note-origins';

const result = (value: unknown, isError = false) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  isError,
});

describe('verified browser skills', () => {
  let root: string;
  let browser: SkillBrowser;
  let store: BrowserSkillStore;
  let taskNumber: number;
  const definition = (): SkillDefinition => ({
    id: 'example-search',
    name: 'Example search',
    description: 'Find documentation with source links',
    source: { type: 'agent', urls: ['https://example.com/'] },
    domains: ['example.com'],
    keywords: ['documentation', 'search'],
    startUrl: 'https://example.com/search?q={{query}}',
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
          properties: {
            title: { type: 'string', minLength: 1 },
          },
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
  });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-skills-'));
    taskNumber = 0;
    const queries = new Map<string, string>();
    browser = {
      start: jest.fn(async () => ({ taskId: `task-${++taskNumber}` })),
      open: jest.fn(async () => ({ tabId: 100 + taskNumber })),
      call: jest.fn(async (taskId, tool, args) => {
        if (tool === 'chrome_read_dom') return result({ text: queries.get(taskId) });
        const inputs = JSON.parse(
          String(args.code).split('\n')[0].slice('const input = '.length, -1),
        );
        queries.set(taskId, inputs.query);
        return result({
          success: true,
          result: JSON.stringify({
            success: true,
            fields: { title: inputs.query },
            sources: { page: 'https://example.com/' },
          }),
        });
      }),
      finish: jest.fn(async () => {}),
    };
    store = new BrowserSkillStore({ root, browser });
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps a proposed skill undiscoverable until two independent inputs pass in fresh tasks', async () => {
    const proposed = await store.propose(definition());
    expect(proposed.status).toBe('candidate');
    expect(await store.find('https://example.com/', 'search')).toEqual([]);
    const verified = await store.validate('example-search');
    expect(verified.status).toBe('active');
    expect(browser.start).toHaveBeenCalledTimes(2);
    expect(browser.finish).toHaveBeenCalledTimes(2);
    expect((await store.find('https://example.com/', 'documentation'))[0].version).toBe(1);
    expect(await store.find('https://example.com.attacker.test/', 'documentation')).toEqual([]);
  });

  it('accepts bounded Agent evidence links without treating curation as verification', async () => {
    const skill = definition();
    skill.curation = { by: 'agent', summary: 'Read public documentation', suggestionIds: ['a/b'] };
    await expect(store.propose(skill)).rejects.toThrow(/suggestionIds/);
    skill.curation.suggestionIds = ['example-com-0123456789ab'];
    await expect(
      store.propose({ ...skill, source: { ...skill.source, type: 'builtin' } }),
    ).rejects.toThrow(/Only Agent/);
    expect(await store.propose(skill)).toMatchObject({ status: 'candidate' });
    expect(browser.start).not.toHaveBeenCalled();
    expect(await store.find('https://example.com/', 'search')).toEqual([]);
  });

  it('matches declared domains consistently and never accepts pseudo-suffixes', async () => {
    expect(matchesDeclaredDomain('www.example.com', ['example.com'])).toBe(true);
    expect(matchesDeclaredDomain('example.com', ['example.com'])).toBe(true);
    expect(matchesDeclaredDomain('Example.COM.', ['example.com'])).toBe(true);
    expect(matchesDeclaredDomain('evil-example.com', ['example.com'])).toBe(false);
    expect(matchesDeclaredDomain('example.com.attacker.test', ['example.com'])).toBe(false);
    expect(matchesDeclaredDomain('sub.example.com', ['sub.example.com'])).toBe(true);
    expect(matchesDeclaredDomain('example.com', ['sub.example.com'])).toBe(false);
    expect(matchesDeclaredDomain('other.example.com', ['sub.example.com'])).toBe(false);

    await store.propose(definition());
    await store.validate('example-search');
    expect(await store.find('https://www.example.com/', 'documentation')).toHaveLength(1);
    expect(await store.find('https://evil-example.com/', 'documentation')).toEqual([]);
  });

  it('runs a skill whose start URL is a subdomain of its declared apex domain', async () => {
    const subdomain = definition();
    subdomain.startUrl = 'https://www.example.com/search?q={{query}}';
    await store.propose(subdomain);
    const verified = await store.validate('example-search');
    expect(verified.status).toBe('active');
    const run = await store.run('example-search', { query: 'alpha' });
    expect(run.output).toMatchObject({ success: true, fields: { title: 'alpha' } });
  });

  it('keeps valid skills discoverable when neighboring records are damaged', async () => {
    await store.propose(definition());
    await store.validate('example-search');
    fs.writeFileSync(path.join(root, 'bad-json.json'), '{');
    fs.writeFileSync(
      path.join(root, 'bad-version.json'),
      JSON.stringify({ id: 'bad-version', versions: [null] }),
    );
    expect(store.list()).toEqual([expect.objectContaining({ id: 'example-search' })]);
    expect(await store.find('https://example.com/', 'documentation')).toHaveLength(1);
    expect(() => store.get('bad-json')).toThrow('Invalid skill record JSON');
  });

  it('rejects duplicated verification inputs and invalid inputs before opening a page', async () => {
    const bad = definition();
    bad.tests[1].inputs = { query: 'alpha' };
    await expect(store.propose(bad)).rejects.toThrow(/different inputs/i);
    await store.propose(definition());
    await store.validate('example-search');
    jest.mocked(browser.start).mockClear();
    await expect(store.run('example-search', { query: '' })).rejects.toThrow(/input/i);
    expect(browser.start).not.toHaveBeenCalled();
  });

  it('requires every independent source to agree before activating a comparison skill', async () => {
    const def = definition();
    def.verification = [
      ...(Array.isArray(def.verification) ? def.verification : [def.verification]),
      {
        tool: 'chrome_network_request',
        args: { url: 'https://example.com/meta?q={{query}}', method: 'GET' },
        resultPath: '/response/body',
      },
    ];
    for (const test of def.tests) {
      test.observe = [
        ...(Array.isArray(test.observe) ? test.observe : [test.observe]),
        {
          type: 'object',
          required: ['name'],
          properties: { name: { const: test.inputs.query } },
        },
      ];
    }
    const baseCall = jest.mocked(browser.call).getMockImplementation()!;
    let sourcesAgree = false;
    browser.call = jest.fn(async (taskId, tool, args, sessionId) => {
      if (tool === 'chrome_network_request')
        return result({
          response: {
            body: {
              name: sourcesAgree ? new URL(String(args.url)).searchParams.get('q') : 'wrong',
            },
          },
        });
      return baseCall(taskId, tool, args, sessionId);
    });
    await store.propose(def);
    await expect(store.validate(def.id)).rejects.toThrow(/independent observation/);
    expect(await store.find('https://example.com/', 'search')).toEqual([]);
    expect(browser.finish).toHaveBeenCalledTimes(1);
    sourcesAgree = true;
    await store.validate(def.id);
    expect((await store.find('https://example.com/', 'search'))[0].status).toBe('active');
    expect(store.get(def.id).evidence).toHaveLength(2);
    expect(browser.finish).toHaveBeenCalledTimes(3);
  });

  it('rejects a comparison with a missing or non-read independent check before any page opens', async () => {
    const def = definition();
    const verification = Array.isArray(def.verification) ? def.verification[0] : def.verification;
    const verifications = [verification, verification];
    def.verification = verifications;
    await expect(store.propose(def)).rejects.toThrow(/corresponding observation/);
    for (const test of def.tests) {
      const observation = Array.isArray(test.observe) ? test.observe[0] : test.observe;
      test.observe = [observation, observation];
    }
    verifications[1] = {
      tool: 'chrome_network_request',
      args: { url: 'https://example.com/', method: 'POST' },
    };
    await expect(store.propose(def)).rejects.toThrow(/GET/);
    verifications[1] = { tool: 'chrome_network_request' } as any;
    await expect(store.propose(def)).rejects.toThrow(/verification|DOM|GET/i);
    expect(browser.open).not.toHaveBeenCalled();
  });

  it('does not accept a script claiming success when the independent page observation disagrees', async () => {
    await store.propose(definition());
    jest
      .mocked(browser.call)
      .mockResolvedValueOnce(
        result({
          success: true,
          result: JSON.stringify({
            success: true,
            fields: { title: 'alpha' },
            sources: { page: 'https://example.com/' },
          }),
        }),
      )
      .mockResolvedValueOnce(result({ text: 'Sign in required' }));
    await expect(store.validate('example-search')).rejects.toThrow(
      /output|independent observation/i,
    );
    expect(await store.find('https://example.com/', 'search')).toEqual([]);
    expect(browser.finish).toHaveBeenCalledTimes(1);
  });

  it.each(['cancelled', 'unknown'])(
    'preserves %s delivery and content from the independent verification call',
    async (status) => {
      await store.propose(definition());
      const original = jest.mocked(browser.call).getMockImplementation()!;
      const controller = new AbortController();
      const delivery = {
        ...result(
          { success: false, status, retry: false, receipt: { event: 'original-read' } },
          true,
        ),
        content: [
          { type: 'image' as const, mimeType: 'image/png', data: 'dGVzdA==' },
          ...result({ success: false, status, retry: false, receipt: { event: 'original-read' } })
            .content,
        ],
      };
      jest.mocked(browser.call).mockImplementation(async (...args) => {
        if (args[1] !== 'chrome_read_dom') return original(...args);
        expect((args as unknown[])[4]).toBe(controller.signal);
        if (status === 'cancelled') controller.abort();
        return delivery;
      });
      await expect(
        store.validate('example-search', undefined, controller.signal, 'owner'),
      ).rejects.toMatchObject({ status, retry: false, result: delivery });
      expect(browser.start).toHaveBeenCalledTimes(1);
      expect(browser.finish).toHaveBeenLastCalledWith('task-1', 'owner');
      expect(await store.find('https://example.com/', 'search')).toEqual([]);
    },
  );

  it('serializes JS parameters as data and encodes URL parameters', async () => {
    await store.propose(definition());
    await store.validate('example-search');
    const query = '";throw Error("injected"); // &admin=true';
    const output = await store.run('example-search', { query });
    expect(output.output).toEqual({
      success: true,
      fields: { title: query },
      sources: { page: 'https://example.com/' },
    });
    expect(browser.open).toHaveBeenLastCalledWith(
      expect.any(String),
      `https://example.com/search?q=${encodeURIComponent(query)}`,
      undefined,
      undefined,
    );
  });

  it('keeps successful page text mentioning an unknown outcome as ordinary content', async () => {
    await store.propose(definition());
    await store.validate('example-search');
    const query = 'outcome unknown: stale connection troubleshooting';
    const output = await store.run('example-search', { query });
    expect(output.output).toMatchObject({ success: true, fields: { title: query } });
    expect(await store.find('https://example.com/', 'search')).toHaveLength(1);
  });

  it('retains the working version when a replacement fails validation', async () => {
    await store.propose(definition());
    await store.validate('example-search');
    const next = definition();
    next.description = 'replacement';
    await store.propose(next);
    jest.mocked(browser.call).mockResolvedValueOnce(
      result({
        success: true,
        result: JSON.stringify({
          success: true,
          fields: { title: '' },
          sources: { page: 'https://example.com/' },
        }),
      }),
    );
    await expect(store.validate('example-search')).rejects.toThrow(/output/i);
    expect((await store.find('https://example.com/', 'search'))[0].version).toBe(1);
  });

  it('persists activation, suspends a structural failure and can roll back without replaying', async () => {
    await store.propose(definition());
    await store.validate('example-search');
    const next = definition();
    next.description = 'replacement';
    await store.propose(next);
    await store.validate('example-search');
    store = new BrowserSkillStore({ root, browser });
    expect((await store.find('https://example.com/', 'search'))[0].version).toBe(2);
    jest.mocked(browser.call).mockResolvedValueOnce(
      result({
        success: true,
        result: JSON.stringify({
          success: true,
          fields: { title: 9 },
          sources: { page: 'https://example.com/' },
        }),
      }),
    );
    const before = jest.mocked(browser.call).mock.calls.length;
    await expect(store.run('example-search', { query: 'gamma' })).rejects.toThrow(/output/i);
    expect(jest.mocked(browser.call).mock.calls.length - before).toBe(1);
    expect(await store.find('https://example.com/', 'search')).toEqual([]);
    await store.rollback('example-search', 1);
    expect((await store.find('https://example.com/', 'search'))[0].version).toBe(1);
  });

  it('cleans the fresh task on timeout and leaves a verified skill available for transient failures', async () => {
    await store.propose(definition());
    await store.validate('example-search');
    jest.mocked(browser.call).mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(store.run('example-search', { query: 'gamma' })).rejects.toThrow('ECONNRESET');
    expect(browser.finish).toHaveBeenCalledTimes(3);
    expect(await store.find('https://example.com/', 'search')).toHaveLength(1);
  });

  it('stops at an unknown result without running a second step', async () => {
    const def = definition();
    def.steps.push(def.steps[0]);
    await store.propose(def);
    await store.validate('example-search');
    jest
      .mocked(browser.call)
      .mockResolvedValueOnce(result({ status: 'unknown', retry: false }, true));
    const before = jest.mocked(browser.call).mock.calls.length;
    await expect(store.run('example-search', { query: 'gamma' })).rejects.toThrow(/unknown/i);
    expect(jest.mocked(browser.call).mock.calls.length - before).toBe(1);
  });

  it.each([{ truncated: true }, { resultMeta: { structuralTruncated: true } }])(
    'rejects incomplete output even when the surviving fields pass validation: %j',
    async (flags) => {
      await store.propose(definition());
      await store.validate('example-search');
      jest.mocked(browser.call).mockResolvedValueOnce(
        result({
          success: true,
          ...flags,
          result: {
            success: true,
            fields: { title: 'gamma' },
            sources: { page: 'https://example.com/' },
          },
        }),
      );
      await expect(store.run('example-search', { query: 'gamma' })).rejects.toThrow(/truncated/);
    },
  );

  it('does not enable a workflow whose nested result reports a failed business state', async () => {
    await store.propose(definition());
    jest.mocked(browser.call).mockResolvedValueOnce(
      result({
        success: true,
        result: {
          success: false,
          status: 'requires_auth',
          message: 'login required',
        },
      }),
    );
    await expect(store.validate('example-search')).rejects.toMatchObject({
      status: 'blocked',
      retry: false,
      output: { success: false, status: 'requires_auth', message: 'login required' },
    });
    expect(await store.find('https://example.com/', 'search')).toEqual([]);
  });

  it('allows parallel verified reads and stops later steps when an in-flight run is cancelled', async () => {
    const def = definition();
    def.steps.push(def.steps[0]);
    await store.propose(def);
    await store.validate(def.id);
    const outputs = await Promise.all([
      store.run(def.id, { query: 'one' }),
      store.run(def.id, { query: 'two' }),
    ]);
    expect(
      outputs.map((item) => (item.output as { fields: { title: string } }).fields.title),
    ).toEqual(['one', 'two']);
    const controller = new AbortController();
    const before = jest.mocked(browser.call).mock.calls.length;
    jest.mocked(browser.call).mockImplementationOnce(async () => {
      controller.abort();
      return result({
        success: true,
        result: JSON.stringify({
          success: true,
          fields: { title: 'three' },
          sources: { page: 'https://example.com/' },
        }),
      });
    });
    await expect(
      store.run(def.id, { query: 'three' }, undefined, controller.signal),
    ).rejects.toThrow(/cancelled/i);
    expect(jest.mocked(browser.call).mock.calls.length - before).toBe(1);
    expect(await store.find('https://example.com/', 'search')).toHaveLength(1);
  });

  it('forwards cancellation to the in-flight skill step and sends no later step', async () => {
    const def = definition();
    def.steps.push(def.steps[0]);
    await store.propose(def);
    await store.validate(def.id);
    const controller = new AbortController();
    const before = jest.mocked(browser.call).mock.calls.length;
    jest.mocked(browser.call).mockImplementationOnce(async (...args) => {
      expect((args as unknown[])[4]).toBe(controller.signal);
      controller.abort();
      return result({ success: false, status: 'cancelled', retry: false }, true);
    });
    await expect(
      store.run(def.id, { query: 'cancel-step' }, undefined, controller.signal, 'owner'),
    ).rejects.toThrow(/Skill stopped/);
    expect(jest.mocked(browser.call).mock.calls.length - before).toBe(1);
    expect(browser.finish).toHaveBeenLastCalledWith('task-3', 'owner');
    expect(await store.find('https://example.com/', 'search')).toHaveLength(1);
  });

  it('imports distributed data as candidates and preserves activation when a new bundle arrives', async () => {
    const bundled = path.join(root, 'bundled');
    fs.mkdirSync(bundled);
    const def = definition();
    def.source.type = 'builtin';
    fs.writeFileSync(path.join(bundled, 'example-search.json'), JSON.stringify(def));
    await store.loadBundledSkills(bundled);
    await store.loadBundledSkills(bundled);
    expect(store.get(def.id).version).toBe(1);
    expect(store.get(def.id).status).toBe('candidate');
    await store.validate(def.id);
    def.description = 'New bundled candidate';
    fs.writeFileSync(path.join(bundled, 'example-search.json'), JSON.stringify(def));
    await store.loadBundledSkills(bundled);
    expect(store.get(def.id).version).toBe(1);
    expect(store.get(def.id, 2).status).toBe('candidate');
  });

  it('rejects stored credentials, ephemeral refs, traversal and non-read-only automatic recipes', async () => {
    const bad = definition();
    bad.id = '../token';
    await expect(store.propose(bad)).rejects.toThrow(/id/i);
    const credentials = definition();
    credentials.source.urls = ['https://example.com/?token=private'];
    await expect(store.propose(credentials)).rejects.toThrow(/credential/i);
    const ref = definition();
    ref.steps = [{ tool: 'chrome_interact_index', args: { index: 32 } }];
    await expect(store.propose(ref)).rejects.toThrow(/ref|supported/i);
    const write = definition();
    write.steps = [
      { tool: 'chrome_network_request', args: { url: 'https://example.com/', method: 'POST' } },
    ];
    await expect(store.propose(write)).rejects.toThrow(/GET|read/i);
  });

  it('rejects self-authored broad checks and obvious write-oriented embedded code', async () => {
    const broad = definition();
    broad.tests[0].observe = { type: 'string', minLength: 1 };
    await expect(store.propose(broad)).rejects.toThrow(/concrete assertion/i);
    const emptyRequired = definition();
    emptyRequired.tests[0].expect = { type: 'object', required: [] };
    await expect(store.propose(emptyRequired)).rejects.toThrow(/concrete assertion/i);
    const writeCode = definition();
    writeCode.steps[0].args = { code: "document.querySelector('button').click(); return {}" };
    await expect(store.propose(writeCode)).rejects.toThrow(/unsupported|reviewed/i);
    const bracketWrite = definition();
    bracketWrite.steps[0].args = {
      code: "document.querySelector('button')['click'](); return {}",
    };
    await expect(store.propose(bracketWrite)).rejects.toThrow(/unsupported|reviewed/i);
    const dynamicMethod = definition();
    dynamicMethod.steps[0].args = {
      code: "fetch('https://example.com/', {['method']:'POST'}); return {}",
    };
    await expect(store.propose(dynamicMethod)).rejects.toThrow(/unsupported|reviewed/i);
    const leakedToken = definition();
    leakedToken.tests[0].inputs.query = 'ghp_abcdefghijklmnopqrstuvwxyz';
    await expect(store.propose(leakedToken)).rejects.toThrow(/credential/i);
    const missingToolArgs = definition();
    missingToolArgs.steps[0].args = {};
    await expect(store.propose(missingToolArgs)).rejects.toThrow(
      /exactly one|invalid args|bounded/i,
    );
  });

  it('rejects symlinked records without touching the external file', async () => {
    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(outside, 'untouched');
    const link = path.join(root, 'example-search.json');
    try {
      fs.symlinkSync(outside, link, 'file');
    } catch {
      return;
    }
    await expect(store.propose(definition())).rejects.toThrow(/symbolic|link/i);
    expect(fs.readFileSync(outside, 'utf8')).toBe('untouched');
  });

  it('enforces optional version and definitionHash pins on skill run with hash in summary', async () => {
    await store.propose(definition());
    const validated = await store.validate('example-search');
    const activeHash = validated.hash;
    expect(activeHash).toBeDefined();
    expect((validated as any).definitionHash).toBeUndefined();

    // Mismatched version throws before running
    await expect(
      store.run('example-search', { query: 'alpha' }, undefined, undefined, undefined, {
        version: 999,
      }),
    ).rejects.toThrow(/version.*not match/i);

    // Mismatched definitionHash throws before running
    await expect(
      store.run('example-search', { query: 'alpha' }, undefined, undefined, undefined, {
        definitionHash: '0000000000000000000000000000000000000000000000000000000000000000',
      }),
    ).rejects.toThrow(/definition hash.*not match/i);

    // Matching version and definitionHash passes and includes version/hash
    const runResult = await store.run(
      'example-search',
      { query: 'alpha' },
      undefined,
      undefined,
      undefined,
      {
        version: 1,
        definitionHash: activeHash,
      },
    );
    expect(runResult.version).toBe(1);
    expect(runResult.hash).toBe(activeHash);
    expect((runResult as any).definitionHash).toBeUndefined();
  });

  it('expires note discovery hints, isolates identities and does not retain signed URL values', () => {
    const memory = new NoteOrigins();
    const noteId = 'A'.repeat(24);
    const authorId = 'b'.repeat(24);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(12000);
    try {
      memory.remember('first', {
        query: 'coffee',
        notes: [{ noteId, authorId, url: 'https://example.com/?token=PRIVATE' }],
      });
      expect(memory.lookup('first', noteId.toLowerCase())).toEqual({
        authorId,
        fromQuery: 'coffee',
      });
      expect(memory.lookup('other', noteId)).toBeUndefined();
      memory.remember('second', { query: 'xsec_token=PRIVATE', notes: [{ noteId, authorId }] });
      expect(memory.lookup('second', noteId)).toEqual({ authorId });
      clock.mockReturnValue(612000);
      expect(memory.lookup('first', noteId)).toBeUndefined();
      memory.remember('limited', {
        query: 'tea',
        notes: Array.from({ length: 501 }, (_, index) => ({
          noteId: index.toString(16).padStart(24, '0'),
        })),
      });
      expect(memory.lookup('limited', '0'.repeat(24))).toBeUndefined();
      expect(memory.lookup('limited', '1'.padStart(24, '0'))).toEqual({ fromQuery: 'tea' });
    } finally {
      clock.mockRestore();
    }
  });

  it('validates search limits before opening a browser and settles only incomplete DOM, without running the reader twice', async () => {
    const name = 'xiaohongshu-visible-search';
    const calls: Record<string, unknown>[] = [];
    let observations = 0;
    let incomplete = false;
    browser.call = jest.fn(async (_taskId, tool, args) => {
      if (tool === 'chrome_read_dom') {
        observations++;
        return result({
          treeString: '手冲咖啡 杭州徒步',
          coverage: { status: observations === 1 || incomplete ? 'incomplete' : 'complete' },
        });
      }
      const input = JSON.parse(String(args.code).split('\n')[0].slice('const input = '.length, -1));
      calls.push(input);
      const noteId = 'a'.repeat(24);
      return result({
        result: {
          success: true,
          coverage: 'authenticated_page',
          query: input.query,
          match: input.match,
          filteredCount: 0,
          notes: [
            { title: input.query, noteId, url: 'https://www.xiaohongshu.com/explore/' + noteId },
          ],
          requestedCount: input.limit,
          returnedCount: 1,
          hasMore: false,
          stopReason: 'end_of_results',
          sources: {
            page:
              'https://www.xiaohongshu.com/search_result?keyword=' +
              encodeURIComponent(input.query),
          },
        },
      });
    });
    const directory = path.resolve(__dirname, '../../../skills/browserpaw/assets/recipes');
    await store.loadBundledSkill(directory, name);
    await store.validate(name);
    expect(observations).toBe(3);
    expect(calls).toHaveLength(2);
    for (const limit of [101, 0, 0.5])
      await expect(store.run(name, { query: 'coffee', limit })).rejects.toThrow(/input/i);
    await expect(store.run(name, { query: '  ' })).rejects.toThrow(/input/i);
    expect(browser.start).toHaveBeenCalledTimes(2);
    await store.run(name, { query: 'coffee' });
    expect(calls.at(-1)).toMatchObject({ limit: 30, match: 'related' });
    await store.run(name, { query: 'coffee', limit: 50, match: 'site' });
    expect(calls.at(-1)).toMatchObject({ limit: 50, match: 'site' });
    const fresh = new BrowserSkillStore({ root: path.join(root, 'fresh'), browser });
    await fresh.loadBundledSkill(directory, name);
    incomplete = true;
    await expect(fresh.validate(name)).rejects.toThrow(/incomplete frame coverage/);
    expect(calls).toHaveLength(5);
    expect(observations).toBe(6);
  });

  it('applies Ajv schema defaults in executeVersion before expanding startUrl and does not self-disable', async () => {
    const bundledDir = path.join(root, 'bundled');
    fs.mkdirSync(bundledDir, { recursive: true });
    const recipePath = path.resolve(
      __dirname,
      '../../../skills/browserpaw/assets/recipes/reddit-subreddit-posts.json',
    );
    fs.copyFileSync(recipePath, path.join(bundledDir, 'reddit-subreddit-posts.json'));

    const openedUrls: string[] = [];
    const jsInputs: Array<Record<string, unknown>> = [];
    let lastSubreddit = '';

    browser.open = jest.fn(async (_taskId, url) => {
      openedUrls.push(url);
      return { tabId: 201 };
    });
    browser.call = jest.fn(async (_taskId, tool, args) => {
      if (tool === 'chrome_read_dom') {
        return result({ treeString: `r/${lastSubreddit} Reddit` });
      }
      const inputLine = String(args.code).split('\n')[0];
      const parsed = JSON.parse(inputLine.slice('const input = '.length, -1)) as Record<
        string,
        unknown
      >;
      jsInputs.push(parsed);
      const subreddit = String(parsed.subreddit);
      const sort = String(parsed.sort);
      lastSubreddit = subreddit;
      return result({
        result: {
          success: true,
          status: 'ok',
          subreddit,
          sort,
          requestedCount: parsed.limit,
          returnedCount: 1,
          hasMore: false,
          stopReason: 'end_of_results',
          posts: [
            {
              id: 'post-1',
              title: `Post in ${subreddit}`,
              author: 'alice',
              score: 12,
              commentsCount: 3,
              url: `https://www.reddit.com/r/${subreddit}/comments/post-1/title/`,
              externalUrl: '',
              createdUtc: 1700000000,
            },
          ],
          sources: {
            api: null,
            page: openedUrls.at(-1),
          },
          sourceType: 'dom',
          timeWindow: null,
          after: null,
          before: null,
        },
      });
    });

    await store.loadBundledSkills(bundledDir);
    await store.validate('reddit-subreddit-posts');

    const runResult = await store.run('reddit-subreddit-posts', { subreddit: 'typescript' });
    expect(openedUrls.at(-1)).toBe('https://old.reddit.com/r/typescript/hot/?limit=100');
    expect(jsInputs.at(-1)).toEqual({ subreddit: 'typescript', sort: 'hot', limit: 30 });
    expect(runResult.output).toMatchObject({
      success: true,
      status: 'ok',
      subreddit: 'typescript',
      sort: 'hot',
    });
    expect(store.get('reddit-subreddit-posts').status).toBe('active');
  });

  it('deduplicates concurrent validate calls for the same skill version and rejects conflicting validation or execution', async () => {
    await store.propose(definition());

    const baseCall = jest.mocked(browser.call).getMockImplementation()!;
    let releaseFirstCall!: () => void;
    let notifyEntered!: () => void;
    const firstCallEntered = new Promise<void>((resolve) => {
      notifyEntered = resolve;
    });
    const firstCallGate = new Promise<void>((resolve) => {
      releaseFirstCall = resolve;
    });
    let gateUsed = false;

    browser.call = jest.fn(async (taskId, tool, args, sessionId, signal) => {
      if (!gateUsed && tool === 'chrome_javascript') {
        gateUsed = true;
        notifyEntered();
        await firstCallGate;
      }
      return baseCall(taskId, tool, args, sessionId, signal);
    });

    const validationA = store.validate('example-search');
    await firstCallEntered;
    const validationB = store.validate('example-search', 1);

    await expect(store.validate('example-search', 2)).rejects.toThrow(/already running/i);

    releaseFirstCall();
    const [summaryA, summaryB] = await Promise.all([validationA, validationB]);
    expect(summaryA).toEqual(summaryB);
    expect(summaryA.status).toBe('active');
    expect(browser.start).toHaveBeenCalledTimes(2);

    // While an active skill execution is in-flight, validate rejects cleanly
    const next = definition();
    next.description = 'second candidate';
    await store.propose(next);

    let releaseRun!: () => void;
    let notifyRunEntered!: () => void;
    const runEntered = new Promise<void>((resolve) => {
      notifyRunEntered = resolve;
    });
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });

    browser.call = jest.fn(async (taskId, tool, args, sessionId, signal) => {
      if (tool === 'chrome_javascript') {
        notifyRunEntered();
        await runGate;
      }
      return baseCall(taskId, tool, args, sessionId, signal);
    });

    const inFlightRun = store.run('example-search', { query: 'alpha' });
    await runEntered;
    await expect(store.validate('example-search', 2)).rejects.toThrow(/already running/i);

    releaseRun();
    await expect(inFlightRun).resolves.toMatchObject({ id: 'example-search', version: 1 });
  });

  it('deduplicates verification inputs after schema defaults are applied', async () => {
    const bad = definition();
    bad.inputSchema = {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1 },
        limit: { type: 'integer', default: 5 },
      },
      required: ['query'],
      additionalProperties: false,
    };
    bad.tests = [
      { ...bad.tests[0], inputs: { query: 'alpha' } },
      { ...bad.tests[1], inputs: { query: 'alpha', limit: 5 } },
    ];

    await expect(store.propose(bad)).rejects.toThrow(/different inputs/i);
  });

  it('validates a fixed-page skill with one test and no inputs', async () => {
    const fixed = definition();
    fixed.inputSchema = { type: 'object', properties: {}, additionalProperties: false };
    fixed.startUrl = 'https://example.com/fixed';
    fixed.outputSchema = DOM_EXTRACTION_OUTPUT_SCHEMA;
    fixed.verification = {
      tool: 'chrome_read_dom',
      args: { format: 'compact' },
      resultPath: '/text',
    };
    fixed.steps = [
      createDomExtractionStep({ fields: [{ name: 'title', selector: 'h1', value: 'text' }] }),
    ];
    fixed.tests = [
      {
        inputs: {},
        expect: {
          type: 'object',
          properties: {
            fields: { properties: { title: { const: 'fixed' } } },
            sources: { required: ['page'] },
          },
          required: ['fields', 'sources'],
        },
        observe: { type: 'string', pattern: 'fixed' },
      },
    ];
    const fixedBrowser: SkillBrowser = {
      ...browser,
      call: jest.fn(async (_taskId, tool) =>
        tool === 'chrome_javascript'
          ? result({
              success: true,
              result: JSON.stringify({
                success: true,
                fields: { title: 'fixed' },
                sources: { page: 'https://example.com/fixed' },
              }),
            })
          : result({ text: 'fixed' }),
      ),
    };
    const fixedStore = new BrowserSkillStore({ root, browser: fixedBrowser });

    await fixedStore.propose(fixed);
    await expect(fixedStore.validate('example-search')).resolves.toMatchObject({
      status: 'active',
    });
    expect(jest.mocked(fixedBrowser.start)).toHaveBeenCalledTimes(1);
  });

  it('allows newer bundled candidates after a runtime contract failure but not after user disable', async () => {
    const bundle = path.join(root, 'bundle');
    fs.mkdirSync(bundle);
    const bundled = (description: string): SkillDefinition => ({
      id: 'runtime-degraded',
      name: 'Runtime degraded reader',
      description,
      source: { type: 'builtin', urls: ['https://example.com/'] },
      domains: ['example.com'],
      keywords: ['example'],
      startUrl: 'https://example.com/search?q={{query}}',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', minLength: 1 } },
        required: ['query'],
        additionalProperties: false,
      },
      outputSchema: DOM_EXTRACTION_OUTPUT_SCHEMA,
      steps: [
        createDomExtractionStep({ fields: [{ name: 'title', selector: 'h1', value: 'text' }] }),
      ],
      verification: { tool: 'chrome_read_dom', args: { format: 'compact' }, resultPath: '/text' },
      tests: [
        {
          inputs: { query: 'alpha' },
          expect: {
            type: 'object',
            properties: {
              fields: { properties: { title: { const: 'alpha' } } },
              sources: { required: ['page'] },
            },
          },
          observe: { type: 'string', pattern: 'alpha' },
        },
        {
          inputs: { query: 'beta' },
          expect: {
            type: 'object',
            properties: {
              fields: { properties: { title: { const: 'beta' } } },
              sources: { required: ['page'] },
            },
          },
          observe: { type: 'string', pattern: 'beta' },
        },
      ],
    });
    const writeBundle = (description: string) =>
      fs.writeFileSync(
        path.join(bundle, 'runtime-degraded.json'),
        JSON.stringify(bundled(description)),
      );

    writeBundle('v1');
    await store.loadBundledSkills(bundle);
    await store.validate('runtime-degraded');
    jest.mocked(browser.call).mockResolvedValueOnce(
      result({
        success: true,
        result: JSON.stringify({
          success: true,
          fields: { title: 9 },
          sources: { page: 'https://example.com/' },
        }),
      }),
    );
    await expect(store.run('runtime-degraded', { query: 'gamma' })).rejects.toThrow(/output/i);
    expect(store.get('runtime-degraded').degraded).toBe(true);

    writeBundle('v2 with a newer bundled revision');
    await store.loadBundledSkills(bundle);
    expect(store.get('runtime-degraded').pendingBundledCandidate).toEqual({
      version: 2,
      hash: expect.any(String),
    });

    await store.disable('runtime-degraded');
    writeBundle('v3 after the user explicitly disabled the skill');
    await store.loadBundledSkills(bundle);
    expect(store.get('runtime-degraded').pendingBundledCandidate).toBeUndefined();
  });

  it('rejects a skill record that would exceed the readable 4 MiB budget before writing', () => {
    const writer = store as unknown as { write(record: unknown): void };
    const oversized = {
      id: 'oversized-record',
      versions: [
        {
          version: 1,
          definition: { id: 'oversized-record', name: 'x'.repeat(4 * 1024 * 1024 + 1024) },
          hash: 'hash',
          status: 'candidate',
          evidence: [],
        },
      ],
    };
    expect(() => writer.write(oversized)).toThrow(/4 MiB/i);
    expect(fs.existsSync(path.join(root, 'oversized-record.json'))).toBe(false);
  });
});
