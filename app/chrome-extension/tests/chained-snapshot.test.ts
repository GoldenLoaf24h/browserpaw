import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  captureChainedSnapshot,
  captureChainedSnapshotSummary,
  type ChainedSnapshotSummary,
} from '../utils/delta-helper';
import { snapshotCacheManager } from '../utils/snapshot-cache-manager';

vi.mock('../entrypoints/background/tools/browser/in-page-engine', () => ({
  executeInPage: vi.fn(),
}));

import { executeInPage } from '../entrypoints/background/tools/browser/in-page-engine';

describe('Chained Snapshot Enhancement (v3.4.0)', () => {
  const testTabId = 999;
  const testUrl = 'https://example.com/dashboard';

  beforeEach(() => {
    vi.clearAllMocks();
    snapshotCacheManager.clear();
    (globalThis as any).chrome = {
      webNavigation: { getAllFrames: vi.fn(async () => [{ frameId: 0 }]) },
      tabs: {
        get: vi.fn().mockResolvedValue({ id: testTabId, url: testUrl }),
      },
    };
  });

  it('captures activeElement and compact delta in chainedSnapshot', async () => {
    (executeInPage as any).mockImplementation((target: any, fnName: string) => {
      if (fnName === 'inPageGetActiveElementSummary') {
        return Promise.resolve([
          {
            result: {
              tagName: 'input',
              id: 'search-box',
              role: 'combobox',
              isInput: true,
              value: 'a'.repeat(60),
              valueLength: 100,
              valueTruncated: true,
              hasActiveModal: false,
            },
          },
        ]);
      }
      if (fnName === 'inPageDOMPruner') {
        return Promise.resolve([
          {
            frameId: 0,
            result: {
              indexedElements: [
                { index: 1, tagName: 'input', text: 'search' },
                { index: 2, tagName: 'button', text: 'Search' },
                { index: 3, tagName: 'div', text: 'Result 1' },
              ],
            },
          },
        ]);
      }
      return Promise.resolve([]);
    });

    // Establish baseline
    snapshotCacheManager.setSnapshot(testTabId, {
      url: testUrl,
      elementCount: 2,
      elements: [
        { index: 1, tagName: 'input', text: 'search' },
        { index: 2, tagName: 'button', text: 'Search' },
      ],
    });

    const summary: ChainedSnapshotSummary = await captureChainedSnapshotSummary(
      testTabId,
      testUrl,
      { maxItems: 5, delayMs: 0 },
    );

    expect(summary.urlChanged).toBe(false);
    expect(summary.currentUrl).toBe(testUrl);
    expect(summary.activeElement).toBeDefined();
    expect(summary.activeElement?.tagName).toBe('input');
    expect(summary.activeElement?.id).toBe('search-box');
    expect(summary.activeElement?.isInput).toBe(true);
    expect(summary.activeElement).toMatchObject({
      value: 'a'.repeat(60),
      valueLength: 100,
      valueTruncated: true,
    });
    expect(summary.hasActiveModal).toBe(false);
    expect(summary.deltaSummary.added).toBe(1);
    expect(summary.keyChanges.length).toBe(1);
    expect(summary.keyChanges[0].type).toBe('added');
    expect(summary.keyChanges[0].index).toBe(3);
  });

  it('preserves the shared interaction scope in chained snapshots', async () => {
    (executeInPage as any).mockImplementation((target: any, fnName: string) => {
      if (fnName === 'inPageGetActiveElementSummary') {
        return Promise.resolve([
          {
            result: {
              tagName: 'button',
              hasActiveModal: true,
              activeModal: 'dialog.confirm',
              focusTrapped: true,
              modalIsolated: true,
              isConfirmationTrap: false,
            },
          },
        ]);
      }
      if (fnName === 'inPageDOMPruner') {
        return Promise.resolve([
          { frameId: 0, result: { indexedElements: [{ index: 1, tagName: 'button' }] } },
        ]);
      }
      return Promise.resolve([]);
    });

    snapshotCacheManager.setSnapshot(testTabId, {
      url: testUrl,
      elementCount: 0,
      elements: [],
    });

    const summary = await captureChainedSnapshotSummary(testTabId, testUrl, {
      maxItems: 5,
      delayMs: 0,
    });

    expect(summary).toMatchObject({
      hasActiveModal: true,
      activeModal: 'dialog.confirm',
      focusTrapped: true,
      modalIsolated: true,
      isConfirmationTrap: false,
    });
  });

  it('caps keyChanges at maxItems to prevent context bloat', async () => {
    (executeInPage as any).mockImplementation((target: any, fnName: string) => {
      if (fnName === 'inPageGetActiveElementSummary') {
        return Promise.resolve([{ result: { tagName: 'body' } }]);
      }
      if (fnName === 'inPageDOMPruner') {
        const manyElements = Array.from({ length: 25 }, (_, i) => ({
          index: i + 1,
          tagName: 'li',
          text: `Item ${i + 1}`,
        }));
        return Promise.resolve([{ frameId: 0, result: { indexedElements: manyElements } }]);
      }
      return Promise.resolve([]);
    });

    // Baseline with 0 elements
    snapshotCacheManager.setSnapshot(testTabId, {
      url: testUrl,
      elementCount: 1,
      elements: [{ index: 9999, tagName: 'header', text: 'Baseline Header' }],
    });

    const summary = await captureChainedSnapshotSummary(testTabId, testUrl, {
      maxItems: 10,
      delayMs: 0,
    });

    expect(summary.deltaSummary.added).toBe(25);
    expect(summary.keyChanges.length).toBe(10); // Capped at 10
  });

  it('reuses one DOM capture for both chained summary and the full delta', async () => {
    (executeInPage as any).mockImplementation((target: any, fnName: string) => {
      if (fnName === 'inPageGetActiveElementSummary') {
        return Promise.resolve([{ result: { tagName: 'body' } }]);
      }
      if (fnName === 'inPageDOMPruner') {
        return Promise.resolve([
          {
            frameId: 0,
            result: {
              indexedElements: [
                { index: 1, tagName: 'input', text: 'search' },
                { index: 2, tagName: 'button', text: 'Search' },
                { index: 3, tagName: 'div', text: 'Result 1' },
              ],
            },
          },
        ]);
      }
      return Promise.resolve([]);
    });

    snapshotCacheManager.setSnapshot(testTabId, {
      url: testUrl,
      elementCount: 2,
      elements: [
        { index: 1, tagName: 'input', text: 'search' },
        { index: 2, tagName: 'button', text: 'Search' },
      ],
    });

    const result = await captureChainedSnapshot(testTabId, testUrl, {
      maxItems: 5,
      delayMs: 0,
    });

    expect(result.summary.deltaSummary.added).toBe(1);
    expect(result.delta?.added).toHaveLength(1);
    expect(
      (executeInPage as any).mock.calls.filter((call: any[]) => call[1] === 'inPageDOMPruner'),
    ).toHaveLength(1);
  });

  it('keeps one capture when callers request both summary and full delta', async () => {
    (executeInPage as any).mockImplementation((target: any, fnName: string) => {
      if (fnName === 'inPageGetActiveElementSummary') {
        return Promise.resolve([{ result: { tagName: 'body' } }]);
      }
      if (fnName === 'inPageDOMPruner') {
        return Promise.resolve([
          {
            frameId: 0,
            result: {
              indexedElements: [
                { index: 1, tagName: 'button', text: 'Before' },
                { index: 2, tagName: 'div', text: 'Popup' },
              ],
            },
          },
        ]);
      }
      return Promise.resolve([]);
    });

    snapshotCacheManager.setSnapshot(testTabId, {
      url: testUrl,
      elementCount: 1,
      elements: [{ index: 1, tagName: 'button', text: 'Before' }],
    });

    const result = await captureChainedSnapshot(testTabId, testUrl, {
      maxItems: 5,
      delayMs: 0,
    });

    expect(result.summary.deltaSummary).toEqual({ added: 1, modified: 0, removed: 0 });
    expect(result.delta?.isDelta).toBe(true);
    expect(result.delta?.added).toHaveLength(1);
    expect(
      (executeInPage as any).mock.calls.filter((call: any[]) => call[1] === 'inPageDOMPruner'),
    ).toHaveLength(1);
  });

  it('surfaces reindexedRanges and moved-element previousIndex in chainedSnapshot and changeSummary', async () => {
    (executeInPage as any).mockImplementation((_target: any, fnName: string) => {
      if (fnName === 'inPageGetActiveElementSummary') {
        return Promise.resolve([{ result: { tagName: 'body' } }]);
      }
      if (fnName === 'inPageDOMPruner') {
        return Promise.resolve([
          {
            frameId: 0,
            result: {
              indexedElements: [
                { index: 1, tagName: 'div', role: 'alert', text: 'Saved' },
                { index: 2, tagName: 'a', text: 'Home', attributes: { href: '/home' } },
                {
                  index: 3,
                  tagName: 'button',
                  text: 'Submit',
                  isInteractive: true,
                  attributes: { id: 'submit-btn' },
                },
              ],
            },
          },
        ]);
      }
      return Promise.resolve([]);
    });

    snapshotCacheManager.setSnapshot(testTabId, {
      url: testUrl,
      elementCount: 2,
      elements: [
        { index: 1, tagName: 'a', text: 'Home', attributes: { href: '/home' } },
        {
          index: 2,
          tagName: 'button',
          text: 'Submit',
          isInteractive: true,
          attributes: { id: 'submit-btn', disabled: 'true' },
        },
      ],
    });

    const result = await captureChainedSnapshot(testTabId, testUrl, {
      maxItems: 5,
      delayMs: 0,
    });

    expect(result.delta?.reindexedCount).toBe(2);
    expect(result.delta?.reindexedRanges).toBe('[1..2]->[2..3] +1');
    expect(result.summary.reindexedCount).toBe(2);
    expect(result.summary.reindexedRanges).toBe('[1..2]->[2..3] +1');
    expect(result.summary.changeSummary).toContain('reindexed:2 ([1..2]->[2..3] +1)');
    expect(result.summary.changeSummary).toContain('~[3<-2] button "Submit"');
    expect(result.summary.keyChanges.find((c) => c.type === 'modified')?.previousIndex).toBe(2);
  });

  it('treats compound table ref-index shifts as reindexed while still flagging real table moves', () => {
    const tableBaseline = [
      { index: 10, tagName: 'table', role: 'table', text: 'Orders', attributes: { id: 'orders' } },
      {
        index: 11,
        tagName: 'th',
        role: 'columnheader',
        text: 'Item',
        attributes: { parentTable: '10', parentRow: '11', row: '1', column: '1' },
      },
      {
        index: 12,
        tagName: 'tr',
        role: 'row',
        text: 'Widget',
        attributes: { parentTable: '10', row: '2' },
      },
      {
        index: 13,
        tagName: 'td',
        role: 'cell',
        text: 'Widget',
        attributes: {
          id: 'cell-widget',
          parentTable: '10',
          parentRow: '12',
          row: '2',
          column: '1',
          headerRefs: '11',
        },
      },
    ];
    snapshotCacheManager.setSnapshot(testTabId, {
      url: testUrl,
      elementCount: tableBaseline.length,
      elements: tableBaseline,
    });

    // Toast inserted before table (+1) AND a new row inserted inside table before Widget (+2)
    const shiftedElements = [
      { index: 1, tagName: 'div', role: 'alert', text: 'Order added' },
      { index: 11, tagName: 'table', role: 'table', text: 'Orders', attributes: { id: 'orders' } },
      {
        index: 12,
        tagName: 'th',
        role: 'columnheader',
        text: 'Item',
        attributes: { parentTable: '11', parentRow: '12', row: '1', column: '1' },
      },
      {
        index: 13,
        tagName: 'tr',
        role: 'row',
        text: 'New Row',
        attributes: { parentTable: '11', row: '2' },
      },
      {
        index: 14,
        tagName: 'tr',
        role: 'row',
        text: 'Widget',
        attributes: { parentTable: '11', row: '2' },
      },
      {
        index: 15,
        tagName: 'td',
        role: 'cell',
        text: 'Widget',
        attributes: {
          id: 'cell-widget',
          parentTable: '11',
          parentRow: '14',
          row: '2',
          column: '1',
          headerRefs: '12',
        },
      },
    ];

    const shiftedDiff = snapshotCacheManager.diffWithPrevious(testTabId, shiftedElements);
    expect(shiftedDiff.added.map((e: any) => e.index)).toEqual([1, 13]);
    expect(shiftedDiff.modified).toHaveLength(0);
    expect(shiftedDiff.removed).toHaveLength(0);
    expect(shiftedDiff.reindexedCount).toBe(4);
    expect(shiftedDiff.reindexedRanges).toBe('[10..11]->[11..12] +1; [12..13]->[14..15] +2');

    // Moving the cell to a different table must still be flagged as modified
    const movedElements = shiftedElements.map((el) =>
      el.index === 15 ? { ...el, attributes: { ...el.attributes, parentTable: '99' } } : el,
    );
    const movedDiff = snapshotCacheManager.diffWithPrevious(testTabId, movedElements);
    expect(movedDiff.modified).toHaveLength(1);
    expect(movedDiff.modified[0].index).toBe(15);
    expect(movedDiff.modified[0].diffHints?.changes).toContain('parentTable');
  });
});
