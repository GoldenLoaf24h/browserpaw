import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallToolResult } from 'chrome-mcp-shared';
import { parseCommand } from 'chrome-mcp-shared';
import { handleBrowserCall } from './browser-dispatch';
import { dispatchCommand, matchesUrlExpectation } from './command-dispatch';
import { validateSavedRecipe } from './learned-recipes';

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

describe('BrowserPaw CLI dispatch regressions', () => {
  let homeDir: string;
  let previousHome: string | undefined;

  it.each([
    { step: ['history', 'search', 'example.com'], name: 'history search' },
    { step: ['pdf', '--out', 'page.pdf'], name: 'pdf' },
    { step: ['screenshot', '--out=page.png'], name: 'screenshot' },
    { step: ['task', 'resume', '--adopt'], name: 'task resume' },
  ])('rejects $name at recipe save and batch dispatch', async ({ step, name }) => {
    const error = `Command ${name} is unavailable inside a batch.`;
    expect(() => validateSavedRecipe({ id: 'audit-recipe', steps: [step] })).toThrow(error);
    await expect(
      dispatchCommand(parseCommand(['batch', '-']), new AbortController().signal, [step]),
    ).rejects.toThrow(error);
    expect(mockedBrowserCall).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    previousHome = process.env.BROWSERPAW_HOME;
    homeDir = mkdtempSync(join(tmpdir(), 'browserpaw-dispatch-'));
    process.env.BROWSERPAW_HOME = homeDir;
    mockedBrowserCall.mockReset();
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.BROWSERPAW_HOME;
    else process.env.BROWSERPAW_HOME = previousHome;
    rmSync(homeDir, { recursive: true, force: true });
  });

  it('passes an explicit task page budget and rejects values outside its integer range', async () => {
    const dispatch = (...args: string[]) =>
      dispatchCommand(
        parseCommand(['task', 'start', 'Scoped research', ...args]),
        AbortSignal.timeout(1000),
      );
    mockedBrowserCall.mockResolvedValueOnce(result({ ok: true }));
    await dispatch('--max-pages', '32', '--allow-domain', 'example.test');
    expect(mockedBrowserCall).toHaveBeenCalledWith(
      'chrome_task',
      { action: 'start', name: 'Scoped research', maxPages: 32, allowDomains: ['example.test'] },
      'browserpaw-cli:',
      expect.any(AbortSignal),
    );
    for (const invalid of ['0', '33', '-1', '2.5', 'many']) {
      await expect(dispatch('--max-pages', invalid)).rejects.toThrow(/Page budget.*1 to 32/);
    }
    expect(mockedBrowserCall).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, { allowDomains: ['example.test'], denyDomains: ['private.example.test'] }])(
    'reports the effective task policy and page budget in structured status (%j)',
    async (policy) => {
      const id = '01234567-89ab-4cde-8f01-23456789abcd';
      mockedBrowserCall.mockResolvedValueOnce(
        result({ ok: true, task: { id, maxPages: 5, policy } }),
      );
      const status = await dispatchCommand(
        parseCommand(['task', 'status', id]),
        AbortSignal.timeout(1000),
      );
      expect(status.structuredContent).toMatchObject({
        ok: true,
        task: { id, maxPages: 5, domainPolicy: policy ?? { allowDomains: [], denyDomains: [] } },
      });
      if (policy) expect(status.structuredContent?.task).toMatchObject({ policy });
    },
  );

  it.each([
    {
      argv: ['fill', 'text:Account', 'replacement'],
      action: { targetText: 'Account', value: 'replacement', clear: true },
    },
    {
      argv: ['fill', 'role:textbox:Account', ''],
      action: { targetText: 'Account', role: 'textbox', value: '', clear: true },
    },
    {
      argv: ['select', 'role:combobox:Color', 'green'],
      action: { targetText: 'Color', role: 'combobox', value: 'green', selectValues: ['green'] },
    },
    {
      argv: ['select', 'role:listbox:Colors', 'green', 'blue'],
      action: {
        targetText: 'Colors',
        role: 'listbox',
        value: 'green',
        selectValues: ['green', 'blue'],
      },
    },
  ])('keeps target text separate from the replayed value for $argv', async ({ argv, action }) => {
    mockedBrowserCall.mockResolvedValueOnce(result({ success: true }));
    await dispatchCommand(
      parseCommand([...argv, '--tab', '12', '--frame', '0']),
      AbortSignal.timeout(1000),
    );
    expect(mockedBrowserCall).toHaveBeenCalledWith(
      'chrome_batch_actions',
      { tabId: 12, actions: [{ type: 'fill', exact: true, frameId: 0, ...action }] },
      'cli-tab:12',
      expect.any(AbortSignal),
    );
  });

  it('requires task context and rejects a narrower tab or frame for task resume', async () => {
    const id = '01234567-89ab-4cde-8f01-23456789abcd';
    const resume = (...args: string[]) =>
      dispatchCommand(parseCommand(['task', 'resume', ...args]), new AbortController().signal);

    await expect(resume('--adopt')).rejects.toThrow('Select a task with --task ID.');
    for (const [option, value] of [
      ['--tab', '12'],
      ['--frame', '0'],
    ]) {
      const parsed = parseCommand(['task', 'resume', '--task', id, '--adopt']);
      await expect(
        dispatchCommand(
          { ...parsed, options: { ...parsed.options, [option.slice(2)]: value } },
          new AbortController().signal,
        ),
      ).rejects.toThrow('Task resume applies to the whole task.');
    }
    expect(mockedBrowserCall).not.toHaveBeenCalled();
  });

  it('adds a task resume --adopt hint when task nav leaves a document unverified', async () => {
    const id = '01234567-89ab-4cde-8f01-23456789abcd';
    mockedBrowserCall.mockResolvedValueOnce(
      result({
        success: false,
        status: 'unverified',
        error: 'Tab 5 browser/document identity is unverified after navigation.',
      }),
    );
    const response = await dispatchCommand(
      parseCommand(['nav', 'https://second.example/', '--task', id]),
      new AbortController().signal,
    );
    expect(mockedBrowserCall).toHaveBeenCalledWith(
      'chrome_navigate',
      { taskId: id, url: 'https://second.example/' },
      `browserpaw-cli:${id}`,
      expect.any(AbortSignal),
    );
    expect(response.structuredContent).toMatchObject({
      nextStep: `browserpaw task resume --task ${id} --adopt`,
      error: expect.stringContaining(
        `Run browserpaw task resume --task ${id} --adopt to verify and adopt the navigated page.`,
      ),
    });
  });

  it('adds the adopt hint for a pending document id and never duplicates it', async () => {
    const id = '01234567-89ab-4cde-8f01-23456789abcd';
    const pending = {
      success: false,
      status: 'unverified',
      pendingDocumentId: 'doc-next',
      error: 'Tab 7 document identity is unverified after navigation.',
    };
    mockedBrowserCall.mockResolvedValueOnce(result(pending));
    const first = await dispatchCommand(
      parseCommand(['nav', 'https://next.example/', '--task', id]),
      new AbortController().signal,
    );
    expect(String(first.structuredContent?.error ?? '').match(/task resume/g)).toHaveLength(1);
    expect(first.structuredContent).toMatchObject({
      pendingDocumentId: 'doc-next',
      nextStep: `browserpaw task resume --task ${id} --adopt`,
    });

    const alreadyHinted = {
      ...pending,
      error: `Adopt with browserpaw task resume --task ${id} --adopt before mutating.`,
    };
    mockedBrowserCall.mockResolvedValueOnce({
      content: [{ type: 'text', text: JSON.stringify(alreadyHinted) }],
      structuredContent: alreadyHinted,
      isError: false,
    });
    const second = await dispatchCommand(
      parseCommand(['nav', 'https://next.example/', '--task', id]),
      new AbortController().signal,
    );
    const secondError = String(second.structuredContent?.error ?? '');
    expect(secondError.match(/task resume/g)).toHaveLength(1);
    expect(secondError).not.toContain('to verify and adopt the navigated page.');
    expect(second.structuredContent?.nextStep).toBeUndefined();
  });

  it('passes network filters as requestUrlPattern without replacing the page URL', async () => {
    mockedBrowserCall.mockResolvedValueOnce(result({ success: true }));

    await dispatchCommand(
      parseCommand(['network', 'start', '--filter', 'api.example.com', '--tab', '12']),
      new AbortController().signal,
    );

    expect(mockedBrowserCall).toHaveBeenCalledWith(
      'chrome_network_capture',
      {
        action: 'start',
        needResponseBody: false,
        requestUrlPattern: 'api.example.com',
        tabId: 12,
      },
      'cli-tab:12',
      expect.any(AbortSignal),
    );
  });

  it('passes the observe selector alias to the scoped read backend', async () => {
    mockedBrowserCall.mockResolvedValueOnce(result({ success: true }));

    await dispatchCommand(
      parseCommand(['observe', '--selector', 'css:main > article', '--tab', '12', '--delta']),
      new AbortController().signal,
    );

    expect(mockedBrowserCall).toHaveBeenCalledWith(
      'chrome_read_dom',
      { tabId: 12, selector: 'main > article', deltaOnly: true },
      'cli-tab:12',
      expect.any(AbortSignal),
    );
  });

  it('forwards a bounded, non-executable observation hint and rejects incompatible modes', async () => {
    const dispatch = (...args: string[]) =>
      dispatchCommand(
        parseCommand(['observe', '--tab', '12', '--hint', ...args]),
        AbortSignal.timeout(1000),
      );
    mockedBrowserCall.mockResolvedValueOnce(result({ success: true }));
    await dispatch('Save changes', '--max', '6', '--viewport');
    expect(mockedBrowserCall).toHaveBeenCalledWith(
      'chrome_read_dom',
      { tabId: 12, hint: 'Save changes', limit: 6, viewportOnly: true },
      'cli-tab:12',
      expect.any(AbortSignal),
    );
    await expect(dispatch('x'.repeat(161))).rejects.toThrow(/hint/);
    await expect(dispatch('...')).rejects.toThrow(/hint/);
    await expect(dispatch('label', '--delta')).rejects.toThrow(/hint/);
    await expect(dispatch('label', '--text-diff')).rejects.toThrow(/hint/);
    await expect(dispatch('label', '--delta-format', 'json')).rejects.toThrow(/hint/);
    expect(mockedBrowserCall).toHaveBeenCalledTimes(1);
  });

  it('passes observation offsets and rejects pagination of a delta', async () => {
    mockedBrowserCall.mockResolvedValueOnce(result({ success: true }));
    const dispatch = (...args: string[]) =>
      dispatchCommand(parseCommand(args), new AbortController().signal);
    await dispatch('observe', '--scope', 'main', '--tab', '12', '--cursor', '3', '--max', '2');
    expect(mockedBrowserCall).toHaveBeenCalledWith(
      'chrome_read_dom',
      { tabId: 12, selector: 'main', cursor: 3, limit: 2 },
      'cli-tab:12',
      expect.any(AbortSignal),
    );
    await expect(dispatch('observe', '--tab', '12', '--cursor', '-1')).rejects.toThrow(/Cursor/i);
    await expect(dispatch('observe', '--tab', '12', '--cursor', '0', '--delta')).rejects.toThrow(
      '--cursor requires a full observation',
    );
    expect(mockedBrowserCall).toHaveBeenCalledTimes(1);
  });

  it('forwards eval options and limits navigation opt-in to the task main frame', async () => {
    const id = '01234567-89ab-4cde-8f01-23456789abcd';
    mockedBrowserCall.mockResolvedValueOnce(result({ success: true }));
    const dispatch = (...args: string[]) =>
      dispatchCommand(parseCommand(args), new AbortController().signal);
    await dispatch(
      'eval',
      '42',
      '--task',
      id,
      '--max-bytes',
      '1000',
      '--observe',
      '--allow-navigation',
    );
    expect(mockedBrowserCall).toHaveBeenCalledWith(
      'chrome_javascript',
      expect.objectContaining({
        taskId: id,
        code: '42',
        maxOutputBytes: 1000,
        observeEffects: 'snapshot',
        allowNavigation: true,
      }),
      `browserpaw-cli:${id}`,
      expect.any(AbortSignal),
    );
    await expect(dispatch('eval', '42', '--tab', '12', '--allow-navigation')).rejects.toThrow(
      '--allow-navigation requires a task and its main frame',
    );
    await expect(
      dispatch('eval', '42', '--task', id, '--frame', '1', '--allow-navigation'),
    ).rejects.toThrow('--allow-navigation requires a task and its main frame');
    expect(mockedBrowserCall).toHaveBeenCalledTimes(1);
  });

  it('truncates Markdown text and reports the original character count', async () => {
    mockedBrowserCall.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'abcdef' }],
      isError: false,
    });

    const response = await dispatchCommand(
      parseCommand(['text', '--max-chars', '4', '--tab', '12']),
      new AbortController().signal,
    );

    expect(response.content).toEqual([{ type: 'text', text: 'abcd' }]);
    expect(response.structuredContent).toEqual({ truncated: true, originalChars: 6 });
  });

  it('truncates selector extraction data and preserves machine-readable metadata', async () => {
    mockedBrowserCall.mockResolvedValueOnce(
      result({
        success: true,
        extractedData: { text: 'abcdef' },
        results: [{ variableName: 'text', value: 'abcdef' }],
      }),
    );

    const response = await dispatchCommand(
      parseCommand(['text', 'css:h1', '--max-chars', '3', '--tab', '12']),
      new AbortController().signal,
    );

    expect(response.structuredContent).toMatchObject({
      extractedData: { text: 'abc' },
      results: [{ variableName: 'text', value: 'abc' }],
      truncated: true,
      originalChars: 6,
    });
    const content = response.content?.[0];
    expect(JSON.parse(String(content?.type === 'text' ? content.text : ''))).toMatchObject({
      extractedData: { text: 'abc' },
    });
  });

  it.each([{ options: [] }, { options: ['--content'] }])(
    'treats a JSON document as text $options',
    async ({ options }) => {
      const text = '{"fixture":"long text"}';
      mockedBrowserCall.mockResolvedValueOnce({ content: [{ type: 'text', text }] });
      const response = await dispatchCommand(
        parseCommand(['text', ...options, '--max-chars', '4', '--tab', '12']),
        new AbortController().signal,
      );
      expect(mockedBrowserCall.mock.lastCall?.[1]).toEqual({
        tabId: 12,
        ...(options.length ? { fit: true } : {}),
      });
      expect(response).toMatchObject({
        content: [{ type: 'text', text: text.slice(0, 4) }],
        structuredContent: { truncated: true, originalChars: text.length },
      });
    },
  );

  it('keeps caller tab context authoritative over legacy batch step options', async () => {
    mockedBrowserCall.mockResolvedValueOnce(result({ success: true }));

    await dispatchCommand(
      parseCommand(['batch', 'placeholder.json', '--tab', '7']),
      new AbortController().signal,
      [['click', 'css:#go', '--tab', '99']],
    );

    expect(mockedBrowserCall).toHaveBeenCalledWith(
      'chrome_batch_actions',
      {
        actions: [{ type: 'click', selector: '#go' }],
        tabId: 7,
      },
      'cli-tab:7',
      expect.any(AbortSignal),
    );
  });

  it('preserves actual receipts from completed steps when a direct batch fails', async () => {
    mockedBrowserCall
      .mockResolvedValueOnce(result({ success: true, text: 'first receipt' }))
      .mockResolvedValueOnce(result({ success: false, error: 'second failed' }, true));

    const response = await dispatchCommand(
      parseCommand(['batch', 'placeholder.json', '--tab', '7']),
      new AbortController().signal,
      [
        ['text', 'css:h1'],
        ['click', 'css:#missing'],
      ],
    );

    expect(response.isError).toBe(true);
    expect(response.structuredContent).toMatchObject({
      completedSteps: 1,
      failedStepIndex: 1,
      totalSteps: 2,
    });
    expect(response.structuredContent?.steps).toEqual([
      expect.objectContaining({
        command: 'text',
        result: expect.objectContaining({ content: expect.any(Array) }),
      }),
      expect.objectContaining({
        command: 'click',
        result: expect.objectContaining({ isError: true }),
      }),
    ]);
  });

  it('matches wait URLs structurally instead of searching unrelated query values', () => {
    expect(
      matchesUrlExpectation(
        'https://example.test/done',
        'https://shop.test/checkout?next=https://example.test/done',
      ).matched,
    ).toBe(false);
    expect(matchesUrlExpectation('/done', 'https://shop.test/checkout?next=/done').matched).toBe(
      false,
    );
    expect(matchesUrlExpectation('/done', 'https://shop.test/done?step=2').matched).toBe(true);
    expect(matchesUrlExpectation('/done', 'https://shop.test/done/more').matched).toBe(true);
    expect(
      matchesUrlExpectation(
        'https://example.test/done?step=2',
        'https://example.test/done?step=2&ref=mail',
      ).matched,
    ).toBe(true);
    expect(
      matchesUrlExpectation('https://example.test/done?step=2', 'https://example.test/done?step=3')
        .matched,
    ).toBe(false);
    expect(matchesUrlExpectation('*', 'https://shop.test/anything').matched).toBe(true);
    expect(matchesUrlExpectation('/checkout/*', 'https://shop.test/checkout/thanks').matched).toBe(
      true,
    );
  });

  it('checks the final page only after an explicit handoff receipt', async () => {
    const args = ['ask-human', 'Finish', '--tab', '12'];
    const signal = new AbortController().signal;
    const confirmed = result({ resolved: true, action: 'completed_by_user', tabId: 12 });
    mockedBrowserCall.mockResolvedValueOnce(confirmed);
    expect((await dispatchCommand(parseCommand(args), signal)).structuredContent).toMatchObject({
      readyToResume: false,
      verification: 'required',
    });
    mockedBrowserCall
      .mockResolvedValueOnce(confirmed)
      .mockResolvedValueOnce(result({ result: 'https://example.test/ready?private=hidden' }));
    const checked = await dispatchCommand(parseCommand([...args, '--url', '/ready']), signal);
    expect(checked.structuredContent).toMatchObject({
      readyToResume: true,
      verification: 'verified',
    });
    expect(JSON.stringify(checked)).not.toContain('private');
    mockedBrowserCall
      .mockResolvedValueOnce(confirmed)
      .mockResolvedValueOnce(result({ error: 'Unreadable' }, true));
    await expect(
      dispatchCommand(parseCommand([...args, '--text', 'Finished']), signal),
    ).rejects.toMatchObject({ code: 'handoff_unverified' });
    mockedBrowserCall.mockResolvedValueOnce(result({ resolved: true }));
    await expect(dispatchCommand(parseCommand(args), signal)).rejects.toMatchObject({
      code: 'handoff_unverified',
    });
    expect(mockedBrowserCall).toHaveBeenCalledTimes(6);
  });

  it('does not satisfy wait --url from a URL embedded in a query parameter', async () => {
    mockedBrowserCall.mockResolvedValue(
      result({ result: 'https://shop.test/checkout?next=https://example.test/done' }),
    );

    const response = await dispatchCommand(
      parseCommand([
        'wait',
        '--url',
        'https://example.test/done',
        '--tab',
        '12',
        '--timeout',
        '250',
      ]),
      new AbortController().signal,
    );

    expect(response.isError).toBe(true);
    expect(mockedBrowserCall).toHaveBeenCalled();
  });

  it('returns the observed URL and forwards frameId with a bounded wait RPC', async () => {
    mockedBrowserCall.mockResolvedValueOnce(
      result({ result: 'https://example.test/done?ref=mail' }),
    );
    const urlResponse = await dispatchCommand(
      parseCommand(['wait', '--url', 'https://example.test/done', '--tab', '12']),
      new AbortController().signal,
    );
    expect(urlResponse.structuredContent).toMatchObject({
      matched: true,
      conditionMet: true,
      actualUrl: 'https://example.test/done?ref=mail',
      expectedUrl: 'https://example.test/done',
      matchMode: 'full-url',
    });

    mockedBrowserCall.mockClear();
    mockedBrowserCall.mockResolvedValueOnce(result({ result: 'iframe ready' }));
    const textResponse = await dispatchCommand(
      parseCommand(['wait', '--text', 'ready', '--tab', '12', '--frame', '3']),
      new AbortController().signal,
    );
    expect(textResponse.structuredContent).toMatchObject({ matched: true, expectedText: 'ready' });
    const [, args] = mockedBrowserCall.mock.lastCall ?? [];
    expect(args).toMatchObject({ frameId: 3 });
    expect(typeof (args as Record<string, unknown>).timeoutMs).toBe('number');
  });

  it('sends edge scroll intent instead of a billion-pixel amount', async () => {
    mockedBrowserCall.mockResolvedValue(result({ success: true }));

    await dispatchCommand(
      parseCommand(['scroll', '--top', '--tab', '12']),
      new AbortController().signal,
    );
    expect(mockedBrowserCall).toHaveBeenLastCalledWith(
      'chrome_smart_scroll',
      { tabId: 12, direction: 'top', toEdge: true },
      'cli-tab:12',
      expect.any(AbortSignal),
    );

    await dispatchCommand(
      parseCommand(['scroll', '--bottom', 'css:#feed', '--tab', '12']),
      new AbortController().signal,
    );
    expect(mockedBrowserCall).toHaveBeenLastCalledWith(
      'chrome_smart_scroll',
      { tabId: 12, selector: '#feed', direction: 'bottom', toEdge: true },
      'cli-tab:12',
      expect.any(AbortSignal),
    );

    await dispatchCommand(
      parseCommand(['scroll', '--down', '--by', '240', '--tab', '12']),
      new AbortController().signal,
    );
    expect(mockedBrowserCall).toHaveBeenLastCalledWith(
      'chrome_smart_scroll',
      { tabId: 12, direction: 'down', amount: 240 },
      'cli-tab:12',
      expect.any(AbortSignal),
    );
  });

  it('requires a conclusive independent check after the final navigation of learned workflows', async () => {
    const id = 'checked-workflow';
    const directory = join(homeDir, 'recipes');
    mkdirSync(directory, { recursive: true });
    const candidate = join(directory, id + '.candidate.json');
    const save = (steps: string[][]) =>
      writeFileSync(
        candidate,
        JSON.stringify({
          id,
          steps,
          origin: 'learned',
          status: 'candidate',
          domains: ['example.com'],
          curation: { by: 'agent', summary: 'Confirm the saved result before reuse.' },
        }),
      );
    const verify = () =>
      dispatchCommand(
        parseCommand(['recipe', 'validate', id, '--tab', '7']),
        new AbortController().signal,
      );
    for (const steps of [
      [['observe'], ['text']],
      [
        ['find', 'private'],
        ['nav', 'https://example.com/'],
      ],
      [['observe', '--hint', 'Save', '--cursor', '1']],
    ]) {
      save(steps);
      expect((await verify()).structuredContent).toMatchObject({
        code: 'recipe_postcondition_required',
        requestDispatched: false,
      });
    }
    expect(mockedBrowserCall).not.toHaveBeenCalled();
    const hint = {
      matchedElements: 1,
      ambiguousBest: false,
      partial: false,
      bestMatch: 'exact',
      bestBlocked: false,
    };
    for (const patch of [
      { bestBlocked: true },
      { ambiguousBest: true },
      { partial: true },
      { bestMatch: 'partial' },
    ]) {
      save([['observe', '--hint', 'Secret label']]);
      mockedBrowserCall.mockResolvedValueOnce(result({ hintSummary: { ...hint, ...patch } }));
      const receipt = await verify();
      expect(receipt.structuredContent).toMatchObject({
        status: 'candidate',
        code: 'recipe_verification_empty',
        failedStepIndex: 0,
      });
      expect(JSON.stringify(receipt)).not.toContain('Secret label');
    }
    save([['find', 'expected']]);
    mockedBrowserCall.mockResolvedValueOnce(result({ success: true }));
    expect((await verify()).structuredContent).toMatchObject({
      status: 'candidate',
      code: 'recipe_verification_empty',
    });
    save([['text', 'css:main']]);
    mockedBrowserCall.mockResolvedValueOnce(
      result({ success: true, extractedData: { text: ' ' } }),
    );
    expect((await verify()).structuredContent).toMatchObject({
      status: 'candidate',
      code: 'recipe_verification_empty',
    });
    expect(existsSync(join(directory, id + '.json'))).toBe(false);
    save([
      ['observe', '--scope', 'css:main', '--hint', 'Save'],
      ['observe', '--hint', 'Save'],
    ]);
    for (const scope of [
      { selectorMatched: false, totalElements: 1 },
      { selectorMatched: true, totalElements: 0 },
      { selectorMatched: true, totalElements: 1, treeTruncated: true },
    ]) {
      mockedBrowserCall
        .mockResolvedValueOnce(result({ ...scope, hintSummary: hint }))
        .mockResolvedValueOnce(result({ selectorMatched: false, hintSummary: hint }));
      expect((await verify()).structuredContent).toMatchObject({
        status: 'candidate',
        code: 'recipe_verification_empty',
      });
    }
    mockedBrowserCall
      .mockResolvedValueOnce(result({ selectorMatched: true, totalElements: 1, hintSummary: hint }))
      .mockResolvedValueOnce(result({ selectorMatched: false, hintSummary: hint }));
    expect((await verify()).structuredContent).toMatchObject({ id, status: 'active' });
    expect(existsSync(candidate)).toBe(false);
  });

  it('does not activate a candidate whose find verification returns zero matches', async () => {
    const recipes = join(homeDir, 'recipes');
    mkdirSync(recipes, { recursive: true });
    const candidatePath = join(recipes, 'zero-find.candidate.json');
    writeFileSync(
      candidatePath,
      JSON.stringify({
        id: 'zero-find',
        status: 'candidate',
        steps: [['find', 'expected text']],
      }),
    );
    mockedBrowserCall.mockResolvedValue(result({ success: true, totalMatches: 0, matches: [] }));
    const command = parseCommand(['recipe', 'validate', 'zero-find']);
    command.options.tab = '7';

    const response = await dispatchCommand(command, new AbortController().signal);

    expect(response.isError).toBe(true);
    expect(response.structuredContent).toMatchObject({
      status: 'candidate',
      code: 'recipe_verification_empty',
      failedStepIndex: 0,
      retry: false,
    });
    expect(existsSync(join(recipes, 'zero-find.json'))).toBe(false);
    expect(existsSync(candidatePath)).toBe(true);
  });

  it('runs inline batch --steps, skips intermediate chained snapshots, and validates input errors', async () => {
    mockedBrowserCall
      .mockResolvedValueOnce(result({ success: true }))
      .mockResolvedValueOnce(result({ success: true }));

    const response = await dispatchCommand(
      parseCommand(['batch', '--steps', '[["fill","1","hello"],["click","2"]]', '--tab', '7']),
      new AbortController().signal,
    );

    expect(response.isError).toBe(false);
    expect(response.structuredContent).toMatchObject({ completedSteps: 2, totalSteps: 2 });
    expect(mockedBrowserCall).toHaveBeenNthCalledWith(
      1,
      'chrome_fill_index',
      { tabId: 7, index: 1, clear: true, text: 'hello', includeDelta: false },
      'cli-tab:7',
      expect.any(AbortSignal),
    );
    expect(mockedBrowserCall).toHaveBeenNthCalledWith(
      2,
      'chrome_interact_index',
      { tabId: 7, index: 2, action: 'click' },
      'cli-tab:7',
      expect.any(AbortSignal),
    );

    await expect(
      dispatchCommand(
        parseCommand(['batch', 'steps.json', '--steps', '[["click","1"]]', '--tab', '7']),
        new AbortController().signal,
      ),
    ).rejects.toThrow(/either a batch FILE\/- operand or --steps JSON/i);

    await expect(
      dispatchCommand(parseCommand(['batch', '--tab', '7']), new AbortController().signal),
    ).rejects.toThrow(/Provide a batch FILE, -, or --steps JSON/i);

    await expect(
      dispatchCommand(
        parseCommand(['batch', '--steps', '{not-json', '--tab', '7']),
        new AbortController().signal,
      ),
    ).rejects.toThrow(/not valid JSON/i);
  });

  it('attaches immediate observation on open --observe and nav --observe without failing navigation on observe error', async () => {
    const id = '00000000-0000-4000-8000-000000000099';
    mockedBrowserCall
      .mockResolvedValueOnce(result({ ok: true, tabId: 42, url: 'https://example.test/' }))
      .mockResolvedValueOnce(
        result({ snapshotId: 'snap-42', treeString: '[1] button "Start"', totalElements: 1 }),
      );

    const opened = await dispatchCommand(
      parseCommand(['open', 'https://example.test/', '--task', id, '--observe']),
      new AbortController().signal,
    );
    expect(opened.isError).not.toBe(true);
    expect(opened.structuredContent).toMatchObject({
      ok: true,
      tabId: 42,
      created: true,
      observation: { snapshotId: 'snap-42', treeString: '[1] button "Start"', totalElements: 1 },
    });
    expect(mockedBrowserCall).toHaveBeenNthCalledWith(
      2,
      'chrome_read_dom',
      { taskId: id, tabId: 42 },
      `browserpaw-cli:${id}`,
      expect.any(AbortSignal),
    );

    mockedBrowserCall.mockClear();
    mockedBrowserCall
      .mockResolvedValueOnce(result({ success: true, tabId: 42, url: 'https://example.test/next' }))
      .mockResolvedValueOnce(result({ error: 'restricted frame' }, true));

    const navigated = await dispatchCommand(
      parseCommand(['nav', 'https://example.test/next', '--tab', '42', '--observe']),
      new AbortController().signal,
    );
    expect(navigated.isError).not.toBe(true);
    expect(navigated.structuredContent).toMatchObject({
      success: true,
      tabId: 42,
      observationError: 'restricted frame',
    });
    expect(navigated.structuredContent).not.toHaveProperty('observation');

    mockedBrowserCall.mockClear();
    mockedBrowserCall.mockResolvedValueOnce(result({ error: 'navigation blocked' }, true));
    const failedNav = await dispatchCommand(
      parseCommand(['nav', 'https://blocked.test/', '--tab', '42', '--observe']),
      new AbortController().signal,
    );
    expect(failedNav.isError).toBe(true);
    expect(mockedBrowserCall).toHaveBeenCalledTimes(1);

    mockedBrowserCall.mockClear();
    mockedBrowserCall.mockResolvedValueOnce(result({ success: true }));
    const unidentified = await dispatchCommand(
      parseCommand(['open', 'https://example.test/', '--observe']),
      new AbortController().signal,
    );
    expect(unidentified.structuredContent).toMatchObject({
      success: true,
      observationError: expect.stringContaining('tab ID'),
    });
    expect(mockedBrowserCall).toHaveBeenCalledTimes(1);
  });
});
