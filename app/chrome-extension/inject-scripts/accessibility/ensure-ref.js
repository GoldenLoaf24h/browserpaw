import {
  querySelectorDeepFirst,
  querySelectorWithUniquenessCheck,
  queryXPathWithUniquenessCheck,
} from './dom-selection.js';
import { getOrAssignElementRef } from './element-refs.js';
import { resolveFrameTargetOrigin } from './frame-bridge.js';

export function ensureRefForSelector(request, sendResponse) {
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
              if (!data || data.type !== 'rr-bridge-ensure-ref-result' || data.reqId !== reqId)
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
                  if (sc > best.score) best = { el: /** @type {Element} */ (node), score: sc };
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
