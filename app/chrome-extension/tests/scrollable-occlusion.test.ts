import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getIsolatedIndexMap,
  inPageDOMPruner,
  safeClickPointWeakMap,
} from '../entrypoints/background/tools/browser/dom-indexer';
import { inPageCheckOcclusion } from '../entrypoints/background/tools/browser/fast-snapshot';
import { SnapshotCacheManager } from '../utils/snapshot-cache-manager';

const originalHitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
const resetScrollDimensions: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  if (originalHitTest) {
    Object.defineProperty(document, 'elementFromPoint', originalHitTest);
  } else {
    Reflect.deleteProperty(document, 'elementFromPoint');
  }
  for (const reset of resetScrollDimensions.splice(0)) reset();
  getIsolatedIndexMap().clear();
});

function box(el: Element, left: number, top: number, width: number, height: number) {
  return vi
    .spyOn(el, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(left, top, width, height));
}

function scrolling(el: Element, width: number, height: number, total: number, top: number) {
  for (const [key, value] of Object.entries({
    clientWidth: width,
    clientHeight: height,
    scrollHeight: total,
    scrollTop: top,
  })) {
    const original = Object.getOwnPropertyDescriptor(el, key);
    Object.defineProperty(el, key, { configurable: true, value });
    resetScrollDimensions.push(() => {
      if (original) Object.defineProperty(el, key, original);
      else Reflect.deleteProperty(el, key);
    });
  }
}

function hitTest(hit: (x: number, y: number) => Element) {
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });
}

describe('fully covered controls in standard observation', () => {
  it('keeps a field under a fixed footer without publishing a click point', () => {
    document.body.innerHTML = `
      <input id="answer" placeholder="Your answer">
      <button id="other">Hidden action</button>
      <div style="position:fixed;bottom:0"><span></span><button>Footer action</button></div>
    `;
    const field = document.querySelector('#answer')!;
    const other = document.querySelector('#other')!;
    const bar = document.querySelector('div')!;
    const barTop = innerHeight - 100;
    const fieldBox = box(field, 40, barTop + 20, 220, 30);
    box(other, 40, barTop + 60, 100, 30);
    box(bar, 0, barTop, innerWidth, 100);
    scrolling(document.documentElement, innerWidth, innerHeight, innerHeight + 500, 60);
    hitTest((x, y) => (y >= barTop ? bar.children[x < 120 ? 0 : 1] : field));
    safeClickPointWeakMap.set(field, { x: 99, y: barTop + 30, offsetX: 59, offsetY: 10 });

    const covered = inPageDOMPruner({ highlight: true });
    const result = covered.indexedElements.find((el) => el.attributes.id === 'answer')!;
    expect(result).toMatchObject({ isOccluded: true, scrollToReveal: 'down' });
    expect(result.safeClickPoint).toBeUndefined();
    expect(safeClickPointWeakMap.get(field)).toBeUndefined();
    expect(covered.treeString).toContain('scroll down to reveal');
    expect(covered.treeString).not.toContain('Hidden action');
    expect(inPageCheckOcclusion({ node: result.index, kind: 'fill' })).toBeNull();
    expect(inPageDOMPruner({ format: 'html' }).treeString).toContain('scroll down to reveal');

    fieldBox.mockReturnValue(new DOMRect(40, barTop - 50, 220, 30));
    const exposed = inPageDOMPruner();
    expect(exposed.indexedElements.find((el) => el.attributes.id === 'answer')).toMatchObject({
      index: result.index,
      isOccluded: false,
    });
    const cache = new SnapshotCacheManager();
    cache.setSnapshot(1, {
      elementCount: 1,
      url: location.href,
      elements: [result],
    });
    const delta = cache.diffWithPrevious(1, exposed.indexedElements);
    expect(delta.modified).toEqual([expect.objectContaining({ index: result.index })]);
    expect(inPageCheckOcclusion({ node: result.index, kind: 'fill' })).not.toBeNull();
  });

  it('uses the nested scrollport for a sticky header', () => {
    document.body.innerHTML = `
      <section style="overflow:auto">
        <header style="position:sticky;top:0"><span></span></header>
        <textarea id="note" placeholder="Your note"></textarea>
      </section>
    `;
    const container = document.querySelector('section')!;
    const header = document.querySelector('header')!;
    const field = document.querySelector('textarea')!;
    box(container, 50, 210, 520, 300);
    box(header, 50, 210, 520, 54);
    box(field, 80, 220, 220, 34);
    scrolling(container, 520, 300, 700, 100);
    hitTest(() => header.firstElementChild!);

    const snapshot = inPageDOMPruner();
    expect(snapshot.indexedElements.find((el) => el.attributes.id === 'note')).toMatchObject({
      scrollToReveal: 'up',
      isOccluded: true,
    });
    expect(snapshot.treeString).toContain('scroll up to reveal');
  });

  it.each(['modal', 'backdrop', 'centered panel', 'no room to scroll', 'pinned field'])(
    'excludes a fully covered field when blocked by %s',
    (mode) => {
      document.body.innerHTML = '<input id="answer"><div style="position: fixed"></div>';
      const field = document.querySelector('input')!;
      const bar = document.querySelector('div')!;
      const top = mode === 'centered panel' ? 210 : innerHeight - 100;
      if (mode === 'modal') bar.setAttribute('role', 'dialog');
      if (mode === 'backdrop') bar.className = 'modal-backdrop';
      if (mode === 'pinned field') field.style.position = 'fixed';
      box(bar, 0, top, innerWidth, 100);
      box(field, 40, top + 20, 220, 30);
      scrolling(
        document.documentElement,
        innerWidth,
        innerHeight,
        innerHeight + 500,
        mode === 'no room to scroll' ? 480 : 60,
      );
      hitTest(() => bar);

      const snapshot = inPageDOMPruner({ scope: '#answer' });
      expect(snapshot.indexedElements).toHaveLength(0);
    },
  );
});
