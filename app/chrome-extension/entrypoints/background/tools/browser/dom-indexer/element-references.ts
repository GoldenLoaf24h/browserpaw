import { extractComposedVisibleText, isElementHiddenInComposedTree } from './composed-dom';

export function getSameRootReference(el: Element, id: string): Element | null {
  const root = el.getRootNode?.() as Document | ShadowRoot | null;
  if (!root) return null;
  try {
    if (typeof (root as Document).getElementById === 'function') {
      return (root as Document).getElementById(id);
    }
    return root.querySelector?.(`#${CSS.escape(id)}`) || null;
  } catch {
    return null;
  }
}

export function getVisibleReferenceText(ref: Element | null, maxLen: number): string {
  if (!ref || maxLen <= 0) return '';
  const win = ref.ownerDocument?.defaultView;
  if (isElementHiddenInComposedTree(ref, win)) return '';
  return extractComposedVisibleText(ref, { maxLen });
}

export function getAriaReferenceText(el: Element, attribute: string, maxLen = 120): string {
  const ids = (el.getAttribute?.(attribute) || '').split(/\s+/).filter(Boolean);
  const parts: string[] = [];
  const seen = new Set<Element>();
  for (const id of ids) {
    const ref = getSameRootReference(el, id);
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    const remaining = maxLen - parts.join(' ').length;
    if (remaining <= 0) break;
    const text = getVisibleReferenceText(ref, remaining);
    if (text) parts.push(text);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}
