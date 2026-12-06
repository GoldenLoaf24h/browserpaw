/**
 * Cumulative viewport offset of a frame inside the top-level viewport.
 *
 * Each frame owner contributes its border box origin, divided by the owner's
 * CSS zoom. Cross-origin boundaries stop the walk and return the offset that
 * was already accumulated from reachable ancestors.
 */
export function getFrameViewportOffset(win: Window = window): { x: number; y: number } {
  let x = 0;
  let y = 0;
  try {
    let current: Window = win;
    while (current !== current.top) {
      const frameElement = current.frameElement;
      if (!frameElement) break;
      const rect = frameElement.getBoundingClientRect();
      const parentWin = current.parent || frameElement.ownerDocument?.defaultView || win;
      const style =
        typeof parentWin.getComputedStyle === 'function'
          ? parentWin.getComputedStyle(frameElement)
          : undefined;
      const borderLeft = parseFloat(style?.borderLeftWidth || '0') || 0;
      const borderTop = parseFloat(style?.borderTopWidth || '0') || 0;
      const zoom = parseFloat((style as any)?.zoom || '1') || 1;

      x += (rect.left + borderLeft) / zoom;
      y += (rect.top + borderTop) / zoom;
      current = current.parent;
    }
  } catch {
    // Cross-origin boundary: keep the offset accumulated from reachable ancestors.
  }
  return { x, y };
}
