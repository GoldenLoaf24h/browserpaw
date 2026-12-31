import { parseExplicitRole, resolveAriaRole } from './aria-roles';
import {
  composedParent,
  extractComposedVisibleText,
  isElementHiddenInComposedTree,
} from './composed-dom';
import { getCachedLabelsForId, isDomQueryCache, type DomQueryCache } from './dom-cache';
import { getSameRootReference } from './element-references';
import { omitSensitiveEcho } from './input-value-preview';

const CONTENT_NAME_ROLES = new Set([
  'button',
  'link',
  'heading',
  'option',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'checkbox',
  'radio',
  'switch',
  'treeitem',
  'gridcell',
  'rowheader',
  'columnheader',
]);
const MAX_REFERENCE_CHARS = 512;
const MAX_LABEL_REFS = 16;

function excludeEmbeddedValue(element: Element): boolean {
  const tag = element.localName;
  return (
    tag === 'textarea' ||
    tag === 'input' ||
    tag === 'select' ||
    (element.hasAttribute('contenteditable') &&
      element.getAttribute('contenteditable')?.toLowerCase() !== 'false') ||
    /^(textbox|searchbox|combobox|spinbutton)$/i.test(element.getAttribute('role')?.trim() || '')
  );
}

export function normalizeLocatorText(value: string): string {
  return String(value || '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
}

function nameFromContents(
  element: Element,
  cache?: DomQueryCache,
  includeHidden = false,
  allowSymbol = false,
): string {
  if (excludeEmbeddedValue(element)) return '';
  return normalizeLocatorText(
    extractComposedVisibleText(element, {
      cache,
      maxLen: MAX_REFERENCE_CHARS,
      maxNodes: 512,
      includeHidden,
      includeSvgTitle: true,
      exclude: excludeEmbeddedValue,
      alternative(child) {
        const label = child.getAttribute('aria-label')?.trim();
        if (label) return label.slice(0, MAX_REFERENCE_CHARS);
        if (child.localName === 'img')
          return child.getAttribute('alt')?.slice(0, MAX_REFERENCE_CHARS) ?? '';
        if (allowSymbol && child.localName === 'use') return getReferencedSvgName(child, cache);
        return undefined;
      },
    }),
  );
}

function labelContents(ref: Element, cache?: DomQueryCache, includeHidden = false): string {
  const name =
    ref.getAttribute('aria-label') ||
    (ref.localName === 'img' || ref.getAttribute('type') === 'image'
      ? ref.getAttribute('alt')
      : '');
  if (name?.trim()) return normalizeLocatorText(name.slice(0, MAX_REFERENCE_CHARS));
  return nameFromContents(ref, cache, includeHidden);
}

export function getAriaLabelledByText(el: Element, cache?: DomQueryCache): string {
  const domCache = isDomQueryCache(cache) ? cache : undefined;
  const raw = el.getAttribute?.('aria-labelledby');
  const reflected = !raw || raw.length <= 4096 ? el.ariaLabelledByElements : null;
  if (!reflected?.length && !raw) return '';
  const refs = reflected?.length
    ? reflected
    : (raw || '')
        .slice(0, 4096)
        .trim()
        .split(/\s+/, MAX_LABEL_REFS)
        .map((id) => (id ? getSameRootReference(el, id) : null));
  const parts: string[] = [];
  const seen = new Set<Element>();
  let length = 0;
  for (const ref of refs.slice(0, MAX_LABEL_REFS)) {
    if (!ref || seen.has(ref) || ref.getRootNode() !== el.getRootNode()) continue;
    seen.add(ref);
    const hidden = isElementHiddenInComposedTree(ref, ref.ownerDocument?.defaultView, {
      cache: domCache,
      checkOpacity: false,
    });
    const text = labelContents(ref, domCache, hidden);
    if (!text) continue;
    parts.push(text);
    length += text.length + 1;
    if (length >= MAX_REFERENCE_CHARS) break;
  }
  return normalizeLocatorText(parts.join(' ')).slice(0, MAX_REFERENCE_CHARS);
}

const GROUP_TAGS = new Set([
  'fieldset',
  'section',
  'form',
  'article',
  'dialog',
  'nav',
  'tr',
  'li',
  'aside',
]);
const GROUP_ROLES = new Set([
  'group',
  'radiogroup',
  'region',
  'dialog',
  'alertdialog',
  'form',
  'navigation',
  'row',
  'listitem',
  'article',
  'toolbar',
  'tabpanel',
]);

function directGroupName(group: Element, cache?: DomQueryCache): string {
  const role = parseExplicitRole(group.getAttribute('role'));
  if (!GROUP_TAGS.has(group.localName) && !GROUP_ROLES.has(role || '')) return '';
  const explicit = getAriaLabelledByText(group, cache) || group.getAttribute('aria-label')?.trim();
  if (explicit) return normalizeLocatorText(explicit).slice(0, 96);
  const row = group.localName === 'tr' || role === 'row';
  if (!row && group.localName !== 'fieldset') return '';
  let child = group.firstElementChild;
  for (let visited = 0; child && visited < 12; visited++, child = child.nextElementSibling) {
    const label = row
      ? (child.localName === 'th' && child.getAttribute('scope') === 'row') ||
        child.getAttribute('role') === 'rowheader'
      : child.localName === 'legend';
    if (
      label &&
      !isElementHiddenInComposedTree(child, child.ownerDocument.defaultView, { cache })
    ) {
      return labelContents(child, cache).slice(0, 96);
    }
  }
  return '';
}

export function getControlGroupName(element: Element, cache?: DomQueryCache): string {
  let group = composedParent(element);
  for (let depth = 0; group && depth < 12; depth++, group = composedParent(group)) {
    if (excludeEmbeddedValue(group)) return '';
    let name = cache?.groupNames?.get(group);
    if (name === undefined) {
      name = directGroupName(group, cache);
      cache?.groupNames?.set(group, name);
    }
    if (name) return omitSensitiveEcho(element, name);
  }
  return '';
}

export function getNativeLabelText(el: Element, cache?: DomQueryCache): string {
  const domCache = isDomQueryCache(cache) ? cache : undefined;
  const labels = (el as HTMLElement & { labels?: NodeListOf<HTMLLabelElement> }).labels;
  if (labels && labels.length > 0) {
    return normalizeLocatorText(
      Array.from({ length: Math.min(labels.length, MAX_LABEL_REFS) }, (_, index) =>
        labelContents(labels[index], domCache),
      ).join(' '),
    ).slice(0, MAX_REFERENCE_CHARS);
  }

  const id = el.getAttribute?.('id');
  if (id) {
    const root = el.getRootNode?.() as ParentNode | undefined;
    if (root && typeof root.querySelectorAll === 'function') {
      const explicitLabels = getCachedLabelsForId(root, id, domCache);
      if (explicitLabels.length > 0) {
        return normalizeLocatorText(
          explicitLabels
            .slice(0, MAX_LABEL_REFS)
            .map((label) => labelContents(label, domCache))
            .join(' '),
        ).slice(0, MAX_REFERENCE_CHARS);
      }
    }
  }
  const wrappingLabel = el.closest?.('label');
  return wrappingLabel ? labelContents(wrappingLabel, domCache) : '';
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
  const cached = domCache?.accessibleNames?.get(el);
  if (cached !== undefined) return cached;
  const name = omitSensitiveEcho(el, computeAccessibleName(el, domCache));
  domCache?.accessibleNames?.set(el, name);
  return name;
}

function computeAccessibleName(el: Element, domCache?: DomQueryCache): string {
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
    if (type === 'image')
      return normalizeLocatorText(el.getAttribute('alt') || el.getAttribute('title') || '');
    if (type === 'button' || type === 'submit' || type === 'reset') {
      return normalizeLocatorText(input.value || '');
    }
  }
  if (tag === 'img' || tag === 'area') {
    return normalizeLocatorText(el.getAttribute('alt') || '');
  }

  const role = parseExplicitRole(el.getAttribute?.('role')) ?? resolveAriaRole(el);
  if (
    CONTENT_NAME_ROLES.has(role || '') ||
    tag === 'button' ||
    tag === 'a' ||
    tag === 'option' ||
    tag === 'summary' ||
    tag === 'svg' ||
    /^h[1-6]$/.test(tag)
  ) {
    const contentName = nameFromContents(el, domCache, false, true);
    if (contentName) return contentName;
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
