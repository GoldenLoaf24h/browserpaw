import { composedContains, composedParent } from './composed-dom';
import { getHitStackAt } from './pointer-reachability';

export interface ScrollSpanMeasurement {
  width: number;
  height: number;
  topInset: number;
  bottomInset: number;
}

export type ScrollStepMode = 'default' | 'page' | 'half_page';

function findStickyOrFixedOverlayLayer(
  hit: Element,
  targetEl: Element | null,
  doc: Document,
  win: Window,
): { layer: Element; rect: DOMRect } | null {
  let current: Element | null = hit;
  while (current && current !== doc.body && current !== doc.documentElement) {
    if (current === targetEl) break;
    if (targetEl && composedContains(current, targetEl)) break;
    try {
      const style = win.getComputedStyle?.(current);
      if (
        style &&
        (style.position === 'fixed' || style.position === 'sticky') &&
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        (!style.opacity || Number.parseFloat(style.opacity) > 0)
      ) {
        const rect = current.getBoundingClientRect?.();
        if (rect && rect.width > 0 && rect.height > 0) {
          return { layer: current, rect };
        }
      }
    } catch {}
    current = composedParent(current);
  }
  return null;
}

/**
 * Measure the scroll container's unobstructed visible span by probing fixed/sticky
 * headers or footers covering its center column from the top and bottom edges inward.
 */
export function measureUnoccludedScrollSpan(
  targetEl: Element | null,
  box: { left: number; top: number; width: number; height: number },
  win: Window,
): ScrollSpanMeasurement {
  const width = Math.max(0, Math.round(box.width));
  const height = Math.max(0, Math.round(box.height));
  if (width <= 0 || height <= 0) {
    return { width, height, topInset: 0, bottomInset: 0 };
  }

  const doc = win?.document;
  if (!doc) {
    return { width, height, topInset: 0, bottomInset: 0 };
  }

  const centerX = Math.round(box.left + box.width * 0.5);
  const boxBottom = box.top + box.height;
  const maxEdgeInset = Math.floor(box.height * 0.45);
  const maxTotalInset = Math.floor(box.height * 0.65);

  let topInset = 0;
  for (let probe = 0; probe < 4 && topInset < maxEdgeInset; probe++) {
    const sampleY = Math.round(box.top + topInset + 4);
    if (sampleY >= boxBottom) break;
    const stack = getHitStackAt(centerX, sampleY, doc);
    if (!stack || stack.length === 0) break;

    let edgeBottom = 0;
    for (const hit of stack) {
      if (targetEl && hit === targetEl) break;
      const found = findStickyOrFixedOverlayLayer(hit, targetEl, doc, win);
      if (!found) continue;
      const { rect } = found;
      if (
        rect.height <= maxEdgeInset &&
        rect.top <= box.top + topInset + 8 &&
        rect.bottom > box.top + topInset
      ) {
        edgeBottom = Math.max(edgeBottom, Math.ceil(rect.bottom - box.top));
      }
    }
    if (edgeBottom <= topInset || edgeBottom > maxEdgeInset) break;
    topInset = edgeBottom;
  }

  let bottomInset = 0;
  const maxBottomInset = Math.min(maxEdgeInset, Math.max(0, maxTotalInset - topInset));
  for (let probe = 0; probe < 4 && bottomInset < maxBottomInset; probe++) {
    const sampleY = Math.round(boxBottom - bottomInset - 4);
    if (sampleY <= box.top + topInset) break;
    const stack = getHitStackAt(centerX, sampleY, doc);
    if (!stack || stack.length === 0) break;

    let edgeTop = 0;
    for (const hit of stack) {
      if (targetEl && hit === targetEl) break;
      const found = findStickyOrFixedOverlayLayer(hit, targetEl, doc, win);
      if (!found) continue;
      const { rect } = found;
      if (
        rect.height <= maxEdgeInset &&
        rect.bottom >= boxBottom - bottomInset - 8 &&
        rect.top < boxBottom - bottomInset
      ) {
        edgeTop = Math.max(edgeTop, Math.ceil(boxBottom - rect.top));
      }
    }
    if (edgeTop <= bottomInset || edgeTop > maxBottomInset) break;
    bottomInset = edgeTop;
  }

  return {
    width,
    height: Math.max(1, height - topInset - bottomInset),
    topInset,
    bottomInset,
  };
}

/**
 * Detect virtualized infinite-scroll lists (such as X/Twitter timelines and bookmarks)
 * where items unmount outside a small overscan window around the viewport.
 */
export function isVirtualizedScrollContainer(targetEl: Element | null, doc: Document): boolean {
  const scope = targetEl ?? doc.body ?? doc.documentElement;
  if (!scope) return false;

  try {
    if (scope.matches?.('[role="feed"], [data-virtualized="true"]')) {
      return true;
    }
    if (
      scope.querySelector?.(
        '[data-testid="cellInnerDiv"], [role="feed"], [data-virtualized="true"]',
      )
    ) {
      return true;
    }
    if ((scope.querySelectorAll?.('[data-index], [data-item-index]').length ?? 0) >= 3) {
      return true;
    }

    const positioned = scope.querySelectorAll?.(
      '[style*="translateY" i], [style*="translate3d" i]',
    );
    if (positioned && positioned.length >= 3) {
      const parentCounts = new Map<Element, number>();
      const limit = Math.min(positioned.length, 30);
      for (let index = 0; index < limit; index++) {
        const node = positioned[index] as HTMLElement;
        const parent = node.parentElement;
        if (!parent) continue;
        const position =
          node.style?.position || doc.defaultView?.getComputedStyle?.(node)?.position || '';
        if (position === 'absolute') {
          const nextCount = (parentCounts.get(parent) ?? 0) + 1;
          if (nextCount >= 3) return true;
          parentCounts.set(parent, nextCount);
        }
      }
    }
  } catch {}

  return false;
}

/**
 * Compute an overlap-preserving scroll distance so virtualized lists and pages
 * with sticky headers do not jump past unmounted or occluded items.
 */
export function computeOverlapSafeScrollStep(
  unoccludedSpan: number,
  isVirtualized: boolean,
  mode: ScrollStepMode,
): number {
  if (!Number.isFinite(unoccludedSpan) || unoccludedSpan <= 0) return 0;
  const ratio =
    mode === 'half_page'
      ? 0.5
      : mode === 'page'
        ? isVirtualized
          ? 0.6
          : 0.75
        : isVirtualized
          ? 0.5
          : 0.6;
  return Math.max(1, Math.round(unoccludedSpan * ratio));
}
