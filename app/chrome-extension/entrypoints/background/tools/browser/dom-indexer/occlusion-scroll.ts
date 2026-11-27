import type { IndexedElement } from 'chrome-mcp-shared';
import { composedClosest, composedContains, composedParent } from './composed-dom';
import {
  getCachedBoundingClientRect,
  getCachedComputedStyle,
  type DomQueryCache,
} from './dom-cache';
import { isClippedOutOfView } from './inpage-interactions';

export const OVERLAY_OCCLUDER_SELECTOR =
  'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [popover], .modal, .modal-backdrop, [class*="backdrop"], [class*="mask"], [class*="overlay"]';

const EDITABLE_CONTROL_SELECTOR =
  'input:not([type="hidden" i], [type="file" i], [type="button" i], [type="submit" i], [type="reset" i], [type="image" i]), textarea, select, [contenteditable="true" i], [contenteditable=""], [contenteditable="plaintext-only" i]';
const VERTICAL_SCROLL = /^(auto|scroll|overlay)$/;
const SCROLL_BOUNDARY = /^(auto|scroll|overlay|hidden)$/;

/** Recognize an edge bar from actual hit-test results and check whether scrolling can expose the field. */
export function scrollToRevealOccludedControl(
  el: Element,
  target: DOMRect,
  occluders: ReadonlySet<Element>,
  cache: DomQueryCache,
): IndexedElement['scrollToReveal'] {
  if (
    !el.matches(EDITABLE_CONTROL_SELECTOR) ||
    el.matches(':disabled, [readonly], [aria-readonly="true"]') ||
    composedClosest(el, '[inert], [aria-disabled="true"]')
  ) {
    return;
  }

  const doc = el.ownerDocument;
  const win = doc.defaultView;
  if (!win || isClippedOutOfView(el, target, win)) return;
  const { innerWidth, innerHeight } = win;
  const root = doc.scrollingElement || doc.documentElement;
  const styleOf = (node: Element) => getCachedComputedStyle(node, win, cache);
  const overflowY = (node: Element) => {
    const style = styleOf(node);
    return style?.overflowY || style?.overflow || '';
  };

  let bar: Element | null = null;
  for (const hit of occluders) {
    const overlay = composedClosest(hit, OVERLAY_OCCLUDER_SELECTOR);
    if (overlay && !composedContains(overlay, el)) return;
    let positioned: Element | null = hit;
    while (positioned && !/^(fixed|sticky)$/.test(styleOf(positioned)?.position || '')) {
      positioned = composedParent(positioned);
    }
    if (!positioned || (bar && positioned !== bar)) return;
    bar = positioned;
  }
  if (!bar) return;

  const sticky = styleOf(bar)?.position === 'sticky';
  let anchor = root;
  for (let ancestor = composedParent(bar); ancestor; ancestor = composedParent(ancestor)) {
    if (ancestor === root) break;
    if (sticky && SCROLL_BOUNDARY.test(overflowY(ancestor))) {
      anchor = ancestor;
      break;
    }
    const style = styleOf(ancestor);
    // A local fixed containing block may move with the same scroll as the target.
    if (
      !sticky &&
      style &&
      ([style.transform, style.perspective, style.filter, style.backdropFilter].some(
        (value) => value && value !== 'none',
      ) ||
        /\b(layout|paint|content|strict)\b/.test(style.contain) ||
        /\b(transform|filter|perspective|contain)\b/.test(style.willChange))
    ) {
      return;
    }
  }
  if (sticky && !composedContains(anchor, el)) return;

  function scrollport(node: Element) {
    if (node === root) return { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    const rect = getCachedBoundingClientRect(node, cache);
    const left = rect.left + node.clientLeft;
    const top = rect.top + node.clientTop;
    return { left, top, right: left + node.clientWidth, bottom: top + node.clientHeight };
  }

  const port = scrollport(anchor);
  const rect = getCachedBoundingClientRect(bar, cache);
  const coverWidth = Math.min(port.right, rect.right) - Math.max(port.left, rect.left);
  if (coverWidth < (port.right - port.left) * 0.4 || rect.height > (port.bottom - port.top) * 0.4) {
    return;
  }

  const centerX = target.left + target.width / 2;
  const centerY = target.top + target.height / 2;
  if (
    centerX < rect.left ||
    centerX >= rect.right ||
    centerY < rect.top ||
    centerY >= rect.bottom
  ) {
    return;
  }

  const barStyle = styleOf(bar);
  const nearTop = rect.top <= port.top + 15 && (!sticky || hasInset(barStyle?.top));
  const nearBottom = rect.bottom >= port.bottom - 15 && (!sticky || hasInset(barStyle?.bottom));
  if (!nearTop && !nearBottom) return;
  const clearY = nearTop ? rect.bottom + 2 : rect.top - 2;
  if (clearY <= 0 || clearY >= innerHeight) return;
  const needed = Math.abs(clearY - centerY);

  for (let node: Element | null = el; node; node = composedParent(node)) {
    let overflow = overflowY(node);
    if (node === root && (!overflow || overflow === 'visible') && doc.body) {
      overflow = overflowY(doc.body);
    }
    const canScroll =
      node === root ? !/^(hidden|clip)$/.test(overflow) : VERTICAL_SCROLL.test(overflow);
    if (node !== el && canScroll && node.clientHeight > 0) {
      const room = nearTop
        ? node.scrollTop
        : node.scrollHeight - node.clientHeight - node.scrollTop;
      if (room >= needed) {
        const area = scrollport(node);
        if (
          clearY > area.top &&
          clearY < area.bottom &&
          centerX > area.left &&
          centerX < area.right
        ) {
          return nearTop ? 'up' : 'down';
        }
      }
    }
    // Scrolling outside the anchoring container can move the bar and field together.
    if (node === anchor || /^(absolute|fixed|sticky)$/.test(styleOf(node)?.position || '')) break;
  }
}

function hasInset(value: string | undefined): boolean {
  return !!value && value !== 'auto';
}
