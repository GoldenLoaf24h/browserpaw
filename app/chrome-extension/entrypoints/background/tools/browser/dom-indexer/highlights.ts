import type { IndexedElement } from 'chrome-mcp-shared';
import { derefElement, findIndexedElement, getIsolatedIndexMap } from './index-state';
import { extractCleanElementText } from './element-text';
import { probeElementPointerReachability } from './pointer-reachability';
import { planScrollToReveal } from './occlusion-scroll';
import { createDomQueryCache } from './dom-cache';

/**
 * Re-align existing Set-of-Mark visual highlights after dynamic scroll/resize events
 * without triggering a full DOM re-pruning or index regeneration.
 */
export function inPageRealignHighlights(): boolean {
  const existing = document.getElementById('__mcp_som_overlay_container__');
  if (!existing) return false;

  const isolatedMap = getIsolatedIndexMap();
  const reindexedElements: IndexedElement[] = [];

  for (const [idx, wrapped] of isolatedMap.entries()) {
    const el = derefElement(wrapped);
    if (!el || !(el instanceof Element)) continue;
    try {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) continue;
      const text = extractCleanElementText(el);
      reindexedElements.push({
        index: idx,
        tagName: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || undefined,
        text: text || undefined,
        attributes: {},
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        isInteractive: true,
      });
    } catch {}
  }

  if (reindexedElements.length > 0) {
    inPageRenderHighlights(reindexedElements);
    return true;
  }
  return false;
}

/**
 * Scroll target element into center view by index inside active tab.
 */
export function inPageScrollToIndex(index: number): boolean {
  if (index <= 0) return false;
  const el = findIndexedElement(index);
  if (!el || !(el instanceof Element)) return false;
  try {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as any });

    const win = el.ownerDocument?.defaultView || window;
    const rect = el.getBoundingClientRect();
    const probe = probeElementPointerReachability(el, rect, win);
    if (probe.status !== 'reachable' && probe.blockers.size > 0) {
      const plan = planScrollToReveal(el, rect, probe.blockers, createDomQueryCache());
      if (plan && plan.deltaY !== 0) {
        const root = el.ownerDocument.scrollingElement || el.ownerDocument.documentElement;
        if (plan.container === root && typeof win.scrollBy === 'function') {
          win.scrollBy({ top: plan.deltaY, behavior: 'instant' as any });
        } else if (typeof plan.container.scrollBy === 'function') {
          plan.container.scrollBy({ top: plan.deltaY, behavior: 'instant' as any });
        } else {
          plan.container.scrollTop += plan.deltaY;
        }
      }
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Render high-contrast Set-of-Mark visual badges on top of indexed elements (Set-of-Mark 2.0).
 * Features:
 * 1. Frustum Culling: skips elements strictly outside the current viewport.
 * 2. Anti-Collision: tracks badge locations and offsets badges if within 25px of an existing badge.
 * 3. Micro-Pill design: high legibility, compact footprint, semi-transparent background to prevent obscuring content.
 */
export function inPageRenderHighlights(indexedElements: IndexedElement[]): void {
  inPageRemoveHighlights();

  const overlay = document.createElement('div');
  overlay.id = '__mcp_som_overlay_container__';
  overlay.setAttribute('aria-hidden', 'true');
  overlay.style.cssText =
    [
      'position: fixed',
      'top: 0',
      'left: 0',
      'width: 100vw',
      'height: 100vh',
      'pointer-events: none',
      'z-index: 2147483647',
      'overflow: visible',
      'margin: 0',
      'padding: 0',
    ].join(' !important;') + ' !important;';

  const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
  const vh = window.innerHeight || document.documentElement.clientHeight || 800;

  const placedBadges: Array<{ x: number; y: number }> = [];

  for (const el of indexedElements) {
    if (!el.rect || (el.rect.width <= 0 && el.rect.height <= 0)) continue;

    if (
      el.rect.x + el.rect.width < 0 ||
      el.rect.y + el.rect.height < 0 ||
      el.rect.x > vw ||
      el.rect.y > vh
    ) {
      continue;
    }

    const box = document.createElement('div');
    box.style.cssText =
      [
        'position: fixed',
        `left: ${el.rect.x}px`,
        `top: ${el.rect.y}px`,
        `width: ${el.rect.width}px`,
        `height: ${el.rect.height}px`,
        'border: 1.5px solid rgba(245, 158, 11, 0.85)',
        'background: rgba(245, 158, 11, 0.08)',
        'box-sizing: border-box',
        'pointer-events: none',
        'z-index: 2147483646',
      ].join(' !important;') + ' !important;';
    overlay.appendChild(box);

    const isSmall = el.rect.width < 60 || el.rect.height < 30;
    let badgeTop = isSmall ? el.rect.y - 14 : el.rect.y;
    const badgeLeft = el.rect.x;
    const clampBadgeLeft = Math.max(0, Math.min(Math.max(0, vw - 24), badgeLeft));
    badgeTop = Math.max(0, Math.min(Math.max(0, vh - 14), badgeTop));

    const isColliding = (bx: number, by: number): boolean => {
      for (const placed of placedBadges) {
        const dx = placed.x - bx;
        const dy = placed.y - by;
        if (dx * dx + dy * dy < 25 * 25) {
          return true;
        }
      }
      return false;
    };

    if (isColliding(clampBadgeLeft + 10, badgeTop + 7)) {
      const altTop = el.rect.y + el.rect.height - 2;
      if (!isColliding(clampBadgeLeft + 10, altTop + 7) && altTop + 14 <= vh) {
        badgeTop = altTop;
      } else {
        badgeTop = Math.max(0, badgeTop + 14);
      }
    }
    badgeTop = Math.max(0, Math.min(Math.max(0, vh - 14), badgeTop));

    placedBadges.push({ x: clampBadgeLeft + 10, y: badgeTop + 7 });

    const badge = document.createElement('div');
    badge.textContent = String(el.index);
    badge.style.cssText =
      [
        'position: fixed',
        `left: ${clampBadgeLeft}px`,
        `top: ${badgeTop}px`,
        'background: rgba(250, 204, 21, 0.9)',
        'color: #000000',
        'font-size: 9px',
        'font-weight: 800',
        'font-family: monospace, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        'line-height: 11px',
        'padding: 1px 3px',
        'border-radius: 9999px',
        'border: 1px solid rgba(0, 0, 0, 0.7)',
        'box-shadow: 0 1px 3px rgba(0,0,0,0.35)',
        'pointer-events: none',
        'z-index: 2147483647',
        'user-select: none',
        'white-space: nowrap',
      ].join(' !important;') + ' !important;';

    overlay.appendChild(badge);
  }

  (document.body || document.documentElement).appendChild(overlay);
}

/**
 * Remove Set-of-Mark visual badges overlay if present.
 */
export function inPageRemoveHighlights(): boolean {
  const overlay = document.getElementById('__mcp_som_overlay_container__');
  if (overlay) {
    overlay.remove();
    return true;
  }
  return false;
}
