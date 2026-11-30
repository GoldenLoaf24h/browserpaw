import { composedClosest, composedParent, extractComposedVisibleText } from './composed-dom';
import { type DomQueryCache } from './dom-cache';
import { computeScopeHash } from '@/utils/scope-hash';

export function computeElementScopeHash(
  el: Element,
  scopeHashes?: WeakMap<Element, string>,
  domCache?: DomQueryCache,
): string {
  try {
    const container =
      composedClosest(el, 'form,dialog,[role="dialog"],article,li,tr,[role="row"]') ||
      composedParent(el);
    if (!container) return '';
    const cached = scopeHashes?.get(container);
    if (cached !== undefined) return cached;
    const scopeText = extractComposedVisibleText(container, { maxLen: 1000, cache: domCache });
    const hash = computeScopeHash(scopeText);
    scopeHashes?.set(container, hash);
    return hash;
  } catch {
    return '';
  }
}
