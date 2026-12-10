import {
  composedChildren,
  extractComposedVisibleText,
  getShadowRoot,
  isCustomElement,
} from './composed-dom';
import { querySelectorAllDeep } from './deep-query';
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

const INTERACTIVE_ROLES = new Set([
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
  'searchbox',
  'switch',
  'slider',
  'spinbutton',
]);

const PROPAGATING_ELEMENTS = new Set([
  'p',
  'span',
  'b',
  'strong',
  'i',
  'em',
  'small',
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
  'sub',
  'sup',
]);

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
  const role = el.getAttribute('role')?.toLowerCase();
  if (role && INTERACTIVE_ROLES.has(role)) {
    return true;
  }
  if (
    el.hasAttribute('onclick') ||
    el.hasAttribute('oncontextmenu') ||
    el.hasAttribute('ondblclick') ||
    el.hasAttribute('draggable') ||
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
  const tag = el.tagName?.toLowerCase() || '';
  if (tag === 'ins' && el.classList?.contains?.('adsbygoogle')) return true;
  const idAndClass = `${el.id || ''} ${(el as HTMLElement).className || ''}`.toLowerCase();
  const adIdentity =
    /(^|[\s_-])(adsbygoogle|google[-_]?ads?|ad[-_]?banner|ad[-_]?wrapper|ad[-_]?container|taboola|outbrain|sponsored[-_]?post|advertisement)([\s_-]|$)/i.test(
      idAndClass,
    );
  if (!adIdentity) return false;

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
  try {
    if (el.matches(controlSelector) && isVisibleControl(el)) return false;
  } catch {}
  const controls = querySelectorAllDeep(controlSelector, el);
  for (const control of controls) {
    if (control === el) continue;
    if (isVisibleControl(control)) return false;
  }
  return true;
}

export function isInformationalNode(el: Element, domCache: DomQueryCache): boolean {
  const tag = el.tagName?.toLowerCase() || '';
  if (/^h[1-6]$/.test(tag) || tag === 'th') return true;
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (role === 'alert' || role === 'status' || role === 'heading') return true;
  if (el.hasAttribute('aria-live')) return true;
  if (PRUNER_NON_INFORMATIONAL_TAGS.has(tag)) return false;
  // Fast leaf path: an element with zero child elements and no shadow root cannot
  // contain hidden descendants; avoid allocating full composed-text state just to
  // test whether visible text exists.
  if (el.childElementCount === 0 && !getShadowRoot(el) && tag !== 'slot') {
    const rawText = el.textContent || '';
    if (rawText) {
      const cleaned = rawText.replace(/[\s\uE000-\uF8FF]+/g, '');
      if (cleaned.length > 0) return true;
    }
    if (
      Object.prototype.hasOwnProperty.call(el, 'innerText') &&
      typeof (el as HTMLElement).innerText === 'string' &&
      (el as HTMLElement).innerText.replace(/[\s\uE000-\uF8FF]+/g, '').length > 0
    ) {
      return true;
    }
    return false;
  }
  // Text budgets truncate long leaves during serialization instead of hiding their content.
  if (
    composedChildren(el).length === 0 &&
    extractComposedVisibleText(el, { maxLen: 16, cache: domCache }).length > 0
  ) {
    return true;
  }
  return false;
}
