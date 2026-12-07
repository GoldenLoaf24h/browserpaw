import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readStandardDOM } from '../entrypoints/background/tools/browser/read-dom-standard';
import { readFastDOM } from '../entrypoints/background/tools/browser/read-dom-fast';
import { snapshotCacheManager } from '../utils/snapshot-cache-manager';
import * as engine from '../entrypoints/background/tools/browser/in-page-engine';
import { cdpSessionManager } from '../utils/cdp-session-manager';

const TAB = { id: 501, url: 'https://x.test/', title: 'X' } as chrome.tabs.Tab & { id: number };

function installCoverageChrome(): void {
  (globalThis as any).chrome = {
    ...((globalThis as any).chrome || {}),
    webNavigation: {
      getAllFrames: vi.fn(async () => [{ frameId: 0, documentId: 'doc-0' }]),
    },
  };
}

function standardSample(overrides: Record<string, any> = {}): any {
  return {
    treeString: '[1] <button>Submit</button>',
    elementCount: 1,
    interactiveCount: 1,
    compressionRatio: 0.5,
    indexMap: { 1: { selector: 'button', tagName: 'button' } },
    indexedElements: [
      {
        index: 1,
        tagName: 'button',
        text: 'Submit',
        attributes: {},
        isInteractive: true,
        rect: { x: 0, y: 0, width: 10, height: 10 },
      },
    ],
    assets: [],
    pages_up: 0,
    pages_down: 0,
    scrollInfo: { pages_up: 0, pages_down: 0 },
    totalCandidates: 1,
    ...overrides,
  };
}

/** Build a standard sample whose tree is large enough to exceed a tiny byte budget. */
function largeStandardSample(count = 16): any {
  const indexedElements: any[] = [];
  const lines: string[] = [];
  const indexMap: Record<number, any> = {};
  for (let i = 1; i <= count; i++) {
    const text = `Row${i}-${'x'.repeat(30)}`;
    indexedElements.push({
      index: i,
      tagName: 'button',
      text,
      attributes: {},
      isInteractive: true,
      rect: { x: 0, y: 0, width: 10, height: 10 },
    });
    lines.push(`[${i}] <button>${text}</button>`);
    indexMap[i] = { selector: 'button', tagName: 'button' };
  }
  return {
    treeString: lines.join('\n'),
    elementCount: count,
    interactiveCount: count,
    compressionRatio: 0.5,
    indexMap,
    indexedElements,
    assets: [],
    pages_up: 0,
    pages_down: 0,
    scrollInfo: { pages_up: 0, pages_down: 0 },
    totalCandidates: count,
  };
}

async function runStandard(sample: any, args: Record<string, any>): Promise<any> {
  const spy = vi
    .spyOn(engine, 'executeInPage')
    .mockResolvedValue([{ frameId: 0, documentId: 'doc-0', result: sample }] as any);
  try {
    const res = await readStandardDOM(TAB, args as any);
    return JSON.parse(res.content[0].text as string);
  } finally {
    spy.mockRestore();
  }
}

function fastSample(count = 1, labelLen = 8): any {
  const actions: any[] = [];
  for (let i = 1; i <= count; i++) {
    const label = `Item${i}`.padEnd(labelLen, 'x');
    actions.push({ id: `e${i}`, node: i, kind: 'click', role: 'button', label });
  }
  return {
    url: 'https://x.test/',
    title: 'X',
    w: 800,
    h: 600,
    text: '',
    scroll: { y: 0, height: 600 },
    actions,
    structuralElements: [],
    guards: {},
    marker: [],
    page_key: [],
    omitted_actions: 0,
  };
}

async function runFast(fastData: any, args: Record<string, any>): Promise<any> {
  const spy = vi
    .spyOn(engine, 'executeInPage')
    .mockResolvedValue([{ frameId: 0, documentId: 'doc-0', result: fastData }] as any);
  try {
    const res = await readFastDOM(TAB, args as any);
    return JSON.parse(res.content[0].text as string);
  } finally {
    spy.mockRestore();
  }
}

describe('read-dom unified text diff', () => {
  beforeEach(() => {
    snapshotCacheManager.clear();
    installCoverageChrome();
    vi.spyOn(cdpSessionManager, 'sendCommand').mockRejectedValue(new Error('cdp unavailable'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    snapshotCacheManager.clear();
  });

  describe('readStandardDOM', () => {
    it('returns a unified text diff and reports unchanged on a repeat capture', async () => {
      const first = await runStandard(standardSample(), { textDiff: true });
      expect(first.diffMeta).toBeDefined();
      expect(first.diffMeta.mode).toBe('full');
      expect(first.isTextDiff).toBe(false);

      const second = await runStandard(standardSample(), { textDiff: true });
      expect(second.unchanged).toBe(true);
      expect(second.diffMeta.mode).toBe('unchanged');
    });

    it('routes diffFormat "unified" through the text diff path', async () => {
      const payload = await runStandard(standardSample(), { diffFormat: 'unified' });
      expect(payload.diffMeta).toBeDefined();
      expect(payload.indexedElements).toBeUndefined();
    });

    it('hits the stored untruncated baseline for observe -> observe --text-diff --max-chars', async () => {
      const baseline = await runStandard(standardSample(), {});
      expect(baseline.diffMeta).toBeUndefined();

      const withDiff = await runStandard(standardSample(), { textDiff: true, maxChars: 500 });
      expect(withDiff.unchanged).toBe(true);
      expect(withDiff.diffMeta.mode).toBe('unchanged');
    });

    it('truncates treeString with maxChars but keeps the untruncated baseline', async () => {
      const truncated = await runStandard(largeStandardSample(), { maxChars: 120 });
      expect(truncated.treeTruncated).toBe(true);
      expect(truncated.treeString).toContain('[truncated]');

      const diff = await runStandard(largeStandardSample(), { textDiff: true });
      expect(diff.unchanged).toBe(true);
      expect(diff.diffMeta.mode).toBe('unchanged');
    });

    it('treats deltaOnly + textDiff as a unified text diff instead of a JSON delta', async () => {
      const payload = await runStandard(standardSample(), { deltaOnly: true, textDiff: true });
      expect(payload.diffMeta).toBeDefined();
      expect(payload.isDelta).toBeUndefined();
      expect(payload.isTextDiff).toBe(false);
    });

    it('resets the text baseline on navigation invalidation', async () => {
      await runStandard(standardSample(), { textDiff: true });
      const repeat = await runStandard(standardSample(), { textDiff: true });
      expect(repeat.unchanged).toBe(true);

      snapshotCacheManager.invalidate(TAB.id, 'navigation');

      const afterNav = await runStandard(standardSample(), { textDiff: true });
      expect(afterNav.unchanged).toBeFalsy();
      expect(afterNav.diffMeta.mode).not.toBe('unchanged');
    });
  });

  describe('readFastDOM', () => {
    it('returns a unified text diff and reports unchanged on a repeat capture', async () => {
      const first = await runFast(fastSample(2), { textDiff: true });
      expect(first.diffMeta).toBeDefined();
      expect(first.diffMeta.mode).toBe('full');

      const second = await runFast(fastSample(2), { textDiff: true });
      expect(second.unchanged).toBe(true);
      expect(second.diffMeta.mode).toBe('unchanged');
    });

    it('routes diffFormat "unified" through the text diff path', async () => {
      const payload = await runFast(fastSample(2), { diffFormat: 'unified' });
      expect(payload.diffMeta).toBeDefined();
    });

    it('truncates treeString with maxChars but keeps the untruncated baseline', async () => {
      const truncated = await runFast(fastSample(24, 20), { maxChars: 120 });
      expect(truncated.treeTruncated).toBe(true);
      expect(truncated.treeString).toContain('[truncated]');

      const diff = await runFast(fastSample(24, 20), { textDiff: true });
      expect(diff.unchanged).toBe(true);
      expect(diff.diffMeta.mode).toBe('unchanged');
    });
  });
});
