import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getLastMarkdownExtractionReport,
  inPageExtractMarkdown,
} from '../entrypoints/background/tools/browser/dom-indexer/semantic-markdown';

const a11yHelperPath = path.resolve(__dirname, '../inject-scripts/accessibility-tree-helper.js');
const a11yHelperSource = fs.readFileSync(a11yHelperPath, 'utf8');

interface AccessibilityTreeResult {
  pageContent: string;
  truncated: boolean;
  truncationReason?: string;
  truncationReasons: string[];
  limits: {
    maxDepth: number;
    maxNodes: number;
    maxLineLabel: number;
    refMapLimit: number;
  };
  counts: {
    nodesVisited: number;
    nodesProcessed: number;
    depthLimitHits: number;
    maxNodesHit: boolean;
    labelTruncations: number;
    refMapEntries: number;
    refMapOmitted: number;
  };
}

function loadAccessibilityTreeHelper(): void {
  const win = window as any;
  delete win.__ACCESSIBILITY_TREE_HELPER_INITIALIZED__;
  delete win.__mcpElementMap;
  delete win.__claudeElementMap;
  delete win.__mcpRefCounter;
  delete win.__claudeRefCounter;
  delete win.__mcpElementReverseMap;
  delete win.__mcpElementReverseMapSource;
  delete win.__generateAccessibilityTree;
  (0, eval)(a11yHelperSource);
}

describe('semantic markdown main-content extraction', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('prefers main over a longer article nested in an aside', () => {
    document.body.innerHTML = `
      <aside>
        <article><p>SIDEBAR_ARTICLE ${'s'.repeat(600)}</p></article>
      </aside>
      <main><p>MAIN_CONTENT ${'m'.repeat(300)}</p></main>
    `;

    const markdown = inPageExtractMarkdown(true, true);
    const report = getLastMarkdownExtractionReport();

    expect(markdown).toContain('MAIN_CONTENT');
    expect(markdown).not.toContain('SIDEBAR_ARTICLE');
    expect(report.rootTag).toBe('main');
    expect((window as any).__mcpMarkdownTrim.rootTag).toBe('main');
  });

  it('keeps a substantial questionnaire form chosen through main', () => {
    document.body.innerHTML = `
      <main>
        <form>
          <p>QUESTIONNAIRE ${'q'.repeat(300)}</p>
          <input name="q1" />
          <input name="q2" />
          <input name="q3" />
          <input name="q4" />
          <input name="q5" />
        </form>
      </main>
    `;

    const markdown = inPageExtractMarkdown(true, true);
    const report = getLastMarkdownExtractionReport();

    expect(markdown).toContain('QUESTIONNAIRE');
    expect(report.keptFormCount).toBeGreaterThanOrEqual(1);
    expect(report.droppedFormCount).toBe(0);
  });

  it('strips a small search form from main content', () => {
    document.body.innerHTML = `
      <main>
        <article><p>ARTICLE ${'a'.repeat(300)}</p></article>
        <form role="search">
          <input type="search" name="q" placeholder="Search this site" />
        </form>
      </main>
    `;

    const markdown = inPageExtractMarkdown(true, true);
    const report = getLastMarkdownExtractionReport();

    expect(markdown).toContain('ARTICLE');
    expect(markdown).not.toContain('Search this site');
    expect(report.droppedFormCount).toBeGreaterThanOrEqual(1);
  });

  it('keeps aside and form content when fit mode is disabled', () => {
    document.body.innerHTML = `
      <aside><p>ASIDE_KEEP</p></aside>
      <form role="search"><p>FORM_KEEP</p><input type="search" name="q" /></form>
    `;

    const markdown = inPageExtractMarkdown(true, false);
    const report = getLastMarkdownExtractionReport();

    expect(markdown).toContain('ASIDE_KEEP');
    expect(markdown).toContain('FORM_KEEP');
    expect(report.rootTag).toBe('body');
    expect(report.droppedFormCount).toBe(0);
  });
});

describe('accessibility-tree-helper label semantics and truncation', () => {
  let originalGetBoundingClientRect: typeof Element.prototype.getBoundingClientRect;
  let originalOffsetWidth: PropertyDescriptor | undefined;
  let originalOffsetHeight: PropertyDescriptor | undefined;
  let originalGetComputedStyle: typeof window.getComputedStyle;

  beforeEach(() => {
    document.body.innerHTML = '';
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });

    originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;
    originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
    originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    originalGetComputedStyle = window.getComputedStyle;

    Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        x: 10,
        y: 10,
        left: 10,
        top: 10,
        right: 110,
        bottom: 40,
        width: 100,
        height: 30,
        toJSON: () => ({}),
      }),
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get: () => 100,
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get: () => 30,
    });
    Object.defineProperty(window, 'getComputedStyle', {
      configurable: true,
      value: () =>
        ({
          display: 'block',
          visibility: 'visible',
          opacity: '1',
          pointerEvents: 'auto',
        }) as CSSStyleDeclaration,
    });
  });

  afterEach(() => {
    Element.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    if (originalOffsetWidth) {
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth);
    } else {
      delete (HTMLElement.prototype as any).offsetWidth;
    }
    if (originalOffsetHeight) {
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
    } else {
      delete (HTMLElement.prototype as any).offsetHeight;
    }
    Object.defineProperty(window, 'getComputedStyle', {
      configurable: true,
      value: originalGetComputedStyle,
    });
    document.body.innerHTML = '';
  });

  it('uses live select state instead of a stale option[selected]', () => {
    document.body.innerHTML = `
      <select id="size">
        <option selected>First option</option>
        <option>Second option</option>
      </select>
    `;
    const select = document.getElementById('size') as HTMLSelectElement;
    select.options[1].selected = true;

    expect(select.selectedIndex).toBe(1);
    expect(select.options[0].hasAttribute('selected')).toBe(true);

    loadAccessibilityTreeHelper();
    const win = window as any;
    const result = win.__generateAccessibilityTree('interactive') as AccessibilityTreeResult;

    expect(result.pageContent).toContain('"Second option"');
    expect(result.pageContent).not.toContain('"First option"');
  });

  it('resolves aria-labelledby before aria-label', () => {
    document.body.innerHTML = `
      <div id="lab">Name</div>
      <button aria-labelledby="lab" aria-label="Wrong label">Fallback text</button>
    `;

    loadAccessibilityTreeHelper();
    const win = window as any;
    const result = win.__generateAccessibilityTree('interactive') as AccessibilityTreeResult;

    expect(result.pageContent).toContain('"Name"');
    expect(result.pageContent).not.toContain('Wrong label');
    expect(result.pageContent).not.toContain('Fallback text');
  });

  it('resolves aria-labelledby inside a shadow root', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML =
      '<div id="shadow-label">Shadow Name</div><button aria-labelledby="shadow-label">Fallback</button>';

    loadAccessibilityTreeHelper();
    const win = window as any;
    const result = win.__generateAccessibilityTree('interactive') as AccessibilityTreeResult;

    expect(result.pageContent).toContain('"Shadow Name"');
    expect(result.pageContent).not.toContain('"Fallback"');
  });

  it('reports max_depth when deep content is cut off', () => {
    let parent = document.body;
    for (let depth = 0; depth < 40; depth++) {
      const wrapper = document.createElement('div');
      parent.appendChild(wrapper);
      parent = wrapper;
    }
    const button = document.createElement('button');
    button.textContent = 'Too deep';
    parent.appendChild(button);

    loadAccessibilityTreeHelper();
    const win = window as any;
    const result = win.__generateAccessibilityTree('interactive') as AccessibilityTreeResult;

    expect(result.truncated).toBe(true);
    expect(result.truncationReasons).toContain('max_depth');
    expect(result.counts.depthLimitHits).toBeGreaterThan(0);
  });

  it('reports ref_map_limit when interactive refs exceed the budget', () => {
    const container = document.createElement('div');
    for (let index = 0; index < 1005; index++) {
      const button = document.createElement('button');
      button.id = `action_${index}`;
      button.textContent = `Action ${index}`;
      container.appendChild(button);
    }
    document.body.appendChild(container);

    loadAccessibilityTreeHelper();
    const win = window as any;
    const result = win.__generateAccessibilityTree('interactive') as AccessibilityTreeResult;

    expect(result.truncated).toBe(true);
    expect(result.truncationReasons).toContain('ref_map_limit');
    expect(result.counts.refMapEntries).toBe(1000);
    expect(result.counts.refMapOmitted).toBeGreaterThan(0);
  });

  it('reports max_nodes when the traversal budget is exhausted', () => {
    const container = document.createElement('div');
    for (let index = 0; index < 4010; index++) {
      const button = document.createElement('button');
      button.id = `node_${index}`;
      button.textContent = `Node ${index}`;
      container.appendChild(button);
    }
    document.body.appendChild(container);

    loadAccessibilityTreeHelper();
    const win = window as any;
    const result = win.__generateAccessibilityTree('interactive') as AccessibilityTreeResult;

    expect(result.truncated).toBe(true);
    expect(result.truncationReasons).toContain('max_nodes');
    expect(result.counts.maxNodesHit).toBe(true);
  }, 20000);
});
