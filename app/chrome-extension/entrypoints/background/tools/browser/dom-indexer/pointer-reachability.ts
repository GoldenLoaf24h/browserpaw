import {
  composedClosest,
  composedContains,
  composedParent,
  extractComposedVisibleText,
  getShadowRoot,
  isElementHiddenInComposedTree,
} from './composed-dom';
import { querySelectorDeep } from './deep-query';
import {
  type DomQueryCache,
  getCachedBoundingClientRect,
  getCachedComputedStyle,
} from './dom-cache';
import { type PointerProbeBudget } from './pointer-probe-budget';

export function hitElementAtPoint(target: Element, x: number, y: number): Element | null {
  const deep = deepElementFromPoint(x, y);
  if (!deep) return null;
  if (deep === target || composedContains(target, deep) || composedContains(deep, target)) {
    return deep;
  }
  return deep;
}

export function interceptingElementAtPoint(target: Element, x: number, y: number): Element | null {
  const hitElement = hitElementAtPoint(target, x, y);
  if (!hitElement) return null;

  let current: Element | null = hitElement;
  while (current && current !== target) current = composedParent(current);
  if (current === target) return null;

  current = target;
  while (current && current !== hitElement) current = composedParent(current);
  if (current === hitElement) return null; // It's the target itself or inside it

  return hitElement;
}

export function describeHitTarget(element: Element): string {
  let modal: Element | null = element;
  while (modal) {
    const role = modal.getAttribute?.('role');
    const ariaModal = modal.getAttribute?.('aria-modal');
    if (role === 'dialog' || ariaModal === 'true') {
      const name =
        modal.getAttribute?.('aria-label') ||
        modal.getAttribute?.('aria-labelledby') ||
        extractComposedVisibleText(querySelectorDeep('h1,h2,h3,h4,h5,h6', modal), { maxLen: 80 });
      return name ? `dialog "${name}"` : 'dialog';
    }
    modal = composedParent(modal);
  }

  const tag = element.tagName.toLowerCase();
  const id = element.id ? ` id="${element.id}"` : '';
  const classAttr =
    typeof element.className === 'string' && element.className.trim()
      ? ` class="${element.className.trim()}"`
      : '';
  const roleAttr = element.getAttribute?.('role') ? ` role="${element.getAttribute('role')}"` : '';
  return `<${tag}${id}${classAttr}${roleAttr}>`;
}

/**
 * Resolves the true visual element at (x, y) by descending through all open and closed ShadowRoot boundaries.
 */
export function deepElementFromPoint(
  x: number,
  y: number,
  startRoot?: Document | ShadowRoot | Element,
): Element | null {
  const doc: Document | null =
    (startRoot &&
      ((startRoot as any).ownerDocument ||
        ((startRoot as any).nodeType === 9 ? (startRoot as Document) : null))) ||
    (typeof document !== 'undefined' ? document : null);
  if (!doc && !startRoot) return null;

  let current: Element | null = null;
  try {
    if (
      startRoot &&
      ((typeof Document !== 'undefined' && startRoot instanceof Document) ||
        (startRoot as any).nodeType === 11 ||
        (startRoot as any).nodeType === 9 ||
        typeof (startRoot as any).elementFromPoint === 'function')
    ) {
      current = (startRoot as Document | ShadowRoot).elementFromPoint(x, y);
    } else if (
      startRoot &&
      ((typeof Element !== 'undefined' && startRoot instanceof Element) ||
        Boolean((startRoot as any).tagName))
    ) {
      const sr = getShadowRoot(startRoot as Element);
      if (sr && typeof (sr as any).elementFromPoint === 'function') {
        current = (sr as any).elementFromPoint(x, y);
      } else {
        current = startRoot as Element;
      }
    } else if (doc && typeof doc.elementFromPoint === 'function') {
      current = doc.elementFromPoint(x, y);
    }
  } catch {}

  if (!current) return null;

  const visited = new Set<Element>();
  while (current && !visited.has(current)) {
    visited.add(current);
    try {
      const shadow = getShadowRoot(current);
      if (shadow && typeof (shadow as any).elementFromPoint === 'function') {
        const inner = (shadow as any).elementFromPoint(x, y);
        if (inner && inner !== current) {
          current = inner;
          continue;
        }
      }
    } catch {}
    break;
  }
  return current;
}

/**
 * Measure fixed/sticky chrome that actually intersects a viewport edge.
 *
 * Kept as an exported compatibility helper for callers that still need a coarse
 * margin (smart scrolling, diagnostics, external imports). Locating and action
 * point selection no longer use it: they prove reachability with a live hit test.
 * There is deliberately no tag/class allowlist, width ratio, height band, or cap.
 */
export function getStickyOcclusionMargins(
  win: Window,
  target?: Element,
): { top: number; bottom: number } {
  let topMargin = 0;
  let bottomMargin = 0;
  try {
    const doc = win.document;
    if (!doc || typeof doc.querySelectorAll !== 'function') return { top: 0, bottom: 0 };
    const vpH = win.innerHeight || doc.documentElement?.clientHeight || 800;
    const candidates = doc.querySelectorAll('*');
    for (const c of Array.from(candidates)) {
      if (!(c instanceof (win as any).HTMLElement)) continue;
      if (target && composedContains(c, target)) continue;
      let s: CSSStyleDeclaration;
      try {
        s = win.getComputedStyle(c);
      } catch {
        continue;
      }
      if (s.position !== 'fixed' && s.position !== 'sticky') continue;
      if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') {
        continue;
      }
      if (s.pointerEvents === 'none') continue;
      const r = c.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.top <= 0.5 && r.bottom > 0) {
        topMargin = Math.max(topMargin, Math.round(r.bottom));
      }
      if (r.bottom >= vpH - 0.5 && r.top < vpH) {
        bottomMargin = Math.max(bottomMargin, Math.round(vpH - r.top));
      }
    }
  } catch {}
  return { top: topMargin, bottom: bottomMargin };
}

export interface PointerPoint {
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
}

export interface PointerReachability {
  status: 'reachable' | 'blocked' | 'unknown';
  point?: PointerPoint;
  blockers: Set<Element>;
  occludedBy?: string;
  sampled: number;
  blockedSamples: number;
  unknownSamples: number;
}

/** Raw paint-order stack at a viewport point, or null when the environment has no usable hit test. */
export function getHitStackAt(x: number, y: number, doc?: Document | null): Element[] | null {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : null);
  if (!targetDoc || typeof (targetDoc as any).elementsFromPoint !== 'function') return null;
  try {
    const stack = (targetDoc as any).elementsFromPoint(x, y);
    if (!Array.isArray(stack) || stack.length === 0) return null;
    return stack.filter((entry): entry is Element => Boolean(entry) && entry.nodeType === 1);
  } catch {
    return null;
  }
}

export function isNativeCheckable(
  element: Element,
): element is HTMLInputElement & { type: 'checkbox' | 'radio' } {
  return (
    element instanceof HTMLInputElement && (element.type === 'checkbox' || element.type === 'radio')
  );
}

const LABEL_ACTIVATION_BLOCKERS = [
  'a[href],area[href],audio[controls],video[controls],button,input,select,textarea',
  'details,summary,iframe,embed,meter,object,output,progress,[tabindex],[contenteditable]',
  '[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="option"],[role="switch"],[role^="menuitem"]',
].join(',');

function isLabelControlFor(node: Element, target: Element, label?: HTMLLabelElement): boolean {
  for (let current: Element | null = node; current; current = composedParent(current)) {
    if (current.tagName.toLowerCase() === 'label') {
      return (!label || current === label) && (current as HTMLLabelElement).control === target;
    }
    if (current.matches?.(LABEL_ACTIVATION_BLOCKERS)) {
      return false;
    }
  }
  return false;
}

export function getNativeChoiceLabels(
  element: Element,
  win: Window,
  cache?: DomQueryCache,
): HTMLLabelElement[] {
  if (
    !isNativeCheckable(element) ||
    !element.isConnected ||
    getCachedComputedStyle(element, win, cache)?.opacity !== '0' ||
    element.matches(':disabled') ||
    composedClosest(element, '[aria-disabled="true"]') ||
    isElementHiddenInComposedTree(element, win, { checkOpacity: false, cache }) ||
    isElementHiddenInComposedTree(composedParent(element), win, { cache }) ||
    element.checkVisibility?.({ checkVisibilityCSS: true }) === false
  ) {
    return [];
  }

  return Array.from(element.labels ?? []).filter((label) => {
    if (
      label.control !== element ||
      !label.isConnected ||
      label.ownerDocument !== element.ownerDocument ||
      composedClosest(label, '[aria-disabled="true"]') ||
      isElementHiddenInComposedTree(label, win, { cache }) ||
      label.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false
    ) {
      return false;
    }
    const rect = getCachedBoundingClientRect(label, cache);
    return rect.width > 0 && rect.height > 0;
  });
}

function hitBelongsToTarget(hit: Element, target: Element): boolean {
  if (hit === target) return true;
  if (
    (hit.tagName.toLowerCase() === 'label' || isNativeCheckable(target)) &&
    isLabelControlFor(hit, target)
  ) {
    return true;
  }
  return composedContains(target, hit);
}

function pointerBlockingStyle(
  node: Element,
  win: Window,
  cache?: DomQueryCache,
): CSSStyleDeclaration | null {
  const style = getCachedComputedStyle(node, win, cache);
  if (
    !style ||
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    style.visibility === 'collapse' ||
    style.pointerEvents === 'none'
  ) {
    return null;
  }
  return style;
}

function describePointerOccluder(node: Element): string {
  const tag = node.tagName?.toLowerCase() || 'element';
  const id = node.id ? `#${node.id}` : '';
  return `${tag}${id}`;
}

export function probeTargetPoint(
  target: Element,
  x: number,
  y: number,
  win: Window,
  budget?: PointerProbeBudget,
  cache?: DomQueryCache,
  label?: HTMLLabelElement,
): { status: 'reachable' | 'blocked' | 'unknown'; blockers: Element[]; top: Element | null } {
  const doc = target.ownerDocument;
  const hit = budget ? budget.hitAt(x, y) : deepElementFromPoint(x, y, doc);
  if (!hit) return { status: 'unknown', blockers: [], top: null };
  if (label ? isLabelControlFor(hit, target, label) : hitBelongsToTarget(hit, target)) {
    return { status: 'reachable', blockers: [], top: hit };
  }
  if (composedContains(hit, target)) return { status: 'unknown', blockers: [], top: hit };

  const blockers: Element[] = [];
  const stack = budget ? budget.stackAt(x, y) : getHitStackAt(x, y, doc);
  if (stack) {
    for (const layer of stack) {
      // Reaching the target (or one of its ancestors) means everything later in
      // the paint stack is behind it and cannot intercept the pointer.
      if (layer === target || composedContains(layer, target) || composedContains(target, layer)) {
        break;
      }
      if (pointerBlockingStyle(layer, win, cache)) blockers.push(layer);
    }
  }
  if (blockers.length === 0) {
    if (pointerBlockingStyle(hit, win, cache)) blockers.push(hit);
    else return { status: 'unknown', blockers: [], top: hit };
  }
  return { status: 'blocked', blockers, top: hit };
}

/**
 * Prove pointer reachability with real hit-test evidence.
 *
 * Probes the geometric center first, then near-edge insets of the actual clipped
 * visible rect, then points just outside every discovered occluder boundary. A
 * point is only "reachable" when the top pointer-receiving element is the target,
 * one of its descendants/ancestors, or its associated label. Transparency is not
 * treated as click-through: an external element that receives the pointer blocks.
 */
export function probeElementPointerReachability(
  target: Element,
  rect: DOMRect,
  win: Window = target.ownerDocument?.defaultView || window,
  options?: {
    maxProbes?: number;
    budget?: PointerProbeBudget;
    domCache?: DomQueryCache;
    label?: HTMLLabelElement;
  },
): PointerReachability {
  const result: PointerReachability = {
    status: 'unknown',
    blockers: new Set<Element>(),
    sampled: 0,
    blockedSamples: 0,
    unknownSamples: 0,
  };
  if (!rect || rect.width <= 0 || rect.height <= 0) return result;

  const vw = win.innerWidth || 0;
  const vh = win.innerHeight || 0;
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const right = Math.min(vw, rect.right);
  const bottom = Math.min(vh, rect.bottom);
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return result;

  const maxProbes = Math.max(8, options?.maxProbes ?? 48);
  const insetX = Math.min(4, width * 0.08);
  const insetY = Math.min(4, height * 0.08);
  const centerX = left + width / 2;
  const centerY = top + height / 2;
  const seen = new Set<string>();
  const queue: Array<{ x: number; y: number }> = [];
  const enqueue = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const cx = Math.max(left, Math.min(right, x));
    const cy = Math.max(top, Math.min(bottom, y));
    if (cx < 0 || cy < 0 || cx >= vw || cy >= vh) return;
    const key = `${Math.round(cx * 10)}:${Math.round(cy * 10)}`;
    if (seen.has(key)) return;
    seen.add(key);
    queue.push({ x: cx, y: cy });
  };

  // Center first, then the near-edge inset points that expose narrow slivers.
  enqueue(centerX, centerY);
  enqueue(left + insetX, centerY);
  enqueue(right - insetX, centerY);
  enqueue(centerX, top + insetY);
  enqueue(centerX, bottom - insetY);
  enqueue(left + insetX, top + insetY);
  enqueue(right - insetX, top + insetY);
  enqueue(left + insetX, bottom - insetY);
  enqueue(right - insetX, bottom - insetY);

  while (queue.length > 0 && result.sampled < maxProbes) {
    const point = queue.shift()!;
    result.sampled++;
    const probe = probeTargetPoint(
      target,
      point.x,
      point.y,
      win,
      options?.budget,
      options?.domCache,
      options?.label,
    );
    if (probe.status === 'reachable') {
      result.status = 'reachable';
      result.point = {
        x: point.x,
        y: point.y,
        offsetX: point.x - rect.left,
        offsetY: point.y - rect.top,
      };
      return result;
    }
    if (probe.status === 'unknown') {
      result.unknownSamples++;
      if (options?.budget?.exhausted) break;
      if (result.sampled === 1 && probe.top && !options?.label) {
        const fragments = target.getClientRects?.();
        if (fragments?.length > 1) {
          const start = queue.length;
          for (let index = 0; index < fragments.length && queue.length - start < 6; index++) {
            const fragment = fragments[index];
            const xMin = Math.max(left, fragment.left);
            const xMax = Math.min(right, fragment.right);
            const yMin = Math.max(top, fragment.top);
            const yMax = Math.min(bottom, fragment.bottom);
            if (xMin < xMax && yMin < yMax) enqueue((xMin + xMax) / 2, (yMin + yMax) / 2);
          }
          queue.unshift(...queue.splice(start));
        }
      }
      continue;
    }

    result.blockedSamples++;
    if (!result.occludedBy && probe.top) result.occludedBy = describePointerOccluder(probe.top);
    for (const blocker of probe.blockers) {
      result.blockers.add(blocker);
      let bRect: DOMRect | null = null;
      try {
        bRect = getCachedBoundingClientRect(blocker, options?.domCache);
      } catch {}
      if (!bRect || bRect.width <= 0 || bRect.height <= 0) continue;

      // Adaptive occluder-boundary probing: an uncovered sliver often starts a
      // couple of pixels outside the blocker, not on a ratio grid.
      enqueue(bRect.left - 2, point.y);
      enqueue(bRect.right + 2, point.y);
      enqueue(point.x, bRect.top - 2);
      enqueue(point.x, bRect.bottom + 2);
      enqueue(bRect.left - 2, centerY);
      enqueue(bRect.right + 2, centerY);
      enqueue(centerX, bRect.top - 2);
      enqueue(centerX, bRect.bottom + 2);
      enqueue(bRect.left - 2, bRect.top - 2);
      enqueue(bRect.right + 2, bRect.bottom + 2);
    }
  }

  if (
    result.blockedSamples > 0 &&
    result.unknownSamples === 0 &&
    queue.length === 0 &&
    !options?.budget?.exhausted
  ) {
    result.status = 'blocked';
  } else {
    result.status = 'unknown';
  }
  return result;
}

export function probeNativeChoiceLabel(
  input: Element,
  labels: readonly HTMLLabelElement[],
  win: Window,
  options?: {
    point?: { x: number; y: number };
    budget?: PointerProbeBudget;
    domCache?: DomQueryCache;
  },
): { label: HTMLLabelElement; point: PointerPoint } | undefined {
  const bounds = getCachedBoundingClientRect(input, options?.domCache);
  for (const label of labels) {
    const rect = getCachedBoundingClientRect(label, options?.domCache);
    const point = options?.point;
    if (point) {
      if (
        point.x >= rect.left &&
        point.x < rect.right &&
        point.y >= rect.top &&
        point.y < rect.bottom &&
        probeTargetPoint(input, point.x, point.y, win, undefined, undefined, label).status ===
          'reachable'
      ) {
        return {
          label,
          point: {
            ...point,
            offsetX: point.x - bounds.left,
            offsetY: point.y - bounds.top,
          },
        };
      }
    } else {
      const hit = probeElementPointerReachability(input, rect, win, { ...options, label });
      if (hit.point) {
        return {
          label,
          point: {
            x: hit.point.x,
            y: hit.point.y,
            offsetX: hit.point.x - bounds.left,
            offsetY: hit.point.y - bounds.top,
          },
        };
      }
    }
  }
  return undefined;
}
