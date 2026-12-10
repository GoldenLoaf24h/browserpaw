import { parseExplicitRole, resolveAriaRole } from './aria-roles';
import { extractComposedVisibleText, isElementHiddenInComposedTree } from './composed-dom';
import { getCachedLabelsForId, isDomQueryCache, type DomQueryCache } from './dom-cache';
import { getSameRootReference } from './element-references';

const CONTENT_NAME_ROLES = new Set(['button', 'link', 'heading', 'option', 'tab', 'menuitem']);

export function normalizeLocatorText(value: string): string {
  return String(value || '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
}

function getLocatorVisibleText(el: Element, cache?: DomQueryCache): string {
  return normalizeLocatorText(extractComposedVisibleText(el, { cache }));
}

export function getAriaLabelledByText(el: Element, cache?: DomQueryCache): string {
  const domCache = isDomQueryCache(cache) ? cache : undefined;
  const ariaLabelledBy = el.getAttribute?.('aria-labelledby')?.trim();
  if (!ariaLabelledBy) return '';
  const parts: string[] = [];
  for (const id of ariaLabelledBy.split(/\s+/).filter(Boolean)) {
    const labelEl = getSameRootReference(el, id);
    const text = labelEl ? getLocatorVisibleText(labelEl, domCache) : '';
    if (text) parts.push(text);
  }
  return normalizeLocatorText(parts.join(' '));
}

export function getNativeLabelText(el: Element, cache?: DomQueryCache): string {
  const domCache = isDomQueryCache(cache) ? cache : undefined;
  const labels = (el as HTMLElement & { labels?: NodeListOf<HTMLLabelElement> }).labels;
  if (labels && labels.length > 0) {
    return normalizeLocatorText(
      Array.from(labels)
        .map((label) => getLocatorVisibleText(label, domCache))
        .join(' '),
    );
  }

  const id = el.getAttribute?.('id');
  if (id) {
    const root = el.getRootNode?.() as ParentNode | undefined;
    if (root && typeof root.querySelectorAll === 'function') {
      const explicitLabels = getCachedLabelsForId(root, id, domCache);
      if (explicitLabels.length > 0) {
        return normalizeLocatorText(
          explicitLabels.map((label) => getLocatorVisibleText(label, domCache)).join(' '),
        );
      }
    }
  }
  const wrappingLabel = el.closest?.('label');
  return wrappingLabel ? getLocatorVisibleText(wrappingLabel, domCache) : '';
}

export function getReferencedSvgName(
  use: Element | null | undefined,
  cache?: DomQueryCache,
): string {
  const domCache = isDomQueryCache(cache) ? cache : undefined;
  if (use?.namespaceURI !== 'http://www.w3.org/2000/svg') return '';
  const href = use.getAttribute('href') ?? use.getAttribute('xlink:href');
  if (!href?.startsWith('#') || href.length === 1) return '';
  const symbol = getSameRootReference(use, href.slice(1));
  if (symbol?.localName !== 'symbol' || symbol.namespaceURI !== use.namespaceURI) return '';
  if (isElementHiddenInComposedTree(use, use.ownerDocument.defaultView, { cache: domCache }))
    return '';
  return normalizeLocatorText(
    getAriaLabelledByText(symbol, domCache) ||
      symbol.getAttribute('aria-label') ||
      symbol.querySelector(':scope > title, :scope > desc')?.textContent ||
      '',
  );
}

export function getLocatorAccessibleName(el: Element, cache?: DomQueryCache): string {
  const domCache = isDomQueryCache(cache) ? cache : undefined;
  const labelledBy = getAriaLabelledByText(el, domCache);
  if (labelledBy) return labelledBy;

  const ariaLabel = normalizeLocatorText(el.getAttribute?.('aria-label') || '');
  if (ariaLabel) return ariaLabel;

  const nativeLabel = getNativeLabelText(el, domCache);
  if (nativeLabel) return nativeLabel;

  const tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    const input = el as HTMLInputElement;
    const type = (input.type || 'text').toLowerCase();
    if (type === 'button' || type === 'submit' || type === 'reset') {
      return normalizeLocatorText(input.value || '');
    }
  }
  if (tag === 'img') {
    return normalizeLocatorText(el.getAttribute('alt') || '');
  }

  const role = parseExplicitRole(el.getAttribute?.('role')) ?? resolveAriaRole(el);
  if (
    CONTENT_NAME_ROLES.has(role || '') ||
    tag === 'button' ||
    tag === 'a' ||
    tag === 'option' ||
    tag === 'summary' ||
    /^h[1-6]$/.test(tag)
  ) {
    const contentName = getLocatorVisibleText(el, domCache);
    if (contentName) return contentName;
  }

  if (el.childElementCount > 0) {
    const innerName =
      normalizeLocatorText(el.querySelector?.('img[alt]')?.getAttribute('alt') || '') ||
      normalizeLocatorText(
        el.querySelector?.('[role="img"][aria-label], [aria-label]')?.getAttribute('aria-label') ||
          '',
      ) ||
      normalizeLocatorText(el.querySelector?.('svg title, svg desc')?.textContent || '') ||
      getReferencedSvgName(el.querySelector?.('svg use'), domCache);
    if (innerName) return innerName;
  }

  return normalizeLocatorText(el.getAttribute?.('title') || '');
}

export function getLocatorLabelText(el: Element, cache?: DomQueryCache): string {
  const domCache = isDomQueryCache(cache) ? cache : undefined;
  return (
    getAriaLabelledByText(el, domCache) ||
    normalizeLocatorText(el.getAttribute?.('aria-label') || '') ||
    getNativeLabelText(el, domCache)
  );
}
