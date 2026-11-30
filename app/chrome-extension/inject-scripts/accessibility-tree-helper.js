/* eslint-disable */
// accessibility-tree-helper.js
// Injected script to generate an accessibility-like tree of the visible page
// Elements receive stable refs (ref_*) via WeakRef mapping for later reference.

(function () {
  if (window.__ACCESSIBILITY_TREE_HELPER_INITIALIZED__) return;
  window.__ACCESSIBILITY_TREE_HELPER_INITIALIZED__ = true;

  // Traversal and output limits to ensure stability on very large/complex pages
  const MAX_DEPTH = 30; // maximum DOM depth to traverse
  const MAX_NODES = 4000; // hard limit to avoid long blocking on huge DOMs
  const MAX_LINE_LABEL = 100; // max characters for a single label in output
  const REF_MAP_LIMIT = 1000; // limit size of the ref map to keep payload small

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
  const SELECTOR_IDENTITY_ATTRS = ['data-testid', 'data-cy', 'name'];
  const EMPTY_GENERIC_LINE_RE = /^\s*- generic \[ref=ref_\d+\]$/;

  function escapeCssToken(value) {
    try {
      if (typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function') {
        return CSS.escape(String(value));
      }
    } catch (_) {
      /* ignore */
    }
    return String(value).replace(/([^a-zA-Z0-9_-])/g, '\\$1');
  }

  function syncReverseMapAndPrune(map, reverseMap) {
    for (const key in map) {
      if (!Object.prototype.hasOwnProperty.call(map, key)) continue;
      const weak = map[key];
      const derefed = weak && typeof weak.deref === 'function' ? weak.deref() : null;
      if (!derefed) {
        delete map[key];
      } else if (typeof derefed === 'object' || typeof derefed === 'function') {
        reverseMap.set(derefed, key);
      }
    }
  }

  function ensureElementRefRegistry() {
    if (!window.__mcpElementMap) window.__mcpElementMap = window.__claudeElementMap || {};
    if (!window.__mcpRefCounter) window.__mcpRefCounter = window.__claudeRefCounter || 0;
    window.__claudeElementMap = window.__mcpElementMap;
    window.__claudeRefCounter = window.__mcpRefCounter;

    const map = window.__mcpElementMap;
    let reverseMap = window.__mcpElementReverseMap;
    let rebuilt = false;
    if (!(reverseMap instanceof WeakMap) || window.__mcpElementReverseMapSource !== map) {
      reverseMap = new WeakMap();
      window.__mcpElementReverseMap = reverseMap;
      window.__mcpElementReverseMapSource = map;
      syncReverseMapAndPrune(map, reverseMap);
      rebuilt = true;
    }
    return { map, reverseMap, rebuilt };
  }

  function syncAndPruneElementRefs() {
    const { map, reverseMap, rebuilt } = ensureElementRefRegistry();
    if (!rebuilt) {
      syncReverseMapAndPrune(map, reverseMap);
    }
    return { map, reverseMap };
  }

  function getOrAssignElementRef(el) {
    const { map, reverseMap } = ensureElementRefRegistry();
    const existing = reverseMap.get(el);
    if (existing) {
      const existingWeak = Object.prototype.hasOwnProperty.call(map, existing)
        ? map[existing]
        : null;
      if (existingWeak && typeof existingWeak.deref === 'function' && existingWeak.deref() === el) {
        return existing;
      }
    }
    const refId = `ref_${++window.__mcpRefCounter}`;
    window.__claudeRefCounter = window.__mcpRefCounter;
    map[refId] = new WeakRef(el);
    reverseMap.set(el, refId);
    return refId;
  }

  // Keep a weak map from ref id to elements and an O(1) reverse WeakMap
  ensureElementRefRegistry();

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
  function inferRole(el) {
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

  function getCachedComputedStyle(el, state) {
    const cache = state && state.styleCache;
    if (cache && cache.has(el)) return cache.get(el);
    const cs = window.getComputedStyle(/** @type {HTMLElement} */ (el));
    if (cache) cache.set(el, cs);
    return cs;
  }

  function getCachedBoundingRect(el, state) {
    const cache = state && state.rectCache;
    if (cache && cache.has(el)) return cache.get(el);
    const rect = /** @type {HTMLElement} */ (el).getBoundingClientRect();
    if (cache) cache.set(el, rect);
    return rect;
  }

  function getCachedLabel(el, state) {
    const cache = state && state.labelCache;
    if (cache && cache.has(el)) return cache.get(el);
    const label = inferLabel(el);
    if (cache) cache.set(el, label);
    return label;
  }

  function getCachedInteractive(el, state) {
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

  // Utility: query CSS across open shadow roots (best-effort)
  function querySelectorDeepFirst(selector) {
    try {
      // Fast path
      const direct = document.querySelector(selector);
      if (direct) return direct;
    } catch (_) {}
    const visited = new Set();
    const stack = [document.documentElement];
    while (stack.length) {
      const node = stack.pop();
      if (!node || visited.has(node)) continue;
      visited.add(node);
      try {
        const root = /** @type {any} */ (node).shadowRoot || (node.nodeType === 9 ? node : null);
        if (root) {
          try {
            const hit = root.querySelector(selector);
            if (hit) return hit;
          } catch (_) {}
        }
      } catch (_) {}
      // Traverse DOM and shadow roots
      try {
        const children = /** @type {Element} */ (node).children || [];
        for (let i = 0; i < children.length; i++) stack.push(children[i]);
        const sr = /** @type {any} */ (node).shadowRoot;
        if (sr && sr.children) {
          for (let i = 0; i < sr.children.length; i++) stack.push(sr.children[i]);
        }
      } catch (_) {}
    }
    return null;
  }

  /**
   * Query CSS selector and return match info including uniqueness check.
   * @param {string} selector - CSS selector to query
   * @param {boolean} allowMultiple - If true, skip uniqueness check and return first match
   * @returns {{element: Element | null, matchCount: number, error?: string}}
   * Note: matchCount is capped at 2 (where 2 means "2 or more") for performance
   */
  function querySelectorWithUniquenessCheck(selector, allowMultiple = false) {
    const seen = new Set();
    let firstMatch = null;
    let matchCount = 0;

    const recordMatch = (el) => {
      if (!(el instanceof Element) || seen.has(el)) return false;
      seen.add(el);
      matchCount++;
      if (!firstMatch) firstMatch = el;
      // Short-circuit if:
      // - allowMultiple is true and we found first match (no need to continue)
      // - allowMultiple is false and we found multiple matches
      if (allowMultiple && firstMatch) return true;
      if (!allowMultiple && matchCount >= 2) return true;
      return false;
    };

    // Query in main document
    let selectorError = null;
    try {
      const directMatches = document.querySelectorAll(selector);
      for (let i = 0; i < directMatches.length; i++) {
        if (recordMatch(directMatches[i])) {
          // Early exit: either found first match (allowMultiple) or found multiple (not allowed)
          return { element: firstMatch, matchCount: allowMultiple ? 1 : 2 };
        }
      }
    } catch (e) {
      selectorError = e;
    }

    if (selectorError) {
      return {
        element: null,
        matchCount: 0,
        error: `Invalid CSS selector "${selector}": ${selectorError.message || selectorError}`,
      };
    }

    // If allowMultiple and we already have a match, return immediately
    if (allowMultiple && firstMatch) {
      return { element: firstMatch, matchCount: 1 };
    }

    // Query in shadow DOMs
    const visited = new Set();
    const stack = [document.documentElement];
    while (stack.length) {
      const node = stack.pop();
      if (!node || visited.has(node)) continue;
      visited.add(node);

      try {
        const shadowRoot = /** @type {any} */ (node).shadowRoot;
        if (shadowRoot) {
          try {
            const shadowMatches = shadowRoot.querySelectorAll(selector);
            for (let i = 0; i < shadowMatches.length; i++) {
              if (recordMatch(shadowMatches[i])) {
                // Early exit: either found first match (allowMultiple) or found multiple (not allowed)
                return { element: firstMatch, matchCount: allowMultiple ? 1 : 2 };
              }
            }
          } catch (e) {
            return {
              element: null,
              matchCount: 0,
              error: `Invalid CSS selector "${selector}": ${e.message || e}`,
            };
          }

          // Add shadow root children to stack
          try {
            const shadowChildren = shadowRoot.children || [];
            for (let i = 0; i < shadowChildren.length; i++) {
              stack.push(shadowChildren[i]);
            }
          } catch (_) {}
        }
      } catch (_) {}

      // Add regular children to stack
      try {
        const children = /** @type {Element} */ (node).children || [];
        for (let i = 0; i < children.length; i++) {
          stack.push(children[i]);
        }
      } catch (_) {}
    }

    return { element: firstMatch, matchCount: Math.min(matchCount, 2) };
  }

  /**
   * Query XPath selector and return match info including uniqueness check.
   * @param {string} selector - XPath selector to query
   * @param {boolean} allowMultiple - If true, skip uniqueness check and return first match
   * @returns {{element: Element | null, matchCount: number, error?: string}}
   * Note: matchCount is capped at 2 (where 2 means "2 or more") for performance
   */
  function queryXPathWithUniquenessCheck(selector, allowMultiple = false) {
    if (!selector) {
      return { element: null, matchCount: 0 };
    }

    try {
      if (allowMultiple) {
        // When multiple matches are allowed, use ANY_UNORDERED_NODE_TYPE for performance
        // This returns just the first match without evaluating the entire result set
        const result = document.evaluate(
          selector,
          document,
          null,
          XPathResult.ANY_UNORDERED_NODE_TYPE,
          null,
        );
        const firstMatch =
          result.singleNodeValue instanceof Element
            ? /** @type {Element} */ (result.singleNodeValue)
            : null;
        return { element: firstMatch, matchCount: firstMatch ? 1 : 0 };
      } else {
        // When uniqueness is required, use ORDERED_NODE_SNAPSHOT_TYPE to count matches
        const snapshot = document.evaluate(
          selector,
          document,
          null,
          XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
          null,
        );
        const totalMatches = snapshot.snapshotLength;
        // Cap at 2 for performance (2 means "2 or more")
        const matchCount = Math.min(totalMatches, 2);
        const firstMatch =
          totalMatches > 0 && snapshot.snapshotItem(0) instanceof Element
            ? /** @type {Element} */ (snapshot.snapshotItem(0))
            : null;
        return { element: firstMatch, matchCount };
      }
    } catch (e) {
      return {
        element: null,
        matchCount: 0,
        error: `Invalid XPath "${selector}": ${e.message || e}`,
      };
    }
  }

  /**
   * Whether to include element in tree under config
   * @param {Element} el
   * @param {{filter?: 'all'|'interactive'}} cfg
   * @param {object=} state
   */
  function shouldInclude(el, cfg, state) {
    const tag = el.tagName.toLowerCase();
    if (EXCLUDED_TAGS.has(tag)) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (!isVisible(el, state)) return false;
    if (cfg.filter !== 'all') {
      const r = getCachedBoundingRect(el, state);
      if (!(
        r.top < window.innerHeight &&
        r.bottom > 0 &&
        r.left < window.innerWidth &&
        r.right > 0
      ))
        return false;
    }
    if (cfg.filter === 'interactive') return getCachedInteractive(el, state);
    if (getCachedInteractive(el, state)) return true;
    if (isStructural(el)) return true;
    if (getCachedLabel(el, state).length > 0) return true;
    return isFormishContainer(el);
  }

  /**
   * Generate a fairly stable CSS selector
   * @param {Element} el
   * @returns {string}
   */
  function generateSelector(el) {
    if (!(el instanceof Element)) return '';
    if (/** @type {HTMLElement} */ (el).id) {
      const idSel = `#${escapeCssToken(/** @type {HTMLElement} */ (el).id)}`;
      if (document.querySelectorAll(idSel).length === 1) return idSel;
    }
    for (const attr of SELECTOR_IDENTITY_ATTRS) {
      const attrValue = el.getAttribute(attr);
      if (attrValue) {
        const s = `[${attr}="${escapeCssToken(attrValue)}"]`;
        if (document.querySelectorAll(s).length === 1) return s;
      }
    }
    let path = '';
    let current = el;
    while (current && current.nodeType === Node.ELEMENT_NODE && current.tagName !== 'BODY') {
      let selector = current.tagName.toLowerCase();
      const parent = current.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(
          (child) => child.tagName === current.tagName,
        );
        if (siblings.length > 1) {
          const index = siblings.indexOf(current) + 1;
          selector += `:nth-of-type(${index})`;
        }
      }
      path = path ? `${selector} > ${path}` : selector;
      current = parent;
    }
    return path ? `body > ${path}` : 'body';
  }

  /**
   * Traverse DOM and build pageContent lines; collect ref map for interactive nodes.
   * @param {Element} el
   * @param {number} depth
   * @param {{filter?: 'all'|'interactive', maxDepth?: number}} cfg
   * @param {string[]} out
   * @param {Array<{ref:string, selector:string, rect:{x:number,y:number,width:number,height:number}}>} refMap
   * @param {object} state
   * @param {number=} domDepth
   */
  function traverse(el, depth, cfg, out, refMap, state, domDepth) {
    const maxDepth = cfg && typeof cfg.maxDepth === 'number' ? cfg.maxDepth : MAX_DEPTH;
    const absoluteDepth = typeof domDepth === 'number' ? domDepth : depth;
    if (!el || !el.tagName) return;
    state.nodesVisited++;
    if (absoluteDepth > maxDepth) {
      state.depthLimitHits++;
      state.truncationReasons.add('max_depth');
      return;
    }
    if (state.processed >= MAX_NODES) return;
    if (state.visited.has(el)) return;
    state.visited.add(el);
    const include = shouldInclude(el, cfg, state) || depth === 0;
    if (include) {
      const role = inferRole(el);
      let label = getCachedLabel(el, state);
      const refId = getOrAssignElementRef(el);
      const rect = getCachedBoundingRect(el, state);
      const cx = Math.round(rect.left + rect.width / 2);
      const cy = Math.round(rect.top + rect.height / 2);
      let line = `${'  '.repeat(depth)}- ${role}`;
      if (label) {
        label = label.replace(/\s+/g, ' ');
        if (label.length > MAX_LINE_LABEL) {
          state.labelTruncations++;
          state.truncationReasons.add('label_truncated');
          label = label.substring(0, MAX_LINE_LABEL);
        }
        line += ` "${label.replace(/"/g, '\\"')}"`;
      }
      line += ` [ref=${refId}] (x=${cx},y=${cy})`;
      if (/** @type {HTMLElement} */ (el).id) line += ` id="${/** @type {HTMLElement} */ (el).id}"`;
      const href = el.getAttribute('href');
      if (href) line += ` href="${href}"`;
      const type = el.getAttribute('type');
      if (type) line += ` type="${type}"`;
      const placeholder = el.getAttribute('placeholder');
      if (placeholder) line += ` placeholder="${placeholder}"`;
      // Surface disabled/pointer-events for better agent judgement
      try {
        const disabled = el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';
        if (disabled) line += ` disabled`;
        const cs = getCachedComputedStyle(el, state);
        if (cs && cs.pointerEvents === 'none') line += ` pe=none`;
      } catch (_) {
        /* ignore style issues */
      }
      out.push(line);
      state.included++;
      state.processed++;

      // Only collect ref mapping for interactive elements to limit cost
      if (getCachedInteractive(el, state)) {
        if (refMap.length < REF_MAP_LIMIT) {
          refMap.push({
            ref: /** @type {string} */ (refId),
            selector: generateSelector(el),
            rect: {
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
            },
          });
        } else {
          state.refMapOmitted++;
          state.truncationReasons.add('ref_map_limit');
        }
      }
    }
    let shadowRoot = null;
    try {
      shadowRoot = /** @type {any} */ (el).shadowRoot || null;
    } catch (_) {
      /* ignore shadow errors */
    }
    const lightChildren = /** @type {HTMLElement} */ (el).children || [];
    const shadowChildren = (shadowRoot && shadowRoot.children) || [];
    if (state.processed >= MAX_NODES) {
      if (lightChildren.length > 0 || shadowChildren.length > 0) {
        state.maxNodesHit = true;
        state.truncationReasons.add('max_nodes');
      }
      return;
    }
    const canDescend = absoluteDepth < maxDepth;
    if (!canDescend && (lightChildren.length > 0 || shadowChildren.length > 0)) {
      state.depthLimitHits++;
      state.truncationReasons.add('max_depth');
    }
    // Traverse light DOM children
    if (canDescend) {
      for (let i = 0; i < lightChildren.length; i++) {
        if (state.processed >= MAX_NODES) {
          state.maxNodesHit = true;
          state.truncationReasons.add('max_nodes');
          break;
        }
        traverse(
          lightChildren[i],
          include ? depth + 1 : depth,
          cfg,
          out,
          refMap,
          state,
          absoluteDepth + 1,
        );
      }
    }
    // Traverse shadow DOM roots (limited by maxDepth and MAX_NODES)
    if (canDescend) {
      try {
        for (let i = 0; i < shadowChildren.length; i++) {
          if (state.processed >= MAX_NODES) {
            state.maxNodesHit = true;
            state.truncationReasons.add('max_nodes');
            break;
          }
          traverse(
            shadowChildren[i],
            include ? depth + 1 : depth,
            cfg,
            out,
            refMap,
            state,
            absoluteDepth + 1,
          );
        }
      } catch (_) {
        /* ignore shadow errors */
      }
    }
  }

  /**
   * Generate tree and return
   * @param {'all'|'interactive'|null} filter
   * @param {{maxDepth?: number, refId?: string}|undefined} options
   */
  function __generateAccessibilityTree(filter, options) {
    try {
      const start = performance && performance.now ? performance.now() : Date.now();
      const out = [];
      const cfg = { filter: filter || undefined };

      // Clamp maxDepth to MAX_DEPTH to keep costs bounded
      if (options && Number.isFinite(options.maxDepth)) {
        const d = Math.max(0, Math.floor(Number(options.maxDepth)));
        cfg.maxDepth = Math.min(d, MAX_DEPTH);
      }

      const refMap = [];
      const state = {
        processed: 0,
        included: 0,
        nodesVisited: 0,
        visited: new WeakSet(),
        styleCache: new WeakMap(),
        rectCache: new WeakMap(),
        labelCache: new WeakMap(),
        interactiveCache: new WeakMap(),
        truncationReasons: new Set(),
        maxNodesHit: false,
        depthLimitHits: 0,
        labelTruncations: 0,
        refMapOmitted: 0,
      };

      syncAndPruneElementRefs();

      // Determine root element (body or refId-specified element)
      let focus = null;
      let root = document.body;
      if (options && options.refId) {
        const refIdStr = String(options.refId || '').trim();
        if (refIdStr) {
          const el = resolveRef(refIdStr);
          if (!el || !(el instanceof Element)) {
            return { error: `ref "${refIdStr}" not found or expired` };
          }
          root = el;
          focus = { refId: refIdStr };
        }
      }

      if (root) traverse(root, 0, cfg, out, refMap, state);
      const pageContent = out.filter((line) => !EMPTY_GENERIC_LINE_RE.test(line)).join('\n');
      const end = performance && performance.now ? performance.now() : Date.now();
      const truncationReasons = Array.from(state.truncationReasons);
      const effectiveMaxDepth = cfg && typeof cfg.maxDepth === 'number' ? cfg.maxDepth : MAX_DEPTH;
      return {
        pageContent,
        focus,
        viewport: {
          width: window.innerWidth,
          height: window.innerHeight,
          dpr: window.devicePixelRatio || 1,
        },
        stats: {
          processed: state.processed,
          included: state.included,
          visited: state.nodesVisited,
          durationMs: Math.round(end - start),
        },
        refMap,
        truncated: truncationReasons.length > 0,
        truncationReason: truncationReasons[0],
        truncationReasons,
        limits: {
          maxDepth: effectiveMaxDepth,
          maxNodes: MAX_NODES,
          maxLineLabel: MAX_LINE_LABEL,
          refMapLimit: REF_MAP_LIMIT,
        },
        counts: {
          nodesVisited: state.nodesVisited,
          nodesProcessed: state.processed,
          nodesIncluded: state.included,
          depthLimitHits: state.depthLimitHits,
          maxNodesHit: state.maxNodesHit,
          labelTruncations: state.labelTruncations,
          refMapEntries: refMap.length,
          refMapOmitted: state.refMapOmitted,
        },
      };
    } catch (err) {
      throw new Error(
        'Error generating accessibility tree: ' +
          (err && err.message ? err.message : 'Unknown error'),
      );
    }
  }

  // Expose API on window
  window.__generateAccessibilityTree = __generateAccessibilityTree;

  // ============================================================================
  // Hover for Ref (DOM Fallback Support)
  // ============================================================================

  async function handleHoverForRef(ref) {
    if (!ref) return { success: false, error: 'ref is required' };
    const el = resolveRef(ref);
    if (el) {
      dispatchHoverEvents(el);
      return { success: true, target: summarizeElement(el) };
    }
    return await forwardHoverRefToChildren(ref);
  }

  function resolveRef(ref) {
    const map = window.__mcpElementMap || window.__claudeElementMap || {};
    const weak = Object.prototype.hasOwnProperty.call(map, ref) ? map[ref] : null;
    return weak && typeof weak.deref === 'function' ? weak.deref() : null;
  }

  function dispatchHoverEvents(el) {
    const rect = el.getBoundingClientRect();
    const center = {
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
    };
    ['mousemove', 'mouseover', 'mouseenter'].forEach((type) => {
      el.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: center.x,
          clientY: center.y,
          view: window,
        }),
      );
    });
  }

  function summarizeElement(el) {
    return {
      tagName: el.tagName,
      id: el.id || '',
      className: el.className || '',
      text: (el.textContent || '').trim().slice(0, 100),
    };
  }

  let activePickerCancel = null;

  function resolveFrameTargetOrigin(frame, contentWindow) {
    try {
      const origin = contentWindow?.location?.origin;
      if (origin && origin !== 'null' && /^https?:\/\//i.test(origin)) {
        return origin;
      }
    } catch {}
    try {
      const src =
        (typeof frame?.getAttribute === 'function' && frame.getAttribute('src')) || frame?.src;
      if (src) {
        const parsed = new URL(src, location.href);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          return parsed.origin;
        }
      }
    } catch {}
    return '*';
  }

  function forwardHoverRefToChildren(ref) {
    return new Promise((resolve) => {
      const frames = Array.from(document.querySelectorAll('iframe, frame'));
      const targetEntries = [];
      const targetWindows = new Set();
      for (const frame of frames) {
        try {
          const contentWindow = frame && frame.contentWindow;
          if (contentWindow && !targetWindows.has(contentWindow)) {
            targetWindows.add(contentWindow);
            targetEntries.push({ frame, contentWindow });
          }
        } catch {}
      }
      if (targetWindows.size === 0) {
        resolve({ success: false, error: `ref "${ref}" not found` });
        return;
      }
      const reqId = `hover_ref_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const respondedWindows = new Set();
      let lastErrorResult = null;
      let settled = false;
      let timeoutHandle = null;

      const settle = (result) => {
        if (settled) return;
        settled = true;
        window.removeEventListener('message', listener, true);
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        resolve(result);
      };

      const listener = (ev) => {
        if (settled) return;
        const data = ev?.data;
        if (!data || data.type !== 'rr-bridge-hover-ref-result' || data.reqId !== reqId) return;
        // Verify response comes from one of the targeted child frames
        if (!targetWindows.has(ev.source)) return;
        if (data.result?.success) {
          settle(data.result);
          return;
        }
        respondedWindows.add(ev.source);
        lastErrorResult = data.result || {
          success: false,
          error: `ref "${ref}" not found in child frame`,
        };
        if (respondedWindows.size >= targetWindows.size) {
          settle(lastErrorResult);
        }
      };
      window.addEventListener('message', listener, true);
      timeoutHandle = setTimeout(() => {
        settle(
          lastErrorResult || { success: false, error: `ref "${ref}" not found in child frames` },
        );
      }, 1500);
      for (const { frame, contentWindow } of targetEntries) {
        try {
          const targetOrigin = resolveFrameTargetOrigin(frame, contentWindow);
          contentWindow.postMessage({ type: 'rr-bridge-hover-ref', reqId, ref }, targetOrigin);
        } catch {
          respondedWindows.add(contentWindow);
        }
      }
      if (respondedWindows.size >= targetWindows.size) {
        settle(
          lastErrorResult || { success: false, error: `ref "${ref}" not found in child frames` },
        );
      }
    });
  }

  // Chrome message bridge for ping and tree generation
  chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    if (!request || typeof request !== 'object') return false;
    try {
      if (
        request &&
        (request.action === 'chrome_read_page_ping' ||
          String(request.action || '').startsWith('mcp_ping_'))
      ) {
        sendResponse({ status: 'pong' });
        return false;
      }
      if (request && request.action === 'rr_overlay') {
        try {
          const cmd = request.cmd || 'init';
          let root = document.getElementById('__rr_overlay_root');
          if (!root) {
            root = document.createElement('div');
            root.id = '__rr_overlay_root';
            Object.assign(root.style, {
              position: 'fixed',
              right: '8px',
              bottom: '8px',
              zIndex: 2_147_483_647,
              maxWidth: '40vw',
              maxHeight: '40vh',
              overflow: 'auto',
              background: 'rgba(0,0,0,0.6)',
              color: '#fff',
              fontFamily:
                'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
              fontSize: '12px',
              padding: '8px',
              borderRadius: '6px',
              boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
            });
            const title = document.createElement('div');
            title.textContent = 'Record-Replay Execution Log';
            Object.assign(title.style, { fontWeight: 'bold', marginBottom: '6px' });
            const body = document.createElement('div');
            body.id = '__rr_overlay_body';
            root.appendChild(title);
            root.appendChild(body);
            document.documentElement.appendChild(root);
          }
          const body = document.getElementById('__rr_overlay_body');
          if (cmd === 'append' && body) {
            const line = document.createElement('div');
            line.textContent = String(request.text || '');
            body.appendChild(line);
            body.scrollTop = body.scrollHeight;
          }
          if (cmd === 'done' && root) {
            root.style.opacity = '0.5';
          }
          sendResponse({ success: true });
          return false;
        } catch (e) {
          sendResponse({ success: false, error: String(e && e.message ? e.message : e) });
          return false;
        }
      }
      // Element picker: start a temporary overlay to let user pick an element
      if (request && request.action === 'rr_picker_start') {
        let responded = false;
        const respondOnce = (payload) => {
          if (responded) return;
          responded = true;
          try {
            sendResponse(payload);
          } catch {}
        };
        try {
          if (typeof activePickerCancel === 'function') {
            try {
              activePickerCancel('preempted');
            } catch {}
            activePickerCancel = null;
          }
          // state
          const state = { active: true };
          const hostId = '__rr_picker_host__';
          let host = document.getElementById(hostId);
          if (host) host.remove();
          host = document.createElement('div');
          host.id = hostId;
          Object.assign(host.style, {
            position: 'fixed',
            inset: '0',
            zIndex: 2147483646,
            cursor: 'crosshair',
            background: 'rgba(0,0,0,0.0)',
          });
          const box = document.createElement('div');
          Object.assign(box.style, {
            position: 'fixed',
            border: '2px solid #3b82f6',
            background: 'rgba(59,130,246,0.15)',
            pointerEvents: 'none',
          });
          const tip = document.createElement('div');
          tip.textContent = 'Click to select element (Esc to cancel)';
          Object.assign(tip.style, {
            position: 'fixed',
            top: '10px',
            left: '10px',
            background: 'rgba(0,0,0,0.7)',
            color: '#fff',
            padding: '6px 10px',
            borderRadius: '6px',
            fontSize: '12px',
            fontFamily: 'system-ui,-apple-system,Segoe UI,Roboto,Arial',
          });
          host.appendChild(box);
          host.appendChild(tip);
          document.documentElement.appendChild(host);

          const cleanup = () => {
            try {
              host.remove();
            } catch {}
            try {
              document.removeEventListener('mousemove', onMove, true);
            } catch {}
            try {
              document.removeEventListener('click', onClick, true);
            } catch {}
            try {
              document.removeEventListener('keydown', onKey, true);
            } catch {}
            state.active = false;
            if (activePickerCancel === cancelPicker) {
              activePickerCancel = null;
            }
          };

          const cancelPicker = (reason) => {
            cleanup();
            respondOnce({ success: false, cancelled: true, reason });
          };

          const onMove = (e) => {
            if (!state.active) return;
            const el = e.target instanceof Element ? e.target : null;
            if (!el) return;
            try {
              const r = el.getBoundingClientRect();
              Object.assign(box.style, {
                left: `${Math.round(r.left)}px`,
                top: `${Math.round(r.top)}px`,
                width: `${Math.round(Math.max(0, r.width))}px`,
                height: `${Math.round(Math.max(0, r.height))}px`,
                display: r.width > 0 && r.height > 0 ? 'block' : 'none',
              });
            } catch {}
          };
          const uniqueClassSelector = (node) => {
            try {
              const classes = Array.from(node.classList || []).filter(
                (c) => c && /^[a-zA-Z0-9_-]+$/.test(c),
              );
              for (const cls of classes) {
                const sel = `.${escapeCssToken(cls)}`;
                if (document.querySelectorAll(sel).length === 1) return sel;
              }
              const tag = node.tagName ? node.tagName.toLowerCase() : '';
              for (const cls of classes) {
                const sel = `${tag}.${escapeCssToken(cls)}`;
                if (document.querySelectorAll(sel).length === 1) return sel;
              }
              for (let i = 0; i < Math.min(classes.length, 3); i++) {
                for (let j = i + 1; j < Math.min(classes.length, 3); j++) {
                  const sel = `.${escapeCssToken(classes[i])}.${escapeCssToken(classes[j])}`;
                  if (document.querySelectorAll(sel).length === 1) return sel;
                }
              }
            } catch {}
            return '';
          };
          const computeCandidates = (el) => {
            const cands = [];
            // css by id / class / short path
            if (el.id) {
              const idSel = `#${escapeCssToken(el.id)}`;
              if (document.querySelectorAll(idSel).length === 1)
                cands.push({ type: 'css', value: idSel });
            }
            const classSel = uniqueClassSelector(el);
            if (classSel) cands.push({ type: 'css', value: classSel });
            // data-* and name
            for (const attr of ['data-testid', 'data-cy', 'name']) {
              const val = el.getAttribute(attr);
              if (val) {
                const s = `[${attr}="${escapeCssToken(val)}"]`;
                if (document.querySelectorAll(s).length === 1)
                  cands.push({ type: 'attr', value: s });
              }
            }
            // aria
            const aria = el.getAttribute && el.getAttribute('aria-label');
            if (aria) cands.push({ type: 'aria', value: `textbox[name=${aria}]` });
            // text for clickable
            const tag = (el.tagName || '').toLowerCase();
            if (['button', 'a', 'summary'].includes(tag)) {
              const text = (el.textContent || '').trim();
              if (text) cands.push({ type: 'text', value: text.substring(0, 64) });
            }
            // fallback path selector
            const gen = (node) => {
              if (!(node instanceof Element)) return '';
              let path = '';
              let current = node;
              while (
                current &&
                current.nodeType === Node.ELEMENT_NODE &&
                current.tagName !== 'BODY'
              ) {
                let sel = current.tagName.toLowerCase();
                const parent = current.parentElement;
                if (parent) {
                  const siblings = Array.from(parent.children).filter(
                    (child) => child.tagName === current.tagName,
                  );
                  if (siblings.length > 1) {
                    const index = siblings.indexOf(current) + 1;
                    sel += `:nth-of-type(${index})`;
                  }
                }
                path = path ? `${sel} > ${path}` : sel;
                current = parent;
              }
              return path ? `body > ${path}` : 'body';
            };
            const pathSel = gen(el);
            if (pathSel) cands.push({ type: 'css', value: pathSel });
            return cands;
          };
          const onClick = (e) => {
            if (!state.active) return;
            e.preventDefault();
            e.stopPropagation();
            const el = e.target instanceof Element ? e.target : null;
            if (!el) {
              cleanup();
              respondOnce({ success: false, error: 'no element' });
              return;
            }
            // create ref
            let refId = null;
            try {
              refId = getOrAssignElementRef(el);
            } catch {}
            const cands = computeCandidates(el);
            cleanup();
            respondOnce({ success: true, ref: refId, candidates: cands });
          };
          const onKey = (e) => {
            if (e.key === 'Escape') {
              cleanup();
              respondOnce({ success: false, cancelled: true });
            }
          };
          activePickerCancel = cancelPicker;
          document.addEventListener('mousemove', onMove, true);
          document.addEventListener('click', onClick, true);
          document.addEventListener('keydown', onKey, true);
          return true; // async
        } catch (e) {
          respondOnce({ success: false, error: String(e && e.message ? e.message : e) });
          return false;
        }
      }
      if (request && request.action === 'rr_picker_stop') {
        try {
          if (typeof activePickerCancel === 'function') {
            try {
              activePickerCancel('stopped');
            } catch {}
            activePickerCancel = null;
          }
          const host = document.getElementById('__rr_picker_host__');
          if (host) host.remove();
          sendResponse({ success: true });
          return false;
        } catch (e) {
          sendResponse({ success: false, error: String(e && e.message ? e.message : e) });
          return false;
        }
      }
      if (request && request.action === 'generateAccessibilityTree') {
        const result = __generateAccessibilityTree(request.filter || null, {
          maxDepth: request.depth,
          refId: request.refId,
        });
        if (result && result.error) {
          sendResponse({ success: false, error: result.error });
          return false;
        }
        sendResponse({ success: true, ...result });
        return false;
      }
      if (request && request.action === 'ensureRefForSelector') {
        try {
          // Composite selector support: "frameSelector |> innerSelector"
          const maybeSel = String(request.selector || '').trim();
          const allowMultiple = !!request.allowMultiple;
          if (maybeSel.includes('|>')) {
            try {
              const parts = maybeSel
                .split('|>')
                .map((s) => s.trim())
                .filter(Boolean);
              if (parts.length >= 2) {
                const frameSel = parts[0];
                const innerSel = parts.slice(1).join(' |> ');
                // Find target frame element in current document
                let frameEl = null;
                try {
                  frameEl = querySelectorDeepFirst(frameSel) || document.querySelector(frameSel);
                } catch {}
                if (
                  !frameEl ||
                  !(frameEl instanceof HTMLIFrameElement || frameEl instanceof HTMLFrameElement)
                ) {
                  sendResponse({
                    success: false,
                    error: `Composite frame selector not found: ${frameSel}`,
                  });
                  return false;
                }
                const cw = frameEl.contentWindow;
                if (!cw) {
                  sendResponse({
                    success: false,
                    error: 'Unable to obtain contentWindow of target frame',
                  });
                  return false;
                }
                // Bridge to child frame via postMessage with timeout
                const reqId = `rrc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                const BRIDGE_TIMEOUT_MS = 5000; // 5 second timeout for iframe bridge
                let responded = false;
                let timeoutHandle = null;

                const cleanup = () => {
                  window.removeEventListener('message', listener, true);
                  if (timeoutHandle) {
                    clearTimeout(timeoutHandle);
                    timeoutHandle = null;
                  }
                };

                const listener = (ev) => {
                  try {
                    const data = ev && ev.data;
                    if (
                      !data ||
                      data.type !== 'rr-bridge-ensure-ref-result' ||
                      data.reqId !== reqId
                    )
                      return;
                    // Validate source is the expected frame (security check)
                    if (ev.source !== cw) return;

                    if (responded) return; // Already timed out
                    responded = true;
                    cleanup();

                    if (data.success) {
                      sendResponse({
                        success: true,
                        ref: data.ref,
                        center: data.center,
                        href: data.href,
                      });
                    } else {
                      sendResponse({ success: false, error: data.error || 'child failed' });
                    }
                  } catch (e) {
                    if (!responded) {
                      responded = true;
                      cleanup();
                      sendResponse({
                        success: false,
                        error: String(e && e.message ? e.message : e),
                      });
                    }
                  }
                };

                // Set up timeout to prevent infinite wait
                timeoutHandle = setTimeout(() => {
                  if (!responded) {
                    responded = true;
                    cleanup();
                    sendResponse({
                      success: false,
                      error: `iframe bridge timeout after ${BRIDGE_TIMEOUT_MS}ms`,
                    });
                  }
                }, BRIDGE_TIMEOUT_MS);

                window.addEventListener('message', listener, true);
                cw.postMessage(
                  {
                    type: 'rr-bridge-ensure-ref',
                    reqId,
                    selector: innerSel,
                    useText: !!request.useText,
                    isXPath: !!request.isXPath,
                    tagName: String(request.tagName || ''),
                    allowMultiple: !!request.allowMultiple,
                  },
                  '*',
                );
                return true; // async response via message bridge
              }
            } catch (e) {
              sendResponse({ success: false, error: String(e && e.message ? e.message : e) });
              return false;
            }
          }
          // Support CSS selector, XPath, or visible text search
          const useText = !!request.useText;
          const textQuery = String(request.text || '').trim();
          const sel = String(request.selector || '').trim();
          const isXPath = !!request.isXPath;
          const limitTag = String(request.tagName || '')
            .trim()
            .toUpperCase();
          let el = null;
          if (useText && textQuery) {
            const normalize = (s) =>
              String(s || '')
                .replace(/\s+/g, ' ')
                .trim()
                .toLowerCase();
            const query = normalize(textQuery);
            const bigrams = (s) => {
              const arr = [];
              for (let i = 0; i < s.length - 1; i++) arr.push(s.slice(i, i + 2));
              return arr;
            };
            const dice = (a, b) => {
              if (!a || !b) return 0;
              const A = bigrams(a);
              const B = bigrams(b);
              if (A.length === 0 || B.length === 0) return 0;
              let inter = 0;
              const map = new Map();
              for (const t of A) map.set(t, (map.get(t) || 0) + 1);
              for (const t of B) {
                const c = map.get(t) || 0;
                if (c > 0) {
                  inter++;
                  map.set(t, c - 1);
                }
              }
              return (2 * inter) / (A.length + B.length);
            };
            let best = { el: null, score: 0 };
            // Deep traversal including shadow roots
            const stack = [document.documentElement];
            let visited = 0;
            while (stack.length) {
              const node = /** @type {any} */ (stack.pop());
              if (!node || !(node instanceof Element)) continue;
              try {
                if (limitTag && String(node.tagName || '').toUpperCase() !== limitTag) {
                  // still traverse into children/shadow for performance? yes
                } else {
                  const cs = window.getComputedStyle(node);
                  if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') {
                    /* skip hidden */
                  } else {
                    const rect = /** @type {HTMLElement} */ (node).getBoundingClientRect();
                    if (rect.width > 0 && rect.height > 0) {
                      const txt = normalize(node.textContent || '');
                      if (txt) {
                        if (txt.includes(query)) {
                          el = /** @type {Element} */ (node);
                          break;
                        }
                        const sc = dice(txt, query);
                        if (sc > best.score)
                          best = { el: /** @type {Element} */ (node), score: sc };
                      }
                    }
                  }
                }
              } catch {}
              // push children and shadow children
              try {
                const children = node.children || [];
                for (let i = 0; i < children.length; i++) stack.push(children[i]);
              } catch {}
              try {
                const sr = node.shadowRoot;
                if (sr && sr.children) {
                  for (let i = 0; i < sr.children.length; i++) stack.push(sr.children[i]);
                }
              } catch {}
              if (++visited > 8000) break;
            }
            if (!el && best.el && best.score >= 0.6) el = best.el;
          } else if (isXPath) {
            if (!sel) {
              sendResponse({ success: false, error: 'selector is required' });
              return false;
            }
            const result = queryXPathWithUniquenessCheck(sel, allowMultiple);
            if (result.error) {
              sendResponse({ success: false, error: result.error });
              return false;
            }
            if (result.matchCount === 0) {
              sendResponse({ success: false, error: `selector not found: ${sel}` });
              return false;
            }
            if (!allowMultiple && result.matchCount > 1) {
              sendResponse({
                success: false,
                error: `Selector "${sel}" matched multiple elements. Please refine the selector to match only one element.`,
              });
              return false;
            }
            el = result.element;
          } else {
            if (!sel) {
              sendResponse({ success: false, error: 'selector is required' });
              return false;
            }
            const result = querySelectorWithUniquenessCheck(sel, allowMultiple);
            if (result.error) {
              sendResponse({ success: false, error: result.error });
              return false;
            }
            if (result.matchCount === 0) {
              sendResponse({ success: false, error: `selector not found: ${sel}` });
              return false;
            }
            if (!allowMultiple && result.matchCount > 1) {
              sendResponse({
                success: false,
                error: `Selector "${sel}" matched multiple elements. Please refine the selector to match only one element.`,
              });
              return false;
            }
            el = result.element;
          }
          if (!el) {
            sendResponse({ success: false, error: `selector not found: ${sel}` });
            return false;
          }
          const refId = getOrAssignElementRef(el);
          const rect = /** @type {HTMLElement} */ (el).getBoundingClientRect();
          sendResponse({
            success: true,
            ref: refId,
            center: {
              x: Math.round(rect.left + rect.width / 2),
              y: Math.round(rect.top + rect.height / 2),
            },
          });
          return false;
        } catch (e) {
          sendResponse({ success: false, error: String(e && e.message ? e.message : e) });
          return false;
        }
      }
      if (request && request.action === 'dispatchHoverForRef') {
        handleHoverForRef(String(request.ref || '').trim())
          .then((result) => sendResponse(result))
          .catch((error) =>
            sendResponse({ success: false, error: error?.message || String(error) }),
          );
        return true;
      }
      if (request && request.action === 'getAttributeForSelector') {
        try {
          const sel = String(request.selector || '').trim();
          const name = String(request.name || '').trim();
          if (!sel || !name) {
            sendResponse({ success: false, error: 'selector and name are required' });
            return false;
          }
          const el = document.querySelector(sel) || querySelectorDeepFirst(sel);
          if (!el) {
            sendResponse({ success: false, error: `selector not found: ${sel}` });
            return false;
          }
          let value = null;
          if (name === 'text' || name === 'textContent') {
            value = (el.textContent || '').trim();
          } else if (name === 'value') {
            try {
              value = /** @type {HTMLInputElement} */ (el).value ?? null;
            } catch (_) {
              value = el.getAttribute('value');
            }
          } else {
            value = el.getAttribute(name);
          }
          sendResponse({ success: true, value });
          return false;
        } catch (e) {
          sendResponse({ success: false, error: String(e && e.message ? e.message : e) });
          return false;
        }
      }
      if (request && request.action === 'collectVariables') {
        try {
          let vars = Array.isArray(request.variables) ? request.variables : [];
          if ((!vars || vars.length === 0) && request.payload) {
            try {
              const p = JSON.parse(String(request.payload || '{}'));
              if (Array.isArray(p.variables)) vars = p.variables;
            } catch {}
          }
          const useOverlay = request.useOverlay !== false; // default true
          const values = {};
          if (!useOverlay) {
            for (const v of vars) {
              const key = String(v && v.key ? v.key : '');
              if (!key) continue;
              const label = v.label || key;
              const def = v.default || '';
              const promptText = `Please enter parameter ${label} (${key})`;
              let val = window.prompt(promptText, def);
              if (typeof val !== 'string') val = def;
              values[key] = val;
            }
            sendResponse({ success: true, values });
            return false;
          }
          // Build overlay form
          const hostId = '__rr_var_overlay__';
          let host = document.getElementById(hostId);
          if (host) host.remove();
          host = document.createElement('div');
          host.id = hostId;
          Object.assign(host.style, {
            position: 'fixed',
            inset: '0',
            background: 'rgba(0,0,0,0.35)',
            zIndex: 2147483646,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          });
          const panel = document.createElement('div');
          Object.assign(panel.style, {
            background: '#fff',
            borderRadius: '8px',
            width: 'min(520px, 96vw)',
            maxHeight: '80vh',
            overflow: 'auto',
            boxShadow: '0 8px 24px rgba(0,0,0,0.2)',
            padding: '16px',
            fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif',
          });
          const title = document.createElement('div');
          title.textContent = 'Please enter replay parameters';
          Object.assign(title.style, { fontSize: '16px', fontWeight: '600', marginBottom: '12px' });
          const form = document.createElement('form');
          for (const v of vars) {
            const row = document.createElement('div');
            Object.assign(row.style, { marginBottom: '10px' });
            const label = document.createElement('label');
            label.textContent = `${v.label || v.key}${v.sensitive ? ' (sensitive)' : ''}`;
            Object.assign(label.style, {
              display: 'block',
              marginBottom: '6px',
              fontWeight: '500',
            });
            const input = document.createElement('input');
            input.type = v.sensitive ? 'password' : 'text';
            input.name = String(v.key);
            input.value = String(v.default || '');
            Object.assign(input.style, {
              width: '100%',
              boxSizing: 'border-box',
              padding: '8px 10px',
              border: '1px solid #d0d7de',
              borderRadius: '6px',
              outline: 'none',
            });
            row.appendChild(label);
            row.appendChild(input);
            form.appendChild(row);
          }
          const actions = document.createElement('div');
          Object.assign(actions.style, { display: 'flex', gap: '8px', marginTop: '12px' });
          const ok = document.createElement('button');
          ok.type = 'submit';
          ok.textContent = 'OK';
          Object.assign(ok.style, {
            background: '#0969da',
            color: '#fff',
            border: 'none',
            padding: '8px 16px',
            borderRadius: '6px',
            cursor: 'pointer',
          });
          const cancel = document.createElement('button');
          cancel.type = 'button';
          cancel.textContent = 'Cancel';
          Object.assign(cancel.style, {
            background: '#f3f4f6',
            color: '#111',
            border: '1px solid #d0d7de',
            padding: '8px 16px',
            borderRadius: '6px',
            cursor: 'pointer',
          });
          actions.appendChild(ok);
          actions.appendChild(cancel);
          panel.appendChild(title);
          panel.appendChild(form);
          panel.appendChild(actions);
          host.appendChild(panel);
          document.documentElement.appendChild(host);

          const cleanup = () => {
            try {
              host.remove();
            } catch {}
          };
          cancel.onclick = () => {
            cleanup();
            sendResponse({ success: false, cancelled: true });
          };
          form.onsubmit = (e) => {
            e.preventDefault();
            for (const v of vars) {
              const el = form.querySelector(`input[name="${escapeCssToken(String(v.key))}"]`);
              if (el) values[v.key] = /** @type {HTMLInputElement} */ (el).value;
            }
            cleanup();
            sendResponse({ success: true, values });
          };
          return true; // async
        } catch (e) {
          sendResponse({ success: false, error: String(e && e.message ? e.message : e) });
          return false;
        }
      }
      if (request && request.action === 'resolveRef') {
        const ref = request.ref;
        try {
          const map = window.__mcpElementMap || window.__claudeElementMap;
          const weak = map && map[ref];
          const el = weak && typeof weak.deref === 'function' ? weak.deref() : null;
          if (!el || !(el instanceof Element)) {
            sendResponse({ success: false, error: `ref "${ref}" not found or expired` });
            return false;
          }
          const rect = /** @type {HTMLElement} */ (el).getBoundingClientRect();
          sendResponse({
            success: true,
            rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
            center: {
              x: Math.round(rect.left + rect.width / 2),
              y: Math.round(rect.top + rect.height / 2),
            },
            selector: (function () {
              // Simple selector generation inline to avoid duplication
              const generateSelector = function (node) {
                if (!(node instanceof Element)) return '';
                if (node.id) {
                  const idSel = `#${escapeCssToken(node.id)}`;
                  if (document.querySelectorAll(idSel).length === 1) return idSel;
                }
                // prefer unique class selectors if available
                try {
                  const classes = Array.from(node.classList || []).filter(
                    (c) => c && /^[a-zA-Z0-9_-]+$/.test(c),
                  );
                  for (const cls of classes) {
                    const sel = `.${escapeCssToken(cls)}`;
                    if (document.querySelectorAll(sel).length === 1) return sel;
                  }
                  const tag = node.tagName ? node.tagName.toLowerCase() : '';
                  for (const cls of classes) {
                    const sel = `${tag}.${escapeCssToken(cls)}`;
                    if (document.querySelectorAll(sel).length === 1) return sel;
                  }
                  for (let i = 0; i < Math.min(classes.length, 3); i++) {
                    for (let j = i + 1; j < Math.min(classes.length, 3); j++) {
                      const sel = `.${escapeCssToken(classes[i])}.${escapeCssToken(classes[j])}`;
                      if (document.querySelectorAll(sel).length === 1) return sel;
                    }
                  }
                } catch {}
                for (const attr of ['data-testid', 'data-cy', 'name']) {
                  const val = node.getAttribute(attr);
                  if (val) {
                    const s = `[${attr}="${escapeCssToken(val)}"]`;
                    if (document.querySelectorAll(s).length === 1) return s;
                  }
                }
                let path = '';
                let current = node;
                while (
                  current &&
                  current.nodeType === Node.ELEMENT_NODE &&
                  current.tagName !== 'BODY'
                ) {
                  let sel = current.tagName.toLowerCase();
                  const parent = current.parentElement;
                  if (parent) {
                    const siblings = Array.from(parent.children).filter(
                      (c) => c.tagName === current.tagName,
                    );
                    if (siblings.length > 1) {
                      const idx = siblings.indexOf(current) + 1;
                      sel += `:nth-of-type(${idx})`;
                    }
                  }
                  path = path ? `${sel} > ${path}` : sel;
                  current = parent;
                }
                return path ? `body > ${path}` : 'body';
              };
              return generateSelector(el);
            })(),
          });
          return false;
        } catch (e) {
          sendResponse({ success: false, error: String(e && e.message ? e.message : e) });
          return false;
        }
      }
      if (request && request.action === 'verifyFingerprint') {
        try {
          const ref = String(request.ref || '').trim();
          const fingerprint = String(request.fingerprint || '').trim();
          if (!ref || !fingerprint) {
            sendResponse({ success: false, error: 'ref and fingerprint are required' });
            return false;
          }
          const map = window.__mcpElementMap || window.__claudeElementMap;
          const weak = map && map[ref];
          const el = weak && typeof weak.deref === 'function' ? weak.deref() : null;
          if (!el || !(el instanceof Element)) {
            sendResponse({ success: false, error: `ref "${ref}" not found or expired` });
            return false;
          }
          // Verify fingerprint: parse stored fingerprint and compare against current element
          const parts = fingerprint.split('|');
          const storedTag = parts[0] || 'unknown';
          const currentTag = el.tagName ? String(el.tagName).toLowerCase() : 'unknown';
          // Tag names must match
          if (storedTag !== currentTag) {
            sendResponse({ success: true, match: false });
            return false;
          }
          // If stored fingerprint includes an id, current element must have the same id
          const storedIdPart = parts.find((p) => p.startsWith('id='));
          if (storedIdPart) {
            const storedId = storedIdPart.slice(3);
            const currentId = el.id ? String(el.id).trim() : '';
            if (storedId !== currentId) {
              sendResponse({ success: true, match: false });
              return false;
            }
          }
          sendResponse({ success: true, match: true });
          return false;
        } catch (e) {
          sendResponse({ success: false, error: String(e && e.message ? e.message : e) });
          return false;
        }
      }
      if (request && request.action === 'focusByRef') {
        try {
          const ref = String(request.ref || '');
          const map = window.__mcpElementMap || window.__claudeElementMap || {};
          const weak = map[ref];
          const el = weak && typeof weak.deref === 'function' ? weak.deref() : null;
          if (!el || !(el instanceof Element)) {
            sendResponse({ success: false, error: `ref "${ref}" not found or expired` });
            return false;
          }
          try {
            /** @type {HTMLElement} */ (el).scrollIntoView({
              behavior: 'instant',
              block: 'center',
              inline: 'nearest',
            });
          } catch {}
          try {
            /** @type {HTMLElement} */ (el).focus && /** @type {HTMLElement} */ (el).focus();
          } catch {}
          sendResponse({ success: true });
          return false;
        } catch (e) {
          sendResponse({ success: false, error: String(e && e.message ? e.message : e) });
          return false;
        }
      }
    } catch (e) {
      sendResponse({ success: false, error: e && e.message ? e.message : String(e) });
      return false;
    }
    return false;
  });

  console.log('Accessibility tree helper script loaded');
  // Cross-frame bridge: child listens for ensure-ref requests from parent (composite selector)
  try {
    window.addEventListener(
      'message',
      (ev) => {
        try {
          const data = ev && ev.data;
          if (
            !data ||
            (data.type !== 'rr-bridge-hover-ref' && data.type !== 'rr-bridge-ensure-ref')
          ) {
            return;
          }
          // Security guard: child-frame bridge must only process requests from parent frame
          // Top-level windows have no parent and must never process child-bridge requests
          if (window === window.top || !window.parent || window.parent === window) {
            return;
          }
          if (ev.source !== window.parent) {
            return;
          }
          const targetOrigin = ev.origin && ev.origin !== 'null' ? ev.origin : '*';
          // Handle hover-ref bridge requests from parent frame
          if (data && data.type === 'rr-bridge-hover-ref') {
            handleHoverForRef(data.ref)
              .then((result) => {
                ev.source?.postMessage(
                  { type: 'rr-bridge-hover-ref-result', reqId: data.reqId, result },
                  targetOrigin,
                );
              })
              .catch((error) => {
                ev.source?.postMessage(
                  {
                    type: 'rr-bridge-hover-ref-result',
                    reqId: data.reqId,
                    result: { success: false, error: error?.message || String(error) },
                  },
                  targetOrigin,
                );
              });
            return;
          }
          if (!data || data.type !== 'rr-bridge-ensure-ref') return;
          const { reqId, selector, useText, isXPath, tagName } = data || {};
          const respond = (payload) => {
            try {
              ev.source &&
                ev.source.postMessage(
                  { type: 'rr-bridge-ensure-ref-result', reqId, ...payload },
                  targetOrigin,
                );
            } catch {}
          };
          try {
            const sel = String(selector || '').trim();
            const limitTag = String(tagName || '')
              .trim()
              .toUpperCase();
            let el = null;
            if (useText && sel) {
              const normalize = (s) =>
                String(s || '')
                  .replace(/\s+/g, ' ')
                  .trim()
                  .toLowerCase();
              const query = normalize(sel);
              const bigrams = (s) => {
                const arr = [];
                for (let i = 0; i < s.length - 1; i++) arr.push(s.slice(i, i + 2));
                return arr;
              };
              const dice = (a, b) => {
                if (!a || !b) return 0;
                const A = bigrams(a),
                  B = bigrams(b);
                if (!A.length || !B.length) return 0;
                let inter = 0;
                const m = new Map();
                for (const t of A) m.set(t, (m.get(t) || 0) + 1);
                for (const t of B) {
                  const c = m.get(t) || 0;
                  if (c > 0) {
                    inter++;
                    m.set(t, c - 1);
                  }
                }
                return (2 * inter) / (A.length + B.length);
              };
              let best = { el: null, score: 0 };
              const stack = [document.documentElement];
              while (stack.length) {
                const node = stack.pop();
                if (!node || !(node instanceof Element)) continue;
                try {
                  if (limitTag && String(node.tagName || '').toUpperCase() !== limitTag) {
                  } else {
                    const cs = window.getComputedStyle(node);
                    if (cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0') {
                      const rect = node.getBoundingClientRect();
                      if (rect.width > 0 && rect.height > 0) {
                        const txt = normalize(node.textContent || '');
                        if (txt) {
                          if (txt.includes(query)) {
                            el = node;
                            break;
                          }
                          const sc = dice(txt, query);
                          if (sc > best.score) best = { el: node, score: sc };
                        }
                      }
                    }
                  }
                } catch {}
                try {
                  const children = node.children || [];
                  for (let i = 0; i < children.length; i++) stack.push(children[i]);
                  const sr = node.shadowRoot;
                  if (sr && sr.children)
                    for (let i = 0; i < sr.children.length; i++) stack.push(sr.children[i]);
                } catch {}
              }
              if (!el && best.el) el = best.el;
            } else if (isXPath) {
              if (!sel) {
                respond({ success: false, error: 'selector is required' });
                return;
              }
              const allowMultiple = !!data.allowMultiple;
              const result = queryXPathWithUniquenessCheck(sel, allowMultiple);
              if (result.error) {
                respond({ success: false, error: result.error });
                return;
              }
              if (result.matchCount === 0) {
                respond({ success: false, error: `Selector "${sel}" not found in child frame` });
                return;
              }
              if (!allowMultiple && result.matchCount > 1) {
                respond({
                  success: false,
                  error: `Selector "${sel}" matched multiple elements inside frame. Please refine the selector to match only one element.`,
                });
                return;
              }
              el = result.element;
            } else {
              if (!sel) {
                respond({ success: false, error: 'selector is required' });
                return;
              }
              const allowMultiple = !!data.allowMultiple;
              const result = querySelectorWithUniquenessCheck(sel, allowMultiple);
              if (result.error) {
                respond({ success: false, error: result.error });
                return;
              }
              if (result.matchCount === 0) {
                respond({ success: false, error: `Selector "${sel}" not found in child frame` });
                return;
              }
              if (!allowMultiple && result.matchCount > 1) {
                respond({
                  success: false,
                  error: `Selector "${sel}" matched multiple elements inside frame. Please refine the selector to match only one element.`,
                });
                return;
              }
              el = result.element;
            }
            if (!el || !(el instanceof Element)) {
              respond({ success: false, error: 'Element not found in child frame' });
              return;
            }
            const refId = getOrAssignElementRef(el);
            const rect = el.getBoundingClientRect();
            respond({
              success: true,
              ref: refId,
              center: {
                x: Math.round(rect.left + rect.width / 2),
                y: Math.round(rect.top + rect.height / 2),
              },
              href: String(location && location.href ? location.href : ''),
            });
          } catch (e) {
            respond({ success: false, error: String(e && e.message ? e.message : e) });
          }
        } catch {}
      },
      true,
    );
  } catch {}
})();
