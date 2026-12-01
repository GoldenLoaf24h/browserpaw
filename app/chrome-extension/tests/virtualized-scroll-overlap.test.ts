import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeOverlapSafeScrollStep,
  isVirtualizedScrollContainer,
  measureUnoccludedScrollSpan,
} from '../entrypoints/background/tools/browser/dom-indexer/virtualized-scroll';
import {
  getIsolatedIndexMap,
  inPageFindSmartScrollTarget,
  inPageScrollUntilFound,
} from '../entrypoints/background/tools/browser/dom-indexer';
import { smartScrollTool } from '../entrypoints/background/tools/browser/smart-scroll';
import { grepTool } from '../entrypoints/background/tools/browser/grep';
import * as inPageEngine from '../entrypoints/background/tools/browser/in-page-engine';
import * as raceCdpModule from '../utils/race-cdp';
import { cdpSessionManager } from '../utils/cdp-session-manager';

function sizeElement(el: HTMLElement, rect: Partial<DOMRect>) {
  el.getBoundingClientRect = () =>
    ({
      x: rect.left ?? 0,
      y: rect.top ?? 0,
      left: rect.left ?? 0,
      top: rect.top ?? 0,
      right: rect.right ?? (rect.left ?? 0) + (rect.width ?? 0),
      bottom: rect.bottom ?? (rect.top ?? 0) + (rect.height ?? 0),
      width: rect.width ?? 0,
      height: rect.height ?? 0,
      toJSON: () => ({}),
    }) as DOMRect;
}

function defineScrollMetrics(
  el: HTMLElement,
  metrics: { scrollTop?: number; scrollHeight: number; clientHeight: number; clientWidth?: number },
) {
  let scrollTop = metrics.scrollTop ?? 0;
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value;
    },
  });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: metrics.scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: metrics.clientHeight });
  Object.defineProperty(el, 'clientWidth', {
    configurable: true,
    value: metrics.clientWidth ?? 400,
  });
  el.scrollBy = ((options: ScrollToOptions) => {
    scrollTop = Math.min(
      Math.max(0, scrollTop + Number(options.top || 0)),
      Math.max(0, metrics.scrollHeight - metrics.clientHeight),
    );
  }) as typeof el.scrollBy;
}

describe('Virtualized list and overlap-safe scrolling', () => {
  const originalElementsFromPoint = (document as any).elementsFromPoint;
  const originalInnerWidth = window.innerWidth;
  const originalInnerHeight = window.innerHeight;

  beforeEach(() => {
    document.body.innerHTML = '';
    getIsolatedIndexMap().clear();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    getIsolatedIndexMap().clear();
    (document as any).elementsFromPoint = originalElementsFromPoint;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      value: originalInnerHeight,
    });
  });

  it('detects virtualized feeds (role=feed, X cellInnerDiv, data-index, absolute translateY)', () => {
    const feed = document.createElement('div');
    feed.setAttribute('role', 'feed');
    expect(isVirtualizedScrollContainer(feed, document)).toBe(true);

    const bookmarks = document.createElement('div');
    const cell = document.createElement('div');
    cell.setAttribute('data-testid', 'cellInnerDiv');
    bookmarks.appendChild(cell);
    expect(isVirtualizedScrollContainer(bookmarks, document)).toBe(true);

    const indexed = document.createElement('div');
    for (let index = 0; index < 3; index++) {
      const row = document.createElement('div');
      row.setAttribute('data-index', String(index));
      indexed.appendChild(row);
    }
    expect(isVirtualizedScrollContainer(indexed, document)).toBe(true);

    const translated = document.createElement('div');
    for (let index = 0; index < 3; index++) {
      const row = document.createElement('div');
      row.style.position = 'absolute';
      row.style.transform = `translateY(${index * 120}px)`;
      translated.appendChild(row);
    }
    expect(isVirtualizedScrollContainer(translated, document)).toBe(true);

    const plain = document.createElement('div');
    plain.innerHTML = '<article>Post 1</article><article>Post 2</article>';
    expect(isVirtualizedScrollContainer(plain, document)).toBe(false);
  });

  it('reduces effective scroll span when sticky/fixed headers or footers overlap and fails open without layout', () => {
    const container = document.createElement('div');
    sizeElement(container, { left: 0, top: 0, width: 600, height: 600 });

    const header = document.createElement('header');
    header.style.position = 'sticky';
    sizeElement(header, { left: 0, top: 0, width: 600, height: 100 });

    const footer = document.createElement('footer');
    footer.style.position = 'fixed';
    sizeElement(footer, { left: 0, top: 540, width: 600, height: 60 });

    document.body.append(header, container, footer);

    (document as any).elementsFromPoint = (_x: number, y: number) => {
      if (y < 100) return [header, container];
      if (y >= 540) return [footer, container];
      return [container];
    };

    const measured = measureUnoccludedScrollSpan(
      container,
      { left: 0, top: 0, width: 600, height: 600 },
      window,
    );
    expect(measured.topInset).toBe(100);
    expect(measured.bottomInset).toBe(60);
    expect(measured.height).toBe(440);

    (document as any).elementsFromPoint = () => [];
    const failOpen = measureUnoccludedScrollSpan(
      container,
      { left: 0, top: 0, width: 600, height: 600 },
      window,
    );
    expect(failOpen).toEqual({ width: 600, height: 600, topInset: 0, bottomInset: 0 });
  });

  it('computes overlap-preserving scroll steps across modes', () => {
    expect(computeOverlapSafeScrollStep(500, true, 'default')).toBe(250);
    expect(computeOverlapSafeScrollStep(500, true, 'page')).toBe(300);
    expect(computeOverlapSafeScrollStep(500, true, 'half_page')).toBe(250);
    expect(computeOverlapSafeScrollStep(500, false, 'default')).toBe(300);
    expect(computeOverlapSafeScrollStep(500, false, 'page')).toBe(375);
  });

  it('populates unoccludedHeight and isVirtualized for both container and window targets', () => {
    const stickyHeader = document.createElement('div');
    stickyHeader.style.position = 'sticky';
    sizeElement(stickyHeader, { left: 0, top: 0, width: 800, height: 80 });

    const feed = document.createElement('div');
    feed.id = 'x-bookmarks';
    feed.style.overflowY = 'auto';
    sizeElement(feed, { left: 0, top: 0, width: 800, height: 600 });
    defineScrollMetrics(feed, {
      scrollTop: 0,
      scrollHeight: 3000,
      clientHeight: 600,
      clientWidth: 800,
    });
    const cell = document.createElement('div');
    cell.setAttribute('data-testid', 'cellInnerDiv');
    feed.appendChild(cell);

    document.body.append(stickyHeader, feed);
    (document as any).elementsFromPoint = (_x: number, y: number) =>
      y < 80 ? [stickyHeader, feed] : [feed];

    const containerInfo = inPageFindSmartScrollTarget({
      selector: '#x-bookmarks',
      direction: 'down',
    });
    expect(containerInfo.found).toBe(true);
    expect(containerInfo.isVirtualized).toBe(true);
    expect(containerInfo.unoccludedHeight).toBe(520);

    Object.defineProperty(document.documentElement, 'scrollHeight', {
      configurable: true,
      value: 3000,
    });
    Object.defineProperty(document.documentElement, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const windowInfo = inPageFindSmartScrollTarget({ isWindow: true, direction: 'down' });
    expect(windowInfo.found).toBe(true);
    expect(windowInfo.isWindow).toBe(true);
    expect(windowInfo.isVirtualized).toBe(true);
    expect(windowInfo.unoccludedHeight).toBe(520);
  });

  it('does not skip an unmounted virtualized bookmark item during inPageScrollUntilFound', async () => {
    const stickyHeader = document.createElement('div');
    stickyHeader.style.position = 'sticky';
    sizeElement(stickyHeader, { left: 0, top: 0, width: 600, height: 100 });

    const container = document.createElement('div');
    container.id = 'bookmark-feed';
    container.style.overflowY = 'auto';
    sizeElement(container, { left: 0, top: 0, width: 600, height: 600 });
    document.body.append(stickyHeader, container);

    (document as any).elementsFromPoint = (_x: number, y: number) =>
      y < 100 ? [stickyHeader, container] : [container];

    let scrollTop = 0;
    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
        syncMountedWindow();
      },
    });
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 3000 });
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 600 });
    Object.defineProperty(container, 'clientWidth', { configurable: true, value: 600 });
    container.scrollBy = ((opts: ScrollToOptions) => {
      scrollTop = Math.min(2400, Math.max(0, scrollTop + Number(opts.top || 0)));
      syncMountedWindow();
    }) as typeof container.scrollBy;

    // The target item is only mounted while scrollTop is inside [460, 620].
    // A naive 0.85 * 600 = 510px or 0.8 * 600 = 480px jump skips past [460, 620] in step 1 or 2,
    // whereas the overlap-safe step (0.5 * (600 - 100) = 250px) lands at 250 -> 500 and hits it.
    const syncMountedWindow = () => {
      container.innerHTML = '';
      const visibleCell = document.createElement('div');
      visibleCell.setAttribute('data-testid', 'cellInnerDiv');
      const item = document.createElement('article');
      const isTargetMounted = scrollTop >= 460 && scrollTop <= 620;
      item.textContent = isTargetMounted
        ? 'Bookmark #14: Virtualized Scroll Target'
        : `Bookmark near scrollTop=${scrollTop}`;
      item.scrollIntoView = vi.fn();
      sizeElement(item, { left: 20, top: 140, width: 500, height: 100 });
      visibleCell.appendChild(item);
      container.appendChild(visibleCell);
    };
    syncMountedWindow();

    const found = await inPageScrollUntilFound({
      query: 'Bookmark #14: Virtualized Scroll Target',
      containerSelector: '#bookmark-feed',
      maxSteps: 6,
      settleMs: 10,
    });

    expect(found.found).toBe(true);
    expect(found.stepsTaken).toBe(2);
    expect(found.scrolledPx).toBe(500);

    // Explicit stepPx overrides the default overlap-safe step and demonstrates the skip
    scrollTop = 0;
    syncMountedWindow();
    const skipped = await inPageScrollUntilFound({
      query: 'Bookmark #14: Virtualized Scroll Target',
      containerSelector: '#bookmark-feed',
      maxSteps: 3,
      stepPx: 700,
      settleMs: 10,
    });
    expect(skipped.found).toBe(false);
  });

  it('uses unoccluded overlap-safe distances and surfaces isVirtualized in smartScrollTool', async () => {
    const tabId = 9812;
    (smartScrollTool as any).resolveAffinityTab = vi.fn().mockResolvedValue({ id: tabId });
    (globalThis as any).chrome = {
      tabs: {
        get: vi.fn().mockResolvedValue({ id: tabId, active: true }),
      },
    };
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(
      async (_tabId: number, _purpose: string, fn: any) => fn(),
    );
    vi.spyOn(raceCdpModule, 'raceCdp').mockResolvedValue({});

    let findCalls = 0;
    vi.spyOn(inPageEngine, 'executeInPage').mockImplementation(async (_target, fnName) => {
      if (fnName === 'inPageFindSmartScrollTarget') {
        findCalls++;
        const scrollTop = findCalls === 1 ? 0 : 250;
        return [
          {
            result: {
              found: true,
              isWindow: false,
              tagName: 'div',
              selector: '#x-bookmarks',
              x: 300,
              y: 300,
              width: 600,
              height: 600,
              scrollTop,
              scrollLeft: 0,
              scrollHeight: 3000,
              scrollWidth: 600,
              clientHeight: 600,
              clientWidth: 600,
              unoccludedHeight: 500,
              unoccludedWidth: 600,
              isVirtualized: true,
              canScrollDown: true,
              canScrollUp: scrollTop > 0,
              canScrollRight: false,
              canScrollLeft: false,
              atEdge: false,
            },
          },
        ] as any;
      }
      return [] as any;
    });

    const res = await smartScrollTool.execute({
      tabId,
      selector: '#x-bookmarks',
      direction: 'down',
      smooth: false,
      waitForSettle: false,
    });

    expect(res.isError).toBe(false);
    const payload = JSON.parse((res.content[0] as any).text);
    expect(payload.requestedPixels).toBe(250);
    expect(payload.target.isVirtualized).toBe(true);
  });

  it('omits hardcoded 800px stepPx in grepTool autoScroll unless caller supplies one', async () => {
    const tabId = 9813;
    vi.spyOn(grepTool as any, 'resolveAffinityTab').mockResolvedValue({
      id: tabId,
      url: 'https://x.com/i/bookmarks',
    });
    const calls: Array<{ fnName: string; args: any[] }> = [];
    vi.spyOn(inPageEngine, 'executeInPage').mockImplementation(async (_target, fnName, args) => {
      calls.push({ fnName, args: args ?? [] });
      if (fnName === 'inPageDOMPruner') {
        return [{ frameId: 0, result: { indexedElements: [], indexMap: {} } }] as any;
      }
      if (fnName === 'inPageScrollUntilFound') {
        return [
          {
            frameId: 0,
            result: {
              found: true,
              index: 5,
              tagName: 'article',
              text: 'Saved bookmark',
              stepsTaken: 2,
              scrolledPx: 500,
              coordinates: { x: 200, y: 200 },
            },
          },
        ] as any;
      }
      return [] as any;
    });

    const res = await grepTool.execute({
      tabId,
      query: 'Saved bookmark',
      autoScroll: true,
    });
    expect(res.isError).toBe(false);
    const scrollCall = calls.find((c) => c.fnName === 'inPageScrollUntilFound');
    expect(scrollCall).toBeDefined();
    expect(scrollCall?.args[0]).toEqual({
      query: 'Saved bookmark',
      isRegex: undefined,
      maxSteps: 16,
    });
    expect('stepPx' in (scrollCall?.args[0] ?? {})).toBe(false);
  });
});
