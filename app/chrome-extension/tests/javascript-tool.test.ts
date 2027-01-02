import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  detectSingleExpression,
  javascriptTool,
  wrapUserCode,
} from '../entrypoints/background/tools/browser/javascript';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { encodeEvaluationValue } from '../entrypoints/background/tools/browser/javascript-value';

it('preserves nested arrays when the page overrides Array.prototype.push', () => {
  const original = Array.prototype.push;
  const result = { videos: [{ title: 'Example', tags: ['demo'] }] };
  let encoded;
  try {
    Array.prototype.push = () => {
      throw new Error('Page hook');
    };
    encoded = encodeEvaluationValue(result);
  } finally {
    Array.prototype.push = original;
  }
  expect(encoded.value).toEqual(result);
});

describe('wrapUserCode', () => {
  it('auto-returns a simple expression', () => {
    const wrapped = wrapUserCode('document.title');
    expect(wrapped).toContain('return (\ndocument.title\n);');
    expect(wrapped).toMatch(/^\(async \(\) => {\n/);
    expect(wrapped).toMatch(/\n}\)\(\)$/);
  });

  it('auto-returns an expression with a trailing semicolon', () => {
    const wrapped = wrapUserCode('window.location.href;');
    expect(wrapped).toContain('return (\nwindow.location.href\n);');
  });

  it('auto-returns an object literal expression', () => {
    const wrapped = wrapUserCode('{ a: 1, b: "test" }');
    expect(wrapped).toContain('return (\n{ a: 1, b: "test" }\n);');
  });

  it('auto-returns an await expression', () => {
    const wrapped = wrapUserCode('await Promise.resolve(42)');
    expect(wrapped).toContain('return (\nawait Promise.resolve(42)\n);');
  });

  it('does not auto-return multi-line statements with declarations', () => {
    const code = 'const x = 10;\nconst y = 20;\nreturn x + y;';
    const wrapped = wrapUserCode(code);
    expect(wrapped).not.toContain('return (\n');
    expect(wrapped).toContain(code);
  });

  it('preserves code that already starts with return', () => {
    const code = 'return document.title;';
    const wrapped = wrapUserCode(code);
    expect(wrapped).not.toContain('return (\nreturn');
    expect(wrapped).toContain(code);
  });

  it('handles statements without return without crashing', () => {
    const code = 'let x = 1;\nx++;';
    const wrapped = wrapUserCode(code);
    expect(wrapped).not.toContain('return (\n');
    expect(wrapped).toContain(code);
  });

  it('handles empty code safely', () => {
    const wrapped = wrapUserCode('   ');
    expect(wrapped).toBe('(async () => {\n   \n})()');
  });

  it('auto-returns an expression with trailing semicolon and comment', () => {
    const wrapped = wrapUserCode('42; // answer');
    expect(wrapped).toContain('return (\n42\n);');
  });

  it('auto-returns an expression with block comments and semicolons', () => {
    const wrapped = wrapUserCode('document.title; /* gets current title */');
    expect(wrapped).toContain('return (\ndocument.title\n);');
  });
});

describe('JavaScript frame target validation', () => {
  it.each([-1, 1.5, NaN, Infinity])(
    'rejects invalid frameId %s instead of targeting the main frame',
    async (frameId) => {
      const result = await javascriptTool.execute({ code: 'return 1', frameId });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain('frameId');
    },
  );

  it('rejects conflicting frame and execution context targets', async () => {
    const result = await javascriptTool.execute({ code: 'return 1', frameId: 4, contextId: 9 });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('not both');
  });
});

describe('JavaScript execution outcome classification', () => {
  const tab = { id: 42, url: 'https://example.com/' } as chrome.tabs.Tab;

  beforeEach(() => {
    vi.spyOn(chrome.tabs, 'get').mockResolvedValue(tab);
  });

  afterEach(() => {
    delete (chrome as unknown as { scripting?: unknown }).scripting;
  });

  it.each([
    {
      value: { name: 'fixture', token: 'fixture-secret' },
      expected: { name: 'fixture', token: '<redacted>' },
    },
    {
      value: { ['__proto__']: { token: 'fixture-secret' } },
      expected: { ['__proto__']: { token: '<redacted>' } },
    },
    { value: [1, { nested: true }], expected: [1, { nested: true }] },
    { value: '{"name":"literal"}', expected: undefined },
    { value: { large: 'x'.repeat(400) }, expected: undefined, maxOutputBytes: 100 },
  ])(
    'exposes sanitized structured results only for complete objects and arrays',
    async ({ value, expected, maxOutputBytes }) => {
      vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_tab, _owner, fn) =>
        fn(),
      );
      vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({ result: { value } });

      const result = await javascriptTool.execute({
        code: 'return document.title;',
        tabId: 42,
        maxOutputBytes,
      });
      expect(result.isError).toBe(false);
      const payload = JSON.parse((result.content[0] as { text: string }).text);

      expect(payload.resultValue).toEqual(expected);
      if (expected) expect(JSON.parse(payload.result)).toEqual(expected);
      if (maxOutputBytes) expect(payload.truncated).toBe(true);
    },
  );

  it.each([
    { label: 'number', value: 42, expected: 42, resultType: 'number' },
    { label: 'boolean true', value: true, expected: true, resultType: 'boolean' },
    { label: 'boolean false', value: false, expected: false, resultType: 'boolean' },
    { label: 'null', value: null, expected: null, resultType: 'null' },
  ])('keeps the $label primitive resultValue typed', async ({ value, expected, resultType }) => {
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_tab, _owner, fn) => fn());
    vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({ result: { value } });

    const result = await javascriptTool.execute({
      code: 'return document.title;',
      tabId: 42,
    });
    expect(result.isError).toBe(false);
    const payload = JSON.parse((result.content[0] as { text: string }).text);

    expect(payload.resultValue).toEqual(expected);
    expect(payload.resultMeta).toMatchObject({ valueType: resultType });
  });

  it('does not parse JSON-looking strings into resultValue', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_tab, _owner, fn) => fn());
    vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({
      result: { value: '{"name":"literal"}' },
    });

    const result = await javascriptTool.execute({ code: 'return document.title;', tabId: 42 });
    expect(result.isError).toBe(false);
    const payload = JSON.parse((result.content[0] as { text: string }).text);

    expect(payload.result).toBe('{"name":"literal"}');
    expect(payload.resultValue).toBeUndefined();
    expect(payload.resultMeta).toMatchObject({ valueType: 'string' });
  });

  it('encodes the actual CDP expression result and reports observed URL changes', async () => {
    let currentUrl = tab.url;
    vi.spyOn(chrome.tabs, 'get').mockImplementation(async () => ({ ...tab, url: currentUrl }));
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_tab, _owner, fn) => fn());
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(async (_tab, method, args) => {
      if (method !== 'Runtime.evaluate') return {};
      const value = await (0, eval)(String(args?.expression));
      currentUrl = 'https://example.com/changed';
      return { result: { value: JSON.parse(JSON.stringify(value)) } };
    });

    const response = await javascriptTool.execute({
      code: 'return await Promise.resolve({ map: new Map(), list: Array("201" - "0").fill(true), nested: {}, big: BigInt("123") });',
      tabId: 42,
    });
    expect(response.isError).toBe(false);
    const payload = JSON.parse((response.content[0] as { text: string }).text);
    expect(payload).toMatchObject({
      resultValue: { map: '[Map]', nested: {}, big: '123n' },
      resultMeta: {
        valueType: 'object',
        structuralTruncated: true,
        capsHit: ['array'],
        unsupportedType: 'Map',
      },
      previousUrl: tab.url,
      currentUrl,
      urlChanged: true,
    });
    expect(payload.resultValue.list).toHaveLength(200);
    expect(payload.truncated).toBeUndefined();
    expect(payload.chainedSnapshot).toBeUndefined();
  });

  it('never replays root JavaScript through scripting after Runtime.evaluate was dispatched', async () => {
    let sideEffects = 0;
    let scriptingRuns = 0;
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_tab, _owner, fn) => fn());
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(async (_tab, method) => {
      if (method !== 'Runtime.evaluate') return {};
      sideEffects++;
      throw new Error('Another debugger is already attached');
    });
    (chrome as unknown as { scripting: unknown }).scripting = {
      executeScript: vi.fn(async () => {
        scriptingRuns++;
        return [{ result: { ok: true, value: 'replayed' } }];
      }),
    };

    const result = await javascriptTool.execute({ tabId: 42, code: 'return 1;' });
    const payload = JSON.parse((result.content[0] as { text: string }).text);

    expect(result.isError).toBe(true);
    expect(sideEffects).toBe(1);
    expect(scriptingRuns).toBe(0);
    expect(payload).toMatchObject({
      status: 'unknown',
      outcome: 'unknown',
      retry: false,
      engine: 'cdp',
    });
  });

  it('reports a missing root Runtime.evaluate receipt as unknown without replaying', async () => {
    let scriptingRuns = 0;
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_tab, _owner, fn) => fn());
    vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({});
    (chrome as unknown as { scripting: unknown }).scripting = {
      executeScript: vi.fn(async () => {
        scriptingRuns++;
        return [{ result: { ok: true, value: 'replayed' } }];
      }),
    };

    const result = await javascriptTool.execute({ tabId: 42, code: 'return 1;' });
    const payload = JSON.parse((result.content[0] as { text: string }).text);

    expect(result.isError).toBe(true);
    expect(scriptingRuns).toBe(0);
    expect(payload).toMatchObject({
      status: 'unknown',
      outcome: 'unknown',
      retry: false,
      engine: 'cdp',
    });
  });

  it('reports a root Runtime.evaluate timeout after dispatch as unknown', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_tab, _owner, fn) => fn());
    vi.spyOn(cdpSessionManager, 'sendCommand').mockRejectedValue(
      Object.assign(new Error('Runtime.evaluate timed out'), { name: 'TimeoutError' }),
    );

    const result = await javascriptTool.execute({ tabId: 42, code: 'return 1;' });
    const payload = JSON.parse((result.content[0] as { text: string }).text);

    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({
      status: 'unknown',
      outcome: 'unknown',
      retry: false,
      engine: 'cdp',
      error: { kind: 'timeout' },
    });
  });

  it('reports a scripting timeout after injection as unknown', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached'),
    );
    (chrome as unknown as { scripting: unknown }).scripting = {
      executeScript: vi.fn(() => new Promise(() => {})),
    };

    const result = await javascriptTool.execute({ tabId: 42, code: 'return 1;', timeoutMs: 5 });
    const payload = JSON.parse((result.content[0] as { text: string }).text);

    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({
      status: 'unknown',
      outcome: 'unknown',
      retry: false,
      engine: 'scripting',
      error: { kind: 'timeout' },
    });
  });

  it('reports a scripting renderer rejection after injection as unknown', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached'),
    );
    (chrome as unknown as { scripting: unknown }).scripting = {
      executeScript: vi.fn().mockRejectedValue(new Error('Frame was removed after dispatch')),
    };
    const result = await javascriptTool.execute({ tabId: 42, code: 'return 1;' });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
      success: false,
      status: 'unknown',
      outcome: 'unknown',
      retry: false,
    });
    expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(1);
  });

  it('does not mark an assertTabInjectable failure before scripting dispatch as unknown', async () => {
    vi.mocked(chrome.tabs.get).mockResolvedValue({
      id: 42,
      url: 'chrome://settings/',
    } as chrome.tabs.Tab);
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached'),
    );
    (chrome as unknown as { scripting: unknown }).scripting = {
      executeScript: vi.fn(),
    };

    const result = await javascriptTool.execute({ tabId: 42, code: 'return 1;' });
    const payload = JSON.parse((result.content[0] as { text: string }).text);

    expect(result.isError).toBe(true);
    expect(payload.status).toBeUndefined();
    expect(payload.outcome).toBeUndefined();
    expect(payload.retry).toBeUndefined();
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });
});

describe('JavaScriptTool restricted-URL guard (D-14)', () => {
  it('rejects chrome:// tabs before any CDP evaluation', async () => {
    vi.spyOn(chrome.tabs, 'get').mockResolvedValue({
      id: 7,
      url: 'chrome://settings/',
    } as chrome.tabs.Tab);
    const sendCommand = vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({});

    const res = await javascriptTool.execute({ code: 'document.title', tabId: 7 });

    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain(
      'Cannot operate on this browser internal page',
    );
    expect(sendCommand).not.toHaveBeenCalled();
  });
});

describe('scoped :has-text polyfill (D-15)', () => {
  const evaluate = (code: string) => (0, eval)(wrapUserCode(code)) as Promise<unknown>;

  it('keeps :has-text working during evaluation and restores prototypes afterwards', async () => {
    document.body.innerHTML = '<button id="confirm">Confirm Order</button>';
    const origDocQS = Document.prototype.querySelector;
    const origDocQSA = Document.prototype.querySelectorAll;
    const origElQS = Element.prototype.querySelector;
    const origElQSA = Element.prototype.querySelectorAll;

    const result = await evaluate(`
      const btn = document.querySelector('button:has-text("Confirm Order")');
      const all = document.querySelectorAll('button:has-text("Confirm")');
      return { id: btn ? btn.id : null, count: all.length };
    `);

    expect(result).toEqual({ id: 'confirm', count: 1 });
    expect(Document.prototype.querySelector).toBe(origDocQS);
    expect(Document.prototype.querySelectorAll).toBe(origDocQSA);
    expect(Element.prototype.querySelector).toBe(origElQS);
    expect(Element.prototype.querySelectorAll).toBe(origElQSA);
    expect(
      (Document.prototype as { __mcpHasTextPatched?: boolean }).__mcpHasTextPatched,
    ).toBeUndefined();
  });

  it('restores prototypes when user code throws and reinstalls on the next evaluation', async () => {
    const origDocQS = Document.prototype.querySelector;

    await expect(evaluate('throw new Error("boom");')).rejects.toThrow('boom');
    expect(Document.prototype.querySelector).toBe(origDocQS);

    document.body.innerHTML = '<button>Confirm Order</button>';
    const result = await evaluate(`
      return document.querySelector('button:has-text("Confirm Order")') ? 'ok' : 'missing';
    `);
    expect(result).toBe('ok');
    expect(Document.prototype.querySelector).toBe(origDocQS);
  });
});

describe('evaluation-local helper teardown (PR6 comment 4301519598)', () => {
  const evaluate = (code: string) => (0, eval)(wrapUserCode(code)) as Promise<unknown>;

  const resetPageGlobals = () => {
    delete (globalThis as { __mcp?: unknown }).__mcp;
    delete (globalThis as { __mcpHasTextPolyfill?: unknown }).__mcpHasTextPolyfill;
  };

  afterEach(() => {
    resetPageGlobals();
    document.body.innerHTML = '';
  });

  it('does not touch a page-owned globalThis.__mcp value or its descriptor', async () => {
    const pageOwned = { fromPage: true };
    Object.defineProperty(globalThis, '__mcp', {
      value: pageOwned,
      writable: true,
      enumerable: false,
      configurable: true,
    });

    const result = await evaluate(`
      return {
        duringEval: globalThis.__mcp === undefined ? 'overwritten' : 'untouched',
        helperWorks: typeof mcp.get === 'function',
      };
    `);

    expect(result).toEqual({ duringEval: 'untouched', helperWorks: true });
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, '__mcp');
    expect(descriptor?.value).toBe(pageOwned);
    expect(descriptor?.writable).toBe(true);
    expect(descriptor?.enumerable).toBe(false);
    expect(descriptor?.configurable).toBe(true);
  });

  it('keeps page-owned __mcp and restores prototypes when evaluation throws', async () => {
    const pageOwned = { fromPage: true };
    (globalThis as Record<string, unknown>).__mcp = pageOwned;
    const origDocQS = Document.prototype.querySelector;

    await expect(evaluate('throw new Error("boom");')).rejects.toThrow('boom');

    expect((globalThis as { __mcp?: unknown }).__mcp).toBe(pageOwned);
    expect(Document.prototype.querySelector).toBe(origDocQS);
    expect((globalThis as { __mcpHasTextPolyfill?: unknown }).__mcpHasTextPolyfill).toBeUndefined();
  });

  it('lets overlapping evaluations clean up only their own polyfill install', async () => {
    document.body.innerHTML = '<button id="confirm">Confirm Order</button>';
    const origDocQS = Document.prototype.querySelector;
    const origDocQSA = Document.prototype.querySelectorAll;
    const origElQS = Element.prototype.querySelector;
    const origElQSA = Element.prototype.querySelectorAll;

    const first = evaluate(`
      const found = document.querySelector('button:has-text("Confirm Order")')?.id;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { found, stillPatchedAfterSecondEnded: !!globalThis.__mcpHasTextPolyfill };
    `);
    const second = evaluate(`
      await new Promise((resolve) => setTimeout(resolve, 10));
      return document.querySelector('button:has-text("Confirm Order")')?.id ?? null;
    `);

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toEqual({ found: 'confirm', stillPatchedAfterSecondEnded: true });
    expect(secondResult).toBe('confirm');
    expect(Document.prototype.querySelector).toBe(origDocQS);
    expect(Document.prototype.querySelectorAll).toBe(origDocQSA);
    expect(Element.prototype.querySelector).toBe(origElQS);
    expect(Element.prototype.querySelectorAll).toBe(origElQSA);
    expect((globalThis as { __mcpHasTextPolyfill?: unknown }).__mcpHasTextPolyfill).toBeUndefined();
  });

  it('restores the page prototypes after the last overlapping evaluation ends', async () => {
    const origDocQS = Document.prototype.querySelector;
    const first = evaluate('await new Promise((resolve) => setTimeout(resolve, 30)); return 1;');
    const second = evaluate('await new Promise((resolve) => setTimeout(resolve, 10)); return 2;');

    await Promise.all([first, second]);
    expect(Document.prototype.querySelector).toBe(origDocQS);
    expect((globalThis as { __mcpHasTextPolyfill?: unknown }).__mcpHasTextPolyfill).toBeUndefined();
  });

  it('leaves a page-owned __mcpHasTextPolyfill value and descriptor untouched', async () => {
    const pageOwned = { fromPage: true };
    Object.defineProperty(globalThis, '__mcpHasTextPolyfill', {
      value: pageOwned,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    const origDocQS = Document.prototype.querySelector;
    document.body.innerHTML = '<button id="confirm">Confirm Order</button>';

    const result = await evaluate(`
      return {
        duringEval: globalThis.__mcpHasTextPolyfill === undefined ? 'missing' : 'untouched',
        helperQuery: mcp.query('button:has-text("Confirm Order")')?.id ?? null,
      };
    `);

    expect(result).toEqual({ duringEval: 'untouched', helperQuery: 'confirm' });
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, '__mcpHasTextPolyfill');
    expect(descriptor?.value).toBe(pageOwned);
    expect(descriptor?.writable).toBe(true);
    expect(descriptor?.enumerable).toBe(false);
    expect(descriptor?.configurable).toBe(true);
    expect(Document.prototype.querySelector).toBe(origDocQS);
  });

  it('does not adopt a duck-typed page-owned __mcpHasTextPolyfill (numeric count + callable docQS)', async () => {
    // Same shape as BrowserPaw's marker but without the ownership token: a page
    // value with count 0 and missing docQSA/elQS/elQSA must not be mutated,
    // restored from, or deleted.
    const pageOwned = { count: 0, docQS: () => null };
    Object.defineProperty(globalThis, '__mcpHasTextPolyfill', {
      value: pageOwned,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    const origDocQS = Document.prototype.querySelector;
    document.body.innerHTML = '<button id="confirm">Confirm Order</button>';

    const result = await evaluate(`
      return {
        duringEval: globalThis.__mcpHasTextPolyfill === undefined ? 'missing' : 'untouched',
        helperQuery: mcp.query('button:has-text("Confirm Order")')?.id ?? null,
      };
    `);

    expect(result).toEqual({ duringEval: 'untouched', helperQuery: 'confirm' });
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, '__mcpHasTextPolyfill');
    expect(descriptor?.value).toBe(pageOwned);
    expect(pageOwned.count).toBe(0);
    expect(Document.prototype.querySelector).toBe(origDocQS);
  });

  it('leaves a non-writable page-owned __mcpHasTextPolyfill intact and unpatched', async () => {
    const pageOwned = { fromPage: true };
    Object.defineProperty(globalThis, '__mcpHasTextPolyfill', {
      value: pageOwned,
      writable: false,
      enumerable: false,
      configurable: true,
    });
    const origDocQS = Document.prototype.querySelector;
    document.body.innerHTML = '<button id="confirm">Confirm Order</button>';

    const result = await evaluate(`
      return mcp.query('button:has-text("Confirm Order")')?.id ?? null;
    `);

    expect(result).toBe('confirm');
    expect((globalThis as { __mcpHasTextPolyfill?: unknown }).__mcpHasTextPolyfill).toBe(pageOwned);
    expect(Document.prototype.querySelector).toBe(origDocQS);
  });
});

describe('D-15 scripting fallback teardown', () => {
  const tab = { id: 42, url: 'https://example.com/' } as chrome.tabs.Tab;
  const prototypeOriginals = () => ({
    docQS: Document.prototype.querySelector,
    docQSA: Document.prototype.querySelectorAll,
    elQS: Element.prototype.querySelector,
    elQSA: Element.prototype.querySelectorAll,
  });
  const expectPrototypesRestored = () => {
    const orig = prototypeOriginals();
    expect(Document.prototype.querySelector).toBe(orig.docQS);
    expect(Document.prototype.querySelectorAll).toBe(orig.docQSA);
    expect(Element.prototype.querySelector).toBe(orig.elQS);
    expect(Element.prototype.querySelectorAll).toBe(orig.elQSA);
    expect((globalThis as { __mcp?: unknown }).__mcp).toBeUndefined();
    expect((globalThis as { __mcpHasTextPolyfill?: unknown }).__mcpHasTextPolyfill).toBeUndefined();
  };

  let executeScript: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.spyOn(chrome.tabs, 'get').mockResolvedValue(tab);
    // Fail at the attach boundary, before any CDP command is dispatched.
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached to this target'),
    );
    // Run the real injected function in this realm, as chrome.scripting.executeScript would.
    executeScript = vi.fn(
      async (opts: { func: (...a: unknown[]) => unknown; args?: unknown[] }) => [
        { result: await opts.func(...(opts.args ?? [])) },
      ],
    );
    (chrome as unknown as { scripting: unknown }).scripting = { executeScript };
    document.body.innerHTML = '<button id="confirm">Confirm Order</button>';
  });

  afterEach(() => {
    delete (chrome as unknown as { scripting?: unknown }).scripting;
    delete (globalThis as { __mcp?: unknown }).__mcp;
    delete (globalThis as { __mcpHasTextPolyfill?: unknown }).__mcpHasTextPolyfill;
    document.body.innerHTML = '';
  });

  it('restores prototypes and global markers after a successful scripting fallback run', async () => {
    const orig = prototypeOriginals();
    const res = await javascriptTool.execute({
      tabId: 42,
      code: `
        const btn = document.querySelector('button:has-text("Confirm Order")');
        return {
          found: btn ? btn.id : null,
          polyfillActiveDuringEval: !!globalThis.__mcpHasTextPolyfill,
          pageGlobalsUntouched: !('__mcp' in globalThis),
        };
      `,
    });

    // No numeric literal in the code, so no bridge is stamped: one evaluation only.
    expect(executeScript).toHaveBeenCalledTimes(1);
    expect(res.isError).toBe(false);
    const payload = JSON.parse((res.content[0] as { text: string }).text);
    expect(payload.engine).toBe('scripting');
    expect(JSON.parse(payload.result)).toEqual({
      found: 'confirm',
      polyfillActiveDuringEval: true,
      pageGlobalsUntouched: true,
    });
    expect(payload.resultValue).toEqual(JSON.parse(payload.result));

    expect(Document.prototype.querySelector).toBe(orig.docQS);
    expect(Document.prototype.querySelectorAll).toBe(orig.docQSA);
    expect(Element.prototype.querySelector).toBe(orig.elQS);
    expect(Element.prototype.querySelectorAll).toBe(orig.elQSA);
    expect((globalThis as { __mcp?: unknown }).__mcp).toBeUndefined();
    expect((globalThis as { __mcpHasTextPolyfill?: unknown }).__mcpHasTextPolyfill).toBeUndefined();
  });

  it('restores prototypes and global markers when the injected user code throws', async () => {
    const orig = prototypeOriginals();
    const res = await javascriptTool.execute({ tabId: 42, code: 'throw new Error("boom");' });

    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain('boom');

    expect(Document.prototype.querySelector).toBe(orig.docQS);
    expect(Document.prototype.querySelectorAll).toBe(orig.docQSA);
    expect(Element.prototype.querySelector).toBe(orig.elQS);
    expect(Element.prototype.querySelectorAll).toBe(orig.elQSA);
    expect((globalThis as { __mcp?: unknown }).__mcp).toBeUndefined();
    expect((globalThis as { __mcpHasTextPolyfill?: unknown }).__mcpHasTextPolyfill).toBeUndefined();
  });

  it('serializes a cyclic asynchronous scripting result with special-type diagnostics', async () => {
    const response = await javascriptTool.execute({
      tabId: 42,
      code: `
        const value = { set: new Set(), date: new Date('2026-01-01'), node: document.body };
        value.self = value;
        return await Promise.resolve(value);
      `,
    });
    expect(response.isError).toBe(false);
    const payload = JSON.parse((response.content[0] as { text: string }).text);
    expect(payload).toMatchObject({
      engine: 'scripting',
      resultMeta: { valueType: 'object', structuralTruncated: false, unsupportedType: 'Set' },
      resultValue: {
        set: '[Set]',
        date: '2026-01-01T00:00:00.000Z',
        node: '[DOM node]',
        self: '[Circular]',
      },
    });
  });

  it('reinstalls the polyfill on the next scripting fallback run', async () => {
    await javascriptTool.execute({ tabId: 42, code: 'throw new Error("boom");' });
    expectPrototypesRestored();

    const res = await javascriptTool.execute({
      tabId: 42,
      code: `return document.querySelector('button:has-text("Confirm Order")') ? 'ok' : 'missing';`,
    });
    expect(res.isError).toBe(false);
    const payload = JSON.parse((res.content[0] as { text: string }).text);
    // String results are emitted verbatim by the output formatter.
    expect(payload.result).toBe('ok');
    expectPrototypesRestored();
  });
});

describe('snapshot index bridge across the execution world (PR6 comment 4310322679)', () => {
  const tab = { id: 42, url: 'https://example.com/' } as chrome.tabs.Tab;
  const snapshotSymbol = Symbol.for('__browser_use_last_snapshot_type__');
  const indexMapSymbol = Symbol.for('__browser_use_isolated_index_map__');
  const ISOLATED_KEYS = [
    '__pawFast',
    '__clawFast',
    '__MCP_INDEX_MAP__',
    snapshotSymbol,
    indexMapSymbol,
  ] as const;
  let executeScript: ReturnType<typeof vi.fn>;
  let world: 'MAIN' | 'ISOLATED';

  // Run `fn` with the isolated-world globals hidden, as the MAIN world sees them.
  const inPageWorld = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    const saved = ISOLATED_KEYS.map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key as any),
    ]);
    for (const key of ISOLATED_KEYS) delete (globalThis as any)[key];
    try {
      return await fn();
    } finally {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key as any, descriptor);
      }
    }
  };

  beforeEach(() => {
    document.body.innerHTML = '<button id="fast-target">Fast</button>';
    (globalThis as Record<string, unknown>).__pawFast = {
      actionElements: new Map<string | number, Element>([
        [1, document.getElementById('fast-target')],
      ]),
    };
    (globalThis as Record<string | symbol, unknown>)[snapshotSymbol] = 'fast';
    (globalThis as Record<string | symbol, unknown>)[indexMapSymbol] = new Map([
      [1, document.getElementById('fast-target')],
    ]);
    vi.spyOn(chrome.tabs, 'get').mockResolvedValue(tab);

    // executeScript lands in whichever world `world` names: the bridge stamp runs
    // isolated, the scripting-fallback evaluation runs in MAIN.
    world = 'MAIN';
    executeScript = vi.fn(async (opts: { func: (...a: any[]) => unknown; args?: unknown[] }) => {
      const run = async () => [{ result: await opts.func(...(opts.args ?? [])) }];
      return world === 'ISOLATED' ? run() : inPageWorld(run);
    });
    (chrome as unknown as { scripting: unknown }).scripting = { executeScript };
  });

  afterEach(() => {
    delete (chrome as unknown as { scripting?: unknown }).scripting;
    const g = globalThis as Record<string | symbol, unknown>;
    for (const key of ISOLATED_KEYS) delete g[key];
    delete g.__browserpawRefStamps;
    document.body.innerHTML = '';
  });

  const bridgeAttrOn = (el: Element): string | undefined =>
    [...el.attributes].map((a) => a.name).find((n) => n.startsWith('data-browserpaw-ref-'));

  it('resolves a numeric ref through the DOM stamp while the page world cannot see the map', async () => {
    // The bridge stamps through the isolated world; the evaluation runs in MAIN.
    executeScript.mockImplementation(
      async (opts: { func: (...a: any[]) => unknown; args?: unknown[] }) => {
        world = 'ISOLATED';
        try {
          return [{ result: await opts.func(...(opts.args ?? [])) }];
        } finally {
          world = 'MAIN';
        }
      },
    );
    // executeViaCdp hands the wrapped expression to CDP, evaluated here in MAIN.
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(
      async (_tab: number, method: string, params?: any) => {
        if (method !== 'Runtime.evaluate') return {};
        const value = await inPageWorld(() => (0, eval)(params.expression));
        return { result: { value } };
      },
    );

    const res = await javascriptTool.execute({ tabId: 42, code: 'return mcp.get(1)?.id;' });

    expect(res.isError).toBe(false);
    const payload = JSON.parse((res.content[0] as { text: string }).text);
    expect(payload.engine).toBe('cdp');
    // String results are emitted verbatim by the output formatter.
    expect(payload.result).toBe('fast-target');
  });

  it('does not stamp DOM references for ordinary JavaScript containing numeric data', async () => {
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(
      async (_tab: number, method: string, params?: any) => {
        if (method !== 'Runtime.evaluate') return {};
        return { result: { value: await inPageWorld(() => (0, eval)(params.expression)) } };
      },
    );
    const result = await javascriptTool.execute({
      tabId: 42,
      code: 'const input={limit:3};return {limit:input.limit,version:2};',
    });
    expect(result.isError).toBe(false);
    expect(executeScript).not.toHaveBeenCalled();
  });

  it('removes the stamp after the evaluation, even when it throws', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached to this target'),
    );

    await javascriptTool.execute({ tabId: 42, code: 'throw new Error("boom");' });

    expect(bridgeAttrOn(document.getElementById('fast-target')!)).toBeUndefined();
    expect(document.getElementById('fast-target')!.attributes).toHaveLength(1);
  });

  it('does not bridge when the code mentions no positive numeric literal', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached to this target'),
    );

    await javascriptTool.execute({ tabId: 42, code: 'return "no refs";' });

    expect(executeScript).toHaveBeenCalledTimes(1);
  });

  it('keeps the evaluation result when the tab closes before cleanup', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached to this target'),
    );
    executeScript
      .mockImplementationOnce(
        async (opts: { func: (...a: any[]) => unknown; args?: unknown[] }) => [
          { result: await opts.func(...(opts.args ?? [])) },
        ],
      )
      .mockImplementationOnce(
        async (opts: { func: (...a: any[]) => unknown; args?: unknown[] }) => [
          { result: await opts.func(...(opts.args ?? [])) },
        ],
      )
      .mockRejectedValueOnce(new Error('No tab with id: 42'));

    const res = await javascriptTool.execute({ tabId: 42, code: 'return mcp.get(1)?.id;' });

    expect(res.isError).toBe(false);
    const payload = JSON.parse((res.content[0] as { text: string }).text);
    expect(payload.engine).toBe('scripting');
  });

  it('keeps a concurrent bridge alive when an earlier evaluation cleans up', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached to this target'),
    );
    // Two evaluations interleave: the first finishes and cleans up while the second
    // is still in flight, and the second's ref must keep resolving afterwards.
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
    const secondGate = new Promise<void>((resolve) => (releaseSecond = resolve));
    let stampCount = 0;
    let evalCount = 0;
    const observed: Array<string | null> = [];
    executeScript.mockImplementation(
      async (opts: { func: (...a: any[]) => unknown; args?: unknown[]; world?: string }) => {
        if (opts.args?.length === 2) {
          stampCount++;
          return [{ result: await opts.func(...opts.args) }];
        }
        if (opts.world !== 'MAIN') {
          return [{ result: await opts.func(...(opts.args ?? [])) }];
        }
        const call = ++evalCount;
        await (call === 1 ? firstGate : secondGate);
        observed.push(
          await inPageWorld(() =>
            (0, eval)(wrapUserCode('return mcp.get(1)?.id ?? null;', String(opts.args?.[2] ?? ''))),
          ),
        );
        // The injected function must return its own { ok, value } envelope.
        return [{ result: await opts.func(...(opts.args ?? [])) }];
      },
    );

    const first = javascriptTool.execute({ tabId: 42, code: 'return mcp.get(1)?.id;' });
    await vi.waitFor(() => expect(stampCount).toBe(1));
    const second = javascriptTool.execute({ tabId: 42, code: 'return mcp.get(1)?.id;' });
    await vi.waitFor(() => expect(stampCount).toBe(2));

    releaseFirst();
    const firstRes = await first;
    // The first cleanup removed only its own stamp; the second bridge still stands.
    expect(bridgeAttrOn(document.getElementById('fast-target')!)).toBeDefined();
    releaseSecond();
    const secondRes = await second;

    expect(firstRes.isError).toBe(false);
    expect(secondRes.isError).toBe(false);
    expect(observed).toEqual(['fast-target', 'fast-target']);
    // Both cleanups ran, leaving no extension-owned attribute behind.
    expect(bridgeAttrOn(document.getElementById('fast-target')!)).toBeUndefined();
    expect(document.getElementById('fast-target')!.attributes).toHaveLength(1);
  });

  it('binds each evaluation to its own stamp instead of a shared pointer', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached to this target'),
    );
    document.body.insertAdjacentHTML('beforeend', '<button id="newer-target">Newer</button>');
    // Two overlapping evaluations whose ref 1 points at different elements: the
    // later stamp must not hijack the earlier evaluation's mcp.get(1). Both
    // evaluations are held until both bridges are live, so each resolves while the
    // other's stamp exists too.
    const observed: Array<string | null> = [];
    let stampCount = 0;
    let bothStamped!: () => void;
    const secondStamp = new Promise<void>((resolve) => (bothStamped = resolve));
    executeScript.mockImplementation(
      async (opts: { func: (...a: any[]) => unknown; args?: unknown[]; world?: string }) => {
        if (opts.args?.length === 2) {
          // Stamps are (attr, ids); cleanup is (attr).
          stampCount++;
          // The second evaluation's snapshot moved index 1 to the newer button, so
          // its stamp pass marks that element. A fast snapshot resolves through
          // __pawFast.actionElements, so the fast cache is what moves here.
          if (stampCount === 2) {
            (globalThis as any)[indexMapSymbol] = new Map([
              [1, document.getElementById('newer-target')],
            ]);
          }
          const out = [{ result: await opts.func(...opts.args) }];
          if (stampCount === 2) bothStamped();
          return out;
        }
        if (opts.world === 'MAIN') {
          const attr = String(opts.args?.[2]);
          await secondStamp;
          observed.push(
            (await inPageWorld(() =>
              (0, eval)(wrapUserCode('return mcp.get(1)?.id ?? null;', attr)),
            )) as string | null,
          );
          return [{ result: await opts.func(...(opts.args ?? [])) }];
        }
        return [{ result: await opts.func(...(opts.args ?? [])) }];
      },
    );

    const first = javascriptTool.execute({ tabId: 42, code: 'return mcp.get(1)?.id;' });
    await vi.waitFor(() => expect(stampCount).toBe(1));
    const second = javascriptTool.execute({ tabId: 42, code: 'return mcp.get(1)?.id;' });
    await Promise.all([first, second]);

    // Each helper resolved through its own stamp, not the other evaluation's.
    expect(observed.sort()).toEqual(['fast-target', 'newer-target']);
    expect(document.getElementById('fast-target')!.attributes).toHaveLength(1);
    expect(document.getElementById('newer-target')!.attributes).toHaveLength(1);
  });

  it.each(['open', 'closed'] as const)('removes stamps inside %s shadow roots', async (mode) => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached to this target'),
    );
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode });
    const inner = document.createElement('button');
    inner.id = 'shadow-target';
    shadow.appendChild(inner);
    document.body.appendChild(host);
    (globalThis as Record<string | symbol, unknown>)[indexMapSymbol] = new Map([[2, inner]]);

    await javascriptTool.execute({ tabId: 42, code: 'return mcp.get(2)?.id;' });

    // Cleanup removes the exact elements the stamping pass marked, so a closed
    // root (unreachable by any page-level query) is cleaned too.
    expect(inner.attributes).toHaveLength(1);
    expect(inner.id).toBe('shadow-target');
  });

  it('charges bridge setup to the tool deadline instead of granting a fresh one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const cdp = vi
        .spyOn(cdpSessionManager, 'withSession')
        .mockRejectedValue(new Error('Another debugger is already attached to this target'));
      // The bridge injection never settles, as with an open native dialog; the
      // evaluation itself would answer at once if it ever ran.
      executeScript.mockImplementation((opts: { args?: unknown[] }) =>
        opts.args?.length === 2
          ? new Promise(() => {})
          : Promise.resolve([{ result: { ok: true, value: 'done' } }]),
      );

      const pending = javascriptTool.execute({
        tabId: 42,
        code: 'return mcp.get(1);',
        timeoutMs: 500,
      });
      // Bridge gives up at the single deadline (500); the remaining budget for the
      // evaluation is already spent, so the call cannot wait another 500.
      await vi.advanceTimersByTimeAsync(600);

      const res = await pending;
      expect(res.isError).toBe(true);
      expect((res.content[0] as { text: string }).text).toContain('timed out');
      expect(cdp).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('findings 1 & 2 regression: unified index resolution & subframe targeting', () => {
  const tab = { id: 42, url: 'https://example.com/' } as chrome.tabs.Tab;
  const indexMapSymbol = Symbol.for('__browser_use_isolated_index_map__');
  let executeScript: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    document.body.innerHTML = '';
    vi.spyOn(chrome.tabs, 'get').mockResolvedValue(tab);
    executeScript = vi.fn(async (opts: { func: (...a: any[]) => unknown; args?: unknown[] }) => [
      { result: await opts.func(...(opts.args ?? [])) },
    ]);
    (chrome as unknown as { scripting: unknown }).scripting = { executeScript };
  });

  afterEach(() => {
    delete (chrome as unknown as { scripting?: unknown }).scripting;
    delete (globalThis as any)[indexMapSymbol];
    delete (globalThis as any).__browserpawRefStamps;
    document.body.innerHTML = '';
  });

  it('resolves large monotonic indexes (>= 2^24) with e-prefix, ref-prefix, and numeric formats', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached to this target'),
    );
    const largeId = 16777218; // 2^24 + 2
    document.body.innerHTML = '<button id="large-target">Large</button>';
    (globalThis as any)[indexMapSymbol] = new Map([
      [largeId, document.getElementById('large-target')],
    ]);

    // Test with 'e' prefix
    const resE = await javascriptTool.execute({
      tabId: 42,
      code: 'return mcp.get("e16777218")?.id;',
    });
    expect(resE.isError).toBe(false);
    expect(JSON.parse((resE.content[0] as { text: string }).text).result).toBe('large-target');

    // Test with 'ref_' prefix
    const resRef = await javascriptTool.execute({
      tabId: 42,
      code: 'return mcp.get("ref_16777218")?.id;',
    });
    expect(resRef.isError).toBe(false);
    expect(JSON.parse((resRef.content[0] as { text: string }).text).result).toBe('large-target');

    // Test with number
    const resNum = await javascriptTool.execute({
      tabId: 42,
      code: 'return mcp.get(16777218)?.id;',
    });
    expect(resNum.isError).toBe(false);
    expect(JSON.parse((resNum.content[0] as { text: string }).text).result).toBe('large-target');
  });

  it('rejects forged data-mcp-idx attributes when element is not in isolated index map', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached to this target'),
    );
    document.body.innerHTML = '<button id="fake-target" data-mcp-idx="42">Fake</button>';
    // Index 42 is deliberately not in indexMapSymbol

    for (const token of [42, '42', 'e42', 'ref_42']) {
      const code =
        typeof token === 'string'
          ? `return mcp.get("${token}")?.id ?? null;`
          : `return mcp.get(${token})?.id ?? null;`;
      const res = await javascriptTool.execute({ tabId: 42, code });
      expect(res.isError).toBe(false);
      expect(JSON.parse((res.content[0] as { text: string }).text).result).toBe('null');
    }
  });

  it('does not stamp disconnected elements, cross-document elements, or expired WeakRefs, and refuses forged attributes', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached to this target'),
    );
    const disconnectedEl = document.createElement('button');
    disconnectedEl.id = 'disconnected-target';

    const otherDoc = document.implementation.createHTMLDocument('other');
    const crossDocEl = otherDoc.createElement('button');
    crossDocEl.id = 'cross-doc-target';
    otherDoc.body.appendChild(crossDocEl);

    const expiredFakeEl = document.createElement('button');
    expiredFakeEl.id = 'expired-target';
    expiredFakeEl.setAttribute('data-mcp-idx', '12');
    document.body.appendChild(expiredFakeEl);

    (globalThis as any)[indexMapSymbol] = new Map([
      [10, disconnectedEl],
      [11, crossDocEl],
      [12, { deref: () => undefined }],
      [13, new WeakRef(document.createElement('div'))],
    ]);

    const resDisc = await javascriptTool.execute({
      tabId: 42,
      code: 'return mcp.get(10)?.id ?? null;',
    });
    expect(resDisc.isError).toBe(false);
    expect(JSON.parse((resDisc.content[0] as { text: string }).text).result).toBe('null');

    const resCross = await javascriptTool.execute({
      tabId: 42,
      code: 'return mcp.get(11)?.id ?? null;',
    });
    expect(resCross.isError).toBe(false);
    expect(JSON.parse((resCross.content[0] as { text: string }).text).result).toBe('null');

    const resExpired = await javascriptTool.execute({
      tabId: 42,
      code: 'return mcp.get("e12")?.id ?? null;',
    });
    expect(resExpired.isError).toBe(false);
    expect(JSON.parse((resExpired.content[0] as { text: string }).text).result).toBe('null');
  });

  it('precisely targets the frame when an attach conflict requires scripting fallback', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValueOnce(
      new Error('Another debugger is already attached'),
    );
    document.body.innerHTML = '<button id="subframe-btn">Sub</button>';
    (globalThis as any)[indexMapSymbol] = new Map([[99, document.getElementById('subframe-btn')]]);

    const targetCalls: Array<chrome.scripting.InjectionTarget> = [];
    executeScript.mockImplementation(
      async (opts: {
        target: chrome.scripting.InjectionTarget;
        func: (...a: any[]) => unknown;
        args?: unknown[];
      }) => {
        targetCalls.push(opts.target);
        return [{ result: await opts.func(...(opts.args ?? [])) }];
      },
    );

    const res = await javascriptTool.execute({
      tabId: 42,
      frameId: 105,
      code: 'return mcp.get(99)?.id;',
    });

    expect(res.isError).toBe(false);
    expect(JSON.parse((res.content[0] as { text: string }).text).result).toBe('subframe-btn');

    // Verify all executeScript calls (stamping, execution, cleanup) targeted frameId: 105
    expect(targetCalls.length).toBeGreaterThanOrEqual(3);
    for (const target of targetCalls) {
      expect(target).toEqual({ tabId: 42, frameIds: [105] });
      expect((target as any).allFrames).toBeUndefined();
    }
    const subBtn = document.getElementById('subframe-btn')!;
    expect(
      [...subBtn.attributes].filter((a) => a.name.startsWith('data-browserpaw-ref-')),
    ).toHaveLength(0);
  });

  it('resolves elements inside open shadow root via mcp.get and cleans them up', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached to this target'),
    );
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const inner = document.createElement('button');
    inner.id = 'open-shadow-target';
    shadow.appendChild(inner);
    document.body.appendChild(host);

    (globalThis as any)[indexMapSymbol] = new Map([[50, inner]]);

    const res = await javascriptTool.execute({
      tabId: 42,
      code: 'return mcp.get(50)?.id;',
    });

    expect(res.isError).toBe(false);
    expect(JSON.parse((res.content[0] as { text: string }).text).result).toBe('open-shadow-target');
    expect(inner.attributes).toHaveLength(1);
  });
});

describe('MV3 CSP-safe code analysis & synchronous scripting fallback', () => {
  const tab = { id: 42, url: 'https://example.com/' } as chrome.tabs.Tab;

  beforeEach(() => {
    vi.spyOn(chrome.tabs, 'get').mockResolvedValue(tab);
  });

  afterEach(() => {
    delete (chrome as unknown as { scripting?: unknown }).scripting;
    vi.restoreAllMocks();
  });

  it('detects single expressions and single var declarations without invoking Function/AsyncFunction', () => {
    // Expressions containing semicolons in strings, regexes, templates, or nested IIFEs
    expect(detectSingleExpression('"https://example.com;test"; // trailing comment')).toBe(
      '"https://example.com;test"',
    );
    expect(detectSingleExpression('(() => { const x = 1; return x + 2; })()')).toBe(
      '(() => { const x = 1; return x + 2; })()',
    );
    expect(detectSingleExpression('{ return: 1, class: "btn" }')).toBe(
      '{ return: 1, class: "btn" }',
    );
    expect(detectSingleExpression('/a;b/gi.test("a;b")')).toBe('/a;b/gi.test("a;b")');
    expect(detectSingleExpression('`a;${1 + 2};b`')).toBe('`a;${1 + 2};b`');
    expect(detectSingleExpression('async (x) => { const y = await x; return y; }')).toBe(
      'async (x) => { const y = await x; return y; }',
    );

    // Multi-statement sequences (including ASI without semicolons) must NOT be wrapped as single expressions
    expect(detectSingleExpression('x = 1\ny = 2')).toBeNull();
    expect(detectSingleExpression('foo()\nbar()')).toBeNull();
    expect(detectSingleExpression('a++\nb++')).toBeNull();
    expect(detectSingleExpression('a\n++b')).toBeNull();
    expect(detectSingleExpression('{ const x = 1; return x; }')).toBeNull();
    expect(detectSingleExpression('label: foo()')).toBeNull();

    // Single var declaration auto-returns without needing AsyncFunction syntax checks
    const declWrapped = wrapUserCode('const items = [1, 2, 3]; // list');
    expect(declWrapped).toContain('const items = [1, 2, 3]; // list\nreturn items;\n');

    // Multi-statement starting with var declaration must NOT append auto-return of first var
    const multiDeclWrapped = wrapUserCode('const x = 10;\nconst y = 20;\nreturn x + y;');
    expect(multiDeclWrapped).not.toContain('\nreturn x;\n');
    expect(multiDeclWrapped).toContain('return x + y;');

    const multiLetWrapped = wrapUserCode('let x = 1;\nx++;');
    expect(multiLetWrapped).not.toContain('\nreturn x;\n');
  });

  it('uses a synchronous executeScript func and polls async results without awaiting an async func', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached to this target'),
    );

    // Simulate Chrome 150 behavior: if an injected func returns a Promise, result becomes undefined!
    const executeScript = vi.fn(
      async (opts: { func: (...a: any[]) => unknown; args?: unknown[] }) => {
        const raw = opts.func(...(opts.args ?? []));
        const isPromiseLike =
          raw !== null &&
          (typeof raw === 'object' || typeof raw === 'function') &&
          typeof (raw as { then?: unknown }).then === 'function';
        return [{ result: isPromiseLike ? undefined : raw }];
      },
    );
    (chrome as unknown as { scripting: unknown }).scripting = { executeScript };

    // 1. Synchronous single-expression evaluation completes in one turn
    const syncRes = await javascriptTool.execute({
      tabId: 42,
      code: '21 * 2',
    });
    expect(syncRes.isError).toBe(false);
    expect(JSON.parse((syncRes.content[0] as { text: string }).text).result).toBe('42');
    expect(executeScript).toHaveBeenCalledTimes(1);

    // 2. Async top-level await evaluation starts synchronously and polls until settled
    executeScript.mockClear();
    const asyncRes = await javascriptTool.execute({
      tabId: 42,
      code: 'const val = await new Promise((resolve) => setTimeout(() => resolve("async-ok"), 15));\nreturn val;',
    });
    expect(asyncRes.isError).toBe(false);
    expect(JSON.parse((asyncRes.content[0] as { text: string }).text).result).toBe('async-ok');
    expect(executeScript.mock.calls.length).toBeGreaterThanOrEqual(2);
    // Ensure none of the injected funcs are AsyncFunction instances
    for (const [opts] of executeScript.mock.calls) {
      expect(opts.func.constructor.name).toBe('Function');
    }
    // Ensure no __pawEval_ slot leaked on globalThis
    const leakedSlots = Object.keys(globalThis).filter((key) => key.startsWith('__pawEval_'));
    expect(leakedSlots).toEqual([]);
  });

  it('surfaces an actionable strict-CSP hint when scripting fallback hits EvalError', async () => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached to this target'),
    );

    const executeScript = vi.fn(async () => [
      {
        result: {
          ok: false,
          error: {
            name: 'EvalError',
            message:
              "Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script in the following Content Security Policy directive.",
          },
        },
      },
    ]);
    (chrome as unknown as { scripting: unknown }).scripting = { executeScript };

    const res = await javascriptTool.execute({ tabId: 42, code: 'document.title' });
    expect(res.isError).toBe(true);
    const text = (res.content[0] as { text: string }).text;
    expect(text).toContain('Content Security Policy');
    expect(text).toContain('CDP Runtime.evaluate');
  });
});
