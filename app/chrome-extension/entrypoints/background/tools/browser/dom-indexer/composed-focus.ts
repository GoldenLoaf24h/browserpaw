import { getShadowRoot } from './composed-dom';

export function getDeepActiveElement(): Element | null {
  let active = typeof document !== 'undefined' ? document.activeElement : null;
  const seen = new Set<Element>();
  while (active && !seen.has(active)) {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) break;
    seen.add(active);
    const inner = getShadowRoot(active)?.activeElement;
    if (!inner || inner === active) break;
    active = inner;
  }
  return active;
}
