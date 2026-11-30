// Each evaluation gets its own stamp attribute and binds the helper to it; the
// binding is declared here so `MCP_INPAGE_HELPERS` stays self-contained.
export const MCP_INPAGE_HELPERS = `let __browserpawRefAttr = '';
const mcp = (() => {
  // Snapshot indexes live in the extension's isolated world, which page-world code
  // cannot read. While an evaluation runs, the background stamps the elements behind
  // the indexes the code mentions with an attribute private to that evaluation and
  // binds the helper to it, so a numeric ref resolves through the DOM instead of the
  // isolated caches. Overlapping evaluations cannot see each other's stamps.
  const fromRefAttr = (id) => {
    if (typeof __browserpawRefAttr !== 'string' || !__browserpawRefAttr) return undefined;
    let el = null;
    try {
      el = document.querySelector('[' + __browserpawRefAttr + '="' + id + '"]');
    } catch {
      return undefined;
    }
    if (el && el.isConnected !== false) return el;
    try {
      const searchShadow = (root) => {
        const walker = document.createTreeWalker(root, 1 /* NodeFilter.SHOW_ELEMENT */);
        let curr = walker.nextNode();
        while (curr) {
          if (curr.shadowRoot) {
            try {
              const found = curr.shadowRoot.querySelector('[' + __browserpawRefAttr + '="' + id + '"]');
              if (found && found.isConnected !== false) return found;
            } catch {}
            const deeper = searchShadow(curr.shadowRoot);
            if (deeper) return deeper;
          }
          curr = walker.nextNode();
        }
        return null;
      };
      const foundInShadow = searchShadow(document);
      if (foundInShadow) return foundInShadow;
    } catch {}
    return undefined;
  };

  const parseTargetIndex = (val) => {
    if (typeof val === 'number') return Number.isSafeInteger(val) && val > 0 ? val : null;
    if (typeof val === 'string') {
      const m = val.trim().match(/^(?:ref_|e)?(\\d+)$/i);
      if (m) {
        const n = parseInt(m[1], 10);
        return Number.isSafeInteger(n) && n > 0 ? n : null;
      }
    }
    return null;
  };

  // Robust :has-text evaluator supporting:
  // 1. Quotes with escaped characters: :has-text("Submit 'Now'")
  // 2. Regular expressions: :has-text(/失效|无货/)
  // 3. Comma-separated selectors: button:has-text("A"), button:has-text("B")
  // 4. Non-terminal pseudo-selectors: tr:has-text("Order #123") button
  // 5. Chained filters: div:has-text("A"):has-text("B")
  // 6. Innermost element matching for single element queries
  const splitTopLevelCommas = (selector) => {
    const parts = [];
    let current = '';
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let parenDepth = 0;

    for (let i = 0; i < selector.length; i++) {
      const ch = selector[i];
      const prev = i > 0 ? selector[i - 1] : '';

      if (ch === "'" && !inDoubleQuote && prev !== '\\\\') {
        inSingleQuote = !inSingleQuote;
        current += ch;
      } else if (ch === '"' && !inSingleQuote && prev !== '\\\\') {
        inDoubleQuote = !inDoubleQuote;
        current += ch;
      } else if (ch === '(' && !inSingleQuote && !inDoubleQuote) {
        parenDepth++;
        current += ch;
      } else if (ch === ')' && !inSingleQuote && !inDoubleQuote) {
        if (parenDepth > 0) parenDepth--;
        current += ch;
      } else if (ch === ',' && !inSingleQuote && !inDoubleQuote && parenDepth === 0) {
        if (current.trim()) parts.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
  };

  const extractFirstHasText = (sel) => {
    const idx = sel.indexOf(':has-text(');
    if (idx === -1) return null;

    const prefix = sel.slice(0, idx).trim() || '*';
    const afterOpen = sel.slice(idx + ':has-text('.length);

    let inSingle = false;
    let inDouble = false;
    let closeIdx = -1;

    for (let i = 0; i < afterOpen.length; i++) {
      const ch = afterOpen[i];
      const prev = i > 0 ? afterOpen[i - 1] : '';
      if (ch === "'" && !inDouble && prev !== '\\\\') {
        inSingle = !inSingle;
      } else if (ch === '"' && !inSingle && prev !== '\\\\') {
        inDouble = !inDouble;
      } else if (ch === ')' && !inSingle && !inDouble) {
        closeIdx = i;
        break;
      }
    }

    if (closeIdx === -1) return null;

    const rawArg = afterOpen.slice(0, closeIdx).trim();
    const suffix = afterOpen.slice(closeIdx + 1);

    let pattern = rawArg;
    const regexMatch = /^\\/(.+)\\/([gimsuy]*)$/.exec(rawArg);
    if (regexMatch) {
      try {
        pattern = new RegExp(regexMatch[1], regexMatch[2]);
      } catch {
        pattern = rawArg;
      }
    } else if (
      (rawArg.startsWith('"') && rawArg.endsWith('"')) ||
      (rawArg.startsWith("'") && rawArg.endsWith("'"))
    ) {
      pattern = rawArg.slice(1, -1).replace(/\\\\(["'])/g, '$1');
    }

    return { prefix, pattern, suffix };
  };

  const elementMatchesPattern = (el, pattern) => {
    const text = el.innerText || el.textContent || '';
    if (pattern instanceof RegExp) {
      return pattern.test(text);
    }
    return text.includes(pattern);
  };

  const queryHasTextSingleSelector = (root, selector, single) => {
    const parsed = extractFirstHasText(selector);
    if (!parsed) {
      // extractFirstHasText found no closing paren, so this selector still
      // carries :has-text(. The native engine rejects it and the patched
      // prototypes would just recurse back here, so bail out instead.
      if (selector.includes(':has-text(')) return [];
      try {
        return single
          ? (root.querySelector(selector) ? [root.querySelector(selector)] : [])
          : Array.from(root.querySelectorAll(selector));
      } catch {
        return [];
      }
    }

    const { prefix, pattern, suffix } = parsed;
    let baseCandidates;
    try {
      baseCandidates = Array.from(root.querySelectorAll(prefix));
    } catch {
      baseCandidates = [];
    }

    const matchedPrefix = baseCandidates.filter((el) => elementMatchesPattern(el, pattern));

    const trimmedSuffix = suffix.trim();
    if (!trimmedSuffix) {
      if (single) {
        if (matchedPrefix.length === 0) return [];
        // Innermost match: element that does not contain another matched candidate
        const innermost = matchedPrefix.find(
          (el) => !matchedPrefix.some((other) => other !== el && el.contains(other)),
        );
        return [innermost || matchedPrefix[0]];
      }
      return matchedPrefix;
    }

    // Process suffix
    const results = [];
    const seen = new Set();

    for (const parent of matchedPrefix) {
      let childMatches;
      if (trimmedSuffix.startsWith(':has-text(')) {
        childMatches = queryHasTextSingleSelector(parent, '*' + trimmedSuffix, single);
      } else {
        const isCombinator = /^[>+~]/.test(trimmedSuffix);
        const childSel = isCombinator ? \`:scope \${trimmedSuffix}\` : trimmedSuffix;
        if (childSel.includes(':has-text(')) {
          childMatches = queryHasTextSingleSelector(parent, childSel, single);
        } else {
          try {
            childMatches = single
              ? (parent.querySelector(childSel) ? [parent.querySelector(childSel)] : [])
              : Array.from(parent.querySelectorAll(childSel));
          } catch {
            childMatches = [];
          }
        }
      }

      for (const m of childMatches) {
        if (!seen.has(m)) {
          seen.add(m);
          results.push(m);
          if (single) return results;
        }
      }
    }

    return results;
  };

  const queryWithHasText = (root, selector, single = false) => {
    if (typeof selector !== 'string') return single ? null : [];
    if (!selector.includes(':has-text(')) {
      try {
        return single ? root.querySelector(selector) : Array.from(root.querySelectorAll(selector));
      } catch {
        return single ? null : [];
      }
    }

    const parts = splitTopLevelCommas(selector);
    if (parts.length === 1) {
      const res = queryHasTextSingleSelector(root, parts[0], single);
      return single ? res[0] || null : res;
    }

    const combined = [];
    const seen = new Set();
    for (const part of parts) {
      const res = queryHasTextSingleSelector(root, part, single);
      for (const el of res) {
        if (!seen.has(el)) {
          seen.add(el);
          combined.push(el);
          if (single) return el;
        }
      }
    }
    return single ? combined[0] || null : combined;
  };

  // Every evaluation owns exactly one hold on the shared prototype patch so
  // overlapping evaluations never restore the prototypes out from under each
  // other; the last holder restores the captured originals.
  let hasTextPolyfillHeld = false;

  // Ownership token. The marker lives on the page's globalThis, where a page
  // may define a similarly shaped value of its own; only an object carrying
  // this registry symbol is BrowserPaw state that may be adopted or deleted.
  const POLYFILL_TOKEN = Symbol.for('browserpaw:has-text-polyfill:v1');
  const isOwnedPolyfill = (value) =>
    !!value &&
    typeof value === 'object' &&
    value[POLYFILL_TOKEN] === true &&
    typeof value.count === 'number' &&
    typeof value.docQS === 'function';

  const restoreHasTextPolyfill = () => {
    if (!hasTextPolyfillHeld) return;
    hasTextPolyfillHeld = false;
    const installed = globalThis.__mcpHasTextPolyfill;
    if (!isOwnedPolyfill(installed)) return;
    installed.count -= 1;
    if (installed.count > 0) return;
    Document.prototype.querySelector = installed.docQS;
    Document.prototype.querySelectorAll = installed.docQSA;
    Element.prototype.querySelector = installed.elQS;
    Element.prototype.querySelectorAll = installed.elQSA;
    delete globalThis.__mcpHasTextPolyfill;
  };

  const installHasTextPolyfill = () => {
    if (typeof Document === 'undefined' || hasTextPolyfillHeld) return;
    // Any marker that already exists belongs either to another evaluation
    // (ours, shared through its reference count) or to the page. A foreign
    // value is never overwritten or mutated, and no prototype patch is
    // installed over it.
    if ('__mcpHasTextPolyfill' in globalThis) {
      const installed = globalThis.__mcpHasTextPolyfill;
      if (isOwnedPolyfill(installed)) {
        installed.count += 1;
        hasTextPolyfillHeld = true;
      }
      return;
    }
    try {
      const origDocQS = Document.prototype.querySelector;
      const origDocQSA = Document.prototype.querySelectorAll;
      const origElQS = Element.prototype.querySelector;
      const origElQSA = Element.prototype.querySelectorAll;

      const wrap = (orig, single) =>
        function (sel) {
          if (typeof sel === 'string' && sel.includes(':has-text(')) {
            return queryWithHasText(this, sel, single);
          }
          return orig.call(this, sel);
        };

      // Publish the state before patching so a partial failure still restores
      // whatever was already replaced.
      globalThis.__mcpHasTextPolyfill = {
        [POLYFILL_TOKEN]: true,
        docQS: origDocQS,
        docQSA: origDocQSA,
        elQS: origElQS,
        elQSA: origElQSA,
        count: 1,
      };
      hasTextPolyfillHeld = true;

      Document.prototype.querySelector = wrap(origDocQS, true);
      Document.prototype.querySelectorAll = wrap(origDocQSA, false);
      Element.prototype.querySelector = wrap(origElQS, true);
      Element.prototype.querySelectorAll = wrap(origElQSA, false);
    } catch {
      restoreHasTextPolyfill();
    }
  };

  installHasTextPolyfill();

  const resolve = (t) => {
    const targetIdx = parseTargetIndex(t);
    if (targetIdx !== null) {
      return fromRefAttr(targetIdx) || null;
    }
    if (typeof t === 'number') {
      return null;
    }
    if (typeof t === 'string') {
      const trimmed = t.trim();
      if (/^(?:ref_|e)?\\d+$/i.test(trimmed)) {
        return null;
      }
      if (trimmed.startsWith('#')) {
        const byId = document.getElementById(trimmed.slice(1));
        if (byId) return byId;
      }
      if (t.includes(':has-text(')) {
        return queryWithHasText(document, t, true);
      }
      try {
        return document.querySelector(t);
      } catch {
        return null;
      }
    }
    return t instanceof Element ? t : null;
  };

  const isVisible = (t) => {
    const el = resolve(t);
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      parseFloat(style.opacity || '1') <= 0
    ) {
      return false;
    }
    const r = el.getBoundingClientRect();
    const hasSize =
      (r && r.width > 0 && r.height > 0) ||
      (typeof el.offsetWidth === 'number' && el.offsetWidth > 0 && el.offsetHeight > 0);
    return hasSize;
  };

  return {
    get: resolve,
    run: async (fn) => {
      if (typeof fn !== 'function') return fn;
      return await fn(mcp);
    },
    query: (selector, textPattern) => {
      if (textPattern !== undefined) {
        let els;
        if (typeof selector === 'string' && selector.includes(':has-text(')) {
          els = queryWithHasText(document, selector, false);
        } else {
          try {
            els = Array.from(document.querySelectorAll(selector));
          } catch {
            els = [];
          }
        }
        const matched = els.find((el) => {
          const txt = el.innerText || el.textContent || '';
          return textPattern instanceof RegExp
            ? textPattern.test(txt)
            : txt.includes(String(textPattern));
        });
        return matched || null;
      }
      return resolve(selector);
    },
    queryAll: (selector, textPattern) => {
      let els;
      if (typeof selector === 'string' && selector.includes(':has-text(')) {
        els = queryWithHasText(document, selector, false);
      } else {
        try {
          els = Array.from(document.querySelectorAll(selector));
        } catch {
          els = [];
        }
      }
      if (textPattern !== undefined) {
        return els.filter((el) => {
          const txt = el.innerText || el.textContent || '';
          return textPattern instanceof RegExp
            ? textPattern.test(txt)
            : txt.includes(String(textPattern));
        });
      }
      return els;
    },
    findByText: (textOrRegex, selector = '*') => {
      let els;
      if (typeof selector === 'string' && selector.includes(':has-text(')) {
        els = queryWithHasText(document, selector, false);
      } else {
        try {
          els = Array.from(document.querySelectorAll(selector));
        } catch {
          els = [];
        }
      }
      const matched = els.find((el) => {
        const txt = el.innerText || el.textContent || '';
        return textOrRegex instanceof RegExp
          ? textOrRegex.test(txt)
          : txt.includes(String(textOrRegex));
      });
      return matched || null;
    },
    findAllByText: (textOrRegex, selector = '*') => {
      let els;
      if (typeof selector === 'string' && selector.includes(':has-text(')) {
        els = queryWithHasText(document, selector, false);
      } else {
        try {
          els = Array.from(document.querySelectorAll(selector));
        } catch {
          els = [];
        }
      }
      return els.filter((el) => {
        const txt = el.innerText || el.textContent || '';
        return textOrRegex instanceof RegExp
          ? textOrRegex.test(txt)
          : txt.includes(String(textOrRegex));
      });
    },
    isVisible,
    click: async (t, options) => {
      if (options?.waitFor) {
        const timeout = typeof options.waitFor === 'number' ? options.waitFor : 5000;
        await mcp.waitFor(t, timeout);
      }
      const el = resolve(t);
      if (!el) throw new Error('Element not found: ' + t);
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const init = {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        button: 0,
      };
      el.dispatchEvent(new MouseEvent('mousemove', { ...init, buttons: 0 }));
      el.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons: 1 }));
      el.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }));
      if (typeof el.click === 'function') {
        el.click();
      } else {
        el.dispatchEvent(new MouseEvent('click', { ...init, buttons: 0 }));
      }
      if (options?.double) {
        el.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons: 1, detail: 2 }));
        el.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0, detail: 2 }));
        if (typeof el.click === 'function') {
          el.click();
        } else {
          el.dispatchEvent(new MouseEvent('click', { ...init, buttons: 0, detail: 2 }));
        }
        el.dispatchEvent(new MouseEvent('dblclick', { ...init, buttons: 0, detail: 2 }));
      }
      return true;
    },
    fill: async (t, text, clearFirst = true) => {
      const el = resolve(t);
      if (!el) throw new Error('Element not found: ' + t);
      if (typeof el.focus === 'function') el.focus();
      if ('value' in el) {
        const val = String(text ?? '');
        const isInput = typeof HTMLInputElement !== 'undefined' && el instanceof HTMLInputElement;
        const isTextArea = typeof HTMLTextAreaElement !== 'undefined' && el instanceof HTMLTextAreaElement;
        const proto = isInput
          ? (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null)
          : isTextArea
            ? (typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null)
            : Object.getPrototypeOf(el);
        const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
        if (clearFirst) {
          if (nativeSetter) nativeSetter.call(el, '');
          else el.value = '';
        }
        if (nativeSetter) {
          nativeSetter.call(el, val);
        } else {
          el.value = val;
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (el.isContentEditable) {
        if (clearFirst) el.innerText = '';
        el.innerText = String(text ?? '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return true;
    },
    check: async (t, checked = true) => {
      const el = resolve(t);
      if (!el) throw new Error('Element not found: ' + t);
      if ('checked' in el && el.checked !== checked) {
        const proto = typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null;
        const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, 'checked')?.set : null;
        if (nativeSetter) {
          nativeSetter.call(el, checked);
        } else {
          el.checked = checked;
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return true;
    },
    press: async (key, t) => {
      const el = t ? resolve(t) : document.activeElement || document.body;
      if (!el) throw new Error('Target not found for press');
      const eventInit = { key, bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEvent('keydown', eventInit));
      el.dispatchEvent(new KeyboardEvent('keypress', eventInit));
      el.dispatchEvent(new KeyboardEvent('keyup', eventInit));
      return true;
    },
    scrollIntoView: (t, align = 'center') => {
      const el = resolve(t);
      if (!el) return false;
      el.scrollIntoView({ block: align, inline: align, behavior: 'auto' });
      return true;
    },
    extract: (t, prop = 'text') => {
      const el = resolve(t);
      if (!el) return null;
      if (prop === 'text') return el.innerText || el.textContent || '';
      if (prop === 'value') return el.value ?? '';
      return el.getAttribute?.(prop) ?? el[prop] ?? null;
    },
    waitFor: async (t, msOrOpts = 5000, intervalMs = 100) => {
      let ms = 5000;
      let interval = 100;
      let requireVisible = false;
      if (typeof msOrOpts === 'number') {
        ms = msOrOpts;
        interval = typeof intervalMs === 'number' ? intervalMs : 100;
      } else if (msOrOpts && typeof msOrOpts === 'object') {
        ms = typeof msOrOpts.timeout === 'number' ? msOrOpts.timeout : 5000;
        interval = typeof msOrOpts.interval === 'number' ? msOrOpts.interval : 100;
        requireVisible = Boolean(msOrOpts.visible);
      }
      const start = Date.now();
      while (Date.now() - start < ms) {
        if (typeof t === 'function') {
          try {
            const res = await t();
            if (res) return res;
          } catch {}
        } else {
          const el = resolve(t);
          if (el && el.isConnected) {
            if (!requireVisible || isVisible(el)) return el;
          }
        }
        await new Promise((r) => setTimeout(r, interval));
      }
      throw new Error(
        'Timeout (' +
          ms +
          'ms) waiting for: ' +
          (typeof t === 'function' ? 'predicate function' : t),
      );
    },
    waitForText: async (textOrRegex, selector = '*', msOrOpts = 5000, intervalMs = 100) => {
      let ms = 5000;
      let interval = 100;
      if (typeof msOrOpts === 'number') {
        ms = msOrOpts;
        interval = typeof intervalMs === 'number' ? intervalMs : 100;
      } else if (msOrOpts && typeof msOrOpts === 'object') {
        ms = typeof msOrOpts.timeout === 'number' ? msOrOpts.timeout : 5000;
        interval = typeof msOrOpts.interval === 'number' ? msOrOpts.interval : 100;
      }
      const start = Date.now();
      while (Date.now() - start < ms) {
        const el = mcp.findByText(textOrRegex, selector);
        if (el && el.isConnected) return el;
        await new Promise((r) => setTimeout(r, interval));
      }
      throw new Error('Timeout (' + ms + 'ms) waiting for text: ' + textOrRegex);
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    fetch: (url, opts) => window.fetch(url, opts),
    installHasTextPolyfill,
    restoreHasTextPolyfill,
  };
})();
`;
