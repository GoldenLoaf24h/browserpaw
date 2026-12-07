import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_MARKDOWN_MAX_CHARS,
  getMarkdownTool,
} from '../entrypoints/background/tools/browser/get-markdown';
import * as inPageEngine from '../entrypoints/background/tools/browser/in-page-engine';
import { inPageExtractMarkdown } from '../entrypoints/background/tools/browser/dom-indexer/semantic-markdown';
import {
  buildSemanticSignatureKey,
  computeSemanticSignatures,
  inPageResolveSemanticRef,
  normalizeSemanticKeyPart,
  normalizeSemanticName,
} from '../entrypoints/background/tools/browser/dom-indexer/semantic-refs';
import {
  getIsolatedIndexMap,
  inPageDOMPruner,
} from '../entrypoints/background/tools/browser/dom-indexer';
import { isSensitiveFieldDescriptor } from '../entrypoints/background/tools/browser/dom-indexer/standard-observation';
import { normalizeLocatorText } from '../entrypoints/background/tools/browser/dom-indexer/accessible-names';
import { fuseAccessibilityTreeIntoElements } from '../entrypoints/background/tools/browser/read-dom-ax';

type ExecResult = { frameId?: number; documentId?: string; result?: unknown; error?: string };

function mockExecuteInPage(results: ExecResult[]) {
  return vi.spyOn(inPageEngine, 'executeInPage').mockResolvedValue(results as any);
}

function mockTab(id = 1) {
  vi.spyOn(getMarkdownTool as any, 'resolveAffinityTab').mockResolvedValue({ id });
}

function textOf(result: Awaited<ReturnType<typeof getMarkdownTool.execute>>): string {
  return result.content[0].text as string;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('chrome_get_markdown multi-frame merge and character budget', () => {
  it('merges all frames by default, main frame first, deduped with clear separators', async () => {
    mockTab(1);
    const spy = mockExecuteInPage([
      { frameId: 7, result: 'Child B' },
      { frameId: 0, result: '# Main' },
      { frameId: 3, result: '   \n\t  ' },
      { frameId: 5, result: 'Child A' },
      { frameId: 9, result: '# Main' },
    ]);

    const result = await getMarkdownTool.execute({ tabId: 1 });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toEqual({ tabId: 1, allFrames: true });
    expect(result.isError).toBe(false);
    expect(result.content[0]).toMatchObject({ type: 'text' });
    expect(textOf(result)).toBe('# Main\n\n---\n\nChild A\n\n---\n\nChild B');
  });

  it('returns the main frame verbatim with no separator when there are no child frames', async () => {
    mockTab(1);
    mockExecuteInPage([{ frameId: 0, result: '# Main' }]);

    const result = await getMarkdownTool.execute({ tabId: 1 });

    expect(textOf(result)).toBe('# Main');
  });

  it('targets a single explicit frame when a valid frameId is supplied', async () => {
    mockTab(1);
    const spy = mockExecuteInPage([{ frameId: 7, result: 'Frame 7 content' }]);

    const result = await getMarkdownTool.execute({ tabId: 1, frameId: 7 });

    expect(spy.mock.calls[0][0]).toEqual({ tabId: 1, frameIds: [7] });
    expect(textOf(result)).toBe('Frame 7 content');
  });

  it('treats frameId 0 as an explicit single-frame target', async () => {
    mockTab(1);
    const spy = mockExecuteInPage([{ frameId: 0, result: '# Main' }]);

    await getMarkdownTool.execute({ tabId: 1, frameId: 0 });

    expect(spy.mock.calls[0][0]).toEqual({ tabId: 1, frameIds: [0] });
  });

  it('falls back to allFrames for a negative or fractional frameId', async () => {
    mockTab(1);
    const spy = mockExecuteInPage([{ frameId: 0, result: '# Main' }]);

    await getMarkdownTool.execute({ tabId: 1, frameId: -3 });
    expect(spy.mock.calls[0][0]).toEqual({ tabId: 1, allFrames: true });

    spy.mockClear();
    await getMarkdownTool.execute({ tabId: 1, frameId: 2.5 });
    expect(spy.mock.calls[0][0]).toEqual({ tabId: 1, allFrames: true });
  });

  it('truncates to maxChars by true Unicode characters (CJK + emoji) and stays plain text', async () => {
    mockTab(1);
    const longText = '中文内容🚀'.repeat(5000);
    mockExecuteInPage([{ frameId: 0, result: longText }]);

    const result = await getMarkdownTool.execute({ tabId: 1, maxChars: 50 });
    const text = textOf(result);

    expect(Array.from(text).length).toBeLessThanOrEqual(50);
    expect(text).toContain('...[truncated]');
    expect(result.isError).toBe(false);
    expect(result.content[0].type).toBe('text');
    expect(typeof text).toBe('string');
    expect(() => JSON.parse(text)).toThrow();
  });

  it('applies the default 100k character budget when maxChars is omitted', async () => {
    mockTab(1);
    expect(DEFAULT_MARKDOWN_MAX_CHARS).toBe(100_000);
    mockExecuteInPage([{ frameId: 0, result: 'a'.repeat(150_000) }]);

    const text = textOf(await getMarkdownTool.execute({ tabId: 1 }));

    expect(Array.from(text).length).toBeLessThanOrEqual(DEFAULT_MARKDOWN_MAX_CHARS);
    expect(text).toContain('...[truncated]');
  });

  it('ignores a non-positive maxChars and keeps small content intact', async () => {
    mockTab(1);
    mockExecuteInPage([{ frameId: 0, result: '# Small' }]);

    const text = textOf(await getMarkdownTool.execute({ tabId: 1, maxChars: 0 }));

    expect(text).toBe('# Small');
  });
});

describe('semantic markdown code-block preservation and table serialization', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('keeps fenced and inline JSON code examples while stripping SPA hydration blobs', () => {
    document.body.innerHTML = `
      <p>Before paragraph text</p>
      <pre><code>{"name":"alpha","items":[1,2,3]}</code></pre>
      <p>Inline <code>{"name":"beta"}</code> after</p>
      <div>{"$type":"Hydration","payload":"${'x'.repeat(200)}"}</div>
      <p>After paragraph text</p>
    `;

    const markdown = inPageExtractMarkdown(true, false);

    expect(markdown).toContain('{"name":"alpha","items":[1,2,3]}');
    expect(markdown).toContain('{"name":"beta"}');
    expect(markdown).toContain('Before paragraph text');
    expect(markdown).toContain('After paragraph text');
    expect(markdown).not.toContain('"$type"');
    expect(markdown).not.toContain('x'.repeat(200));
  });

  it('aligns colspan header separators with data rows and folds cell newlines / escapes pipes', () => {
    document.body.innerHTML = `
      <table>
        <thead>
          <tr><th colspan="2">Group</th><th>Notes</th></tr>
        </thead>
        <tbody>
          <tr><td>Line one
Line two</td><td>a|b</td><td>plain</td></tr>
        </tbody>
      </table>
    `;

    const markdown = inPageExtractMarkdown(true, false);
    const lines = markdown.split('\n');
    const headerLine = lines.find((line) => line.includes('Group'));
    const sepLine = lines.find((line) => /^\|\s*---/.test(line.trim()));
    const dataLine = lines.find((line) => line.includes('Line one'));

    expect(headerLine).toBe('| Group |  | Notes |');
    expect(sepLine).toBe('| --- | --- | --- |');
    expect(dataLine).toContain('Line one Line two');
    expect(dataLine).toContain('a\\|b');
    expect(dataLine).not.toContain('\n');

    const columnCount = (line: string) => line.split(/(?<!\\)\|/).length - 2;
    expect(columnCount(headerLine!)).toBe(3);
    expect(columnCount(sepLine!)).toBe(3);
    expect(columnCount(dataLine!)).toBe(3);
  });

  it('keeps ordinary tables without colspan unchanged in shape', () => {
    document.body.innerHTML = `
      <table>
        <thead><tr><th>Name</th><th>Qty</th></tr></thead>
        <tbody><tr><td>Widget</td><td>3</td></tr></tbody>
      </table>
    `;

    const markdown = inPageExtractMarkdown(true, false);

    expect(markdown).toContain('| Name | Qty |');
    expect(markdown).toContain('| --- | --- |');
    expect(markdown).toContain('| Widget | 3 |');
  });
});

describe('semantic refs NFKC normalization and case/width drift recovery', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('normalizes full-width spaces, punctuation, and ASCII variants via NFKC', () => {
    expect(normalizeSemanticName('Ｓｅａｒｃｈ\u3000（1）')).toBe('Search (1)');
    expect(normalizeSemanticName('Ａ  B')).toBe('A B');
    expect(normalizeSemanticName('  a   b\t c  ')).toBe('a b c');
    expect(normalizeSemanticKeyPart('Ｓｅａｒｃｈ')).toBe('search');
  });

  it('preserves display casing in the signature name while lowercasing only key parts', () => {
    document.body.innerHTML = '<button>Ｓｅａｒｃｈ</button>';
    const key = buildSemanticSignatureKey(document.querySelector('button')!);
    expect(key!.name).toBe('Search');
    expect(key!.baseKey).toBe('button::Search');
    expect(normalizeSemanticKeyPart(key!.name)).toBe('search');
  });

  it('assigns ordinals on the case/width-insensitive canonical form across variants', () => {
    document.body.innerHTML =
      '<button>Search</button><button>Ｓｅａｒｃｈ</button><button>search</button>';
    const buttons = Array.from(document.querySelectorAll('button'));
    const sigs = computeSemanticSignatures(buttons);

    expect(sigs.get(buttons[0])).toBe('button::Search::0');
    expect(sigs.get(buttons[1])).toBe('button::Search::1');
    expect(sigs.get(buttons[2])).toBe('button::search::2');
  });

  it('resolves a semantic ref despite case and full-width drift', () => {
    document.body.innerHTML = '<button>Ｓｅａｒｃｈ</button>';
    const button = document.querySelector('button')!;

    expect(inPageResolveSemanticRef('button::search::0')).toBe(button);
    expect(inPageResolveSemanticRef('button::Ｓｅａｒｃｈ::0')).toBe(button);
  });
});

describe('standard observation sensitive field masking', () => {
  let originalRect: typeof Element.prototype.getBoundingClientRect;
  let originalGetComputedStyle: typeof window.getComputedStyle;

  beforeEach(() => {
    originalRect = Element.prototype.getBoundingClientRect;
    originalGetComputedStyle = window.getComputedStyle;
    Element.prototype.getBoundingClientRect = function () {
      return {
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 120,
        bottom: 30,
        width: 120,
        height: 30,
        toJSON: () => ({}),
      } as DOMRect;
    };
    window.getComputedStyle = ((element: Element, pseudo?: string | null) =>
      pseudo
        ? ({ getPropertyValue: () => '' } as unknown as CSSStyleDeclaration)
        : originalGetComputedStyle(element)) as any;
    (window as any).innerWidth = 1200;
    (window as any).innerHeight = 800;
    document.body.innerHTML = '';
    getIsolatedIndexMap().clear();
    delete (globalThis as any)[Symbol.for('__browser_use_index_namespace__')];
    delete (globalThis as any)[Symbol.for('__browser_use_index_identity__')];
  });

  afterEach(() => {
    Element.prototype.getBoundingClientRect = originalRect;
    window.getComputedStyle = originalGetComputedStyle;
    document.body.innerHTML = '';
    getIsolatedIndexMap().clear();
    vi.restoreAllMocks();
  });

  it('classifies Chinese and English sensitive descriptors without masking harmless fields', () => {
    expect(isSensitiveFieldDescriptor('身份证号')).toBe(true);
    expect(isSensitiveFieldDescriptor('证件号')).toBe(true);
    expect(isSensitiveFieldDescriptor('短信验证码')).toBe(true);
    expect(isSensitiveFieldDescriptor('支付密码')).toBe(true);
    expect(isSensitiveFieldDescriptor('银行卡号')).toBe(true);
    expect(isSensitiveFieldDescriptor('验证码')).toBe(true);
    expect(isSensitiveFieldDescriptor('密码')).toBe(true);
    expect(isSensitiveFieldDescriptor('', 'password')).toBe(true);

    expect(isSensitiveFieldDescriptor('搜索关键词')).toBe(false);
    expect(isSensitiveFieldDescriptor('用户名')).toBe(false);
    expect(isSensitiveFieldDescriptor('username')).toBe(false);
    expect(isSensitiveFieldDescriptor('email')).toBe(false);
    expect(isSensitiveFieldDescriptor('title')).toBe(false);
    expect(isSensitiveFieldDescriptor('search')).toBe(false);
  });

  it('masks sensitive values while showing ordinary field values in observations', () => {
    document.body.innerHTML = `
      <input id="id-card" type="text" aria-label="身份证号" value="110101199001011234" />
      <input id="sms" type="text" aria-label="短信验证码" value="123456" />
      <input id="pay" type="password" name="pay_password" value="hunter2" />
      <input id="bank" type="text" placeholder="银行卡号" value="6222021234567890" />
      <input id="search" type="text" placeholder="搜索关键词" value="query" />
      <input id="user" type="text" name="username" value="alice" />
    `;

    const snapshot = inPageDOMPruner({ format: 'compact' });
    const byId = (id: string) =>
      snapshot.indexedElements.find((element: any) => element.attributes?.id === id) as
        { value?: string } | undefined;

    expect(byId('id-card')?.value).toBe('••••••••');
    expect(byId('sms')?.value).toBe('••••••••');
    expect(byId('pay')?.value).toBe('••••••••');
    expect(byId('bank')?.value).toBe('••••••••');
    expect(byId('search')?.value).toBe('query');
    expect(byId('user')?.value).toBe('alice');
  });

  it('preserves sensitive masking when CDP AXTree fusion updates input values', () => {
    const mergedData: any = {
      indexMap: {
        1: { frameId: 0 },
        2: { frameId: 0 },
      },
      indexedElements: [
        {
          index: 1,
          tagName: 'input',
          role: 'textbox',
          text: '身份证号',
          value: '••••••••',
          attributes: { 'aria-label': '身份证号', type: 'text' },
          frameId: 0,
        },
        {
          index: 2,
          tagName: 'input',
          role: 'textbox',
          text: '用户名',
          value: 'old',
          attributes: { name: 'username', type: 'text' },
          frameId: 0,
        },
      ],
    };
    const axNodes = [
      {
        nodeId: '1',
        role: { value: 'RootWebArea' },
        frameId: 'main',
      },
      {
        role: { value: 'textbox' },
        name: { value: '身份证号' },
        value: { value: '110101199001011234' },
        frameId: 'main',
      },
      {
        role: { value: 'textbox' },
        name: { value: '用户名' },
        value: { value: 'alice_public' },
        frameId: 'main',
      },
    ];

    fuseAccessibilityTreeIntoElements(mergedData, axNodes);
    expect(mergedData.indexedElements[0].value).toBe('••••••••');
    expect(mergedData.indexedElements[0].attributes.value).toBe('••••••••');
    expect(mergedData.indexedElements[1].value).toBe('alice_public');
  });

  it('normalizes full-width characters and compatibility spaces in locator text via NFKC', () => {
    expect(normalizeLocatorText('Ｓｅａｒｃｈ　（１）')).toBe('Search (1)');
  });
});
