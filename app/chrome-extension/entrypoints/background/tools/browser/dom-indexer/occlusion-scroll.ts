import type { IndexedElement } from 'chrome-mcp-shared';
import { composedClosest, composedContains, composedParent } from './composed-dom';
import {
  getCachedBoundingClientRect,
  getCachedComputedStyle,
  type DomQueryCache,
} from './dom-cache';
import { deepElementFromPoint } from '../dom-indexer';
import { isClippedOutOfView } from './inpage-interactions';

export const OVERLAY_OCCLUDER_SELECTOR =
  'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [popover], .modal, .modal-backdrop, [class*="backdrop"], [class*="mask"], [class*="overlay"]';

const EDITABLE_CONTROL_SELECTOR =
  'input:not([type="hidden" i], [type="file" i], [type="button" i], [type="submit" i], [type="reset" i], [type="image" i]), textarea, select, [contenteditable="true" i], [contenteditable=""], [contenteditable="plaintext-only" i]';
const VERTICAL_SCROLL = /^(auto|scroll|overlay)$/;
const SCROLL_BOUNDARY = /^(auto|scroll|overlay|hidden)$/;
const CLIP_OVERFLOW = /^(hidden|clip|auto|scroll|overlay)$/;
const MAX_PROBE_HOPS = 24;

export interface ScrollRevealPlan {
  direction: 'up' | 'down';
  container: Element;
  deltaY: number;
  targetY: number;
}

interface ViewportBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface ProbeResult {
  blocked: boolean;
  top: number;
  bottom: number;
  rectCoversY: boolean;
}

interface DirectionalCandidate {
  direction: 'up' | 'down';
  tier: 1 | 2;
  targetY: number;
  deltaY: number;
  gapEdgeY: number;
  boundedOpenSpan?: number;
}

/** Check whether scrolling an ancestor container can move an occluded editable control into a verified clear region. */
export function scrollToRevealOccludedControl(
  el: Element,
  target: DOMRect,
  occluders: ReadonlySet<Element>,
  cache: DomQueryCache,
): IndexedElement['scrollToReveal'] {
  if (
    !el.matches(EDITABLE_CONTROL_SELECTOR) ||
    el.matches(':disabled, [readonly], [aria-readonly="true"]') ||
    composedClosest(el, '[inert], [aria-disabled="true"]')
  ) {
    return;
  }

  return planScrollToReveal(el, target, occluders, cache)?.direction;
}

/**
 * Simulate scrolling each ancestor scroll container using CSS containing-block physics
 * and live hit-test probing to find an exact, verified unoccluded viewport slot without
 * mutating scroll position or relying on fixed edge/size tolerances.
 */
export function planScrollToReveal(
  el: Element,
  target: DOMRect,
  occluders: ReadonlySet<Element>,
  cache: DomQueryCache,
  hitTestOverride?: (x: number, y: number) => Element | null,
): ScrollRevealPlan | undefined {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  if (!win || target.width <= 0 || target.height <= 0 || occluders.size === 0) return;
  if (isClippedOutOfView(el, target, win)) return;

  const { innerWidth, innerHeight } = win;
  if (innerWidth <= 0 || innerHeight <= 0) return;

  for (const hit of occluders) {
    if (isModalOrOverlayBlocker(hit, el)) return;
  }

  const elVisLeft = Math.max(0, target.left);
  const elVisRight = Math.min(innerWidth, target.right);
  const elVisTop = Math.max(0, target.top);
  const elVisBottom = Math.min(innerHeight, target.bottom);
  if (elVisRight <= elVisLeft || elVisBottom <= elVisTop) return;

  const px = Math.max(0, Math.min(innerWidth - 1, elVisLeft + (elVisRight - elVisLeft) / 2));
  const trueCenterY = target.top + target.height / 2;
  const currentSampleY = Math.max(
    0,
    Math.min(innerHeight - 1, elVisTop + (elVisBottom - elVisTop) / 2),
  );

  const root = doc.scrollingElement || doc.documentElement;
  if (!root) return;
  const styleOf = (node: Element) => getCachedComputedStyle(node, win, cache);

  const blockingOccluders: Element[] = [];
  for (const hit of occluders) {
    if (isBlockingLayer(hit, styleOf(hit))) {
      blockingOccluders.push(hit);
    }
  }
  if (blockingOccluders.length === 0) return;

  const hitTest =
    hitTestOverride ??
    ((x: number, y: number): Element | null => {
      try {
        const deep = deepElementFromPoint(x, y, doc);
        if (deep) return deep;
        if (typeof doc.elementFromPoint === 'function') {
          return doc.elementFromPoint(x, y);
        }
      } catch {}
      return null;
    });

  const containers = collectScrollableAncestors(el, root, doc, styleOf);
  for (const container of containers) {
    const moveCache = new WeakMap<Element, boolean>();
    const movesWithContainer = (node: Element): boolean => {
      const cached = moveCache.get(node);
      if (cached !== undefined) return cached;
      const result = doesMoveWithScroll(node, container, root, doc, styleOf);
      moveCache.set(node, result);
      return result;
    };

    // Target must actually translate when this container scrolls.
    if (!movesWithContainer(el)) continue;

    // If every current occluder co-moves with this container, scrolling cannot separate them.
    let hasStationaryOccluder = false;
    for (const hit of blockingOccluders) {
      if (!movesWithContainer(hit)) {
        hasStationaryOccluder = true;
        break;
      }
    }
    if (!hasStationaryOccluder) continue;

    // Reject if a co-moving blocking layer already sits between the stationary occluder and `el`.
    if (
      hasCoMovingCenterOccluder(el, px, currentSampleY, doc, styleOf, hitTest, movesWithContainer)
    ) {
      continue;
    }

    const clip = visibleClipBox(container, root, doc, win, cache, styleOf);
    if (clip.right <= clip.left || clip.bottom <= clip.top || px <= clip.left || px >= clip.right) {
      continue;
    }

    const roomDown = Math.max(
      0,
      container.scrollHeight - container.clientHeight - container.scrollTop,
    );
    const roomUp = Math.max(0, container.scrollTop);
    const yMin = Math.max(clip.top + 1, trueCenterY - roomDown);
    const yMax = Math.min(clip.bottom - 1, trueCenterY + roomUp);
    if (yMin > yMax) continue;

    const visHeight = clip.bottom - clip.top;
    const halfHeight = target.height / 2;
    const effHeight = Math.min(target.height, visHeight);
    // Mirrors checkOcclusionGrid's 15% / 50% / 85% vertical sampling (±35% around center),
    // bounded by scrollport height for controls taller than the viewport.
    const sampleOffset = Math.min(effHeight * 0.35, visHeight * 0.25);

    const probe = (y: number): ProbeResult =>
      probePoint(px, y, el, container, root, doc, cache, styleOf, hitTest, movesWithContainer);

    const downCandidate =
      roomDown > 0
        ? searchDirection(
            'down',
            trueCenterY,
            yMin,
            yMax,
            clip.top,
            clip.bottom,
            roomDown,
            halfHeight,
            effHeight,
            sampleOffset,
            probe,
          )
        : null;
    const upCandidate =
      roomUp > 0
        ? searchDirection(
            'up',
            trueCenterY,
            yMin,
            yMax,
            clip.top,
            clip.bottom,
            roomUp,
            halfHeight,
            effHeight,
            sampleOffset,
            probe,
          )
        : null;

    const chosen = selectBestCandidate(
      downCandidate,
      upCandidate,
      effHeight,
      clip.top,
      clip.bottom,
      probe,
    );
    if (chosen) {
      return {
        direction: chosen.direction,
        container,
        deltaY: chosen.deltaY,
        targetY: chosen.targetY,
      };
    }
  }
}

function searchDirection(
  direction: 'down' | 'up',
  trueCenterY: number,
  yMin: number,
  yMax: number,
  visTop: number,
  visBottom: number,
  room: number,
  halfHeight: number,
  effHeight: number,
  sampleOffset: number,
  probe: (y: number) => ProbeResult,
): DirectionalCandidate | null {
  const isDown = direction === 'down';
  const startY = isDown ? Math.min(visBottom - 1, trueCenterY) : Math.max(visTop + 1, trueCenterY);
  if (isDown ? yMin >= startY : yMax <= startY) return null;

  const makeDelta = (targetY: number): number => {
    if (isDown) {
      return Math.min(room, Math.ceil(trueCenterY - targetY));
    }
    return -Math.min(room, Math.ceil(targetY - trueCenterY));
  };

  const isValidScrollTarget = (targetY: number): boolean =>
    targetY >= yMin && targetY <= yMax && (isDown ? targetY < trueCenterY : targetY > trueCenterY);

  const isSampleClear = (sampleY: number): ProbeResult => {
    if (sampleY < visTop + 1 || sampleY > visBottom - 1) {
      return { blocked: true, top: sampleY, bottom: sampleY, rectCoversY: false };
    }
    return probe(sampleY);
  };

  const advancePast = (cursorY: number, block: ProbeResult): number => {
    if (block.rectCoversY) {
      return isDown
        ? Math.min(cursorY - 1, Math.floor(block.top) - 1)
        : Math.max(cursorY + 1, Math.ceil(block.bottom) + 1);
    }
    const limit = isDown ? yMin : yMax;
    if (cursorY === limit) return isDown ? limit - 1 : limit + 1;
    const remaining = Math.abs(cursorY - limit);
    const step = Math.max(effHeight, remaining / 2);
    const next = isDown
      ? Math.max(yMin, Math.floor(cursorY - step))
      : Math.min(yMax, Math.ceil(cursorY + step));
    if (next === cursorY) return isDown ? cursorY - 1 : cursorY + 1;
    return next;
  };

  let fallback: DirectionalCandidate | null = null;
  let cursorY = startY;
  let hops = 0;

  while ((isDown ? cursorY >= yMin : cursorY <= yMax) && hops++ < MAX_PROBE_HOPS) {
    const current = probe(cursorY);
    if (current.blocked) {
      cursorY = advancePast(cursorY, current);
      continue;
    }

    const gapEdgeY = cursorY;
    const idealFullY = isDown ? gapEdgeY - halfHeight : gapEdgeY + halfHeight;
    const idealSampleY = isDown ? gapEdgeY - sampleOffset : gapEdgeY + sampleOffset;
    const fullCandidateY = isDown ? Math.max(yMin, idealFullY) : Math.min(yMax, idealFullY);
    const canTryFull = isDown
      ? fullCandidateY <= idealSampleY && isValidScrollTarget(fullCandidateY)
      : fullCandidateY >= idealSampleY && isValidScrollTarget(fullCandidateY);

    if (canTryFull) {
      const centerCheck = probe(fullCandidateY);
      if (!centerCheck.blocked) {
        const farSampleY = isDown ? fullCandidateY - sampleOffset : fullCandidateY + sampleOffset;
        const nearSampleY = isDown ? fullCandidateY + sampleOffset : fullCandidateY - sampleOffset;
        const farCheck = isSampleClear(farSampleY);
        const nearCheck = isSampleClear(nearSampleY);

        if (!farCheck.blocked && !nearCheck.blocked) {
          return {
            direction,
            tier: 2,
            targetY: fullCandidateY,
            deltaY: makeDelta(fullCandidateY),
            gapEdgeY,
          };
        }

        if (farCheck.blocked && farCheck.rectCoversY) {
          const farGapBoundary = isDown ? farCheck.bottom : farCheck.top;
          const gapHeight = Math.abs(gapEdgeY - farGapBoundary);
          const midY = (farGapBoundary + gapEdgeY) / 2;
          if (isValidScrollTarget(midY)) {
            const midCenter = probe(midY);
            if (!midCenter.blocked) {
              const midTop = isSampleClear(midY - sampleOffset);
              const midBot = isSampleClear(midY + sampleOffset);
              if (!midTop.blocked && !midBot.blocked) {
                const bounded: DirectionalCandidate = {
                  direction,
                  tier: 2,
                  targetY: midY,
                  deltaY: makeDelta(midY),
                  gapEdgeY,
                  boundedOpenSpan: gapHeight,
                };
                if (gapHeight >= effHeight) return bounded;
                if (!fallback || bounded.tier > fallback.tier) fallback = bounded;
              }
            }
          }
          cursorY = advancePast(cursorY, farCheck);
          continue;
        }

        if (!nearCheck.blocked && isValidScrollTarget(fullCandidateY)) {
          // Far sample was clipped by the scrollport edge while center + near sample are clear.
          const partial: DirectionalCandidate = {
            direction,
            tier: 1,
            targetY: fullCandidateY,
            deltaY: makeDelta(fullCandidateY),
            gapEdgeY,
          };
          if (!fallback) fallback = partial;
        }

        if (!farCheck.blocked && nearCheck.blocked) {
          if (isValidScrollTarget(fullCandidateY) && !fallback) {
            fallback = {
              direction,
              tier: 1,
              targetY: fullCandidateY,
              deltaY: makeDelta(fullCandidateY),
              gapEdgeY,
            };
          }
          if (nearCheck.rectCoversY) {
            cursorY = advancePast(cursorY, nearCheck);
            continue;
          }
        }
      } else if (centerCheck.rectCoversY) {
        const farGapBoundary = isDown ? centerCheck.bottom : centerCheck.top;
        const gapHeight = Math.abs(gapEdgeY - farGapBoundary);
        const farSampleFromEdge = isDown ? gapEdgeY - sampleOffset : gapEdgeY + sampleOffset;
        const edgeFitsPartial = isDown
          ? farSampleFromEdge > farGapBoundary
          : farSampleFromEdge < farGapBoundary;
        if (edgeFitsPartial && isValidScrollTarget(gapEdgeY)) {
          const edgeFarCheck = isSampleClear(farSampleFromEdge);
          if (!edgeFarCheck.blocked) {
            const bounded: DirectionalCandidate = {
              direction,
              tier: 1,
              targetY: gapEdgeY,
              deltaY: makeDelta(gapEdgeY),
              gapEdgeY,
              boundedOpenSpan: gapHeight,
            };
            if (!fallback) fallback = bounded;
          }
        }
        cursorY = advancePast(cursorY, centerCheck);
        continue;
      }
    }

    // Tight scroll room: check whether the furthest reachable point exposes center + far sample.
    const edgeLimitY = isDown ? yMin : yMax;
    if (isValidScrollTarget(edgeLimitY)) {
      const limitCenter = edgeLimitY === cursorY ? current : probe(edgeLimitY);
      if (!limitCenter.blocked) {
        const farSampleY = isDown ? edgeLimitY - sampleOffset : edgeLimitY + sampleOffset;
        const farCheck = isSampleClear(farSampleY);
        if (!farCheck.blocked) {
          return {
            direction,
            tier: 1,
            targetY: edgeLimitY,
            deltaY: makeDelta(edgeLimitY),
            gapEdgeY,
          };
        }
        if (farCheck.rectCoversY) {
          cursorY = advancePast(cursorY, farCheck);
          continue;
        }
      } else if (limitCenter.rectCoversY) {
        cursorY = advancePast(cursorY, limitCenter);
        continue;
      }
    }

    break;
  }

  return fallback;
}

function selectBestCandidate(
  down: DirectionalCandidate | null,
  up: DirectionalCandidate | null,
  effHeight: number,
  visTop: number,
  visBottom: number,
  probe: (y: number) => ProbeResult,
): DirectionalCandidate | null {
  if (!down) return up;
  if (!up) return down;
  if (down.tier !== up.tier) return down.tier > up.tier ? down : up;

  const downSpan =
    down.boundedOpenSpan ?? measureOpenSpan(down.gapEdgeY, 'down', visTop, visBottom, probe);
  const upSpan = up.boundedOpenSpan ?? measureOpenSpan(up.gapEdgeY, 'up', visTop, visBottom, probe);

  const spaciousThreshold = effHeight * 3;
  const downSpacious = downSpan >= spaciousThreshold;
  const upSpacious = upSpan >= spaciousThreshold;
  if (downSpacious !== upSpacious) return downSpacious ? down : up;

  const downDist = Math.abs(down.deltaY);
  const upDist = Math.abs(up.deltaY);
  if (downDist !== upDist) return downDist < upDist ? down : up;
  return downSpan >= upSpan ? down : up;
}

function measureOpenSpan(
  gapEdgeY: number,
  direction: 'down' | 'up',
  visTop: number,
  visBottom: number,
  probe: (y: number) => ProbeResult,
): number {
  if (direction === 'down') {
    let farBound = visTop;
    const edgeProbe = probe(visTop + 1);
    if (edgeProbe.blocked && edgeProbe.rectCoversY) {
      farBound = Math.max(farBound, edgeProbe.bottom);
    }
    if (gapEdgeY > farBound + 2) {
      const midProbe = probe((farBound + gapEdgeY) / 2);
      if (midProbe.blocked && midProbe.rectCoversY) {
        farBound = Math.max(farBound, midProbe.bottom);
      }
    }
    return Math.max(0, gapEdgeY - farBound);
  }

  let farBound = visBottom;
  const edgeProbe = probe(visBottom - 1);
  if (edgeProbe.blocked && edgeProbe.rectCoversY) {
    farBound = Math.min(farBound, edgeProbe.top);
  }
  if (farBound > gapEdgeY + 2) {
    const midProbe = probe((gapEdgeY + farBound) / 2);
    if (midProbe.blocked && midProbe.rectCoversY) {
      farBound = Math.min(farBound, midProbe.top);
    }
  }
  return Math.max(0, farBound - gapEdgeY);
}

function probePoint(
  px: number,
  y: number,
  targetEl: Element,
  container: Element,
  root: Element,
  doc: Document,
  cache: DomQueryCache,
  styleOf: (node: Element) => CSSStyleDeclaration | null,
  hitTest: (x: number, y: number) => Element | null,
  movesWithContainer: (node: Element) => boolean,
): ProbeResult {
  const hit = hitTest(px, y);
  if (
    !hit ||
    hit === doc.documentElement ||
    hit === doc.body ||
    hit === targetEl ||
    hit === container ||
    (container === root && hit === root) ||
    composedContains(targetEl, hit) ||
    composedContains(hit, targetEl) ||
    isLabelForElement(hit, targetEl)
  ) {
    return { blocked: false, top: y, bottom: y, rectCoversY: false };
  }

  const hitStyle = styleOf(hit);
  if (!isBlockingLayer(hit, hitStyle)) {
    return { blocked: false, top: y, bottom: y, rectCoversY: false };
  }

  if (movesWithContainer(hit)) {
    return { blocked: false, top: y, bottom: y, rectCoversY: false };
  }

  let bestTop = Infinity;
  let bestBottom = -Infinity;
  let rectCoversY = false;
  let fallbackTop = y;
  let fallbackBottom = y;
  let hasFallback = false;

  let cur: Element | null = hit;
  const seen = new Set<Element>();
  while (
    cur &&
    !seen.has(cur) &&
    cur !== root &&
    cur !== doc.body &&
    cur !== container &&
    cur !== targetEl &&
    !composedContains(cur, targetEl)
  ) {
    seen.add(cur);
    if (movesWithContainer(cur)) break;
    const curStyle = styleOf(cur);
    if (
      curStyle &&
      (curStyle.pointerEvents === 'none' ||
        curStyle.display === 'none' ||
        curStyle.visibility === 'hidden' ||
        curStyle.visibility === 'collapse')
    ) {
      break;
    }
    if (curStyle && curStyle.clipPath && curStyle.clipPath !== 'none') {
      cur = composedParent(cur);
      continue;
    }
    if (isBlockingLayer(cur, curStyle)) {
      const rect = getCachedBoundingClientRect(cur, cache);
      if (rect.width > 0 && rect.height > 0) {
        if (
          rect.left <= px + 1 &&
          rect.right >= px - 1 &&
          rect.top <= y + 1 &&
          rect.bottom >= y - 1
        ) {
          bestTop = Math.min(bestTop, rect.top);
          bestBottom = Math.max(bestBottom, rect.bottom);
          rectCoversY = true;
        } else if (!hasFallback) {
          fallbackTop = rect.top;
          fallbackBottom = rect.bottom;
          hasFallback = true;
        }
      }
    }
    cur = composedParent(cur);
  }

  if (rectCoversY) {
    return { blocked: true, top: bestTop, bottom: bestBottom, rectCoversY: true };
  }
  return { blocked: true, top: fallbackTop, bottom: fallbackBottom, rectCoversY: false };
}

function hasCoMovingCenterOccluder(
  targetEl: Element,
  px: number,
  py: number,
  doc: Document,
  styleOf: (node: Element) => CSSStyleDeclaration | null,
  hitTest: (x: number, y: number) => Element | null,
  movesWithContainer: (node: Element) => boolean,
): boolean {
  if (typeof doc.elementsFromPoint === 'function') {
    try {
      const stack = doc.elementsFromPoint(px, py);
      if (Array.isArray(stack) && stack.length > 0) {
        for (const layer of stack) {
          if (
            !layer ||
            layer === doc.body ||
            layer === doc.documentElement ||
            layer === targetEl ||
            composedContains(layer, targetEl)
          ) {
            continue;
          }
          if (composedContains(targetEl, layer)) continue;
          if (isLabelForElement(layer, targetEl)) continue;
          if (!isBlockingLayer(layer, styleOf(layer))) continue;
          if (movesWithContainer(layer)) return true;
        }
        return false;
      }
    } catch {}
  }

  const top = hitTest(px, py);
  if (
    !top ||
    top === targetEl ||
    composedContains(targetEl, top) ||
    composedContains(top, targetEl) ||
    isLabelForElement(top, targetEl)
  ) {
    return false;
  }
  return isBlockingLayer(top, styleOf(top)) && movesWithContainer(top);
}

function collectScrollableAncestors(
  el: Element,
  root: Element,
  doc: Document,
  styleOf: (node: Element) => CSSStyleDeclaration | null,
): Element[] {
  const containers: Element[] = [];
  const seen = new Set<Element>();
  const overflowY = (node: Element) => {
    const style = styleOf(node);
    return style?.overflowY || style?.overflow || '';
  };

  const tryPush = (node: Element) => {
    if (seen.has(node) || node === el) return;
    seen.add(node);
    if (node.clientHeight <= 0) return;

    if (node === root) {
      let overflow = overflowY(root);
      if ((!overflow || overflow === 'visible') && doc.body) {
        overflow = overflowY(doc.body);
      }
      if (!/^(hidden|clip)$/.test(overflow) && root.scrollHeight > root.clientHeight) {
        containers.push(root);
      }
      return;
    }

    if (node === doc.body && root === doc.documentElement) {
      const rootOverflow = overflowY(root);
      if (!rootOverflow || rootOverflow === 'visible') return;
    }

    if (VERTICAL_SCROLL.test(overflowY(node)) && node.scrollHeight > node.clientHeight) {
      containers.push(node);
    }
  };

  for (let node = composedParent(el); node; node = composedParent(node)) {
    tryPush(node);
    if (node === root) break;
  }
  if (!seen.has(root) && composedContains(root, el)) {
    tryPush(root);
  }

  return containers;
}

/**
 * Determine by CSS containing-block rules whether `node` translates vertically
 * when `scrollContainer.scrollTop` changes.
 */
function doesMoveWithScroll(
  node: Element,
  scrollContainer: Element,
  root: Element,
  doc: Document,
  styleOf: (el: Element) => CSSStyleDeclaration | null,
): boolean {
  if (node === scrollContainer || !composedContains(scrollContainer, node)) {
    return false;
  }

  let cur: Element | null = node;
  const seen = new Set<Element>();

  while (cur && cur !== scrollContainer && !seen.has(cur)) {
    seen.add(cur);
    const style = styleOf(cur);
    const pos = style?.position || 'static';

    if (pos === 'fixed') {
      let cb: Element | null = composedParent(cur);
      let foundInside: Element | null = null;
      while (cb && cb !== scrollContainer) {
        if (createsFixedContainingBlock(styleOf(cb))) {
          foundInside = cb;
          break;
        }
        cb = composedParent(cb);
      }
      if (!foundInside) return false;
      cur = foundInside;
      continue;
    }

    if (pos === 'sticky') {
      if (hasInset(style?.top) || hasInset(style?.bottom)) {
        let anchor: Element | null = composedParent(cur);
        let foundInside: Element | null = null;
        while (anchor && anchor !== scrollContainer) {
          // Body overflow propagates to the viewport when documentElement is scrollingElement.
          if (scrollContainer === root && anchor === doc.body) {
            const rootStyle = styleOf(root);
            const rootOverflowY = rootStyle?.overflowY || rootStyle?.overflow || '';
            if (!rootOverflowY || rootOverflowY === 'visible') {
              break;
            }
          }
          if (isScrollBoundary(styleOf(anchor))) {
            foundInside = anchor;
            break;
          }
          anchor = composedParent(anchor);
        }
        if (!foundInside) return false;
        cur = foundInside;
        continue;
      }
      cur = composedParent(cur);
      continue;
    }

    if (pos === 'absolute') {
      let cb: Element | null = composedParent(cur);
      let foundInside: Element | null = null;
      while (cb && cb !== scrollContainer) {
        const cbStyle = styleOf(cb);
        const cbPos = cbStyle?.position || 'static';
        if (cbPos !== 'static' || createsFixedContainingBlock(cbStyle)) {
          foundInside = cb;
          break;
        }
        cb = composedParent(cb);
      }
      if (foundInside) {
        cur = foundInside;
        continue;
      }
      if (scrollContainer === root) return true;
      const scStyle = styleOf(scrollContainer);
      const scPos = scStyle?.position || 'static';
      return scPos !== 'static' || createsFixedContainingBlock(scStyle);
    }

    cur = composedParent(cur);
  }

  return cur === scrollContainer;
}

function visibleClipBox(
  container: Element,
  root: Element,
  doc: Document,
  win: Window,
  cache: DomQueryCache,
  styleOf: (node: Element) => CSSStyleDeclaration | null,
): ViewportBox {
  const box: ViewportBox = { left: 0, top: 0, right: win.innerWidth, bottom: win.innerHeight };
  if (container === root) return box;

  const ownRect = getCachedBoundingClientRect(container, cache);
  const ownLeft = ownRect.left + (container.clientLeft || 0);
  const ownTop = ownRect.top + (container.clientTop || 0);
  box.left = Math.max(box.left, ownLeft);
  box.top = Math.max(box.top, ownTop);
  box.right = Math.min(box.right, ownLeft + (container.clientWidth || ownRect.width));
  box.bottom = Math.min(box.bottom, ownTop + (container.clientHeight || ownRect.height));
  if (box.right <= box.left || box.bottom <= box.top) return box;

  let positionMode: 'normal' | 'absolute' | 'fixed' = 'normal';
  const ownPos = styleOf(container)?.position || 'static';
  if (ownPos === 'fixed') positionMode = 'fixed';
  else if (ownPos === 'absolute') positionMode = 'absolute';

  const seen = new Set<Element>();
  for (
    let ancestor = composedParent(container);
    ancestor && !seen.has(ancestor) && ancestor !== doc.body && ancestor !== doc.documentElement;
    ancestor = composedParent(ancestor)
  ) {
    seen.add(ancestor);
    const style = styleOf(ancestor);
    if (!style) continue;
    const ancPos = style.position || 'static';
    const isFixedContainer = createsFixedContainingBlock(style);

    let ancestorClips = true;
    if (positionMode === 'fixed') {
      if (!isFixedContainer) {
        ancestorClips = false;
      } else {
        positionMode = ancPos === 'fixed' ? 'fixed' : ancPos === 'absolute' ? 'absolute' : 'normal';
      }
    } else if (positionMode === 'absolute') {
      if (ancPos === 'static' && !isFixedContainer) {
        ancestorClips = false;
      } else {
        positionMode = ancPos === 'fixed' ? 'fixed' : ancPos === 'absolute' ? 'absolute' : 'normal';
      }
    } else {
      if (ancPos === 'fixed') positionMode = 'fixed';
      else if (ancPos === 'absolute') positionMode = 'absolute';
    }

    if (!ancestorClips) continue;
    const overflowX = style.overflowX || style.overflow || '';
    const overflowY = style.overflowY || style.overflow || '';
    const clipsX = CLIP_OVERFLOW.test(overflowX);
    const clipsY = CLIP_OVERFLOW.test(overflowY);
    if (!clipsX && !clipsY) continue;

    const area = getCachedBoundingClientRect(ancestor, cache);
    const left = area.left + (ancestor.clientLeft || 0);
    const top = area.top + (ancestor.clientTop || 0);
    const right = left + (ancestor.clientWidth || area.width);
    const bottom = top + (ancestor.clientHeight || area.height);
    if (clipsX) {
      box.left = Math.max(box.left, left);
      box.right = Math.min(box.right, right);
    }
    if (clipsY) {
      box.top = Math.max(box.top, top);
      box.bottom = Math.min(box.bottom, bottom);
    }
    if (box.right <= box.left || box.bottom <= box.top) break;
  }

  return box;
}

function isModalOrOverlayBlocker(hit: Element, targetEl: Element): boolean {
  const overlay = composedClosest(hit, OVERLAY_OCCLUDER_SELECTOR);
  if (overlay && !composedContains(overlay, targetEl)) return true;
  return false;
}

function isBlockingLayer(node: Element, style: CSSStyleDeclaration | null): boolean {
  if (!style) return false;
  if (
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    style.visibility === 'collapse'
  ) {
    return false;
  }
  if (style.pointerEvents === 'none') return false;
  const opacity = Number.parseFloat(style.opacity || '1');
  if (!Number.isNaN(opacity) && opacity < 0.35) {
    return Boolean(composedClosest(node, OVERLAY_OCCLUDER_SELECTOR));
  }
  return true;
}

function isLabelForElement(node: Element, targetEl: Element): boolean {
  if (node.tagName.toLowerCase() !== 'label') return false;
  const label = node as HTMLLabelElement;
  return label.control === targetEl || (Boolean(targetEl.id) && label.htmlFor === targetEl.id);
}

function createsFixedContainingBlock(style: CSSStyleDeclaration | null): boolean {
  if (!style) return false;
  if (
    [style.transform, style.perspective, style.filter, (style as any).backdropFilter].some(
      (value) => value && value !== 'none',
    )
  ) {
    return true;
  }
  const contain = (style as any).contain || '';
  if (/\b(layout|paint|content|strict)\b/.test(contain)) return true;
  const willChange = style.willChange || '';
  if (/\b(transform|filter|perspective|backdrop-filter|contain)\b/.test(willChange)) return true;
  if ((style as any).contentVisibility === 'auto') return true;
  return false;
}

function isScrollBoundary(style: CSSStyleDeclaration | null): boolean {
  if (!style) return false;
  const overflowX = style.overflowX || style.overflow || '';
  const overflowY = style.overflowY || style.overflow || '';
  return SCROLL_BOUNDARY.test(overflowX) || SCROLL_BOUNDARY.test(overflowY);
}

function hasInset(value: string | undefined): boolean {
  return !!value && value !== 'auto';
}
