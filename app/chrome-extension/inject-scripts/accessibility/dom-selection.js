const SELECTOR_IDENTITY_ATTRS = ['data-testid', 'data-cy', 'name'];

export function escapeCssToken(value) {
  try {
    if (typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function') {
      return CSS.escape(String(value));
    }
  } catch (_) {
    /* ignore */
  }
  return String(value).replace(/([^a-zA-Z0-9_-])/g, '\\$1');
}

// Utility: query CSS across open shadow roots (best-effort)
export function querySelectorDeepFirst(selector) {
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
export function querySelectorWithUniquenessCheck(selector, allowMultiple = false) {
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
export function queryXPathWithUniquenessCheck(selector, allowMultiple = false) {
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
 * Generate a fairly stable CSS selector
 * @param {Element} el
 * @returns {string}
 */
export function generateSelector(el) {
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
