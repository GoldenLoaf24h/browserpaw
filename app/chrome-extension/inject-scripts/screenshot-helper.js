/**
 * Screenshot helper content script
 * Handles page preparation, scrolling, element positioning, and GoFullPage-grade
 * StyleStack fixed/sticky element management, warmup, and dynamic height tracking.
 */

// NOTE: no init-guard here. The isolated world persists across extension
// reloads while the old listener's runtime binding dies with the old context;
// skipping re-registration leaves only a dead listener that never answers
// chrome.tabs.sendMessage, hanging the tool forever. Always register fresh -
// the alive listener resolves the message channel.

(() => {
  // StyleStack: safely record and restore inline styles, classes, and injected stylesheets.
  // The isolated world survives extension re-injection, so reuse an existing stack
  // instead of replacing it with an empty one and losing pre-reinjection page state.
  const existingStyleStack = window.__mcpStyleStack;
  const StyleStack =
    existingStyleStack &&
    typeof existingStyleStack.add === 'function' &&
    typeof existingStyleStack.addFixed === 'function' &&
    typeof existingStyleStack.addStyleSheet === 'function' &&
    typeof existingStyleStack.popAllFixed === 'function' &&
    typeof existingStyleStack.popAll === 'function' &&
    Array.isArray(existingStyleStack._stack)
      ? existingStyleStack
      : {
          _stack: [],
          _fixedStack: [],
          _styleSheets: [],
          _sliceStyleSheets: [],

          // Record beforeCss and apply inline styles with !important
          add(el, styles) {
            if (!el || !el.style) return;
            const beforeCss = el.style.cssText;
            for (const [prop, val] of Object.entries(styles)) {
              const kebab = prop.replace(/([a-zA-Z])(?=[A-Z])/g, '$1-').toLowerCase();
              try {
                el.style.setProperty(kebab, val, 'important');
              } catch {
                el.style[prop] = val;
              }
            }
            this._stack.push({ el, before: beforeCss });
          },

          addFixed(el, styles, options = {}) {
            if (!el || !el.style) return;
            const beforeCss = el.style.cssText;
            const hadOriginalId =
              typeof el.hasAttribute === 'function' ? el.hasAttribute('id') : Boolean(el.id);
            const originalId = hadOriginalId ? el.getAttribute('id') : null;
            const addedId = options.addedId || false;
            for (const [prop, val] of Object.entries(styles)) {
              const kebab = prop.replace(/([a-zA-Z])(?=[A-Z])/g, '$1-').toLowerCase();
              try {
                el.style.setProperty(kebab, val, 'important');
              } catch {
                el.style[prop] = val;
              }
            }
            this._fixedStack.push({ el, before: beforeCss, addedId, hadOriginalId, originalId });
          },

          addStyleSheet(css) {
            const styleEl = document.createElement('style');
            styleEl.type = 'text/css';
            styleEl.appendChild(document.createTextNode(css));
            const parent = document.head || document.documentElement || document.body;
            if (parent) {
              parent.appendChild(styleEl);
              this._styleSheets.push(styleEl);
            }
          },

          addSliceStyleSheet(css) {
            const styleEl = document.createElement('style');
            styleEl.type = 'text/css';
            styleEl.appendChild(document.createTextNode(css));
            const parent = document.head || document.documentElement || document.body;
            if (parent) {
              parent.appendChild(styleEl);
              this._sliceStyleSheets.push(styleEl);
            }
          },

          // Pop all fixed slice modifications (restores elements before applying next slice rules)
          popAllFixed() {
            while (this._fixedStack.length > 0) {
              const item = this._fixedStack.pop();
              if (item && item.el) {
                item.el.style.cssText = item.before;
                if (item.addedId) {
                  if (item.hadOriginalId && item.originalId !== null) {
                    item.el.setAttribute('id', item.originalId);
                  } else {
                    item.el.removeAttribute('id');
                  }
                }
              }
            }
            while (this._sliceStyleSheets.length > 0) {
              const sheet = this._sliceStyleSheets.pop();
              if (sheet && sheet.parentNode) {
                sheet.parentNode.removeChild(sheet);
              }
            }
          },

          // 100% complete rollback of all DOM style mutations and added stylesheets
          popAll() {
            this.popAllFixed();
            while (this._stack.length > 0) {
              const item = this._stack.pop();
              if (item && item.el) {
                item.el.style.cssText = item.before;
              }
            }
            while (this._styleSheets.length > 0) {
              const sheet = this._styleSheets.pop();
              if (sheet && sheet.parentNode) {
                sheet.parentNode.removeChild(sheet);
              }
            }
          },
        };

  // Expose on window for debugging / test inspection
  if (typeof window !== 'undefined') {
    window.__mcpStyleStack = StyleStack;
  }

  let originalOverflowStyle =
    typeof window.__mcpOriginalOverflowStyle === 'string' ? window.__mcpOriginalOverflowStyle : '';

  // Elements injected by BrowserPaw/Chrome-MCP itself must never be treated as
  // page fixed/sticky content (e.g. the agent overlay root would otherwise be
  // misread as a fixed footer and block the captureBeyondViewport fast path).
  function isBrowserPawOverlayElement(el) {
    if (!el) return false;
    const id = el.id;
    return (
      id === 'codex-agent-overlay-root' ||
      (typeof id === 'string' && (id.startsWith('chrome-mcp-') || id.startsWith('__mcp_'))) ||
      el.dataset?.browserpawAgentOverlayRoot === 'true'
    );
  }

  // querySelectorAll('*') does not cross shadow boundaries; walk open shadow roots
  // (nested included) so shadow-DOM fixed/sticky elements are captured too.
  function collectElementsIncludingShadowRoots(root, out = []) {
    for (const el of root.querySelectorAll('*')) {
      // Skip BrowserPaw's own overlay subtree entirely: do not record it and do
      // not descend into its shadow root.
      if (isBrowserPawOverlayElement(el)) continue;
      out.push(el);
      if (el.shadowRoot) collectElementsIncludingShadowRoots(el.shadowRoot, out);
    }
    return out;
  }

  /**
   * Categorize fixed, sticky, header, and floating footer elements
   */
  function categorizeFixedAndStickyElements() {
    const headers = [];
    const footers = [];
    const stickies = [];
    const otherFixed = [];

    const viewportHeight = window.innerHeight;
    const viewportWidth = window.innerWidth;

    collectElementsIncludingShadowRoots(document).forEach((el) => {
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'LINK') return;
      if (isBrowserPawOverlayElement(el)) return;

      if (el.offsetWidth <= 1 && el.offsetHeight <= 1) return;

      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')
        return;

      if (style.position === 'sticky') {
        stickies.push(el);
      } else if (style.position === 'fixed') {
        const rect = el.getBoundingClientRect();
        // Skip elements completely outside viewport
        if (
          rect.bottom <= 0 ||
          rect.right <= 0 ||
          rect.top >= viewportHeight ||
          rect.left >= viewportWidth
        ) {
          return;
        }
        // Fixed header: docked at top
        if (rect.top <= 45 && rect.height < viewportHeight * 0.5) {
          headers.push(el);
        }
        // Fixed bottom banner / floating footer: docked at bottom
        else if (rect.bottom >= viewportHeight - 45 && rect.height < viewportHeight * 0.5) {
          footers.push(el);
        } else {
          otherFixed.push(el);
        }
      }
    });

    return { headers, footers, stickies, otherFixed };
  }

  /**
   * Configure DOM visibility for the current capture slice.
   * - Screen 1 (stepIndex 0): Headers visible, bottom banners hidden (unless also last step).
   * - Screen 2+ (stepIndex > 0): Headers hidden (visibility: hidden) to prevent duplicate banners.
   * - Stickies: converted to relative to prevent repetitive sticking across slices.
   * - Last slice (isLastStep true): Bottom banners visible once at the bottom of the page.
   */
  function prepareSlice(stepIndex, isLastStep) {
    StyleStack.popAllFixed();

    const { headers, footers, stickies, otherFixed } = categorizeFixedAndStickyElements();

    if (stepIndex > 0) {
      // Screen 2+: Hide fixed headers to prevent duplication across slices
      headers.forEach((el) => {
        StyleStack.addFixed(el, { visibility: 'hidden', overflow: 'hidden' });
      });

      // Stickies: convert to relative coordinates and inject stylesheet rule with !important
      stickies.forEach((el, idx) => {
        let addedId = false;
        if (!el.id) {
          el.id = `__mcp_sticky_${Date.now()}_${idx}`;
          addedId = true;
        }
        StyleStack.addFixed(
          el,
          {
            position: 'relative',
            top: 'auto',
            left: 'auto',
            right: 'auto',
            bottom: 'auto',
          },
          { addedId },
        );
      });
      if (stickies.length > 0 && typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        const stickySelectors = stickies.map((el) => `#${CSS.escape(el.id)}`).join(', ');
        StyleStack.addSliceStyleSheet(
          `${stickySelectors} { position: relative !important; left: auto !important; right: auto !important; top: auto !important; bottom: auto !important; }`,
        );
      }

      // Other fixed elements (floating buttons, widgets): hide on subsequent slices
      otherFixed.forEach((el) => {
        StyleStack.addFixed(el, { visibility: 'hidden' });
      });
    }

    if (!isLastStep) {
      // Prior to the last slice: hide floating bottom banners so they only appear at the bottom
      footers.forEach((el) => {
        StyleStack.addFixed(el, { visibility: 'hidden', overflow: 'hidden' });
      });
    }
  }

  /**
   * Measure full page dimensions accurately
   */
  function getDocumentDimensions() {
    const body = document.body;
    const html = document.documentElement;
    const totalWidth = Math.max(
      body ? body.scrollWidth : 0,
      body ? body.offsetWidth : 0,
      html ? html.clientWidth : 0,
      html ? html.scrollWidth : 0,
      html ? html.offsetWidth : 0,
    );
    const totalHeight = Math.max(
      body ? body.scrollHeight : 0,
      body ? body.offsetHeight : 0,
      html ? html.clientHeight : 0,
      html ? html.scrollHeight : 0,
      html ? html.offsetHeight : 0,
    );
    return {
      totalWidth: totalWidth || window.innerWidth,
      totalHeight: totalHeight || window.innerHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
      currentScrollX: window.scrollX,
      currentScrollY: window.scrollY,
    };
  }

  const formatError = (error) => (error instanceof Error ? error.message : String(error));

  const safeRespond = (sendResponse, payload) => {
    try {
      sendResponse(payload);
    } catch {}
  };

  const onRafPair = (maxMs, cb) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      cb();
    };
    const timer = setTimeout(finish, maxMs);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          clearTimeout(timer);
          finish();
        });
      });
    }
  };

  const onVisualSettle = (maxMs, waitForImages, cb) => {
    onRafPair(maxMs, () => {
      if (!waitForImages || typeof document === 'undefined' || !document.images) {
        cb();
        return;
      }
      const vh = window.innerHeight || 800;
      const pending = [];
      for (const img of document.images) {
        if (img.complete) continue;
        try {
          const rect = img.getBoundingClientRect();
          if (rect.bottom >= -100 && rect.top <= vh + 100 && rect.width > 0 && rect.height > 0) {
            pending.push(img);
          }
        } catch {}
      }
      if (pending.length === 0) {
        cb();
        return;
      }
      let remaining = pending.length;
      let done = false;
      const finishImages = () => {
        if (done) return;
        done = true;
        clearTimeout(imgTimer);
        cb();
      };
      const imgTimer = setTimeout(finishImages, Math.min(maxMs, 140));
      const onImgDone = () => {
        if (--remaining <= 0) finishImages();
      };
      for (const img of pending) {
        img.addEventListener('load', onImgDone, { once: true });
        img.addEventListener('error', onImgDone, { once: true });
      }
    });
  };

  const LISTENER_KEY = '__MCP_SCREENSHOT_HELPER_LISTENER__';
  const priorListener = globalThis[LISTENER_KEY];
  if (typeof priorListener === 'function') {
    try {
      chrome.runtime.onMessage.removeListener(priorListener);
    } catch {}
  }

  // Listen for messages from the extension
  const onScreenshotMessage = (request, sender, sendResponse) => {
    // Content scripts only accept messages from this extension. Fail closed if
    // the sender identity is missing or a tab (web page) is the sender.
    if (!sender || sender.id !== chrome.runtime.id || sender.tab) return false;
    if (!request || typeof request !== 'object') return false;

    try {
      // Respond to ping message
      if (
        request.action === 'chrome_screenshot_ping' ||
        request.action === 'mcp_ping_screenshot_helper'
      ) {
        sendResponse({ status: 'pong' });
        return false; // Synchronous response
      }

      // Prepare page for capture
      else if (request.action === 'preparePageForCapture') {
        if (!originalOverflowStyle) {
          originalOverflowStyle = document.documentElement.style.overflow;
        }
        window.__mcpOriginalOverflowStyle = originalOverflowStyle;
        // GoFullPage industrial scrollbar hiding via non-destructive CSS stylesheet
        // Avoids setting overflow: hidden on html/body which could freeze programmatic window.scrollTo
        StyleStack.addStyleSheet(
          'html::-webkit-scrollbar, body::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }\n' +
            'html, body { scrollbar-width: none !important; -ms-overflow-style: none !important; }\n' +
            '#codex-agent-overlay-root, [data-browserpaw-agent-overlay-root="true"] { display: none !important; }',
        );
        if (request.options?.fullPage) {
          prepareSlice(0, false);
        }
        // Give styles a moment to apply
        onVisualSettle(40, false, () => {
          try {
            sendResponse({ success: true });
          } catch (error) {
            safeRespond(sendResponse, { success: false, error: formatError(error) });
          }
        });
        return true; // Async response
      }

      // Prepare specific slice for full-page capture
      else if (request.action === 'prepareSlice') {
        prepareSlice(request.stepIndex || 0, Boolean(request.isLastStep));
        onVisualSettle(25, false, () => {
          try {
            sendResponse({ success: true });
          } catch (error) {
            safeRespond(sendResponse, { success: false, error: formatError(error) });
          }
        });
        return true; // Async response
      }

      // Pop slice-specific fixed styles between slices
      else if (request.action === 'popSliceFixed') {
        StyleStack.popAllFixed();
        sendResponse({ success: true });
        return false;
      }

      // Page warmup: rapid scroll down and back up to trigger IntersectionObserver, lazy loading, and skeletons
      else if (request.action === 'warmupPage') {
        // preparePageForCapture({ fullPage: true }) eagerly applies prepareSlice(0, false),
        // which hides bottom-fixed footers with visibility:hidden. Pop slice styles first
        // so warmup measures and categorizes fixed elements in their natural visible state.
        StyleStack.popAllFixed();
        const dims = getDocumentDimensions();
        const maxScrollY = Math.max(0, dims.totalHeight - window.innerHeight);

        if (maxScrollY > 0) {
          window.scrollTo({ left: 0, top: maxScrollY, behavior: 'instant' });
        }

        onVisualSettle(50, false, () => {
          try {
            const canScroll = maxScrollY <= 0 || window.scrollY > 0;
            // GoFullPage standard: scroll cleanly back to (0, 0) ready for slice 0
            window.scrollTo({ left: 0, top: 0, behavior: 'instant' });
            onVisualSettle(50, true, () => {
              try {
                const settledDims = getDocumentDimensions();
                const { footers, otherFixed } = categorizeFixedAndStickyElements();
                sendResponse({
                  success: true,
                  totalWidth: settledDims.totalWidth,
                  totalHeight: settledDims.totalHeight,
                  hasBottomOrFloatingFixed: footers.length > 0 || otherFixed.length > 0,
                  hasFixedFooters: footers.length > 0,
                  canScroll,
                });
              } catch (error) {
                safeRespond(sendResponse, { success: false, error: formatError(error) });
              }
            });
          } catch (error) {
            safeRespond(sendResponse, { success: false, error: formatError(error) });
          }
        });
        return true; // Async response
      }

      // Get page details
      else if (request.action === 'getPageDetails') {
        sendResponse(getDocumentDimensions());
        return false;
      }

      // Get element details
      else if (request.action === 'getElementDetails') {
        const element = document.querySelector(request.selector);
        if (element) {
          element.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
          onVisualSettle(100, false, () => {
            try {
              const rect = element.getBoundingClientRect();
              sendResponse({
                rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
                devicePixelRatio: window.devicePixelRatio || 1,
              });
            } catch (error) {
              safeRespond(sendResponse, { success: false, error: formatError(error) });
            }
          });
          return true;
        } else {
          sendResponse({ error: `Element with selector "${request.selector}" not found.` });
          return false;
        }
      }

      // Scroll page with dynamic height change detection
      else if (request.action === 'scrollPage') {
        window.scrollTo({ left: request.x, top: request.y, behavior: 'instant' });
        const settleCap = Math.min(Number(request.scrollDelay) || 180, 220);
        onVisualSettle(settleCap, true, () => {
          try {
            const dims = getDocumentDimensions();
            sendResponse({
              success: true,
              newScrollX: window.scrollX,
              newScrollY: window.scrollY,
              totalHeight: dims.totalHeight,
              totalWidth: dims.totalWidth,
            });
          } catch (error) {
            safeRespond(sendResponse, { success: false, error: formatError(error) });
          }
        });
        return true;
      }

      // Reset page after capture: 100% restore original styles and DOM via StyleStack.popAll()
      else if (request.action === 'resetPageAfterCapture') {
        const restoreErrors = [];
        try {
          document.documentElement.style.overflow = originalOverflowStyle;
        } catch (error) {
          restoreErrors.push(formatError(error));
        }
        try {
          StyleStack.popAll();
        } catch (error) {
          restoreErrors.push(formatError(error));
        }
        try {
          if (typeof request.scrollX !== 'undefined' && typeof request.scrollY !== 'undefined') {
            window.scrollTo({ left: request.scrollX, top: request.scrollY, behavior: 'instant' });
          }
        } catch (error) {
          restoreErrors.push(formatError(error));
        }
        if (restoreErrors.length > 0) {
          safeRespond(sendResponse, {
            success: false,
            error: restoreErrors.join('; '),
          });
          return false;
        }
        sendResponse({ success: true });
        return false;
      }

      return false;
    } catch (error) {
      safeRespond(sendResponse, { success: false, error: formatError(error) });
      return false;
    }
  };

  globalThis[LISTENER_KEY] = onScreenshotMessage;
  chrome.runtime.onMessage.addListener(onScreenshotMessage);
})();
