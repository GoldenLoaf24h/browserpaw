import {
  querySelectorWithUniquenessCheck,
  queryXPathWithUniquenessCheck,
} from './dom-selection.js';
import { getOrAssignElementRef, resolveRef } from './element-refs.js';

export async function handleHoverForRef(ref) {
  if (!ref) return { success: false, error: 'ref is required' };
  const el = resolveRef(ref);
  if (el) {
    dispatchHoverEvents(el);
    return { success: true, target: summarizeElement(el) };
  }
  return await forwardHoverRefToChildren(ref);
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

export function resolveFrameTargetOrigin(frame, contentWindow) {
  try {
    const origin = contentWindow?.location?.origin;
    if (origin && origin !== 'null' && /^https?:\/\//i.test(origin)) {
      return origin;
    }
  } catch {}
  let sandboxValue = null;
  try {
    sandboxValue = typeof frame?.getAttribute === 'function' ? frame.getAttribute('sandbox') : null;
  } catch {}
  // A sandbox without allow-same-origin gives the frame an opaque origin, so no
  // origin string can address it even when the src URL itself is http(s).
  if (sandboxValue !== null && !/(^|\s)allow-same-origin(?:\s|$)/i.test(String(sandboxValue))) {
    return '*';
  }
  let inheritsEmbedderOrigin = true;
  try {
    const src =
      (typeof frame?.getAttribute === 'function' && frame.getAttribute('src')) || frame?.src;
    if (src) {
      const parsed = new URL(src, location.href);
      if (/^https?:\/\//i.test(parsed.origin)) return parsed.origin;
      // Only about:blank/about:srcdoc inherit the embedder origin. Explicit
      // data:/file: frames are opaque even without a sandbox attribute, so an
      // origin-targeted postMessage would be silently dropped.
      inheritsEmbedderOrigin = parsed.protocol === 'about:';
    }
  } catch {
    inheritsEmbedderOrigin = false;
  }
  // about:blank/srcdoc frames inherit the embedder origin unless a sandbox
  // attribute makes them opaque. Addressing that inherited origin is stricter
  // than broadcasting to every origin.
  if (inheritsEmbedderOrigin) {
    try {
      if (location.origin && location.origin !== 'null') return location.origin;
    } catch {}
  }
  // Opaque origins (data:, file:, sandboxed frames) cannot be addressed by an
  // origin string. The wildcard is unavoidable here, but the parent still
  // targets the exact frame WindowProxy rather than an arbitrary window.
  return '*';
}

function forwardHoverRefToChildren(ref) {
  return new Promise((resolve) => {
    const frames = Array.from(document.querySelectorAll('iframe, frame'));
    const targetEntries = [];
    const targetWindows = new Set();
    const targetOrigins = new Map();
    for (const frame of frames) {
      try {
        const contentWindow = frame && frame.contentWindow;
        if (contentWindow && !targetWindows.has(contentWindow)) {
          targetWindows.add(contentWindow);
          targetOrigins.set(contentWindow, resolveFrameTargetOrigin(frame, contentWindow));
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
      if (
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        data.type !== 'rr-bridge-hover-ref-result' ||
        data.reqId !== reqId
      )
        return;
      // Verify response comes from one of the targeted child frames
      if (!targetWindows.has(ev.source)) return;
      const expectedOrigin = targetOrigins.get(ev.source);
      if (expectedOrigin && expectedOrigin !== '*' && ev.origin && ev.origin !== expectedOrigin)
        return;
      if (!data.result || typeof data.result !== 'object' || Array.isArray(data.result)) return;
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
        const targetOrigin = targetOrigins.get(contentWindow) || '*';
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

export function installFrameBridge() {
  // Cross-frame bridge: child listens for ensure-ref requests from parent (composite selector)
  try {
    window.addEventListener(
      'message',
      (ev) => {
        try {
          const data = ev && ev.data;
          if (
            !data ||
            typeof data !== 'object' ||
            Array.isArray(data) ||
            (data.type !== 'rr-bridge-hover-ref' && data.type !== 'rr-bridge-ensure-ref')
          ) {
            return;
          }
          if (typeof data.reqId !== 'string' || !data.reqId || data.reqId.length > 128) {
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
          // Same-origin parents are verifiable. Cross-origin parents cannot be
          // read here, so the WindowProxy identity check above is the boundary.
          let parentOrigin = '';
          try {
            parentOrigin = window.parent.location.origin;
          } catch {}
          if (parentOrigin && parentOrigin !== 'null' && ev.origin !== parentOrigin) {
            return;
          }
          // Opaque parent origins (file:, data:, sandboxed) cannot be addressed
          // by an origin string; the reply still targets the verified source.
          const targetOrigin = ev.origin && ev.origin !== 'null' ? ev.origin : '*';
          // Handle hover-ref bridge requests from parent frame
          if (data && data.type === 'rr-bridge-hover-ref') {
            if (typeof data.ref !== 'string' || !data.ref || data.ref.length > 512) {
              return;
            }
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
              if (ev.source) {
                ev.source.postMessage(
                  { type: 'rr-bridge-ensure-ref-result', reqId, ...payload },
                  targetOrigin,
                );
              }
            } catch {}
          };
          const selectorText = typeof selector === 'string' ? selector.trim() : '';
          if (!selectorText) {
            respond({ success: false, error: 'selector is required' });
            return;
          }
          if (selectorText.length > 2048) {
            respond({ success: false, error: 'selector is too long' });
            return;
          }
          if (tagName !== undefined && (typeof tagName !== 'string' || tagName.length > 64)) {
            return;
          }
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
                  if (!limitTag || String(node.tagName || '').toUpperCase() === limitTag) {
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
}
