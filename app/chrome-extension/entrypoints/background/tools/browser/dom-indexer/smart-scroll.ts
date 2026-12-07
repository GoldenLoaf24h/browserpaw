import { composedContains } from './composed-dom';
import { querySelectorAllDeep } from './deep-query';
import { findIndexedElement } from './index-state';
import { computeInteractionScope } from './modal-scope';
import { deepElementFromPoint } from './pointer-reachability';
import { indexElement } from './index-state';
import { isVirtualizedScrollContainer, measureUnoccludedScrollSpan } from './virtualized-scroll';

export type SmartScrollDirection = 'down' | 'up' | 'left' | 'right' | 'top' | 'bottom';

export interface SmartScrollTargetInfo {
  found: boolean;
  reason?: string;
  ambiguous?: boolean;
  isWindow: boolean;
  tagName: string;
  selector?: string;
  ref?: number;
  x: number;
  y: number;
  width: number;
  height: number;
  scrollLeft: number;
  scrollTop: number;
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
  unoccludedWidth?: number;
  unoccludedHeight?: number;
  isVirtualized?: boolean;
  canScrollDown: boolean;
  canScrollUp: boolean;
  canScrollRight: boolean;
  canScrollLeft: boolean;
  atEdge?: boolean;
  direction?: SmartScrollDirection;
}

function readOverflow(el: Element, axis: 'x' | 'y'): string {
  try {
    const style = window.getComputedStyle?.(el);
    if (!style) return '';
    return (axis === 'x' ? style.overflowX : style.overflowY) || '';
  } catch {
    return '';
  }
}

function isOverflowScrollable(el: Element, axis: 'x' | 'y'): boolean {
  return /^(auto|scroll|overlay)$/i.test(readOverflow(el, axis).trim());
}

function horizontalScrollBounds(el: Element | null, scrollWidth: number, clientWidth: number) {
  const range = Math.max(0, scrollWidth - clientWidth);
  const rtl = range > 0 && el && window.getComputedStyle?.(el)?.direction === 'rtl';
  return { left: rtl ? -range : 0, right: rtl ? 0 : range };
}

function horizontalScrollRemaining(
  el: Element | null,
  scrollLeft: number,
  scrollWidth: number,
  clientWidth: number,
) {
  const bounds = horizontalScrollBounds(el, scrollWidth, clientWidth);
  return { left: scrollLeft - bounds.left, right: bounds.right - scrollLeft };
}

function elementCanScrollDirection(el: Element, direction: SmartScrollDirection): boolean {
  const scrollTop = (el as HTMLElement).scrollTop || 0;
  const scrollLeft = (el as HTMLElement).scrollLeft || 0;
  const scrollHeight = el.scrollHeight || 0;
  const scrollWidth = el.scrollWidth || 0;
  const clientHeight = el.clientHeight || 0;
  const clientWidth = el.clientWidth || 0;

  if (direction === 'down' || direction === 'bottom') {
    return isOverflowScrollable(el, 'y') && scrollTop + clientHeight < scrollHeight - 0.5;
  }
  if (direction === 'up' || direction === 'top') {
    return isOverflowScrollable(el, 'y') && scrollTop > 0.5;
  }
  if (direction === 'right' || direction === 'left') {
    return (
      isOverflowScrollable(el, 'x') &&
      horizontalScrollRemaining(el, scrollLeft, scrollWidth, clientWidth)[direction] > 0.5
    );
  }
  return (
    (isOverflowScrollable(el, 'y') &&
      (scrollTop > 0.5 || scrollTop + clientHeight < scrollHeight - 0.5)) ||
    (isOverflowScrollable(el, 'x') &&
      (scrollLeft > 0.5 || scrollLeft + clientWidth < scrollWidth - 0.5))
  );
}

function elementAtEdge(el: Element, direction: SmartScrollDirection): boolean {
  const scrollTop = (el as HTMLElement).scrollTop || 0;
  const scrollLeft = (el as HTMLElement).scrollLeft || 0;
  if (direction === 'down' || direction === 'bottom') {
    return scrollTop + (el.clientHeight || 0) >= (el.scrollHeight || 0) - 0.5;
  }
  if (direction === 'up' || direction === 'top') return scrollTop <= 0.5;
  if (direction === 'right' || direction === 'left') {
    return (
      horizontalScrollRemaining(el, scrollLeft, el.scrollWidth || 0, el.clientWidth || 0)[
        direction
      ] <= 0.5
    );
  }
  return false;
}

function windowMetrics() {
  const doc = (
    typeof document !== 'undefined'
      ? document.scrollingElement || document.documentElement || document.body
      : null
  ) as HTMLElement | null;
  const win = typeof window !== 'undefined' ? window : (globalThis as any).window;
  const scrollY = win?.scrollY || win?.pageYOffset || doc?.scrollTop || 0;
  const scrollX = win?.scrollX || win?.pageXOffset || doc?.scrollLeft || 0;
  const clientWidth = win?.innerWidth || doc?.clientWidth || 800;
  const clientHeight = win?.innerHeight || doc?.clientHeight || 600;
  const scrollHeight = Math.max(
    doc?.scrollHeight || 0,
    (typeof document !== 'undefined' ? document.body?.scrollHeight : 0) || 0,
    clientHeight,
  );
  const scrollWidth = Math.max(
    doc?.scrollWidth || 0,
    (typeof document !== 'undefined' ? document.body?.scrollWidth : 0) || 0,
    clientWidth,
  );
  return { win, doc, scrollX, scrollY, clientWidth, clientHeight, scrollWidth, scrollHeight };
}

function windowCanScrollDirection(direction: SmartScrollDirection): boolean {
  const { doc, scrollX, scrollY, clientWidth, clientHeight, scrollWidth, scrollHeight } =
    windowMetrics();
  if (direction === 'down' || direction === 'bottom') {
    return scrollY + clientHeight < scrollHeight - 0.5;
  }
  if (direction === 'up' || direction === 'top') return scrollY > 0.5;
  if (direction === 'right' || direction === 'left') {
    return horizontalScrollRemaining(doc, scrollX, scrollWidth, clientWidth)[direction] > 0.5;
  }
  return scrollY > 0.5 || scrollY + clientHeight < scrollHeight - 0.5;
}

function elementIsVisible(el: Element): boolean {
  if (!el.isConnected) return false;
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;
  try {
    const style = window.getComputedStyle?.(el);
    if (!style) return true;
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (style.opacity && Number.parseFloat(style.opacity) <= 0) return false;
  } catch {}
  return true;
}

function visibleViewportRect(el: Element, winW: number, winH: number): DOMRect | null {
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (!rect) return null;
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const right = Math.min(winW, rect.right);
  const bottom = Math.min(winH, rect.bottom);
  if (right - left <= 0 || bottom - top <= 0) return null;
  return new DOMRect(left, top, right - left, bottom - top);
}

function selectDispatchPoint(
  target: Element,
  clipped: DOMRect,
  winW: number,
  winH: number,
): { x: number; y: number } | null {
  const pointsFromPoint =
    typeof document !== 'undefined' && typeof document.elementsFromPoint === 'function'
      ? document.elementsFromPoint.bind(document)
      : null;
  const fractions: Array<[number, number]> = [
    [0.5, 0.5],
    [0.5, 0.25],
    [0.5, 0.75],
    [0.25, 0.5],
    [0.75, 0.5],
    [0.1, 0.5],
    [0.9, 0.5],
    [0.5, 0.1],
    [0.5, 0.9],
  ];

  for (const [fx, fy] of fractions) {
    const x = Math.min(
      Math.max(0, Math.round(clipped.left + clipped.width * fx)),
      Math.max(0, Math.min(winW - 1, winW)),
    );
    const y = Math.min(
      Math.max(0, Math.round(clipped.top + clipped.height * fy)),
      Math.max(0, Math.min(winH - 1, winH)),
    );
    if (!pointsFromPoint) return { x, y };
    let hits: Element[] = [];
    try {
      hits = pointsFromPoint(x, y) || [];
    } catch {
      return { x, y };
    }
    if (hits.length === 0) {
      // Layout-less test environments expose elementsFromPoint but not hit
      // testing. The geometric point remains the only verifiable coordinate.
      return { x, y };
    }
    const top = hits[0];
    if (top && composedContains(target, top)) return { x, y };
    if (
      top &&
      top !== document.body &&
      top !== document.documentElement &&
      composedContains(top, target)
    ) {
      // Shadow host of the target container.
      return { x, y };
    }
  }
  return null;
}

function isFormScrollControl(el: Element): boolean {
  const tagName = el.tagName?.toUpperCase();
  return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT';
}

function scrollableAncestor(
  start: Element | null,
  direction: SmartScrollDirection,
  skipFormControls = false,
): HTMLElement | null {
  let current: Element | null = start;
  while (current && current !== document.body && current !== document.documentElement) {
    if (
      (!skipFormControls || !isFormScrollControl(current)) &&
      elementCanScrollDirection(current, direction)
    )
      return current as HTMLElement;
    const parent =
      current.parentElement ||
      ((current.getRootNode() as ShadowRoot | null)?.host as Element | null) ||
      null;
    current = parent;
  }
  return null;
}

function resolveExplicitElement(options?: {
  selector?: string;
  ref?: number;
  coordinate?: { x: number; y: number };
}): { element?: Element; error?: string } {
  if (typeof options?.ref === 'number') {
    const element = findIndexedElement(options.ref);
    return element ? { element } : { error: `index [${options.ref}] not found` };
  }
  if (options?.selector) {
    let matches: Element[] = [];
    try {
      matches = querySelectorAllDeep(options.selector, document);
      if (matches.length === 0) {
        const direct = document.querySelector(options.selector);
        if (direct) matches = [direct];
      }
    } catch {
      return { error: `invalid selector "${options.selector}"` };
    }
    if (matches.length > 1) {
      return {
        error: `selector "${options.selector}" matched ${matches.length} elements`,
      };
    }
    return matches[0]
      ? { element: matches[0] }
      : { error: `selector "${options.selector}" not found` };
  }
  if (options?.coordinate) {
    let element: Element | null = null;
    try {
      element = deepElementFromPoint(options.coordinate.x, options.coordinate.y);
    } catch {}
    return element
      ? { element }
      : { error: `no element at (${options.coordinate.x}, ${options.coordinate.y})` };
  }
  return {};
}

/**
 * Identify the optimal scrollable container on the page, or target a specific
 * container by selector, ref, or coordinate.
 */
export function inPageFindSmartScrollTarget(options?: {
  selector?: string;
  ref?: number;
  coordinate?: { x: number; y: number };
  direction?: SmartScrollDirection;
  isWindow?: boolean;
  measureOnly?: boolean;
  allowAtEdge?: boolean;
}): SmartScrollTargetInfo {
  const unavailable = (reason: string, ambiguous = false): SmartScrollTargetInfo => ({
    found: false,
    reason,
    ambiguous,
    isWindow: false,
    tagName: 'none',
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    scrollLeft: 0,
    scrollTop: 0,
    scrollWidth: 0,
    scrollHeight: 0,
    clientWidth: 0,
    clientHeight: 0,
    canScrollDown: false,
    canScrollUp: false,
    canScrollRight: false,
    canScrollLeft: false,
    atEdge: false,
    direction: options?.direction,
  });

  const direction: SmartScrollDirection = options?.direction || 'down';
  const interactionScope = computeInteractionScope(window);
  const winW = typeof window !== 'undefined' ? window.innerWidth || 800 : 800;
  const winH = typeof window !== 'undefined' ? window.innerHeight || 600 : 600;
  const inInteractionScope = (el: Element): boolean =>
    !interactionScope.focusTrapped ||
    interactionScope.roots.some((root) => root === el || composedContains(root, el));

  const buildContainerInfo = (el: Element): SmartScrollTargetInfo | null => {
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    if (!rect) return null;
    const clipped = visibleViewportRect(el, winW, winH);
    const point = clipped && selectDispatchPoint(el, clipped, winW, winH);
    if (!point && !options?.measureOnly) return null;

    let selector: string | undefined;
    if (el.id) {
      const safeId =
        typeof CSS !== 'undefined' && CSS.escape
          ? CSS.escape(el.id)
          : el.id.replace(/([ #;?%&,.+*~':"!^$[\]()=>|/@])/g, '\\$1');
      selector = `#${safeId}`;
    } else if (!options?.measureOnly) {
      try {
        for (const stale of querySelectorAllDeep(
          '[data-browserpaw-scroll-target="true"]',
          document,
        )) {
          if (stale !== el) stale.removeAttribute('data-browserpaw-scroll-target');
        }
        el.setAttribute('data-browserpaw-scroll-target', 'true');
        selector = `${el.tagName.toLowerCase()}[data-browserpaw-scroll-target="true"]`;
      } catch {
        selector = el.tagName.toLowerCase();
      }
    }

    const scrollTop = el.scrollTop || 0;
    const scrollLeft = el.scrollLeft || 0;
    const scrollHeight = el.scrollHeight || 0;
    const scrollWidth = el.scrollWidth || 0;
    const clientHeight = el.clientHeight || 0;
    const clientWidth = el.clientWidth || 0;
    const horizontal = horizontalScrollRemaining(el, scrollLeft, scrollWidth, clientWidth);
    const spanBox = clipped
      ? { left: clipped.left, top: clipped.top, width: clipped.width, height: clipped.height }
      : { left: 0, top: 0, width: clientWidth, height: clientHeight };
    const win = el.ownerDocument?.defaultView ?? window;
    const unoccluded = measureUnoccludedScrollSpan(el, spanBox, win);
    const isVirtualized = isVirtualizedScrollContainer(el, el.ownerDocument ?? document);
    return {
      found: true,
      isWindow: false,
      tagName: el.tagName.toLowerCase(),
      selector,
      ref: indexElement(el),
      x: point ? point.x : 0,
      y: point ? point.y : 0,
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      scrollLeft,
      scrollTop,
      scrollWidth,
      scrollHeight,
      clientWidth,
      clientHeight,
      unoccludedWidth: unoccluded.width || clientWidth,
      unoccludedHeight: unoccluded.height || clientHeight,
      isVirtualized,
      canScrollDown: scrollTop + clientHeight < scrollHeight - 0.5,
      canScrollUp: scrollTop > 0.5,
      canScrollRight: horizontal.right > 0.5,
      canScrollLeft: horizontal.left > 0.5,
      atEdge: elementAtEdge(el, direction),
      direction,
    };
  };

  const buildWindowInfo = (): SmartScrollTargetInfo => {
    const { win, doc, scrollX, scrollY, clientWidth, clientHeight, scrollWidth, scrollHeight } =
      windowMetrics();
    const horizontal = horizontalScrollRemaining(doc, scrollX, scrollWidth, clientWidth);
    const canScrollDown = scrollY + clientHeight < scrollHeight - 0.5;
    const canScrollUp = scrollY > 0.5;
    const unoccluded = measureUnoccludedScrollSpan(
      null,
      { left: 0, top: 0, width: clientWidth, height: clientHeight },
      win,
    );
    const isVirtualized = isVirtualizedScrollContainer(
      null,
      doc?.ownerDocument ?? win?.document ?? document,
    );
    return {
      found: true,
      isWindow: true,
      tagName: 'window',
      x: Math.round(clientWidth / 2),
      y: Math.round(clientHeight / 2),
      width: clientWidth,
      height: clientHeight,
      scrollLeft: scrollX,
      scrollTop: scrollY,
      scrollWidth,
      scrollHeight,
      clientWidth,
      clientHeight,
      unoccludedWidth: unoccluded.width || clientWidth,
      unoccludedHeight: unoccluded.height || clientHeight,
      isVirtualized,
      canScrollDown,
      canScrollUp,
      canScrollRight: horizontal.right > 0.5,
      canScrollLeft: horizontal.left > 0.5,
      atEdge:
        direction === 'down' || direction === 'bottom'
          ? !canScrollDown
          : direction === 'up' || direction === 'top'
            ? !canScrollUp
            : horizontal[direction] <= 0.5,
      direction,
    };
  };
  if (options?.isWindow) {
    return options.measureOnly || options.allowAtEdge || windowCanScrollDirection(direction)
      ? buildWindowInfo()
      : unavailable('window_cannot_scroll_in_direction');
  }

  const hasExplicitTarget = Boolean(
    typeof options?.ref === 'number' || options?.selector || options?.coordinate,
  );
  if (hasExplicitTarget) {
    const resolved = resolveExplicitElement(options);
    if (!resolved.element) {
      return unavailable(`explicit_scroll_target_not_found: ${resolved.error || 'unknown'}`);
    }
    const targetEl = resolved.element;
    if (options?.measureOnly) {
      return buildContainerInfo(targetEl) ?? unavailable('scroll_target_missing');
    }
    if (!inInteractionScope(targetEl)) {
      return unavailable('target_outside_interaction_scope');
    }

    const targetIsScrollContainer =
      isOverflowScrollable(targetEl, 'y') || isOverflowScrollable(targetEl, 'x');
    const scrollEl = targetIsScrollContainer
      ? elementCanScrollDirection(targetEl, direction) ||
        (options?.allowAtEdge && elementAtEdge(targetEl, direction))
        ? (targetEl as HTMLElement)
        : null
      : scrollableAncestor(targetEl, direction);
    if (!scrollEl) {
      return unavailable(
        elementAtEdge(targetEl, direction)
          ? 'explicit_scroll_target_at_edge'
          : 'explicit_scroll_target_cannot_scroll_in_direction',
      );
    }
    const info = buildContainerInfo(scrollEl);
    return info || unavailable('explicit_scroll_target_has_no_visible_dispatch_point');
  }

  const scopedContainers = (interactionScope.scrollContainers || []).filter((element) =>
    elementCanScrollDirection(element, direction),
  );
  if (interactionScope.focusTrapped) {
    if (scopedContainers.length > 1) {
      return unavailable('ambiguous_scroll_container', true);
    }
    if (scopedContainers.length === 1) {
      const info = buildContainerInfo(scopedContainers[0]);
      return info || unavailable('modal_scroll_container_has_no_visible_dispatch_point');
    }
  }

  // Probe the scroll parent under the viewport center first.
  let centerParent: HTMLElement | null = null;
  if (typeof document.elementFromPoint === 'function') {
    try {
      const centerEl = deepElementFromPoint(winW / 2, winH / 2);
      centerParent = scrollableAncestor(centerEl, direction, true);
    } catch {}
  }
  if (centerParent) {
    const info = buildContainerInfo(centerParent);
    if (info) return info;
  }

  // Otherwise select the visible container with the largest real viewport
  // intersection; proximity breaks ties. No class-name or fixed-size bonuses.
  let best: { el: HTMLElement; area: number; distance: number } | null = null;
  const viewportCenterX = winW / 2;
  const viewportCenterY = winH / 2;
  for (const element of querySelectorAllDeep('*', document)) {
    if (element === document.body || element === document.documentElement) continue;
    if (isFormScrollControl(element)) continue;
    if (!elementCanScrollDirection(element, direction)) continue;
    if (!elementIsVisible(element) || !inInteractionScope(element)) continue;
    const clipped = visibleViewportRect(element, winW, winH);
    if (!clipped) continue;
    const area = clipped.width * clipped.height;
    const distance = Math.hypot(
      clipped.left + clipped.width / 2 - viewportCenterX,
      clipped.top + clipped.height / 2 - viewportCenterY,
    );
    if (
      !best ||
      area > best.area * 1.02 ||
      (Math.abs(area - best.area) <= best.area * 0.02 && distance < best.distance)
    ) {
      best = { el: element as HTMLElement, area, distance };
    }
  }
  if (best) {
    const info = buildContainerInfo(best.el);
    if (info) return info;
  }

  if (
    !interactionScope.focusTrapped &&
    (options?.allowAtEdge || windowCanScrollDirection(direction))
  ) {
    return buildWindowInfo();
  }

  return unavailable('no_scroll_container_in_direction');
}

export function inPagePerformSmartScroll(
  isWindow: boolean,
  selector: string | undefined,
  deltaX: number,
  deltaY: number,
  smooth = true,
  ref?: number,
  toEdge = false,
): {
  success: boolean;
  error?: string;
  newScrollTop: number;
  newScrollLeft: number;
  scrollDeltaX: number;
  scrollDeltaY: number;
  scrolledPixels: number;
  canScrollDown: boolean;
  canScrollUp: boolean;
  atEdge: boolean;
} {
  const behavior: ScrollBehavior = smooth && !toEdge ? 'smooth' : 'instant';

  if (isWindow) {
    const win = typeof window !== 'undefined' ? window : (globalThis as any).window;
    const before = windowMetrics();
    if (typeof win?.scrollBy === 'function') {
      if (toEdge && deltaY !== 0) {
        const maxY = Math.max(0, before.scrollHeight - before.clientHeight);
        const targetY = deltaY > 0 ? maxY : 0;
        win.scrollBy({ left: 0, top: targetY - before.scrollY, behavior });
      } else if (toEdge && deltaX !== 0) {
        const bounds = horizontalScrollBounds(before.doc, before.scrollWidth, before.clientWidth);
        const targetX = deltaX > 0 ? bounds.right : bounds.left;
        win.scrollBy({ left: targetX - before.scrollX, top: 0, behavior });
      } else {
        win.scrollBy({ left: deltaX, top: deltaY, behavior });
      }
    }
    const after = windowMetrics();
    const scrollDeltaY = after.scrollY - before.scrollY;
    const scrollDeltaX = after.scrollX - before.scrollX;
    const horizontal = horizontalScrollRemaining(
      after.doc,
      after.scrollX,
      after.scrollWidth,
      after.clientWidth,
    );
    return {
      success: true,
      newScrollTop: after.scrollY,
      newScrollLeft: after.scrollX,
      scrollDeltaX,
      scrollDeltaY,
      scrolledPixels: Math.round(Math.abs(deltaY !== 0 ? scrollDeltaY : scrollDeltaX)),
      canScrollDown: after.scrollY + after.clientHeight < after.scrollHeight - 0.5,
      canScrollUp: after.scrollY > 0.5,
      atEdge:
        deltaY > 0
          ? after.scrollY + after.clientHeight >= after.scrollHeight - 0.5
          : deltaY < 0
            ? after.scrollY <= 0.5
            : (deltaX > 0 ? horizontal.right : horizontal.left) <= 0.5,
    };
  }

  if (ref === undefined && !selector) {
    return {
      success: false,
      error: 'A container selector is required when isWindow is false',
      newScrollTop: 0,
      newScrollLeft: 0,
      scrollDeltaX: 0,
      scrollDeltaY: 0,
      scrolledPixels: 0,
      canScrollDown: false,
      canScrollUp: false,
      atEdge: false,
    };
  }

  const el = resolveExplicitElement({ ref, selector }).element;
  if (!el) {
    return {
      success: false,
      error: `Scroll target ${ref === undefined ? `selector "${selector}"` : `ref [${ref}]`} was not found; refusing to scroll window`,
      newScrollTop: 0,
      newScrollLeft: 0,
      scrollDeltaX: 0,
      scrollDeltaY: 0,
      scrolledPixels: 0,
      canScrollDown: false,
      canScrollUp: false,
      atEdge: false,
    };
  }

  const htmlEl = el as HTMLElement;
  const beforeTop = htmlEl.scrollTop || 0;
  const beforeLeft = htmlEl.scrollLeft || 0;
  if (toEdge && deltaY !== 0) {
    const maxTop = Math.max(0, (htmlEl.scrollHeight || 0) - (htmlEl.clientHeight || 0));
    htmlEl.scrollTop = deltaY > 0 ? maxTop : 0;
  } else if (toEdge && deltaX !== 0) {
    const bounds = horizontalScrollBounds(htmlEl, htmlEl.scrollWidth || 0, htmlEl.clientWidth || 0);
    htmlEl.scrollLeft = deltaX > 0 ? bounds.right : bounds.left;
  } else if (typeof htmlEl.scrollBy === 'function') {
    htmlEl.scrollBy({ left: deltaX, top: deltaY, behavior });
  } else {
    htmlEl.scrollTop += deltaY;
    htmlEl.scrollLeft += deltaX;
  }

  const afterTop = htmlEl.scrollTop || 0;
  const afterLeft = htmlEl.scrollLeft || 0;
  const scrollDeltaY = afterTop - beforeTop;
  const scrollDeltaX = afterLeft - beforeLeft;
  const canScrollDown = afterTop + (htmlEl.clientHeight || 0) < (htmlEl.scrollHeight || 0) - 0.5;
  const canScrollUp = afterTop > 0.5;

  return {
    success: true,
    newScrollTop: afterTop,
    newScrollLeft: afterLeft,
    scrollDeltaX,
    scrollDeltaY,
    scrolledPixels: Math.round(Math.abs(deltaY !== 0 ? scrollDeltaY : scrollDeltaX)),
    canScrollDown,
    canScrollUp,
    atEdge: elementAtEdge(
      htmlEl,
      deltaY > 0 ? 'down' : deltaY < 0 ? 'up' : deltaX > 0 ? 'right' : 'left',
    ),
  };
}

/**
 * Resolve an asset index (from inPageDOMPruner assets) to image data.
 * Primary path pulls real bytes: canvas -> toDataURL, img/bg-image ->
 * fetch + FileReader in page context (same-origin or CORS-enabled only).
 * Returns rect so background can fall back to viewport cropping when bytes
 * are not obtainable (tainted canvas, opaque cross-origin, video).
 */
