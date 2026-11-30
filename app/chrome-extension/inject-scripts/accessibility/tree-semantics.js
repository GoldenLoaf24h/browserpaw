const TAG_ROLE_MAP = new Map([
  ['a', 'link'],
  ['button', 'button'],
  ['select', 'combobox'],
  ['textarea', 'textbox'],
  ['h1', 'heading'],
  ['h2', 'heading'],
  ['h3', 'heading'],
  ['h4', 'heading'],
  ['h5', 'heading'],
  ['h6', 'heading'],
  ['img', 'image'],
  ['nav', 'navigation'],
  ['main', 'main'],
  ['header', 'banner'],
  ['footer', 'contentinfo'],
  ['section', 'region'],
  ['article', 'article'],
  ['aside', 'complementary'],
  ['form', 'form'],
  ['table', 'table'],
  ['ul', 'list'],
  ['ol', 'list'],
  ['li', 'listitem'],
  ['label', 'label'],
]);

const INPUT_TYPE_ROLE_MAP = new Map([
  ['submit', 'button'],
  ['button', 'button'],
  ['checkbox', 'checkbox'],
  ['radio', 'radio'],
  ['file', 'button'],
  ['range', 'slider'],
  ['number', 'spinbutton'],
  ['search', 'searchbox'],
  ['image', 'button'],
]);

const ARIA_ROLE_TOKENS = new Set([
  'alert',
  'alertdialog',
  'application',
  'article',
  'banner',
  'button',
  'cell',
  'checkbox',
  'columnheader',
  'combobox',
  'complementary',
  'contentinfo',
  'definition',
  'dialog',
  'directory',
  'document',
  'feed',
  'figure',
  'form',
  'generic',
  'grid',
  'gridcell',
  'group',
  'heading',
  'img',
  'image',
  'link',
  'list',
  'listbox',
  'listitem',
  'log',
  'main',
  'marquee',
  'math',
  'menu',
  'menubar',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'meter',
  'navigation',
  'none',
  'note',
  'option',
  'presentation',
  'progressbar',
  'radio',
  'radiogroup',
  'region',
  'row',
  'rowgroup',
  'rowheader',
  'scrollbar',
  'search',
  'searchbox',
  'separator',
  'slider',
  'spinbutton',
  'status',
  'strong',
  'switch',
  'tab',
  'table',
  'tablist',
  'tabpanel',
  'term',
  'textbox',
  'timer',
  'toolbar',
  'tooltip',
  'tree',
  'treegrid',
  'treeitem',
]);

const TEXT_LABEL_TAGS = new Set(['button', 'a', 'summary']);
const HEADING_TAG_RE = /^h[1-6]$/;
const INTERACTIVE_TAGS = new Set([
  'a',
  'button',
  'input',
  'select',
  'textarea',
  'details',
  'summary',
]);
const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'option',
  'menuitem',
  'textbox',
  'searchbox',
  'combobox',
  'spinbutton',
  'tab',
  'treeitem',
]);
const SHADOW_INTERACTIVE_SELECTOR =
  'input, textarea, select, button, a[href], [contenteditable="true"], [role="button"], [role="link"], [role="textbox"], [role="combobox"], [role="searchbox"], [role="menuitem"], [role="option"], [role="switch"], [role="radio"], [role="checkbox"], [role="tab"], [role="slider"]';
const STRUCTURAL_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'nav',
  'main',
  'header',
  'footer',
  'section',
  'article',
  'aside',
]);
const FORMISH_ROLES = new Set(['search', 'form', 'group', 'toolbar', 'navigation']);
const FORMISH_TAGS = new Set(['form', 'fieldset', 'nav', 'legend']);
const EXCLUDED_TAGS = new Set(['script', 'style', 'meta', 'link', 'title', 'noscript']);

/**
 * Return the first valid ARIA role token from a role attribute.
 * @param {string | null} rawRole
 * @returns {string}
 */
function getFirstValidRoleToken(rawRole) {
  if (!rawRole) return '';
  const tokens = String(rawRole).trim().toLowerCase().split(/\s+/);
  for (const token of tokens) {
    if (ARIA_ROLE_TOKENS.has(token)) return token;
  }
  return '';
}

/**
 * Infer ARIA-like role from element
 * @param {Element} el
 * @returns {string}
 */
export function inferRole(el) {
  const role = getFirstValidRoleToken(el.getAttribute && el.getAttribute('role'));
  if (role) return role;
  const tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    const type = String(el.getAttribute('type') || '').toLowerCase();
    return INPUT_TYPE_ROLE_MAP.get(type) || 'textbox';
  }
  if (tag === 'select') {
    const multiple = el.hasAttribute('multiple');
    const size = Number(el.getAttribute('size'));
    return multiple || (Number.isFinite(size) && size > 1) ? 'listbox' : 'combobox';
  }
  if (HEADING_TAG_RE.test(tag)) return 'heading';
  if (tag === 'progress') return 'progressbar';
  if (tag === 'dialog') return 'dialog';
  if (tag === 'option') return 'option';
  if (tag === 'summary') return 'button';
  if (tag === 'tr') return 'row';
  if (tag === 'td') return 'cell';
  if (tag === 'th') return 'columnheader';
  return TAG_ROLE_MAP.get(tag) || 'generic';
}

/**
 * Resolve the tree root for id/label lookups, including shadow roots.
 * @param {Element} el
 * @returns {Document | ShadowRoot | Element}
 */
function getQueryRoot(el) {
  try {
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
    if (root && typeof root.querySelector === 'function') return root;
  } catch (_) {
    /* ignore */
  }
  return document;
}

/**
 * Resolve an element by id within the element's root.
 * @param {Element} el
 * @param {string} id
 * @returns {Element | null}
 */
function getElementByFragmentId(el, id) {
  if (!id) return null;
  const root = getQueryRoot(el);
  try {
    if (root && typeof root.getElementById === 'function') {
      const direct = root.getElementById(id);
      if (direct) return direct;
    }
  } catch (_) {
    /* ignore */
  }
  try {
    return root.querySelector(`[id="${String(id).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`);
  } catch (_) {
    return null;
  }
}

/**
 * Resolve aria-labelledby ids to their concatenated text, in id order.
 * @param {Element} el
 * @returns {string}
 */
function resolveLabelledByText(el) {
  const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
  if (!labelledBy || !labelledBy.trim()) return '';
  const parts = [];
  for (const id of labelledBy.trim().split(/\s+/)) {
    const referenced = getElementByFragmentId(el, id);
    if (!referenced) continue;
    const text = (referenced.textContent || '').trim();
    if (text) parts.push(text);
  }
  return parts.join(' ').trim();
}

/**
 * Derive readable label for element
 * @param {Element} el
 * @returns {string}
 */
function inferLabel(el) {
  const tag = el.tagName.toLowerCase();
  if (tag === 'select') {
    const sel = /** @type {HTMLSelectElement} */ (el);
    const options = sel.options || [];
    const selectedIndex = Number(sel.selectedIndex);
    let opt =
      Number.isInteger(selectedIndex) && selectedIndex >= 0 && selectedIndex < options.length
        ? options[selectedIndex]
        : null;
    if (!opt) {
      for (let i = 0; i < options.length; i++) {
        if (options[i].selected) {
          opt = options[i];
          break;
        }
      }
    }
    if (!opt) opt = sel.querySelector('option[selected]');
    if (opt && opt.textContent) return opt.textContent.trim();
  }
  const labelledByText = resolveLabelledByText(el);
  if (labelledByText) return labelledByText;
  const aria = el.getAttribute('aria-label');
  if (aria && aria.trim()) return aria.trim();
  const placeholder = el.getAttribute('placeholder');
  if (placeholder && placeholder.trim()) return placeholder.trim();
  const title = el.getAttribute('title');
  if (title && title.trim()) return title.trim();
  const alt = el.getAttribute('alt');
  if (alt && alt.trim()) return alt.trim();
  if (/** @type {HTMLElement} */ (el).id) {
    const root = getQueryRoot(el);
    const id = /** @type {HTMLElement} */ (el).id;
    let lab = null;
    try {
      lab = root.querySelector(
        `label[for="${String(id).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`,
      );
    } catch (_) {
      /* ignore */
    }
    if (lab && lab.textContent && lab.textContent.trim()) return lab.textContent.trim();
  }
  if (tag === 'input') {
    const input = /** @type {HTMLInputElement} */ (el);
    const type = input.getAttribute('type') || '';
    const val = input.getAttribute('value');
    if (type === 'submit' && val && val.trim()) return val.trim();
    if (input.value && input.value.length < 50 && input.value.trim()) return input.value.trim();
  }
  if (TEXT_LABEL_TAGS.has(tag)) {
    let text = '';
    for (let i = 0; i < el.childNodes.length; i++) {
      const n = el.childNodes[i];
      if (n.nodeType === Node.TEXT_NODE) text += n.textContent || '';
    }
    if (text.trim()) return text.trim();
  }
  if (HEADING_TAG_RE.test(tag)) {
    const t = el.textContent;
    if (t && t.trim()) return t.trim();
  }
  if (tag === 'img') {
    const src = el.getAttribute('src');
    if (src) {
      const file = src.split('/').pop()?.split('?')[0];
      return `Image: ${file}`;
    }
  }
  let agg = '';
  for (let i = 0; i < el.childNodes.length; i++) {
    const n = el.childNodes[i];
    if (n.nodeType === Node.TEXT_NODE) agg += n.textContent || '';
  }
  if (agg && agg.trim() && agg.trim().length >= 3) {
    const v = agg.trim();
    return v.length > 50 ? v.substring(0, 50) + '...' : v;
  }
  return '';
}

export function getCachedComputedStyle(el, state) {
  const cache = state && state.styleCache;
  if (cache && cache.has(el)) return cache.get(el);
  const cs = window.getComputedStyle(/** @type {HTMLElement} */ (el));
  if (cache) cache.set(el, cs);
  return cs;
}

export function getCachedBoundingRect(el, state) {
  const cache = state && state.rectCache;
  if (cache && cache.has(el)) return cache.get(el);
  const rect = /** @type {HTMLElement} */ (el).getBoundingClientRect();
  if (cache) cache.set(el, rect);
  return rect;
}

export function getCachedLabel(el, state) {
  const cache = state && state.labelCache;
  if (cache && cache.has(el)) return cache.get(el);
  const label = inferLabel(el);
  if (cache) cache.set(el, label);
  return label;
}

export function getCachedInteractive(el, state) {
  const cache = state && state.interactiveCache;
  if (cache && cache.has(el)) return cache.get(el);
  const interactive = isInteractive(el);
  if (cache) cache.set(el, interactive);
  return interactive;
}

/**
 * Check if element is visible in DOM
 * @param {Element} el
 * @param {{styleCache?: WeakMap<Element, CSSStyleDeclaration>}=} state
 */
function isVisible(el, state) {
  const cs = getCachedComputedStyle(el, state);
  if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
  const he = /** @type {HTMLElement} */ (el);
  return he.offsetWidth > 0 && he.offsetHeight > 0;
}

/**
 * Whether the element is interactive
 * @param {Element} el
 */
function isInteractive(el) {
  // Native interactive tags
  const tag = el.tagName.toLowerCase();
  if (INTERACTIVE_TAGS.has(tag)) return true;

  // Generic interactive hints
  if (el.getAttribute('onclick') != null) return true;
  if (
    el.getAttribute('tabindex') != null &&
    String(el.getAttribute('tabindex')).trim() !== '' &&
    !String(el.getAttribute('tabindex')).trim().startsWith('-')
  )
    return true;
  if (el.getAttribute('contenteditable') === 'true') return true;

  // ARIA roles commonly used by custom elements
  const role = (el.getAttribute && el.getAttribute('role')) || '';
  if (role && INTERACTIVE_ROLES.has(role.toLowerCase())) return true;

  // Shadow host case: treat host as interactive if its open shadow root contains
  // an interactive control (textarea/input/select/button/a or contenteditable).
  try {
    const anyEl = /** @type {any} */ (el);
    const sr = anyEl && anyEl.shadowRoot ? anyEl.shadowRoot : null;
    if (sr) {
      const inner = sr.querySelector(SHADOW_INTERACTIVE_SELECTOR);
      if (inner) return true;
    }
  } catch (_) {
    /* ignore */
  }
  return false;
}

/**
 * Structural containers useful to include
 * @param {Element} el
 */
function isStructural(el) {
  const tag = el.tagName.toLowerCase();
  if (STRUCTURAL_TAGS.has(tag)) return true;
  return el.getAttribute('role') != null;
}

/**
 * Form-ish containers to keep
 * @param {Element} el
 */
function isFormishContainer(el) {
  const tag = el.tagName.toLowerCase();
  const role = (el.getAttribute && el.getAttribute('role')) || '';
  if (FORMISH_TAGS.has(tag) || FORMISH_ROLES.has(role)) return true;
  const id = /** @type {HTMLElement} */ (el).id || '';
  // Normalize className for HTML/SVG elements
  let cls = '';
  try {
    const attr = el.getAttribute && el.getAttribute('class');
    if (typeof attr === 'string') cls = attr;
    else {
      const cn = /** @type {any} */ (el).className;
      if (typeof cn === 'string') cls = cn;
      else if (cn && typeof cn.baseVal === 'string') cls = cn.baseVal;
    }
  } catch (e) {
    /* ignore */
  }
  return (
    id.includes('search') ||
    cls.includes('search') ||
    id.includes('form') ||
    cls.includes('form') ||
    id.includes('menu') ||
    cls.includes('menu') ||
    id.includes('nav') ||
    cls.includes('nav')
  );
}

/**
 * Whether to include element in tree under config
 * @param {Element} el
 * @param {{filter?: 'all'|'interactive'}} cfg
 * @param {object=} state
 */
export function shouldInclude(el, cfg, state) {
  const tag = el.tagName.toLowerCase();
  if (EXCLUDED_TAGS.has(tag)) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  if (!isVisible(el, state)) return false;
  if (cfg.filter !== 'all') {
    const r = getCachedBoundingRect(el, state);
    if (!(r.top < window.innerHeight && r.bottom > 0 && r.left < window.innerWidth && r.right > 0))
      return false;
  }
  if (cfg.filter === 'interactive') return getCachedInteractive(el, state);
  if (getCachedInteractive(el, state)) return true;
  if (isStructural(el)) return true;
  if (getCachedLabel(el, state).length > 0) return true;
  return isFormishContainer(el);
}
