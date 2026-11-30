import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractElementLocationDetails,
  getIsolatedIndexMap,
  inPageDOMPruner,
  safeClickPointWeakMap,
} from '../entrypoints/background/tools/browser/dom-indexer';
import { createDomQueryCache } from '../entrypoints/background/tools/browser/dom-indexer/dom-cache';
import { planScrollToReveal } from '../entrypoints/background/tools/browser/dom-indexer/occlusion-scroll';
import { inPageCheckOcclusion } from '../entrypoints/background/tools/browser/fast-snapshot';
import { SnapshotCacheManager } from '../utils/snapshot-cache-manager';

const originalHitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
const originalElementsFromPoint = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint');
const resetScrollDimensions: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  document.body.removeAttribute('style');
  document.documentElement.removeAttribute('style');
  if (originalHitTest) {
    Object.defineProperty(document, 'elementFromPoint', originalHitTest);
  } else {
    Reflect.deleteProperty(document, 'elementFromPoint');
  }
  if (originalElementsFromPoint) {
    Object.defineProperty(document, 'elementsFromPoint', originalElementsFromPoint);
  } else {
    Reflect.deleteProperty(document, 'elementsFromPoint');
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

function hitStack(stack: (x: number, y: number) => Element[]) {
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: stack });
}

describe('fully covered controls in standard observation', () => {
  it.each([0, 48, 120, 200])(
    'keeps a field under a fixed footer inset by %i px without a click point',
    (inset) => {
      document.body.innerHTML = `
      <input id="answer" placeholder="Your answer">
      <button id="other">Hidden action</button>
      <div style="position:fixed;bottom:${inset}px"><span></span><button>Footer action</button></div>
      <aside style="position:fixed;bottom:0;height:${inset}px">Bottom strip</aside>
    `;
      const field = document.querySelector('#answer')!;
      const other = document.querySelector('#other')!;
      const bar = document.querySelector('div')!;
      const barTop = innerHeight - inset - 100;
      const fieldBox = box(field, 40, barTop + 20, 220, 30);
      box(other, 40, barTop + 60, 100, 30);
      box(bar, 0, barTop, innerWidth, 100);
      const strip = document.querySelector('aside')!;
      box(strip, 0, innerHeight - inset, innerWidth, inset);
      scrolling(document.documentElement, innerWidth, innerHeight, innerHeight + 500, 60);
      hitTest((x, y) => {
        if (y >= innerHeight - inset) return strip;
        return y >= barTop ? bar.children[x < 120 ? 0 : 1] : field;
      });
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
    },
  );

  it('handles a field straddling two stacked fixed bars', () => {
    document.body.innerHTML = `
      <input id="answer" placeholder="Straddling field">
      <div id="submit-bar" style="position:fixed;bottom:48px"><span></span></div>
      <aside id="brand-strip" style="position:fixed;bottom:0"><span></span></aside>
    `;
    const field = document.querySelector('#answer')!;
    const submitBar = document.querySelector('#submit-bar')!;
    const brandStrip = document.querySelector('#brand-strip')!;
    const stripTop = innerHeight - 48;
    const submitTop = stripTop - 68;
    box(submitBar, 0, submitTop, innerWidth, 68);
    box(brandStrip, 0, stripTop, innerWidth, 48);
    box(field, 40, stripTop - 15, 220, 30);
    scrolling(document.documentElement, innerWidth, innerHeight, innerHeight + 500, 60);
    hitTest((_x, y) => {
      if (y >= stripTop) return brandStrip.firstElementChild!;
      if (y >= submitTop) return submitBar.firstElementChild!;
      return document.body;
    });

    const snapshot = inPageDOMPruner();
    const result = snapshot.indexedElements.find((el) => el.attributes.id === 'answer');
    expect(result).toMatchObject({ isOccluded: true, scrollToReveal: 'down' });
  });

  it('ignores html/body entries from a real elementsFromPoint stack', () => {
    document.body.innerHTML = `
      <input id="stacked-answer" placeholder="Stacked">
      <footer id="stacked-footer" style="position:fixed;bottom:48px">Footer</footer>
    `;
    const field = document.querySelector('#stacked-answer')!;
    const footer = document.querySelector('#stacked-footer')!;
    const barTop = innerHeight - 148;
    box(footer, 0, barTop, innerWidth, 100);
    box(field, 40, barTop + 20, 220, 30);
    scrolling(document.documentElement, innerWidth, innerHeight, innerHeight + 500, 60);
    hitTest((_x, y) => (y >= barTop ? footer : document.body));
    hitStack((_x, y) =>
      y >= barTop ? [footer, document.documentElement, document.body] : [document.body],
    );

    const snapshot = inPageDOMPruner();
    expect(
      snapshot.indexedElements.find((el) => el.attributes.id === 'stacked-answer'),
    ).toMatchObject({
      isOccluded: true,
      scrollToReveal: 'down',
    });
  });

  it('handles narrow floating toolbars and tall stationary panels without width/height ratio cutoffs', () => {
    document.body.innerHTML = `
      <input id="narrow-covered" placeholder="Under pill">
      <div id="pill" style="position:fixed"><span></span></div>
    `;
    const field = document.querySelector('#narrow-covered')!;
    const pill = document.querySelector('#pill')!;
    const panelHeight = Math.round(innerHeight * 0.45);
    const panelTop = innerHeight - panelHeight;
    box(pill, 20, panelTop, 260, panelHeight);
    box(field, 40, panelTop + 30, 220, 30);
    scrolling(document.documentElement, innerWidth, innerHeight, innerHeight + 600, 60);
    hitTest((x, y) =>
      x >= 20 && x < 280 && y >= panelTop ? pill.firstElementChild! : document.body,
    );

    const snapshot = inPageDOMPruner();
    expect(
      snapshot.indexedElements.find((el) => el.attributes.id === 'narrow-covered'),
    ).toMatchObject({
      isOccluded: true,
      scrollToReveal: 'down',
    });
  });

  it.each([{ inset: 0 }, { inset: 48 }, { inset: 90 }])(
    'reveals a field under a sticky header inside a nested scrollport at any inset ($inset px)',
    ({ inset }) => {
      document.body.innerHTML = `
      <section style="overflow:auto">
        <header style="position:sticky;top:${inset}px"><span></span></header>
        <textarea id="note" placeholder="Your note"></textarea>
      </section>
    `;
      const container = document.querySelector('section')!;
      const header = document.querySelector('header')!;
      const field = document.querySelector('textarea')!;
      const headerTop = 210 + inset;
      const headerBottom = headerTop + 54;
      box(container, 50, 210, 520, 300);
      box(header, 50, headerTop, 520, 54);
      box(field, 80, headerTop + 10, 220, 34);
      scrolling(container, 520, 300, 700, 100);
      hitTest((_x, y) =>
        y >= headerTop && y < headerBottom ? header.firstElementChild! : container,
      );

      const snapshot = inPageDOMPruner();
      const note = snapshot.indexedElements.find((el) => el.attributes.id === 'note');
      expect(note).toMatchObject({ scrollToReveal: 'up', isOccluded: true });
      expect(snapshot.treeString).toContain('scroll up to reveal');
    },
  );

  it('reveals a field under an absolute sibling bar overlaying an overflow-auto pane', () => {
    document.body.innerHTML = `
      <div id="shell" style="position:relative">
        <div id="pane" style="overflow:auto">
          <input id="pane-input" placeholder="Pane input">
        </div>
        <footer id="abs-bar" style="position:absolute;bottom:0">Action bar</footer>
      </div>
    `;
    const pane = document.querySelector('#pane')!;
    const field = document.querySelector('#pane-input')!;
    const bar = document.querySelector('#abs-bar')!;
    box(pane, 40, 100, 500, 400);
    box(bar, 40, 420, 500, 80);
    box(field, 60, 440, 220, 30);
    scrolling(pane, 500, 400, 900, 50);
    hitTest((_x, y) => (y >= 420 && y < 500 ? bar : pane));

    const snapshot = inPageDOMPruner();
    expect(snapshot.indexedElements.find((el) => el.attributes.id === 'pane-input')).toMatchObject({
      isOccluded: true,
      scrollToReveal: 'down',
    });
  });

  it('precisely reveals and auto-scrolls a field behind a non-modal mid-page floating layer', () => {
    document.body.innerHTML = `
      <input id="mid-field" placeholder="Behind floating card">
      <div id="floating-card" style="position:fixed">Floating toolbar</div>
    `;
    const field = document.querySelector('#mid-field')!;
    const card = document.querySelector('#floating-card')!;
    box(card, 0, 210, innerWidth, 100);
    box(field, 40, 225, 220, 30);
    scrolling(document.documentElement, innerWidth, innerHeight, innerHeight + 500, 120);
    hitTest((_x, y) => (y >= 210 && y < 310 ? card : document.body));

    const snapshot = inPageDOMPruner();
    const result = snapshot.indexedElements.find((el) => el.attributes.id === 'mid-field');
    expect(result).toMatchObject({ isOccluded: true, scrollToReveal: 'down' });

    const scrollBySpy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    extractElementLocationDetails(field, true);
    expect(scrollBySpy).toHaveBeenCalledTimes(1);
    const scrollArgs = scrollBySpy.mock.calls[0]?.[0] as { top?: number };
    expect(scrollArgs.top).toBeGreaterThanOrEqual(45);
  });

  it('ignores pointer-events:none full-screen wrappers around a floating bottom bar', () => {
    document.body.innerHTML = `
      <input id="wrapped-input" placeholder="Wrapped">
      <div id="portal" style="position:fixed;inset:0;pointer-events:none">
        <div id="real-bar" style="position:fixed;bottom:48px;pointer-events:auto">Bar</div>
      </div>
    `;
    const field = document.querySelector('#wrapped-input')!;
    const portal = document.querySelector('#portal')!;
    const realBar = document.querySelector('#real-bar')!;
    const barTop = innerHeight - 148;
    box(portal, 0, 0, innerWidth, innerHeight);
    box(realBar, 0, barTop, innerWidth, 100);
    box(field, 40, barTop + 20, 220, 30);
    scrolling(document.documentElement, innerWidth, innerHeight, innerHeight + 500, 60);
    hitTest((_x, y) => (y >= barTop && y < barTop + 100 ? realBar : document.body));

    const snapshot = inPageDOMPruner();
    expect(
      snapshot.indexedElements.find((el) => el.attributes.id === 'wrapped-input'),
    ).toMatchObject({ isOccluded: true, scrollToReveal: 'down' });
  });

  it('respects body overflow-x:hidden propagation for sticky viewport headers', () => {
    document.body.style.overflowX = 'hidden';
    document.body.innerHTML = `
      <header id="sticky-top" style="position:sticky;top:0">Nav</header>
      <input id="under-nav" placeholder="Under sticky nav">
    `;
    const header = document.querySelector('#sticky-top')!;
    const field = document.querySelector('#under-nav')!;
    box(header, 0, 0, innerWidth, 64);
    box(field, 40, 20, 220, 30);
    scrolling(document.documentElement, innerWidth, innerHeight, innerHeight + 500, 120);
    hitTest((_x, y) => (y < 64 ? header : document.body));

    const snapshot = inPageDOMPruner();
    expect(snapshot.indexedElements.find((el) => el.attributes.id === 'under-nav')).toMatchObject({
      isOccluded: true,
      scrollToReveal: 'up',
    });
  });

  it('rejects stacked headers when scroll room cannot clear the second header', () => {
    document.body.innerHTML = `
      <header id="h1" style="position:fixed;top:0">Primary</header>
      <div id="h2" style="position:fixed;top:50px">Secondary</div>
      <input id="top-field" placeholder="Under stacked headers">
    `;
    const h1 = document.querySelector('#h1')!;
    const h2 = document.querySelector('#h2')!;
    const field = document.querySelector('#top-field')!;
    box(h1, 0, 0, innerWidth, 50);
    box(h2, 0, 50, innerWidth, 70);
    box(field, 40, 15, 220, 30);
    scrolling(document.documentElement, innerWidth, innerHeight, innerHeight + 500, 40);
    hitTest((_x, y) => {
      if (y < 50) return h1;
      if (y < 120) return h2;
      return document.body;
    });

    const snapshot = inPageDOMPruner({ scope: '#top-field' });
    expect(snapshot.indexedElements).toHaveLength(0);
  });

  it('skips a hairline 2px seam between two stacked fixed bars', () => {
    document.body.innerHTML = `
      <input id="seam-field" placeholder="Seam test">
      <div id="bar1" style="position:fixed">Upper bar</div>
      <div id="bar2" style="position:fixed">Lower bar</div>
    `;
    const field = document.querySelector('#seam-field')!;
    const bar1 = document.querySelector('#bar1')!;
    const bar2 = document.querySelector('#bar2')!;
    box(bar1, 0, 500, innerWidth, 80);
    box(bar2, 0, 582, innerWidth, 100);
    box(field, 40, 610, 220, 30);
    hitTest((_x, y) => {
      if (y >= 500 && y < 580) return bar1;
      if (y >= 582 && y < 682) return bar2;
      return document.body;
    });

    // Only enough scroll room to reach the 2px seam (581), not above bar1 (499): excluded.
    scrolling(document.documentElement, innerWidth, innerHeight, innerHeight + 60, 0);
    expect(inPageDOMPruner({ scope: '#seam-field' }).indexedElements).toHaveLength(0);

    // Enough scroll room to clear both bars: jumps over the seam and targets above bar1 (< 500).
    scrolling(document.documentElement, innerWidth, innerHeight, innerHeight + 300, 0);
    const plan = planScrollToReveal(
      field,
      field.getBoundingClientRect(),
      new Set([bar2]),
      createDomQueryCache(),
    );
    expect(plan).toBeDefined();
    expect(plan!.direction).toBe('down');
    expect(plan!.targetY).toBeLessThan(500);
  });

  it('keeps a field inside a scrollable dialog when occluded by the dialog own sticky footer', () => {
    document.body.innerHTML = `
      <div id="dlg" role="dialog" aria-modal="true" style="position:fixed;overflow:auto">
        <input id="dlg-input" placeholder="Inside modal">
        <footer id="dlg-footer" style="position:sticky;bottom:0">Save</footer>
      </div>
    `;
    const dlg = document.querySelector('#dlg')!;
    const field = document.querySelector('#dlg-input')!;
    const footer = document.querySelector('#dlg-footer')!;
    box(dlg, 100, 100, 500, 400);
    box(footer, 100, 420, 500, 80);
    box(field, 120, 440, 220, 30);
    scrolling(dlg, 500, 400, 900, 40);
    hitTest((_x, y) => (y >= 420 && y < 500 ? footer : dlg));

    const snapshot = inPageDOMPruner();
    expect(snapshot.indexedElements.find((el) => el.attributes.id === 'dlg-input')).toMatchObject({
      isOccluded: true,
      scrollToReveal: 'down',
    });
  });

  it.each([
    'modal',
    'backdrop',
    'classless fullscreen scrim',
    'scroll-locked page',
    'co-moving sibling',
    'co-moving transformed fixed cover',
    'no room to scroll',
    'pinned field',
  ])('excludes a fully covered field when blocked by %s', (mode) => {
    if (mode === 'co-moving transformed fixed cover') {
      document.body.innerHTML = `
          <div id="transformed" style="transform:translateZ(0)">
            <input id="answer">
            <div id="cover" style="position:fixed"></div>
          </div>
        `;
    } else {
      document.body.innerHTML = '<input id="answer"><div id="cover"></div>';
    }
    const field = document.querySelector('input')!;
    const cover = document.querySelector('#cover') as HTMLElement;
    cover.style.position = mode === 'co-moving sibling' ? 'absolute' : 'fixed';
    const isFullscreen = mode === 'classless fullscreen scrim' || mode === 'backdrop';
    const top = isFullscreen ? 0 : innerHeight - 100;
    const height = isFullscreen ? innerHeight : 100;
    if (mode === 'modal') {
      cover.setAttribute('role', 'dialog');
      cover.setAttribute('aria-modal', 'true');
      document.body.setAttribute('inert', '');
    }
    if (mode === 'backdrop') cover.className = 'modal-backdrop';
    if (mode === 'pinned field') field.style.position = 'fixed';
    if (mode === 'scroll-locked page') document.body.style.overflow = 'hidden';
    box(cover, 0, top, innerWidth, height);
    box(field, 40, isFullscreen ? 240 : top + 20, 220, 30);
    scrolling(
      document.documentElement,
      innerWidth,
      innerHeight,
      innerHeight + 500,
      mode === 'no room to scroll' ? 480 : 60,
    );
    hitTest((_x, y) => (y >= top && y < top + height ? cover : document.body));

    const snapshot = inPageDOMPruner({ scope: '#answer' });
    expect(snapshot.indexedElements).toHaveLength(0);
  });

  it('excludes a field when a co-moving layer sits beneath a fixed footer in elementsFromPoint', () => {
    document.body.innerHTML = `
      <input id="double-covered">
      <div id="inline-cover" style="position:absolute">Inline cover</div>
      <footer id="fixed-footer" style="position:fixed;bottom:0">Footer</footer>
    `;
    const field = document.querySelector('#double-covered')!;
    const inlineCover = document.querySelector('#inline-cover')!;
    const footer = document.querySelector('#fixed-footer')!;
    const barTop = innerHeight - 100;
    box(footer, 0, barTop, innerWidth, 100);
    box(inlineCover, 30, barTop + 10, 250, 50);
    box(field, 40, barTop + 20, 220, 30);
    scrolling(document.documentElement, innerWidth, innerHeight, innerHeight + 500, 60);
    hitTest((_x, y) => (y >= barTop ? footer : document.body));
    hitStack((_x, y) =>
      y >= barTop ? [footer, inlineCover, field, document.body] : [document.body],
    );

    const snapshot = inPageDOMPruner({ scope: '#double-covered' });
    expect(snapshot.indexedElements).toHaveLength(0);
  });

  it('treats a low-opacity external hit target as a real pointer blocker', () => {
    document.body.innerHTML = `
      <input id="clear-field" placeholder="Under watermark">
      <div id="watermark" style="position:fixed;opacity:0.1">Watermark</div>
    `;
    const field = document.querySelector('#clear-field')!;
    const watermark = document.querySelector('#watermark')!;
    box(watermark, 0, 200, innerWidth, 120);
    box(field, 40, 230, 220, 30);
    scrolling(document.documentElement, innerWidth, innerHeight, innerHeight + 500, 60);
    hitTest((_x, y) => (y >= 200 && y < 320 ? watermark : document.body));

    const scrollBySpy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    extractElementLocationDetails(field, true);
    // Opacity is a paint property, not a click-through grant. The watermark
    // receives the pointer, so the field is not proven reachable at that point.
    expect(scrollBySpy).toHaveBeenCalled();
  });
});
