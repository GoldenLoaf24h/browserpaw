import { ensureRefForSelector } from './accessibility/ensure-ref.js';
import { ensureElementRefRegistry } from './accessibility/element-refs.js';
import { handleHoverForRef, installFrameBridge } from './accessibility/frame-bridge.js';
import { collectVariables, createOverlayHandlers } from './accessibility/overlay-controls.js';
import {
  describeRef,
  focusByRef,
  readSelectorAttribute,
  verifyFingerprint,
} from './accessibility/ref-requests.js';
import { __generateAccessibilityTree } from './accessibility/tree.js';

export function installAccessibilityTreeHelper() {
  if (window.__ACCESSIBILITY_TREE_HELPER_INITIALIZED__) return;
  window.__ACCESSIBILITY_TREE_HELPER_INITIALIZED__ = true;
  ensureElementRefRegistry();
  window.__generateAccessibilityTree = __generateAccessibilityTree;
  const overlayHandlers = createOverlayHandlers();
  const handlers = new Map([
    ['rr_overlay', overlayHandlers.overlay],
    ['rr_picker_start', overlayHandlers.startPicker],
    ['rr_picker_stop', overlayHandlers.stopPicker],
    ['ensureRefForSelector', ensureRefForSelector],
    ['getAttributeForSelector', readSelectorAttribute],
    ['collectVariables', collectVariables],
    ['resolveRef', describeRef],
    ['verifyFingerprint', verifyFingerprint],
    ['focusByRef', focusByRef],
  ]);

  // Chrome message bridge for ping and tree generation
  chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    if (!_sender || _sender.id !== chrome.runtime.id) return false;
    if (!request || typeof request !== 'object') return false;
    try {
      if (
        request &&
        (request.action === 'chrome_read_page_ping' ||
          request.action === 'mcp_ping_accessibility_tree_helper')
      ) {
        sendResponse({ status: 'pong' });
        return false;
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
      if (request && request.action === 'dispatchHoverForRef') {
        handleHoverForRef(String(request.ref || '').trim())
          .then((result) => sendResponse(result))
          .catch((error) =>
            sendResponse({ success: false, error: error?.message || String(error) }),
          );
        return true;
      }
      return handlers.get(request.action)?.(request, sendResponse) ?? false;
    } catch (e) {
      sendResponse({ success: false, error: e && e.message ? e.message : String(e) });
      return false;
    }
  });

  console.log('Accessibility tree helper script loaded');
  installFrameBridge();
}
