import { escapeCssToken, querySelectorDeepFirst } from './dom-selection.js';

export function readSelectorAttribute(request, sendResponse) {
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

export function describeRef(request, sendResponse) {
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
          while (current && current.nodeType === Node.ELEMENT_NODE && current.tagName !== 'BODY') {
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

export function verifyFingerprint(request, sendResponse) {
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

export function focusByRef(request, sendResponse) {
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
      if (/** @type {HTMLElement} */ (el).focus) /** @type {HTMLElement} */ (el).focus();
    } catch {}
    sendResponse({ success: true });
    return false;
  } catch (e) {
    sendResponse({ success: false, error: String(e && e.message ? e.message : e) });
    return false;
  }
}
