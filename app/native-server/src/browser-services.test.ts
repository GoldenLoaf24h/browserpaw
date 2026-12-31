import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CURRENT_VERSION, TOOL_NAMES, type CallToolResult } from 'chrome-mcp-shared';
import { createBrowserServices } from './browser-services';
import { setCapabilityChoice, writeNativePreferences } from './preferences';
import { createDomExtractionStep, DOM_EXTRACTION_OUTPUT_SCHEMA } from './skill-read-program';

describe('Native task and skill entry points', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-services-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const payload = (value: unknown) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  });
  const data = (value: { content: Array<{ type: string; text?: string }> }) =>
    JSON.parse(value.content[0].text!);

  it('accepts task domain flags through the Native service schema', async () => {
    const call = jest.fn();
    const service = createBrowserServices(call, root);
    const result = await service.execute('chrome_task', {
      action: 'start',
      name: 'scoped-task',
      allowDomains: ['example.test'],
      denyDomains: ['admin.example.test'],
    });
    expect(data(result).task.policy).toEqual({
      allowDomains: ['example.test'],
      denyDomains: ['admin.example.test'],
    });
    expect(call).not.toHaveBeenCalled();
  });

  it.each(['run', 'validate'])(
    'stops Xiaohongshu %s before dispatch when the profile is unset or missing',
    async (action) => {
      const call = jest.fn();
      const service = createBrowserServices(call, root);
      const request = { action, id: 'xiaohongshu-visible-search', inputs: { query: 'guide' } };
      const unset = await service.execute('chrome_skill', request);
      expect(unset.structuredContent).toMatchObject({
        code: 'profile_not_configured',
        status: 'blocked',
        retry: false,
        requestDispatched: false,
      });
      expect(unset.isError).toBe(true);
      fs.writeFileSync(
        path.join(root, 'plugin-profiles.json'),
        JSON.stringify({
          xiaohongshu: { profileDirectory: 'MissingReaderProfile', profileName: 'SensitiveName' },
        }),
      );
      const missing = await service.execute('chrome_skill', request);
      expect(missing.structuredContent).toMatchObject({
        code: 'profile_unavailable',
        status: 'blocked',
        retry: false,
        requestDispatched: false,
      });
      expect(JSON.stringify(missing)).not.toMatch(/MissingReaderProfile|SensitiveName/);
      expect(call).not.toHaveBeenCalled();
    },
  );

  it.each(['run', 'validate'])(
    'rejects existing tab selection for a skill %s before opening a page',
    async (action) => {
      const call = jest.fn();
      const service = createBrowserServices(call, root);
      const result = await service.execute('chrome_skill', {
        action,
        id: 'example-read',
        tabId: 9,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        code: 'unsupported_skill_context',
        requestDispatched: false,
      });
      expect(call).not.toHaveBeenCalled();
    },
  );

  it.each(['open-with-id', 'open-without-id', 'step'])(
    'keeps unknown delivery and non-text content through skill validation (%s)',
    async (phase) => {
      const receipt = { event: 'original-delivery-evidence' };
      const image = { type: 'image' as const, mimeType: 'image/png', data: 'dGVzdA==' };
      const uncertain: CallToolResult = {
        ...payload({
          success: false,
          status: 'unknown',
          outcome: 'unknown',
          retry: false,
          receipt,
          ...(phase === 'open-with-id' ? { created: true, tabId: 9 } : {}),
        }),
        isError: true,
      };
      uncertain.content.unshift(image);
      uncertain.content.unshift({ type: 'text', text: 'Original transport diagnostic' });
      const tabs: Array<Record<string, unknown>> = [];
      const call = jest.fn(async (name: string, args: Record<string, unknown>) => {
        if (name === 'get_windows_and_tabs')
          return payload({ browserInstanceId: 'browser-1', windows: [{ windowId: 1, tabs }] });
        if (name === 'chrome_navigate') {
          if (phase !== 'step') return uncertain;
          tabs.push({ tabId: 9, url: args.url, documentId: 'doc-1', isAgentManaged: true });
          return payload({ success: true, created: true, tabId: 9 });
        }
        if (name === 'chrome_javascript') return uncertain;
        if (name === 'chrome_close_tabs') {
          tabs.length = 0;
          return payload({ success: true, closedTabIds: [9] });
        }
        throw new Error(`Unexpected browser call: ${name}`);
      });
      const service = createBrowserServices(call, root);
      await service.skills.propose({
        id: 'delivery-read',
        name: 'Delivery read',
        description: 'Read a source-linked heading',
        source: { type: 'agent', urls: ['https://example.com/'] },
        domains: ['example.com'],
        keywords: ['read'],
        startUrl: 'https://example.com/?q={{query}}',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
        outputSchema: DOM_EXTRACTION_OUTPUT_SCHEMA,
        steps: [
          createDomExtractionStep({ fields: [{ name: 'title', selector: 'h1', value: 'text' }] }),
        ],
        verification: { tool: 'chrome_read_dom', args: { format: 'compact' } },
        tests: ['alpha', 'beta'].map((query) => ({
          inputs: { query },
          expect: { type: 'object', required: ['success'] },
          observe: { type: 'object', properties: { text: { const: query } }, required: ['text'] },
        })),
      });
      const result = await service.execute('chrome_skill', {
        action: 'validate',
        id: 'delivery-read',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ status: 'unknown', retry: false, receipt });
      expect(result.content).toContainEqual(image);
      expect(result.content).toContainEqual({
        type: 'text',
        text: 'Original transport diagnostic',
      });
      expect(call.mock.calls.filter(([name]) => name === 'chrome_navigate')).toHaveLength(1);
      if (phase !== 'step')
        expect(call.mock.calls.filter(([name]) => name === 'chrome_javascript')).toHaveLength(0);
    },
  );

  it('discovers bundled skills in source mode without an extension connection', async () => {
    const call = jest.fn(async () => {
      throw new Error('disconnected');
    });
    const service = createBrowserServices(call, root);
    const bundled = data(
      await service.execute('chrome_skill', { action: 'get', id: 'mdn-search' }),
    );
    expect(bundled.definition.id).toBe('mdn-search');
    expect(bundled.status).toBe('candidate');
    expect(call).not.toHaveBeenCalled();
  });

  it('uses the configured home for discovery and official choices when the Host omits a directory', async () => {
    const previousHome = process.env.BROWSERPAW_HOME;
    process.env.BROWSERPAW_HOME = root;
    try {
      const call = jest.fn();
      const service = createBrowserServices(call);
      const id = 'github-repo-readme';
      const request = (action: string) =>
        service.execute('chrome_skill', { action, id, url: 'https://github.com/example/demo' });
      expect(data(await request('find'))).toContainEqual(expect.objectContaining({ id }));
      expect(data(await request('get')).definition.id).toBe(id);
      expect(fs.existsSync(path.join(root, 'skills', `${id}.json`))).toBe(true);

      setCapabilityChoice(root, 'official', id, 'disabled');
      expect((await request('run')).structuredContent).toMatchObject({
        code: 'official_skill_disabled',
      });
      setCapabilityChoice(root, 'official', id, 'uninstalled');
      expect((await request('get')).structuredContent).toMatchObject({
        code: 'official_skill_uninstalled',
      });
      expect(data(await request('find'))).toEqual([]);

      writeNativePreferences(root, { autoDiscoverOfficialPlugins: false });
      const undiscovered = await service.execute('chrome_skill', {
        action: 'get',
        id: 'mdn-search',
      });
      expect(undiscovered.structuredContent).toMatchObject({ code: 'disabled_by_preference' });
      expect(call).not.toHaveBeenCalled();
    } finally {
      if (previousHome === undefined) delete process.env.BROWSERPAW_HOME;
      else process.env.BROWSERPAW_HOME = previousHome;
    }
  });

  it('retries only the requested bundled skill after a rejected initialization', async () => {
    const service = createBrowserServices(jest.fn(), root);
    const load = jest
      .spyOn(service.skills, 'loadBundledSkill')
      .mockRejectedValueOnce(new Error('temporary read failure'));
    const get = () => service.execute('chrome_skill', { action: 'get', id: 'mdn-search' });
    await expect(get()).rejects.toThrow('temporary read failure');
    expect(data(await get()).definition.id).toBe('mdn-search');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('finds official readers without loading or installing definitions or contacting Chrome', async () => {
    const call = jest.fn();
    const service = createBrowserServices(call, root);
    const bulk = jest.spyOn(service.skills, 'loadBundledSkills');
    const single = jest.spyOn(service.skills, 'loadBundledSkill');
    const install = jest.spyOn(service.skills, 'propose');
    const find = async (url: string, inputs = {}) =>
      data(await service.execute('chrome_skill', { action: 'find', url, inputs }));
    const id = 'github-repo-readme';
    expect(await find('https://github.com/example/demo?ignored=private')).toMatchObject([
      { id, missingRequiredInputs: [] },
    ]);
    expect(await find('https://github.com/settings/profile')).toEqual([]);
    expect(await find('https://github.com.invalid/example/demo')).toEqual([]);
    const npm = 'https://www.npmjs.com/package/@types/node';
    expect(await find(npm)).toMatchObject([
      { id: 'npm-compare', missingRequiredInputs: ['right'] },
    ]);
    expect(await find(npm, { right: 'vue' })).toMatchObject([{ missingRequiredInputs: [] }]);
    expect(data(await service.execute('chrome_skill', { action: 'list' }))).toContainEqual(
      expect.objectContaining({
        id,
        name: expect.any(String),
        domains: expect.arrayContaining(['github.com']),
      }),
    );
    for (const action of ['get', 'run', 'validate', 'disable']) {
      expect((await service.execute('chrome_skill', { action })).isError).toBe(true);
    }
    expect(single).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.join(root, 'skills'))).toEqual([]);
    expect(data(await service.execute('chrome_skill', { action: 'get', id })).definition.id).toBe(
      id,
    );
    expect(single).toHaveBeenCalledTimes(1);
    expect(single).toHaveBeenCalledWith(expect.any(String), id);
    expect(bulk).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.join(root, 'skills'))).toEqual([`${id}.json`]);
    expect(call).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'uninstalled'] as const)(
    'blocks %s official skills on warm and cold paths, including explicit versions',
    async (state) => {
      const call = jest.fn();
      const service = createBrowserServices(call, root);
      const id = 'github-repo-readme';
      expect((await service.execute('chrome_skill', { action: 'get', id })).isError).toBe(false);
      setCapabilityChoice(root, 'official', id, state);
      for (const instance of [service, createBrowserServices(call, root)]) {
        const single = jest.spyOn(instance.skills, 'loadBundledSkill');
        const bulk = jest.spyOn(instance.skills, 'loadBundledSkills');
        for (const action of ['find', 'list']) {
          const result = await instance.execute('chrome_skill', {
            action,
            url: 'https://github.com/example/demo',
          });
          expect(data(result)).not.toContainEqual(expect.objectContaining({ id }));
        }
        for (const action of ['get', 'run', 'validate']) {
          for (const request of [{ id }, { id, version: 1 }]) {
            const result = await instance.execute('chrome_skill', { action, ...request });
            expect(result.structuredContent).toMatchObject({
              status: 'blocked',
              requestDispatched: false,
            });
          }
        }
        expect(single).not.toHaveBeenCalled();
        expect(bulk).not.toHaveBeenCalled();
        fs.rmSync(path.join(root, 'skills', `${id}.json`), { force: true });
      }
      expect(call).not.toHaveBeenCalled();
    },
  );

  it('rechecks live choices after the selected definition loads', async () => {
    const service = createBrowserServices(jest.fn(), root);
    const id = 'mdn-search';
    const load = service.skills.loadBundledSkill.bind(service.skills);
    jest.spyOn(service.skills, 'loadBundledSkill').mockImplementationOnce(async (dir, selected) => {
      const loaded = await load(dir, selected);
      setCapabilityChoice(root, 'official', selected, 'uninstalled');
      return loaded;
    });
    const result = await service.execute('chrome_skill', { action: 'get', id });
    expect(result.structuredContent).toMatchObject({ status: 'blocked', requestDispatched: false });
    expect(JSON.stringify(result)).not.toContain('definition');
  });

  it('keeps enabled local skills available with discovery off and checks actual version sources', async () => {
    const call = jest.fn();
    const service = createBrowserServices(call, root);
    const id = 'mdn-search';
    const url = 'https://developer.mozilla.org/en-US/search?q=fetch';
    const request = (action: string, params = {}) =>
      service.execute('chrome_skill', { action, id, ...params });
    const original = data(await request('get'));
    const file = path.join(root, 'skills', `${id}.json`);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    record.activeVersion = 1;
    record.versions[0].status = 'active';
    fs.writeFileSync(file, JSON.stringify(record));
    writeNativePreferences(root, { autoDiscoverOfficialPlugins: false });
    const load = jest.spyOn(service.skills, 'loadBundledSkill');
    expect(data(await request('find', { url }))).toMatchObject([{ id, status: 'active' }]);
    expect(data(await request('list'))).toMatchObject([{ id, status: 'active' }]);
    expect(data(await request('get')).status).toBe('active');
    expect((await request('get', { id: 'github-repo-readme' })).isError).toBe(true);
    await service.skills.propose({
      ...original.definition,
      name: 'Personal reader',
      source: { type: 'agent', urls: ['https://developer.mozilla.org/'] },
      outputSchema: DOM_EXTRACTION_OUTPUT_SCHEMA,
      steps: [
        createDomExtractionStep({ fields: [{ name: 'title', selector: 'h1', value: 'text' }] }),
      ],
    });
    writeNativePreferences(root, { autoDiscoverOfficialPlugins: true });
    setCapabilityChoice(root, 'official', id, 'uninstalled');
    expect(data(await request('find', { url }))).toEqual([]);
    expect(data(await request('list'))).toEqual([]);
    expect((await request('get')).isError).toBe(true);
    expect((await request('run')).isError).toBe(true);
    expect(data(await request('get', { version: 2 })).name).toBe('Personal reader');
    const validate = jest.spyOn(service.skills, 'validate').mockRejectedValue(new Error('local'));
    await request('validate', { version: 1 });
    expect(validate).not.toHaveBeenCalled();
    await request('validate');
    expect(validate).toHaveBeenCalledTimes(1);
    const mixed = JSON.parse(fs.readFileSync(file, 'utf8'));
    mixed.activeVersion = 2;
    mixed.versions[0].status = 'verified';
    mixed.versions[1].status = 'active';
    fs.writeFileSync(file, JSON.stringify(mixed));
    expect(data(await request('find', { url }))).toMatchObject([{ id, name: 'Personal reader' }]);
    expect(data(await request('list'))).toMatchObject([{ id, name: 'Personal reader' }]);
    expect(data(await request('get')).name).toBe('Personal reader');
    expect((await request('get', { version: 1 })).isError).toBe(true);
    const run = jest.spyOn(service.skills, 'run').mockRejectedValueOnce(new Error('local'));
    await request('run');
    expect(run).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it('suspends bundled refresh during setup while preserving local records and resumes afterward', async () => {
    const hostDirectory = path.join(root, 'host');
    const bundle = path.join(hostDirectory, 'recipes');
    const marker = path.join(hostDirectory, 'host-version.txt');
    const pending = path.join(hostDirectory, 'host-sync-pending');
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(marker, CURRENT_VERSION);
    const bundledDefinition = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../../skills/browserpaw/assets/recipes/mdn-search.json'),
        'utf8',
      ),
    );
    fs.writeFileSync(path.join(bundle, 'mdn-search.json'), JSON.stringify(bundledDefinition));
    const service = createBrowserServices(jest.fn(), root, bundle);
    await service.skills.propose({
      ...bundledDefinition,
      id: 'local-mdn-search',
      source: { ...bundledDefinition.source, type: 'agent' },
      outputSchema: DOM_EXTRACTION_OUTPUT_SCHEMA,
      steps: [
        createDomExtractionStep({ fields: [{ name: 'title', selector: 'h1', value: 'text' }] }),
      ],
    });
    await service.execute('chrome_skill', { action: 'list' });
    expect(
      data(await service.execute('chrome_skill', { action: 'get', id: 'mdn-search' })),
    ).toMatchObject({ status: 'candidate', definition: { id: 'mdn-search' } });

    const invalidate = jest.spyOn(service.skills, 'invalidateBundledSkills');
    fs.writeFileSync(pending, 'pending\n');
    fs.writeFileSync(path.join(bundle, 'future.json'), 'invalid while updating');
    expect(await service.execute('chrome_skill', { action: 'list' })).toMatchObject({
      isError: false,
      structuredContent: { skills: [], warnings: [{ code: 'bundled_skills_sync_pending' }] },
    });
    const local = await service.execute('chrome_skill', { action: 'get', id: 'local-mdn-search' });
    expect(data(local)).toMatchObject({ id: 'local-mdn-search' });
    expect(invalidate).toHaveBeenCalled();

    fs.rmSync(pending);
    fs.writeFileSync(marker, '5.0.0');
    expect(
      await service.execute('chrome_skill', {
        action: 'find',
        url: 'https://developer.mozilla.org',
      }),
    ).toMatchObject({
      structuredContent: { warnings: [{ code: 'bundled_skills_version_mismatch' }] },
    });
    fs.rmSync(path.join(bundle, 'future.json'));
    fs.writeFileSync(
      path.join(bundle, 'mdn-search.json'),
      JSON.stringify({
        ...bundledDefinition,
        description: 'Refreshed bundled definition',
      }),
    );
    fs.writeFileSync(marker, CURRENT_VERSION);
    await service.execute('chrome_skill', { action: 'list' });
    expect(
      data(await service.execute('chrome_skill', { action: 'get', id: 'mdn-search' })),
    ).toMatchObject({ definition: { description: 'Refreshed bundled definition' } });
  });

  it('uses canonical recipes when source and dist recipe directories are absent', async () => {
    const exists = fs.existsSync;
    const unavailable = new Set([
      path.join(__dirname, 'recipes'),
      path.join(__dirname, '..', 'dist', 'recipes'),
    ]);
    const probe = jest
      .spyOn(fs, 'existsSync')
      .mockImplementation((file) => !unavailable.has(String(file)) && exists(file));
    try {
      const service = createBrowserServices(jest.fn(), root);
      const bundled = data(
        await service.execute('chrome_skill', {
          action: 'get',
          id: 'mdn-search',
          tabId: 5,
          frameId: 0,
        }),
      );
      expect(bundled.definition.id).toBe('mdn-search');
    } finally {
      probe.mockRestore();
    }
  });

  it('aborts a real task-scoped skill call and retains its receipt while cleaning up', async () => {
    const tabs: Array<Record<string, unknown>> = [];
    const receipt = { event: 'cancelled-read' };
    const image = { type: 'image' as const, mimeType: 'image/png', data: 'dGVzdA==' };
    let stepStarted!: (signal: AbortSignal | undefined) => void;
    const entered = new Promise<AbortSignal | undefined>((resolve) => {
      stepStarted = resolve;
    });
    let finishStep!: () => void;
    const call = jest.fn(
      async (
        name: string,
        args: Record<string, unknown>,
        _sessionId?: string,
        signal?: AbortSignal,
      ): Promise<CallToolResult> => {
        if (name === 'get_windows_and_tabs')
          return payload({ browserInstanceId: 'browser-1', windows: [{ windowId: 1, tabs }] });
        if (name === 'chrome_navigate') {
          tabs.push({ tabId: 9, url: args.url, documentId: 'doc-1', isAgentManaged: true });
          return payload({ success: true, created: true, tabId: 9 });
        }
        if (name === 'chrome_javascript')
          return new Promise((resolve) => {
            finishStep = () =>
              resolve({
                content: [
                  image,
                  ...payload({ success: false, status: 'cancelled', retry: false, receipt })
                    .content,
                ],
                isError: true,
              });
            stepStarted(signal);
          });
        if (name === 'chrome_close_tabs') {
          tabs.length = 0;
          return payload({ success: true, closedTabIds: [9] });
        }
        return payload({ success: true });
      },
    );
    const service = createBrowserServices(call, root);
    const step = createDomExtractionStep({
      fields: [{ name: 'title', selector: 'h1', value: 'text' }],
    });
    await service.skills.propose({
      id: 'cancel-read',
      name: 'Cancel read',
      description: 'Read a verified heading',
      source: { type: 'agent', urls: ['https://example.com/'] },
      domains: ['example.com'],
      keywords: ['read'],
      startUrl: 'https://example.com/?q={{query}}',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
      outputSchema: DOM_EXTRACTION_OUTPUT_SCHEMA,
      steps: [step, step],
      verification: { tool: 'chrome_read_dom', args: { format: 'compact' } },
      tests: ['alpha', 'beta'].map((query) => ({
        inputs: { query },
        expect: { type: 'object', required: ['success'] },
        observe: { type: 'object', properties: { text: { const: query } }, required: ['text'] },
      })),
    });
    const controller = new AbortController();
    const pending = service.execute(
      'chrome_skill',
      { action: 'validate', id: 'cancel-read' },
      'owner',
      controller.signal,
    );
    const nativeSignal = await entered;
    controller.abort();
    const wasAborted = nativeSignal?.aborted;
    finishStep();
    const result = await pending;
    expect(wasAborted).toBe(true);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ status: 'cancelled', retry: false, receipt });
    expect(result.content).toContainEqual(image);
    expect(call.mock.calls.filter(([name]) => name === 'chrome_javascript')).toHaveLength(1);
    expect(call.mock.calls.filter(([name]) => name === 'chrome_close_tabs')).toHaveLength(1);
    expect(tabs).toHaveLength(0);
    expect(service.skills.list()).toEqual([]);
  });

  it('preserves a failed skill business result for the calling Agent', async () => {
    const service = createBrowserServices(jest.fn(), root);
    const output = { success: false, status: 'requires_auth', requiresLogin: true };
    jest
      .spyOn(service.skills, 'validate')
      .mockRejectedValueOnce(
        Object.assign(new Error('Skill result is not successful'), { status: 'blocked', output }),
      );
    const result = await service.execute('chrome_skill', {
      action: 'validate',
      id: 'x-search-thread',
    });
    expect(result.isError).toBe(true);
    expect(data(result)).toMatchObject({ status: 'blocked', retry: false, output });
  });

  it('creates and closes only proven task pages through the same browser call path', async () => {
    const tabs = [
      { tabId: 8, url: 'https://example.com/user', documentId: 'user-doc', isAgentManaged: false },
    ];
    const call = jest.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'get_windows_and_tabs')
        return payload({ browserInstanceId: 'browser-1', windows: [{ windowId: 1, tabs }] });
      if (name === 'chrome_navigate') {
        tabs.push({
          tabId: 9,
          url: String(args.url),
          documentId: 'task-doc',
          isAgentManaged: true,
        });
        return payload({ success: true, created: true, tabId: 9, windowId: 1, url: args.url });
      }
      if (name === 'chrome_close_tabs')
        return payload({ success: true, closedTabIds: args.tabIds });
      return payload({ success: true });
    });
    const service = createBrowserServices(call, root);
    const started = data(
      await service.execute('chrome_task', { action: 'start', name: 'Read documentation' }),
    );
    const taskId = started.task.id;
    const opened = data(
      await service.execute('chrome_task', {
        action: 'open',
        taskId,
        url: 'https://example.com/docs',
      }),
    );
    expect(opened.task.currentTabId).toBe(9);
    await expect(service.tasks.callTool(taskId, 'chrome_read_dom', { tabId: 8 })).rejects.toThrow();
    await service.tasks.callTool(taskId, 'chrome_read_dom', { tabId: 9 });
    const readDom = call.mock.calls.find(([name]) => name === 'chrome_read_dom');
    expect(readDom?.[1]).toMatchObject({ tabId: 9 });
    expect((readDom as unknown as unknown[] | undefined)?.[2]).toBeUndefined();
    expect((readDom as unknown as unknown[] | undefined)?.[3]).toBeInstanceOf(AbortSignal);
    const finished = await service.execute('chrome_task', { action: 'finish', taskId });
    expect(finished.isError).toBe(false);
    const closeTabs = call.mock.calls.find(([name]) => name === 'chrome_close_tabs');
    expect(closeTabs?.[1]).toMatchObject({
      tabIds: [9],
      expectedTabs: [
        {
          tabId: 9,
          documentId: 'task-doc',
          browserInstanceId: 'browser-1',
        },
      ],
    });
    expect(call.mock.calls.filter(([name]) => name === 'chrome_close_tabs')).toHaveLength(1);
  });

  it('supports version and definitionHash options on chrome_skill run', async () => {
    const tabs: Array<Record<string, unknown>> = [];
    const call = jest.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'get_windows_and_tabs')
        return payload({ browserInstanceId: 'browser-1', windows: [{ windowId: 1, tabs }] });
      if (name === 'chrome_navigate') {
        tabs.push({ tabId: 10, url: args.url, documentId: 'doc-1', isAgentManaged: true });
        return payload({ success: true, created: true, tabId: 10 });
      }
      if (name === 'chrome_read_dom') {
        const query = String(tabs[0]?.url || '').includes('beta') ? 'beta' : 'alpha';
        return payload({ text: query });
      }
      if (name === 'chrome_javascript') {
        const query = String(tabs[0]?.url || '').includes('beta') ? 'beta' : 'alpha';
        return payload({
          success: true,
          result: JSON.stringify({
            success: true,
            fields: { title: query },
            sources: { page: 'https://example.com/' },
          }),
        });
      }
      if (name === 'chrome_close_tabs') {
        tabs.length = 0;
        return payload({ success: true, closedTabIds: [10] });
      }
      throw new Error('Unexpected call: ' + name);
    });
    const service = createBrowserServices(call, root);
    const def = {
      id: 'versioned-run',
      name: 'Versioned run',
      description: 'Run with explicit version/hash check',
      source: { type: 'agent' as const, urls: ['https://example.com/'] },
      domains: ['example.com'],
      keywords: ['run'],
      startUrl: 'https://example.com/?q={{query}}',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
      outputSchema: DOM_EXTRACTION_OUTPUT_SCHEMA,
      steps: [
        createDomExtractionStep({ fields: [{ name: 'title', selector: 'h1', value: 'text' }] }),
      ],
      verification: { tool: 'chrome_read_dom' as const, args: { format: 'compact' } },
      tests: ['alpha', 'beta'].map((query) => ({
        inputs: { query },
        expect: { type: 'object', required: ['success'] },
        observe: { type: 'object', properties: { text: { const: query } }, required: ['text'] },
      })),
    };
    await service.skills.propose(def);
    const validated = await service.skills.validate('versioned-run');
    const hash = (validated as any).hash || (validated as any).definitionHash;
    expect(hash).toBeDefined();

    // Mismatched version returns MCP isError with status: blocked
    const versionMismatchResult = await service.execute('chrome_skill', {
      action: 'run',
      id: 'versioned-run',
      inputs: { query: 'alpha' },
      version: 99,
    });
    expect(versionMismatchResult.isError).toBe(true);
    expect(versionMismatchResult.structuredContent).toMatchObject({
      success: false,
      status: 'blocked',
      requestDispatched: false,
      retry: false,
      error: expect.stringMatching(/version.*not match/i),
    });

    // Mismatched definitionHash returns MCP isError with status: blocked
    const hashMismatchResult = await service.execute('chrome_skill', {
      action: 'run',
      id: 'versioned-run',
      inputs: { query: 'alpha' },
      definitionHash: '0000000000000000000000000000000000000000000000000000000000000000',
    });
    expect(hashMismatchResult.isError).toBe(true);
    expect(hashMismatchResult.structuredContent).toMatchObject({
      success: false,
      status: 'blocked',
      requestDispatched: false,
      retry: false,
      error: expect.stringMatching(/definition hash.*not match/i),
    });

    // Matching run succeeds
    const successResult = await service.execute('chrome_skill', {
      action: 'run',
      id: 'versioned-run',
      inputs: { query: 'alpha' },
      version: 1,
      definitionHash: hash,
    });
    expect(successResult.isError).not.toBe(true);
    const textContent = successResult.content.find((item) => item.type === 'text') as
      { type: 'text'; text: string } | undefined;
    const parsed = JSON.parse(textContent?.text || '{}');
    expect(parsed.version).toBe(1);
    expect(parsed.hash).toBe(hash);
    expect(parsed.definitionHash).toBeUndefined();
  });

  it('loads one bundled skill by id without scanning every recipe file', async () => {
    const service = createBrowserServices(jest.fn(), root);
    const readdir = jest.spyOn(fs, 'readdirSync');
    try {
      const bundled = data(
        await service.execute('chrome_skill', { action: 'get', id: 'mdn-search' }),
      );
      expect(bundled.definition.id).toBe('mdn-search');
      expect(readdir).not.toHaveBeenCalled();
    } finally {
      readdir.mockRestore();
    }
  });

  it('enforces exact TOOL_NAMES.NATIVE handler closure and rejects browser tool names', async () => {
    const service = createBrowserServices(jest.fn(), root);
    expect(new Set(service.supportedTools)).toEqual(new Set(Object.values(TOOL_NAMES.NATIVE)));
    await expect(
      service.execute(TOOL_NAMES.BROWSER.NAVIGATE, { url: 'https://example.com' }),
    ).rejects.toThrow(`Unknown Native browser service: ${TOOL_NAMES.BROWSER.NAVIGATE}`);
  });
});
