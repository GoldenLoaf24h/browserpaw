import { composedParent } from './composed-dom';

export function isClippedOutOfView(el: Element, rect: DOMRect, win: Window): boolean {
  const visible = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
  let positionMode: 'normal' | 'absolute' | 'fixed' = 'normal';
  if (typeof win.getComputedStyle === 'function') {
    try {
      const ownPos = win.getComputedStyle(el).position;
      if (ownPos === 'fixed') positionMode = 'fixed';
      else if (ownPos === 'absolute') positionMode = 'absolute';
    } catch {}
  }
  const createsFixedBlock = (style: CSSStyleDeclaration): boolean =>
    (Boolean(style.transform) && style.transform !== 'none') ||
    (Boolean(style.perspective) && style.perspective !== 'none') ||
    (Boolean(style.filter) && style.filter !== 'none') ||
    (Boolean((style as any).backdropFilter) && (style as any).backdropFilter !== 'none') ||
    /\b(paint|layout|strict|content)\b/.test((style as any).contain || '');

  let ancestor = composedParent(el);
  const seenAnc = new Set<Element>();
  while (
    ancestor &&
    !seenAnc.has(ancestor) &&
    ancestor !== el.ownerDocument.body &&
    ancestor !== el.ownerDocument.documentElement
  ) {
    seenAnc.add(ancestor);
    if (typeof win.getComputedStyle === 'function') {
      const style = win.getComputedStyle(ancestor);
      const ancPos = style.position || 'static';
      const isFixedContainer = createsFixedBlock(style);
      let ancestorClips = true;
      if (positionMode === 'fixed') {
        if (!isFixedContainer) {
          ancestorClips = false;
        } else {
          positionMode =
            ancPos === 'fixed' ? 'fixed' : ancPos === 'absolute' ? 'absolute' : 'normal';
        }
      } else if (positionMode === 'absolute') {
        if (ancPos === 'static' && !isFixedContainer) {
          ancestorClips = false;
        } else {
          positionMode =
            ancPos === 'fixed' ? 'fixed' : ancPos === 'absolute' ? 'absolute' : 'normal';
        }
      } else {
        if (ancPos === 'fixed') positionMode = 'fixed';
        else if (ancPos === 'absolute') positionMode = 'absolute';
      }

      if (ancestorClips) {
        const overflowX = style.overflowX || style.overflow;
        const overflowY = style.overflowY || style.overflow;
        const clipsX = /^(hidden|clip|auto|scroll|overlay)$/.test(overflowX);
        const clipsY = /^(hidden|clip|auto|scroll|overlay)$/.test(overflowY);
        if (clipsX || clipsY) {
          const area = ancestor.getBoundingClientRect();
          const left = area.left + (ancestor.clientLeft || 0);
          const top = area.top + (ancestor.clientTop || 0);
          const right = left + (ancestor.clientWidth || area.width);
          const bottom = top + (ancestor.clientHeight || area.height);
          if (clipsX) {
            visible.left = Math.max(visible.left, left);
            visible.right = Math.min(visible.right, right);
          }
          if (clipsY) {
            visible.top = Math.max(visible.top, top);
            visible.bottom = Math.min(visible.bottom, bottom);
          }
          if (visible.right <= visible.left || visible.bottom <= visible.top) {
            return true;
          }
        }
      }
    }
    ancestor = composedParent(ancestor);
  }
  return false;
}
