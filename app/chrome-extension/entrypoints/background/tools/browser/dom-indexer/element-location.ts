import { composedClosest, composedParent } from './composed-dom';
import { createDomQueryCache } from './dom-cache';
import { detectEditorSemantics } from './element-semantics';
import { extractCleanElementText } from './element-text';
import {
  derefElement,
  getIsolatedIndexMap,
  indexElement,
  safeClickPointWeakMap,
} from './index-state';
import { planScrollToReveal } from './occlusion-scroll';
import { probeElementPointerReachability, probeTargetPoint } from './pointer-reachability';
import { computeElementScopeHash } from './scope-identity';
import { isClippedOutOfView } from './viewport-clipping';

export function actionPointForElement(
  target: Element,
  view: Window = window,
): { x: number; y: number } | null {
  const rects = Array.from(target.getClientRects?.() || []).filter(
    (rect) => rect.width > 0 && rect.height > 0,
  );
  if (rects.length === 0) {
    const rect = target.getBoundingClientRect?.();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    rects.push(rect);
  }

  const vw = typeof view?.innerWidth === 'number' && view.innerWidth > 0 ? view.innerWidth : 1280;
  const vh = typeof view?.innerHeight === 'number' && view.innerHeight > 0 ? view.innerHeight : 800;

  let best = null;
  for (const rect of rects) {
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(vw, rect.right);
    const bottom = Math.min(vh, rect.bottom);
    const visibleArea = Math.max(0, right - left) * Math.max(0, bottom - top);

    const centerX = (rect.left + rect.right) / 2;
    const centerY = (rect.top + rect.bottom) / 2;
    const distanceX = centerX - Math.max(0, Math.min(vw, centerX));
    const distanceY = centerY - Math.max(0, Math.min(vh, centerY));
    const viewportDistance = distanceX * distanceX + distanceY * distanceY;

    if (
      !best ||
      visibleArea > best.visibleArea ||
      (visibleArea === best.visibleArea && viewportDistance < best.viewportDistance)
    ) {
      best = { rect, left, top, right, bottom, visibleArea, viewportDistance };
    }
  }

  if (best && best.visibleArea > 0) {
    // An already reachable point wins immediately, even at y=10 near the edge.
    // This keeps edge controls and virtualized rows from being remounted by an
    // unnecessary scroll.
    const probe = probeElementPointerReachability(target, best.rect, view);
    if (probe.status === 'reachable' && probe.point) {
      return { x: probe.point.x, y: probe.point.y };
    }
    return {
      x: (best.left + best.right) / 2,
      y: (best.top + best.bottom) / 2,
    };
  }

  if (best) {
    return {
      x: (best.rect.left + best.rect.right) / 2,
      y: (best.rect.top + best.rect.bottom) / 2,
    };
  }
  return null;
}

export function scrollRequestForPoint(
  target: Element,
  x: number,
  y: number,
): { x: number; y: number; deltaX: number; deltaY: number } | null {
  const view = target.ownerDocument?.defaultView || window;
  const vw = typeof view?.innerWidth === 'number' && view.innerWidth > 0 ? view.innerWidth : 1280;
  const vh = typeof view?.innerHeight === 'number' && view.innerHeight > 0 ? view.innerHeight : 800;

  let ancestor = composedParent(target);
  while (ancestor) {
    if (
      ancestor !== target.ownerDocument?.body &&
      ancestor !== target.ownerDocument?.documentElement
    ) {
      const style =
        typeof view.getComputedStyle === 'function' ? view.getComputedStyle(ancestor) : null;
      if (style) {
        const canScrollX =
          /^(auto|scroll|overlay)$/.test(style.overflowX) &&
          ancestor.scrollWidth > ancestor.clientWidth + 1;
        const canScrollY =
          /^(auto|scroll|overlay)$/.test(style.overflowY) &&
          ancestor.scrollHeight > ancestor.clientHeight + 1;

        if (canScrollX || canScrollY) {
          const rect = ancestor.getBoundingClientRect();
          const area = {
            left: Math.max(0, rect.left),
            top: Math.max(0, rect.top),
            right: Math.min(vw, rect.right),
            bottom: Math.min(vh, rect.bottom),
          };

          if (area.right > area.left && area.bottom > area.top) {
            let deltaX =
              canScrollX && (x < area.left || x >= area.right)
                ? x - (area.left + area.right) / 2
                : 0;
            let deltaY =
              canScrollY && (y < area.top || y >= area.bottom)
                ? y - (area.top + area.bottom) / 2
                : 0;

            if (
              (deltaX < 0 && ancestor.scrollLeft <= 0) ||
              (deltaX > 0 && ancestor.scrollLeft >= ancestor.scrollWidth - ancestor.clientWidth - 1)
            )
              deltaX = 0;
            if (
              (deltaY < 0 && ancestor.scrollTop <= 0) ||
              (deltaY > 0 &&
                ancestor.scrollTop >= ancestor.scrollHeight - ancestor.clientHeight - 1)
            )
              deltaY = 0;

            if (deltaX || deltaY) {
              return {
                x: (area.left + area.right) / 2,
                y: (area.top + area.bottom) / 2,
                deltaX,
                deltaY,
              };
            }
          }
        }
      }
    }
    ancestor = composedParent(ancestor);
  }

  if (x >= 0 && y >= 0 && x < vw && y < vh) return null;

  return {
    x: Math.max(0, Math.min(vw - 1, x)),
    y: Math.max(0, Math.min(vh - 1, y)),
    deltaX: x - vw / 2,
    deltaY: y - vh / 2,
  };
}

export function extractElementLocationDetails(
  el: Element,
  allowScroll = true,
): {
  success: boolean;
  index?: number;
  x: number;
  y: number;
  width: number;
  height: number;
  tagName: string;
  inputType?: string;
  text?: string;
  value?: string;
  role?: string;
  isClickable?: boolean;
  frameOffsetX: number;
  frameOffsetY: number;
  attributes?: Record<string, string>;
  isComposer?: boolean;
  isEditor?: boolean;
  isSearch?: boolean;
  disabled?: boolean;
  ariaDisabled?: boolean;
  validity?: { valid: boolean };
  invalidReason?: string;
  checked?: boolean;
  selected?: boolean;
  scopeHash?: string;
} {
  const win = el.ownerDocument?.defaultView || window;
  const initialRect = el.getBoundingClientRect();
  const vh = win.innerHeight || 0;
  const vw = win.innerWidth || 0;

  const inViewport =
    vh > 0 &&
    vw > 0 &&
    initialRect.top >= 0 &&
    initialRect.bottom <= vh &&
    initialRect.left >= 0 &&
    initialRect.right <= vw &&
    initialRect.width > 0 &&
    initialRect.height > 0;

  const clippedOut =
    initialRect.width > 0 && initialRect.height > 0 && isClippedOutOfView(el, initialRect, win);

  const initialProbe = probeElementPointerReachability(el, initialRect, win);
  const initiallyReachable = initialProbe.status === 'reachable';

  if (
    allowScroll &&
    !initiallyReachable &&
    (clippedOut || !inViewport || initialProbe.status === 'blocked')
  ) {
    // Bring a clipped or off-screen control into the viewport first. If it is
    // already inside the viewport, leave layout untouched until the exact reveal
    // plan is known.
    if (clippedOut || !inViewport) {
      try {
        const point = actionPointForElement(el, win);
        const scrollReq = point ? scrollRequestForPoint(el, point.x, point.y) : null;
        let scrolled = false;
        if (scrollReq && (scrollReq.deltaX || scrollReq.deltaY)) {
          let ancestor = composedParent(el);
          while (ancestor && !scrolled) {
            if (
              ancestor !== el.ownerDocument.body &&
              ancestor !== el.ownerDocument.documentElement
            ) {
              const style = win.getComputedStyle(ancestor);
              const canScrollX =
                /^(auto|scroll|overlay)$/.test(style.overflowX) &&
                ancestor.scrollWidth > ancestor.clientWidth + 1;
              const canScrollY =
                /^(auto|scroll|overlay)$/.test(style.overflowY) &&
                ancestor.scrollHeight > ancestor.clientHeight + 1;
              if (
                ((scrollReq.deltaX !== 0 && canScrollX) ||
                  (scrollReq.deltaY !== 0 && canScrollY)) &&
                typeof ancestor.scrollBy === 'function'
              ) {
                ancestor.scrollBy({
                  left: scrollReq.deltaX,
                  top: scrollReq.deltaY,
                  behavior: 'instant' as any,
                });
                scrolled = true;
              }
            }
            ancestor = composedParent(ancestor);
          }
        }
        if (!scrolled && typeof (el as any).scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as any });
        }
      } catch {}
    }

    // Re-measure and plan against live geometry. The plan is executed once, then
    // the live hit test is re-run so reflow, snap points and sticky transitions
    // are confirmed before coordinates are published.
    try {
      const postRect = el.getBoundingClientRect();
      if (postRect.width > 0 && postRect.height > 0) {
        const postProbe = probeElementPointerReachability(el, postRect, win);
        if (postProbe.status !== 'reachable' && postProbe.blockers.size > 0) {
          const plan = planScrollToReveal(el, postRect, postProbe.blockers, createDomQueryCache());
          if (plan && plan.deltaY !== 0) {
            const root = el.ownerDocument.scrollingElement || el.ownerDocument.documentElement;
            if (plan.container === root) {
              try {
                if (typeof win.scrollBy === 'function') {
                  win.scrollBy({ top: plan.deltaY, behavior: 'instant' as any });
                } else {
                  plan.container.scrollTop += plan.deltaY;
                }
              } catch {
                plan.container.scrollTop += plan.deltaY;
              }
            } else {
              try {
                if (typeof plan.container.scrollBy === 'function') {
                  plan.container.scrollBy({ top: plan.deltaY, behavior: 'instant' as any });
                } else {
                  plan.container.scrollTop += plan.deltaY;
                }
              } catch {
                plan.container.scrollTop += plan.deltaY;
              }
            }
            const confirmedRect = el.getBoundingClientRect();
            const confirmed = probeElementPointerReachability(el, confirmedRect, win);
            if (confirmed.status === 'reachable' && confirmed.point) {
              safeClickPointWeakMap.set(el, confirmed.point);
            } else {
              safeClickPointWeakMap.delete(el);
            }
          } else {
            safeClickPointWeakMap.delete(el);
          }
        } else if (postProbe.status === 'reachable' && postProbe.point) {
          safeClickPointWeakMap.set(el, postProbe.point);
        }
      }
    } catch {}
  }

  const rect = el.getBoundingClientRect();
  const text = extractCleanElementText(el).slice(0, 100);

  // Calculate cumulative viewport offset if inside an iframe (with border and zoom compensation)
  let frameOffsetX = 0;
  let frameOffsetY = 0;
  try {
    let curWin: Window = window;
    while (curWin !== curWin.top) {
      if (curWin.frameElement) {
        const fEl = curWin.frameElement;
        const fRect = fEl.getBoundingClientRect();
        const parentWin = curWin.parent || fEl.ownerDocument?.defaultView || window;
        const fStyle =
          typeof parentWin.getComputedStyle === 'function'
            ? parentWin.getComputedStyle(fEl)
            : undefined;
        const borderLeft = parseFloat(fStyle?.borderLeftWidth || '0') || 0;
        const borderTop = parseFloat(fStyle?.borderTopWidth || '0') || 0;
        const zoom = parseFloat((fStyle as any)?.zoom || '1') || 1;

        frameOffsetX += (fRect.left + borderLeft) / zoom;
        frameOffsetY += (fRect.top + borderTop) / zoom;
        curWin = curWin.parent;
      } else {
        break;
      }
    }
  } catch {
    // Cross-origin boundary fallback
  }

  const safePoint = safeClickPointWeakMap.get(el);
  let clickX, clickY;
  const candidateSafeX = safePoint ? rect.left + safePoint.offsetX : NaN;
  const candidateSafeY = safePoint ? rect.top + safePoint.offsetY : NaN;
  const safePointValid =
    Boolean(safePoint) &&
    Number.isFinite(candidateSafeX) &&
    Number.isFinite(candidateSafeY) &&
    safePoint!.offsetX >= 0 &&
    safePoint!.offsetX <= Math.max(rect.width, 1) &&
    safePoint!.offsetY >= 0 &&
    safePoint!.offsetY <= Math.max(rect.height, 1) &&
    (vw <= 0 || (candidateSafeX >= 0 && candidateSafeX < vw)) &&
    (vh <= 0 || (candidateSafeY >= 0 && candidateSafeY < vh));
  const safePointProbe = safePointValid
    ? probeTargetPoint(el, candidateSafeX, candidateSafeY, win)
    : null;
  if (safePointProbe && safePointProbe.status !== 'blocked') {
    clickX = candidateSafeX;
    clickY = candidateSafeY;
  } else {
    // The stored point was only rejected when hit-testing proved it blocked.
    // Before collapsing to the geometric center, search for another reachable
    // point inside the element (matching the observation-time safe-point probe).
    const liveProbe = probeElementPointerReachability(el, rect, win, { maxProbes: 12 });
    if (liveProbe.status === 'reachable' && liveProbe.point) {
      clickX = liveProbe.point.x;
      clickY = liveProbe.point.y;
      safeClickPointWeakMap.set(el, liveProbe.point);
    } else {
      safeClickPointWeakMap.delete(el);
      const bestPoint = actionPointForElement(el, win);
      if (bestPoint) {
        clickX = bestPoint.x;
        clickY = bestPoint.y;
      } else {
        clickX = rect.left + rect.width / 2;
        clickY = rect.top + rect.height / 2;
      }
    }
  }

  const semantics = detectEditorSemantics(el);

  const disabled = Boolean(
    (el as any).disabled === true ||
    (typeof (el as any).hasAttribute === 'function' && el.hasAttribute('disabled')),
  );
  const ariaDisabled =
    typeof (el as any).getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true';
  const isAriaInvalid =
    typeof (el as any).getAttribute === 'function' && el.getAttribute('aria-invalid') === 'true';
  const valObj =
    typeof (el as any).validity === 'object' && (el as any).validity !== null
      ? (el as any).validity
      : undefined;
  const validity = valObj
    ? { valid: isAriaInvalid ? false : Boolean(valObj.valid) }
    : isAriaInvalid
      ? { valid: false }
      : undefined;
  const invalidReason =
    typeof (el as any).validationMessage === 'string' && (el as any).validationMessage
      ? (el as any).validationMessage
      : isAriaInvalid
        ? 'aria-invalid'
        : undefined;
  const checked =
    typeof (el as any).checked === 'boolean'
      ? (el as any).checked
      : typeof (el as any).getAttribute === 'function' && el.getAttribute('aria-checked') === 'true'
        ? true
        : typeof (el as any).getAttribute === 'function' &&
            el.getAttribute('aria-checked') === 'false'
          ? false
          : undefined;
  const selected =
    typeof (el as any).selected === 'boolean'
      ? (el as any).selected
      : typeof (el as any).getAttribute === 'function' &&
          el.getAttribute('aria-selected') === 'true'
        ? true
        : typeof (el as any).getAttribute === 'function' &&
            el.getAttribute('aria-selected') === 'false'
          ? false
          : undefined;

  let matchedIndex: number | undefined;
  try {
    const isolatedMap = getIsolatedIndexMap();
    // Pass 1: exact element match
    for (const [idx, entry] of isolatedMap.entries()) {
      const target = derefElement(entry);
      if (target === el) {
        matchedIndex = idx;
        break;
      }
    }
    // Pass 2: interactive wrapper match (e.g. inner icon/span of button/link)
    if (matchedIndex === undefined) {
      const interactiveEl = composedClosest(
        el,
        'button, a, input, select, textarea, [role="button"]',
      );
      if (interactiveEl && interactiveEl !== el) {
        for (const [idx, entry] of isolatedMap.entries()) {
          const target = derefElement(entry);
          if (target === interactiveEl) {
            matchedIndex = idx;
            break;
          }
        }
      }
    }
    // Pass 3: allocate new index if still unindexed
    if (matchedIndex === undefined) {
      matchedIndex = indexElement(el);
    }
  } catch {}

  const elTag = el.tagName.toLowerCase();
  const elRole =
    typeof el.getAttribute === 'function'
      ? el.getAttribute('role')?.toLowerCase() || undefined
      : undefined;
  const isClickable = Boolean(
    elTag === 'button' ||
    elTag === 'a' ||
    elRole === 'button' ||
    (el as HTMLInputElement).type === 'submit' ||
    (el as HTMLInputElement).type === 'button' ||
    typeof (el as any).onclick === 'function' ||
    (typeof window !== 'undefined' &&
      window.getComputedStyle &&
      window.getComputedStyle(el).cursor === 'pointer'),
  );

  return {
    success: true,
    ...(typeof matchedIndex === 'number' ? { index: matchedIndex } : {}),
    x: clickX + frameOffsetX,
    y: clickY + frameOffsetY,
    width: Math.round(rect.width),
    height: Math.round(rect.height),
    tagName: elTag,
    inputType:
      typeof (el as HTMLInputElement).type === 'string'
        ? (el as HTMLInputElement).type.toLowerCase()
        : undefined,
    text,
    value:
      typeof (globalThis as any).HTMLInputElement !== 'undefined' &&
      (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)
        ? String((el as any).value ?? '')
        : typeof (el as any)?.value === 'string'
          ? (el as any).value
          : undefined,
    role: elRole,
    isClickable,
    frameOffsetX,
    frameOffsetY,
    attributes:
      typeof (el as any).attributes !== 'undefined'
        ? Object.fromEntries(
            Array.from((el as Element).attributes || []).map((a) => [a.name, a.value]),
          )
        : undefined,
    isComposer: semantics.isComposer || undefined,
    isEditor: semantics.isEditor || undefined,
    isSearch: semantics.isSearch || undefined,
    disabled,
    ariaDisabled,
    validity,
    invalidReason,
    checked,
    selected,
    scopeHash: computeElementScopeHash(el) || undefined,
  };
}
