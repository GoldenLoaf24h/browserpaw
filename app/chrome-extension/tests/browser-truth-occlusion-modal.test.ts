import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  actionPointForElement,
  detectActiveModalBlocker,
  extractElementLocationDetails,
  flattenCompositeCards,
  getIsolatedIndexMap,
  inPageDOMPruner,
  probeElementPointerReachability,
} from '../entrypoints/background/tools/browser/dom-indexer';
import { createDomQueryCache } from '../entrypoints/background/tools/browser/dom-indexer/dom-cache';
import { planScrollToReveal } from '../entrypoints/background/tools/browser/dom-indexer/occlusion-scroll';

const originalHitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
const originalElementsFromPoint = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint');
const resets: Array<() => void> = [];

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
    resets.push(() => {
      if (original) Object.defineProperty(el, key, original);
      else Reflect.deleteProperty(el, key);
    });
  }
}

function hitTest(hit: (x: number, y: number) => Element) {
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });
}

function restoreHitTest() {
  if (originalHitTest) Object.defineProperty(document, 'elementFromPoint', originalHitTest);
  else Reflect.deleteProperty(document, 'elementFromPoint');
  if (originalElementsFromPoint) {
    Object.defineProperty(document, 'elementsFromPoint', originalElementsFromPoint);
  } else {
    Reflect.deleteProperty(document, 'elementsFromPoint');
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  restoreHitTest();
  for (const reset of resets.splice(0)) reset();
  getIsolatedIndexMap().clear();
});

describe('browser-truth pointer reachability', () => {
  it('finds a wrapped inline fragment without counting parent whitespace as a blocker', () => {
    document.body.innerHTML = '<p><a href="/">Wrapped text</a></p>';
    const link = document.querySelector('a')!;
    box(link, 0, 0, 200, 40);
    vi.spyOn(link, 'getClientRects').mockReturnValue([
      new DOMRect(170, 0, 30, 20),
      new DOMRect(0, 20, 30, 20),
    ] as unknown as DOMRectList);
    hitTest((left, top) => (left === 185 && top === 10 ? link : link.parentElement!));
    const probe = probeElementPointerReachability(link, link.getBoundingClientRect());
    expect(probe).toMatchObject({
      status: 'reachable',
      point: { x: 185, y: 10 },
      blockedSamples: 0,
    });
    expect(probe.occludedBy).toBeUndefined();
  });

  it('does not invent a click point when only the shadow host is hit', () => {
    const host = document.createElement('custom-button');
    document.body.append(host);
    const button = document.createElement('button');
    host.attachShadow({ mode: 'open' }).append(button);
    box(button, 0, 0, 80, 32);
    hitTest(() => host);
    const probe = probeElementPointerReachability(button, button.getBoundingClientRect());
    expect(probe.status).toBe('unknown');
    expect(probe.point).toBeUndefined();
    expect(probe.occludedBy).toBeUndefined();
  });

  it('points to a reachable ad dismiss ref without clicking or exposing the covered action', () => {
    document.body.innerHTML =
      '<button id="covered">Covered</button><div class="ad-container" style="position:fixed"><span class="close">×</span></div>';
    const popup = document.querySelector('div')!;
    const close = document.querySelector('span')!;
    box(document.querySelector('button')!, 10, 80, 80, 30);
    box(popup, 0, 0, 270, 140);
    box(close, 230, 5, 30, 30);
    const clicked = vi.fn();
    close.addEventListener('click', clicked);
    hitTest((left, top) => (left >= 230 && top < 35 ? close : popup));
    const result = inPageDOMPruner();
    const ref = result.indexedElements?.find(
      (item) => item.text === '×' && item.isInteractive,
    )?.index;
    expect(ref).toBeDefined();
    expect(result.blockingOverlays).toEqual([{ kind: 'floating', closeRef: ref }]);
    expect(result.treeString).toContain(`browserpaw click ${ref}`);
    expect(result.treeString).not.toContain('Covered');
    expect(clicked).not.toHaveBeenCalled();
  });

  it('returns an already reachable edge control without scrolling', () => {
    document.body.innerHTML = '<button id="edge">Edge action</button>';
    const button = document.getElementById('edge')!;
    box(button, 40, 10, 120, 30);
    hitTest(() => button);

    expect(actionPointForElement(button)).toEqual({ x: 100, y: 25 });

    const scrollBy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    const location = extractElementLocationDetails(button, true);
    expect(location.y).toBe(25);
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('finds a narrow visible strip at 95% of a control with a 4px inset', () => {
    document.body.innerHTML = '<button id="wide">Wide action</button><div id="cover"></div>';
    const button = document.getElementById('wide')!;
    const cover = document.getElementById('cover')!;
    box(button, 0, 100, 100, 40);
    box(cover, 0, 80, 95, 80);
    hitTest((x, y) => (y >= 80 && y < 160 && x < 95 ? cover : button));

    const probe = probeElementPointerReachability(button, button.getBoundingClientRect());
    expect(probe.status).toBe('reachable');
    expect(probe.point?.x).toBeGreaterThanOrEqual(95);
  });

  it('probes just outside an occluder boundary inside the target', () => {
    document.body.innerHTML = '<button id="target">Target</button><div id="cover"></div>';
    const target = document.getElementById('target')!;
    const cover = document.getElementById('cover')!;
    box(target, 0, 100, 100, 40);
    box(cover, 0, 90, 97, 60);
    hitTest((x, y) => (y >= 90 && y < 150 && x < 97 ? cover : target));

    const probe = probeElementPointerReachability(target, target.getBoundingClientRect());
    expect(probe.status).toBe('reachable');
    expect(probe.point?.x).toBeGreaterThanOrEqual(99);
  });

  it('does not grant click-through to a low-opacity external hit target', () => {
    document.body.innerHTML = '<button id="target">Target</button>';
    const target = document.getElementById('target')!;
    const veil = document.createElement('div');
    veil.style.opacity = '0.05';
    veil.style.position = 'fixed';
    veil.style.inset = '0';
    document.body.appendChild(veil);
    box(target, 20, 20, 100, 40);
    box(veil, 0, 0, innerWidth, innerHeight);
    hitTest(() => veil);

    const probe = probeElementPointerReachability(target, target.getBoundingClientRect());
    expect(probe.status).toBe('blocked');
    expect(probe.blockers.has(veil)).toBe(true);
  });
});

describe('browser-truth reveal planning', () => {
  it('ignores overlay-looking class names when rejecting a scroll plan', () => {
    document.body.innerHTML = `
      <input id="field" />
      <div id="toolbar" class="floating-overlay mask" style="position: fixed"></div>
    `;
    const field = document.getElementById('field')!;
    const toolbar = document.getElementById('toolbar')!;
    box(field, 40, 225, 220, 30);
    box(toolbar, 0, 210, innerWidth, 100);
    scrolling(document.documentElement, innerWidth, innerHeight, innerHeight + 500, 120);
    hitTest((_x, y) => (y >= 210 && y < 310 ? toolbar : document.body));

    const plan = planScrollToReveal(
      field,
      field.getBoundingClientRect(),
      new Set([toolbar]),
      createDomQueryCache(),
    );
    expect(plan).toBeDefined();
    expect(plan?.direction).toBe('down');
    expect(Math.abs(plan?.deltaY ?? 0)).toBeGreaterThan(0);
  });
});

describe('browser-truth modal scope', () => {
  it('does not promote a large class-only overlay shell without modal semantics', () => {
    document.body.innerHTML = `
      <button id="page-action">Page action</button>
      <div id="shell" class="overlay-shell"><button id="shell-action">Confirm</button></div>
    `;
    const shell = document.getElementById('shell')!;
    box(shell, 0, 100, innerWidth, Math.round(innerHeight * 0.74));
    box(document.getElementById('page-action')!, 20, 20, 120, 30);
    box(document.getElementById('shell-action')!, 40, 140, 120, 30);

    expect(detectActiveModalBlocker()).toBeNull();
  });

  it('does not promote a full-viewport class-only shell absent from the paint stack', () => {
    document.body.innerHTML = `
      <div id="full-shell" class="overlay-shell" style="position: fixed; inset: 0">
        <button id="shell-close">Confirm</button>
      </div>
    `;
    const shell = document.getElementById('full-shell')!;
    box(shell, 0, 0, innerWidth, innerHeight);
    box(document.getElementById('shell-close')!, 40, 40, 120, 30);
    hitTest(() => document.body);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: () => [document.body],
    });

    expect(detectActiveModalBlocker()).toBeNull();
  });

  it('selects a real alertdialog over a larger dialog in the same stacking context', () => {
    document.body.innerHTML = `
      <div role="dialog" aria-modal="true" id="large" style="position: fixed; z-index: 10"></div>
      <div role="alertdialog" aria-modal="true" id="trap" style="position: fixed; z-index: 20">
        <h2>Discard unsaved changes?</h2>
      </div>
    `;
    box(document.getElementById('large')!, 20, 20, 700, 500);
    box(document.getElementById('trap')!, 200, 180, 320, 180);

    const blocker = detectActiveModalBlocker();
    expect(blocker?.el.id).toBe('trap');
    expect(blocker?.isTrap).toBe(true);
  });

  it('does not promote an inline role=dialog without overlay layout', () => {
    document.body.innerHTML = `
      <div role="dialog" id="inline-dialog" style="width: 500px; height: 80px">
        <button>Close</button>
      </div>
    `;
    box(document.getElementById('inline-dialog')!, 0, 0, 500, 80);

    expect(detectActiveModalBlocker()).toBeNull();
  });

  it('does not promote a positioned dialog on size and paint alone', () => {
    document.body.innerHTML = `
      <div role="dialog" aria-modal="true" id="large-dialog" style="position: fixed; z-index: 10">
        <button>Confirm</button>
      </div>
    `;
    const dialog = document.getElementById('large-dialog')!;
    box(dialog, 20, 20, 700, 500);
    hitTest(() => document.body);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: () => [document.body],
    });

    expect(detectActiveModalBlocker()).toBeNull();
  });
});

describe('browser-truth content preservation', () => {
  it('never prunes a visible control merely because an ancestor looks like an ad', () => {
    document.body.innerHTML = `
      <div class="advertisement">
        <button id="real-action">Buy now</button>
      </div>
    `;
    box(document.getElementById('real-action')!, 20, 20, 120, 30);
    box(document.querySelector('.advertisement')!, 10, 10, 200, 60);

    const snapshot = inPageDOMPruner();
    expect(snapshot.indexedElements.map((el) => el.attributes.id)).toContain('real-action');
  });

  it('never prunes an interactive control whose own identity looks like an ad', () => {
    document.body.innerHTML = '<button id="ad-action" class="ad-banner">Buy now</button>';
    box(document.getElementById('ad-action')!, 20, 20, 120, 30);

    const snapshot = inPageDOMPruner();
    expect(snapshot.indexedElements.map((el) => el.attributes.id)).toContain('ad-action');
  });

  it('keeps a role=switch discoverable inside a flattened card', () => {
    const article = document.createElement('article');
    const link = document.createElement('a');
    link.href = 'https://example.test/item';
    link.textContent = 'Product title';
    const text = document.createElement('span');
    text.textContent = 'Product description';
    const toggle = document.createElement('div');
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-label', 'Subscribe');
    article.append(link, text, toggle);
    document.body.appendChild(article);
    box(article, 0, 0, 500, 200);

    const candidates = [
      { node: link, tag: 'a', rect: {} as DOMRect, isFile: false, isInteractive: true },
      { node: text, tag: 'span', rect: {} as DOMRect, isFile: false, isInteractive: false },
      { node: toggle, tag: 'div', rect: {} as DOMRect, isFile: false, isInteractive: true },
    ];
    expect(flattenCompositeCards(candidates, 120)).toBe(1);
    expect((candidates[2] as any).isCardSecondary).toBeFalsy();
    expect((candidates[2] as any).isActionTrigger).toBe(true);
    expect((candidates[2] as any).actionTriggerType).toBe('control');
  });
});
