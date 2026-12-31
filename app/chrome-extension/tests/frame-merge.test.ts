import { describe, expect, it, vi } from 'vitest';
import type { IndexedElement, PrunedDOMTreeResult } from 'chrome-mcp-shared';
import {
  mergeStandardFrames,
  rebuildTreeAfterAxFusion,
  roundRobinUniqueByFrame,
} from '../entrypoints/background/tools/browser/dom-indexer/frame-merge';

function element(index: number, tagName = 'button'): IndexedElement {
  return {
    index,
    tagName,
    isInteractive: true,
    attributes: {},
    rect: { x: 0, y: 0, width: 10, height: 10 },
  } as IndexedElement;
}

function result(elements: IndexedElement[] = []): PrunedDOMTreeResult {
  return {
    treeString: elements.map((item) => `[${item.index}]`).join('\n'),
    elementCount: elements.length,
    interactiveCount: elements.length,
    compressionRatio: 0,
    indexMap: Object.fromEntries(
      elements.map((item) => [item.index, { selector: `#${item.tagName}`, tagName: item.tagName }]),
    ),
    indexedElements: elements,
  };
}

describe('frame-merge', () => {
  it('distinguishes whole-page observations from selector misses and subframe matches', () => {
    const main = { frameId: 0, result: result() };
    const miss = { frameId: 0, result: { ...result(), selectorMatched: false } };
    const hit = { frameId: 2, result: { ...result(), selectorMatched: true } };
    const merge = (frames: (typeof main)[]) =>
      mergeStandardFrames(frames, frames[0], 'compact', () => '').mergedData;
    expect(merge([main])).not.toHaveProperty('selectorMatched');
    expect(merge([miss]).selectorMatched).toBe(false);
    expect(merge([miss, hit]).selectorMatched).toBe(true);
  });

  it('scores each unique candidate once and retires exhausted frames without mutating them', () => {
    const priority = vi.fn((value: number) => value % 2);
    const buckets = [
      { frameId: 0, items: [1, 2, 3, 4] },
      { frameId: 8, items: [5, 2] },
    ];
    expect(roundRobinUniqueByFrame(buckets, (value) => value, priority)).toEqual([1, 5, 3, 2, 4]);
    expect(priority).toHaveBeenCalledTimes(5);
    expect(buckets[1].items).toEqual([5, 2]);
  });
  it.each([true, false])(
    'merges child controls and assets only if the isolated modal can contain frames: %s',
    (modalContainsFrame) => {
      const main = {
        frameId: 0,
        result: { ...result([element(1)]), modalIsolated: true, modalContainsFrame },
      };
      const child = {
        frameId: 7,
        result: {
          ...result([element(2)]),
          assets: [{ index: 1, kind: 'img' as const, rect: { x: 1, y: 1, width: 10, height: 10 } }],
        },
      };
      const merged = mergeStandardFrames([main, child], main, 'compact', () => 'background');
      expect(merged.mergedData.interactiveCount).toBe(modalContainsFrame ? 2 : 1);
      expect(merged.standardFrameBuckets.map((bucket) => bucket.frameId)).toEqual(
        modalContainsFrame ? [0, 7] : [0],
      );
      expect(merged.mergedData.elementCount).toBe(modalContainsFrame ? 2 : 1);
      expect(merged.assetRoutes.size).toBe(modalContainsFrame ? 1 : 0);
      expect(merged.subframeLines.includes('background')).toBe(modalContainsFrame);
    },
  );

  it('preserves frame ownership, counts, asset routes and rendering', () => {
    const main = element(1, 'main-button');
    const child = element(2, 'child-button');
    const render = vi.fn(
      (item: IndexedElement, frameId?: number) => `${frameId ?? 0}:${item.index}`,
    );
    const mainFrame = {
      frameId: 0,
      result: {
        ...result([main]),
        assets: [{ index: 1, kind: 'img', rect: { x: 1, y: 2, width: 20, height: 20 } }],
      },
    };
    const merged = mergeStandardFrames(
      [
        mainFrame,
        {
          frameId: 9,
          result: {
            ...result([child]),
            virtualizedCount: 3,
            virtualizedSummary: [{ selector: '.item', count: 3 }],
            assets: [
              {
                index: 1,
                kind: 'img',
                rect: { x: 3, y: 4, width: 30, height: 30 },
                src: 'https://example.com/image.png',
              },
            ],
          },
        },
      ],
      mainFrame,
      'compact',
      render,
    );

    expect(merged.mergedData.elementCount).toBe(2);
    expect(merged.mergedData.indexMap[2].frameId).toBe('9');
    expect(merged.mergedData.virtualizedCount).toBe(3);
    expect(merged.mergedData.virtualizedSummary).toEqual([
      { selector: 'iframe[9] .item', count: 3 },
    ]);
    expect(merged.mergedData.assets?.[1]).toMatchObject({
      index: 2,
      src: 'https://example.com/image.png',
      frameId: 9,
    });
    expect(merged.mergedData.assets?.[0]?.frameId).toBe(0);
    expect(merged.assetRoutes.get(2)).toEqual({ frameId: 9, localIndex: 0 });
    expect(merged.subframeLines).toEqual(['\n<!-- Frame 9 -->', '9:2']);
    expect(render).toHaveBeenCalledWith(child, 9);
    expect(merged.standardFrameBuckets.map((bucket) => bucket.items[0]?.index)).toEqual([1, 2]);
  });

  it('renders HTML frame lines without invoking compact renderer', () => {
    const render = vi.fn(() => 'unused');
    const child = element(7, 'a');
    child.attributes = { href: '/docs' };
    child.text = 'Docs';
    const merged = mergeStandardFrames(
      [
        { frameId: 0, result: result() },
        { frameId: 3, result: result([child]) },
      ],
      { frameId: 0, result: result() },
      'html',
      render,
    );

    expect(merged.subframeLines).toContain('[7] <a href="/docs" frame="3"> "Docs"</a>');
    expect(render).not.toHaveBeenCalled();
  });

  it('keeps frame banners and select continuation lines before and after AX fusion', () => {
    const main = element(1);
    const child = element(2, 'select');
    const mainFrame = {
      frameId: 0,
      result: { ...result([main]), treeString: '[Scroll Guidance]\n[1]' },
    };
    const childFrame = {
      frameId: 5,
      result: {
        ...result([child]),
        treeString: '[2]\n~ ... 3 more options',
        indexMap: { 2: { backendNodeId: 42 } },
      },
    };
    const frames = [mainFrame, childFrame];
    const render = (item: IndexedElement, frameId?: number) => `${frameId ?? 0}:${item.index}`;
    const { mergedData, subframeLines } = mergeStandardFrames(frames, mainFrame, 'compact', render);

    expect(subframeLines).toEqual(['\n<!-- Frame 5 -->', '5:2', '~ ... 3 more options']);
    expect(mergedData.indexMap[2]).toMatchObject({ frameId: '5', backendNodeId: 42 });
    const lines = rebuildTreeAfterAxFusion(mergedData, frames, mainFrame, render);

    expect(mergedData.treeString).toBe('[Scroll Guidance]\n0:1');
    expect(lines).toEqual(subframeLines);
  });

  it('round-robins frames, deduplicates shared indexes and applies priority', () => {
    const selected = roundRobinUniqueByFrame(
      [
        { frameId: 0, items: [1, 2] },
        { frameId: 1, items: [1, 3] },
      ],
      (value) => value,
      (value) => value,
      2,
    );

    expect(selected).toEqual([3, 2]);
  });
});
