import {
  composedChildNodes,
  composedChildren,
  extractComposedVisibleText,
  getShadowRoot,
  isCustomElement,
} from './composed-dom';
import { hasExplicitDismissSemantics } from './dismiss-overlays';
import { parseExplicitRole } from './aria-roles';
import {
  getCachedBoundingClientRect,
  getCachedComputedStyle,
  type DomQueryCache,
} from './dom-cache';
import { isInteractiveSvgNode } from './element-semantics';
import { getTableObservationRole, hasDirectTableAction } from './table-observation';

const PRUNER_NON_INFORMATIONAL_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'meta',
  'link',
  'template',
]);

export const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'treeitem',
  'option',
  'textbox',
  'combobox',
  'listbox',
  'searchbox',
  'switch',
  'slider',
  'spinbutton',
]);

export const INLINE_TEXT_TAGS = new Set([
  'abbr',
  'b',
  'bdi',
  'bdo',
  'cite',
  'code',
  'del',
  'dfn',
  'em',
  'i',
  'ins',
  'kbd',
  'mark',
  'q',
  's',
  'samp',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'time',
  'u',
  'var',
]);

const PROPAGATING_ELEMENTS = new Set([
  ...INLINE_TEXT_TAGS,
  'p',
  'label',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'div',
  'li',
  'td',
  'th',
]);

export function isDismissIcon(el: Element): boolean {
  if (!/^(span|div|i|img|svg)$/.test(el.localName)) return false;
  const hint = el.getAttribute('class') || '';
  if (
    !/(?:close|dismiss|headerbtn|shut)/i.test(hint) &&
    !el.hasAttribute('data-dismiss') &&
    !el.hasAttribute('data-bs-dismiss') &&
    !/(?:close|dismiss|关闭|跳过)/i.test(
      el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || '',
    ) &&
    !(el.localName === 'img' && /close|dismiss/i.test(el.getAttribute('src') || ''))
  ) {
    if (el.childElementCount || !/^[×✕✖✗]$/.test(el.textContent?.trim() || '')) return false;
    if (!el.closest('dialog, [role="dialog"], [aria-modal="true"], [popover]')) {
      const view = el.ownerDocument.defaultView;
      if (!view || view.getComputedStyle(el).cursor !== 'pointer') return false;
    }
  }
  return !el.closest('button, a[href], [role="button"]') && hasExplicitDismissSemantics(el);
}

export function isInteractive(
  el: Element,
  style: CSSStyleDeclaration,
  parentHasPointer = false,
): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'body' || tag === 'html') {
    return false;
  }
  if (
    style.pointerEvents === 'none' ||
    el.hasAttribute('inert') ||
    (el as any).inert === true ||
    el.getAttribute('aria-hidden') === 'true'
  ) {
    return false;
  }
  if (getTableObservationRole(el) && !hasDirectTableAction(el)) {
    return false;
  }
  if (
    tag === 'button' ||
    tag === 'select' ||
    tag === 'textarea' ||
    tag === 'details' ||
    tag === 'summary' ||
    tag === 'option' ||
    tag === 'canvas'
  ) {
    return true;
  }
  if (tag === 'input' && (el as HTMLInputElement).type !== 'hidden') {
    return true;
  }
  if (tag === 'a' && (el as HTMLAnchorElement).href) {
    return true;
  }
  if (
    (el as HTMLElement).isContentEditable ||
    el.getAttribute('contenteditable') === 'true' ||
    el.getAttribute('contenteditable') === '' ||
    el.getAttribute('contenteditable') === 'plaintext-only'
  ) {
    return true;
  }
  const role = parseExplicitRole(el.getAttribute('role'));
  if (role && INTERACTIVE_ROLES.has(role)) {
    return true;
  }
  if (
    el.hasAttribute('onclick') ||
    el.hasAttribute('oncontextmenu') ||
    el.hasAttribute('ondblclick') ||
    ((el as HTMLElement).draggable === true && el.hasAttribute('draggable')) ||
    el.hasAttribute('data-action') ||
    (el as HTMLElement).tabIndex >= 0 ||
    el.hasAttribute('aria-valuenow') ||
    el.hasAttribute('aria-controls') ||
    el.hasAttribute('aria-selected') ||
    el.hasAttribute('aria-checked')
  ) {
    return true;
  }
  // Task B6: Non-invasive JS dynamic event listener detection (getEventListeners)
  try {
    const g = globalThis as any;
    if (typeof g.getEventListeners === 'function') {
      const listeners = g.getEventListeners(el);
      if (listeners && (listeners.click || listeners.mousedown || listeners.pointerdown)) {
        return true;
      }
    }
  } catch {}
  const cls =
    typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : '';
  if (
    el.hasAttribute('aria-haspopup') ||
    el.hasAttribute('aria-expanded') ||
    el.hasAttribute('aria-pressed')
  ) {
    return true;
  }
  if (isInteractiveSvgNode(el, style, parentHasPointer)) {
    return true;
  }
  if (isDismissIcon(el)) return true;
  // Web Component icon buttons and action triggers (e.g. Reddit faceplate-tracker, faceplate-button, shreddit action rows)
  if (
    (el.hasAttribute('aria-label') || el.hasAttribute('title')) &&
    (isCustomElement(el) ||
      (!parentHasPointer && style.cursor === 'pointer') ||
      tag.includes('button') ||
      tag.includes('item') ||
      tag.includes('action') ||
      cls.includes('button') ||
      cls.includes('btn') ||
      cls.includes('action'))
  ) {
    return true;
  }
  // Closed shadow host check: custom elements with zero exposed shadowRoot but with interactive layout
  if (isCustomElement(el) && getShadowRoot(el) === null) {
    if (
      style.cursor === 'pointer' ||
      el.hasAttribute('aria-label') ||
      el.hasAttribute('role') ||
      (el as HTMLElement).tabIndex >= 0
    ) {
      return true;
    }
  }
  if (style.cursor && /grab|grabbing|resize|^move$|all-scroll/i.test(style.cursor)) {
    // Drag/resize targets carry grab/resize cursors instead of pointer.
    return true;
  }
  if (style.cursor === 'pointer') {
    // Browser-use enhancement: Block cursor: pointer inheritance from parent
    // on standard propagating containers to eliminate redundant fractured sub-elements
    if (parentHasPointer && PROPAGATING_ELEMENTS.has(tag)) {
      return false;
    }
    return true;
  }
  return false;
}

export function isAdOrTrackingElement(el: Element, domCache: DomQueryCache): boolean {
  const idAndClass = `${el.id || ''} ${el.getAttribute('class') || ''}`;
  const adIdentity =
    /(^|[\s_-])(adsbygoogle|google[-_]?ads?|ad[-_]?banner|ad[-_]?wrapper|ad[-_]?container|taboola|outbrain|sponsored[-_]?post|advertisement)([\s_-]|$)/i.test(
      idAndClass,
    );
  if (!adIdentity) return false;
  const position = getCachedComputedStyle(el, window, domCache)?.position;
  if (position === 'fixed' || position === 'sticky' || position === 'absolute') return false;

  const isVisibleControl = (control: Element): boolean => {
    if (
      control.hasAttribute('hidden') ||
      control.hasAttribute('inert') ||
      control.getAttribute('aria-hidden') === 'true'
    ) {
      return false;
    }
    let style: CSSStyleDeclaration | null = null;
    try {
      style = getCachedComputedStyle(control, window, domCache);
    } catch {}
    if (
      style &&
      (style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        style.pointerEvents === 'none')
    ) {
      return false;
    }
    let rect: DOMRect | null = null;
    try {
      rect = getCachedBoundingClientRect(control, domCache);
    } catch {}
    return Boolean(rect && (rect.width > 0 || rect.height > 0));
  };

  // An ad-sounding ancestor is not permission to drop the interactive page
  // inside it. A visible control at or below the node keeps the subtree.
  const controlSelector =
    'button, a[href], input:not([type="hidden"]), textarea, select, [role="button"], [role="link"], [role="switch"], [role="checkbox"], [role="radio"], [role="combobox"], [role="textbox"], [role="slider"], [role="spinbutton"], [role="menuitem"], [role="option"], [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [tabindex]:not([tabindex="-1"])';
  const pending = [el];
  const visited = new Set<Element>();
  while (pending.length) {
    const control = pending.pop()!;
    if (visited.has(control)) continue;
    visited.add(control);
    if (
      isVisibleControl(control) &&
      (control.matches(controlSelector) ||
        getCachedComputedStyle(control, window, domCache)?.cursor === 'pointer' ||
        hasExplicitDismissSemantics(control))
    )
      return false;
    for (const child of composedChildren(control)) pending.push(child);
  }
  return true;
}

export function isInformationalNode(
  el: Element,
  domCache: DomQueryCache,
  children?: Element[],
): boolean {
  const tag = el.tagName?.toLowerCase() || '';
  if (/^(h[1-6]|th|pre|code)$/.test(tag)) return true;
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (role === 'alert' || role === 'status' || role === 'heading') return true;
  if (el.hasAttribute('aria-live')) return true;
  if (PRUNER_NON_INFORMATIONAL_TAGS.has(tag)) return false;
  // Fast leaf path: avoids composedChildren(el) allocation while delegating to
  // extractComposedVisibleText's O(1) leaf path + cache so aria-hidden/hidden/opacity are respected.
  if (el.childElementCount === 0 && !getShadowRoot(el) && tag !== 'slot') {
    if (children) return el.hasChildNodes() || Object.hasOwn(el, 'innerText');
    return extractComposedVisibleText(el, { maxLen: 16, cache: domCache }).length > 0;
  }
  const nested = children ?? composedChildren(el);
  const directText = composedChildNodes(el).some(
    (child) => child.nodeType === 3 && /\S/.test(child.nodeValue || ''),
  );
  if (!directText && !/^(p|blockquote|dd|dt|figcaption|legend|caption)$/.test(tag)) return false;
  if (
    !directText &&
    nested.length === 1 &&
    nested[0].matches('a[href], button, [role="link"], [role="button"]')
  )
    return false;
  return true;
}
