import { parseExplicitRole, resolveAriaRole } from './aria-roles';
import { extractComposedVisibleText, isElementHiddenInComposedTree } from './composed-dom';
import { type DomQueryCache } from './dom-cache';
import { getSameRootReference } from './element-references';

export function normalizeLocatorText(value: string): string {
  return String(value || '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
}

function getLocatorVisibleText(el: Element, cache?: DomQueryCache): string {
  return normalizeLocatorText(extractComposedVisibleText(el, { cache }));
}

export function getAriaLabelledByText(el: Element): string {
  const ariaLabelledBy = el.getAttribute?.('aria-labelledby')?.trim();
  if (!ariaLabelledBy) return '';
  const parts: string[] = [];
  for (const id of ariaLabelledBy.split(/\s+/).filter(Boolean)) {
    const labelEl = getSameRootReference(el, id);
    const text = labelEl ? getLocatorVisibleText(labelEl) : '';
    if (text) parts.push(text);
  }
  return normalizeLocatorText(parts.join(' '));
}

export function getNativeLabelText(el: Element): string {
  const labels = (el as HTMLElement & { labels?: NodeListOf<HTMLLabelElement> }).labels;
  if (labels && labels.length > 0) {
    return normalizeLocatorText(
      Array.from(labels)
        .map((label) => getLocatorVisibleText(label))
        .join(' '),
    );
  }

  const id = el.getAttribute?.('id');
  if (id) {
    const explicitLabels = Array.from(
      (el.getRootNode() as ParentNode).querySelectorAll('label[for]'),
    ).filter((label) => label.getAttribute('for') === id);
    if (explicitLabels.length > 0) {
      return normalizeLocatorText(
        explicitLabels.map((label) => getLocatorVisibleText(label)).join(' '),
      );
    }
  }
  const wrappingLabel = el.closest?.('label');
  return wrappingLabel ? getLocatorVisibleText(wrappingLabel) : '';
}

export function getReferencedSvgName(
  use: Element | null | undefined,
  cache?: DomQueryCache,
): string {
  if (use?.namespaceURI !== 'http://www.w3.org/2000/svg') return '';
  const href = use.getAttribute('href') ?? use.getAttribute('xlink:href');
  if (!href?.startsWith('#') || href.length === 1) return '';
  const symbol = getSameRootReference(use, href.slice(1));
  if (symbol?.localName !== 'symbol' || symbol.namespaceURI !== use.namespaceURI) return '';
  if (isElementHiddenInComposedTree(use, use.ownerDocument.defaultView, { cache })) return '';
  return normalizeLocatorText(
    getAriaLabelledByText(symbol) ||
      symbol.getAttribute('aria-label') ||
      symbol.querySelector(':scope > title, :scope > desc')?.textContent ||
      '',
  );
}

export function getLocatorAccessibleName(el: Element): string {
  const labelledBy = getAriaLabelledByText(el);
  if (labelledBy) return labelledBy;

  const ariaLabel = normalizeLocatorText(el.getAttribute?.('aria-label') || '');
  if (ariaLabel) return ariaLabel;

  const nativeLabel = getNativeLabelText(el);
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

  const contentNameRoles = new Set(['button', 'link', 'heading', 'option', 'tab', 'menuitem']);
  const role = parseExplicitRole(el.getAttribute?.('role')) ?? resolveAriaRole(el);
  if (
    contentNameRoles.has(role || '') ||
    tag === 'button' ||
    tag === 'a' ||
    tag === 'option' ||
    tag === 'summary' ||
    /^h[1-6]$/.test(tag)
  ) {
    const contentName = getLocatorVisibleText(el);
    if (contentName) return contentName;
  }

  const innerName =
    normalizeLocatorText(el.querySelector?.('img[alt]')?.getAttribute('alt') || '') ||
    normalizeLocatorText(
      el.querySelector?.('[role="img"][aria-label], [aria-label]')?.getAttribute('aria-label') ||
        '',
    ) ||
    normalizeLocatorText(el.querySelector?.('svg title, svg desc')?.textContent || '') ||
    getReferencedSvgName(el.querySelector?.('svg use'));
  if (innerName) return innerName;

  return normalizeLocatorText(el.getAttribute?.('title') || '');
}

export function getLocatorLabelText(el: Element): string {
  return (
    getAriaLabelledByText(el) ||
    normalizeLocatorText(el.getAttribute?.('aria-label') || '') ||
    getNativeLabelText(el)
  );
}
