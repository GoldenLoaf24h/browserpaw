import { composedChildren } from './composed-dom';

export function createVisualShapeInference(): (element: Element) => string | null {
  // Shape inference scans a candidate's whole subtree, so a nested candidate re-walks nodes an
  // ancestor candidate already visited. Both helpers below are pure per node, so caching them for
  // this snapshot keeps the original document order and depth while visiting each node once.
  const SHAPE_DESCENDANT_TAGS = new Set(['span', 'div', 'i', 'svg', 'polygon', 'circle', 'rect']);
  const ownShapeCache = new WeakMap<Element, string | null>();
  const descendantShapeCache = new WeakMap<Element, string | null>();

  // Shape contributed by the element's own style/tag, in the original rule precedence.
  const ownVisualShape = (el: Element): string | null => {
    const cached = ownShapeCache.get(el);
    if (cached !== undefined) return cached;

    let shape: string | null = null;
    const style = el.getAttribute('style') || '';
    if (/rotate\(\s*(45|135|225|315)deg\s*\)/i.test(style)) {
      shape = 'diamond';
    } else if (/border-radius:\s*(50%|9999px)/i.test(style)) {
      shape = 'circle';
    } else if (/clip-path:\s*polygon/i.test(style)) {
      const pts = (style.match(/%/g) || []).length;
      shape = pts >= 12 ? 'hex' : 'triangle';
    } else {
      const tag = el.tagName.toLowerCase();
      if (tag === 'circle') shape = 'circle';
      else if (tag === 'polygon') shape = 'polygon';
    }

    ownShapeCache.set(el, shape);
    return shape;
  };

  // First shape among the descendants the original selector matched, in document order.
  const descendantShape = (root: Element, seen = new Set<Element>()): string | null => {
    const cached = descendantShapeCache.get(root);
    if (cached !== undefined) return cached;
    if (seen.has(root)) return null;
    seen.add(root);

    let shape: string | null = null;
    for (const child of composedChildren(root)) {
      if (SHAPE_DESCENDANT_TAGS.has(child.tagName.toLowerCase())) {
        shape = ownVisualShape(child);
        if (shape !== null) break;
      }
      shape = descendantShape(child, seen);
      if (shape !== null) break;
    }

    descendantShapeCache.set(root, shape);
    return shape;
  };

  return (element) => ownVisualShape(element) ?? descendantShape(element);
}
