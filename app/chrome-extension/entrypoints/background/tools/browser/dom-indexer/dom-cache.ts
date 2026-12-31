export interface DomQueryCache {
  styles: WeakMap<Element, CSSStyleDeclaration | null>;
  rects: WeakMap<Element, DOMRect>;
  subtreeHiddenByFlags: Map<number, WeakMap<Element, boolean>>;
  locatorSubtreeHidden: WeakMap<Element, boolean>;
  labelsByRoot: WeakMap<ParentNode, Map<string, Element[]>>;
  accessibleNames?: WeakMap<Element, string>;
  groupNames?: WeakMap<Element, string>;
  visibleText: WeakMap<Element, string>;
}

export function createDomQueryCache(): DomQueryCache {
  return {
    styles: new WeakMap<Element, CSSStyleDeclaration | null>(),
    rects: new WeakMap<Element, DOMRect>(),
    subtreeHiddenByFlags: new Map<number, WeakMap<Element, boolean>>(),
    locatorSubtreeHidden: new WeakMap<Element, boolean>(),
    labelsByRoot: new WeakMap<ParentNode, Map<string, Element[]>>(),
    accessibleNames: new WeakMap<Element, string>(),
    groupNames: new WeakMap<Element, string>(),
    visibleText: new WeakMap<Element, string>(),
  };
}

export function isDomQueryCache(value: unknown): value is DomQueryCache {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    'styles' in (value as Record<string, unknown>) &&
    'rects' in (value as Record<string, unknown>)
  );
}

export function getCachedLabelsForId(
  root: ParentNode,
  id: string,
  cache?: DomQueryCache,
): Element[] {
  if (!cache || !cache.labelsByRoot) {
    return Array.from(root.querySelectorAll('label[for]')).filter(
      (label) => label.getAttribute('for') === id,
    );
  }
  let byId = cache.labelsByRoot.get(root);
  if (!byId) {
    byId = new Map<string, Element[]>();
    try {
      const labels = root.querySelectorAll('label[for]');
      for (let i = 0; i < labels.length; i++) {
        const label = labels[i];
        const forId = label.getAttribute('for');
        if (!forId) continue;
        const list = byId.get(forId);
        if (list) list.push(label);
        else byId.set(forId, [label]);
      }
    } catch {}
    cache.labelsByRoot.set(root, byId);
  }
  return byId.get(id) ?? [];
}

export function getCachedComputedStyle(
  el: Element,
  win?: Window | null,
  cache?: DomQueryCache,
): CSSStyleDeclaration | null {
  if (cache && cache.styles.has(el)) {
    return cache.styles.get(el) ?? null;
  }
  const view =
    win || el.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
  let style: CSSStyleDeclaration | null = null;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      style = view.getComputedStyle(el);
    } catch {
      style = null;
    }
  }
  if (cache) {
    cache.styles.set(el, style);
  }
  return style;
}

export function getCachedBoundingClientRect(el: Element, cache?: DomQueryCache): DOMRect {
  if (cache) {
    const cached = cache.rects.get(el);
    if (cached) return cached;
  }
  const rect = el.getBoundingClientRect();
  if (cache) {
    cache.rects.set(el, rect);
  }
  return rect;
}

export function getSubtreeHiddenCache(
  cache: DomQueryCache,
  checkAriaHidden: boolean,
  checkOpacity: boolean,
): WeakMap<Element, boolean> {
  const flags = (checkAriaHidden ? 1 : 0) | (checkOpacity ? 2 : 0);
  let map = cache.subtreeHiddenByFlags.get(flags);
  if (!map) {
    map = new WeakMap<Element, boolean>();
    cache.subtreeHiddenByFlags.set(flags, map);
  }
  return map;
}
