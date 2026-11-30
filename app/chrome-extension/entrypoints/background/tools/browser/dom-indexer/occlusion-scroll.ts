import type { IndexedElement } from 'chrome-mcp-shared';
import { composedClosest, composedContains, composedParent } from './composed-dom';
import {
  getCachedBoundingClientRect,
  getCachedComputedStyle,
  type DomQueryCache,
} from './dom-cache';
import { getDeepActiveElement } from './composed-focus';
import { deepElementFromPoint, getHitStackAt } from './pointer-reachability';
import { isClippedOutOfView } from './viewport-clipping';
import { createPointerProbeBudget, type PointerProbeBudget } from './pointer-probe-budget';

const EDITABLE_CONTROL_SELECTOR =
  'input:not([type="hidden" i], [type="file" i], [type="button" i], [type="submit" i], [type="reset" i], [type="image" i]), textarea, select, [contenteditable="true" i], [contenteditable=""], [contenteditable="plaintext-only" i]';
const VERTICAL_SCROLL = /^(auto|scroll|overlay)$/;
const SCROLL_BOUNDARY = /^(auto|scroll|overlay|hidden)$/;
const CLIP_OVERFLOW = /^(hidden|clip|auto|scroll|overlay)$/;
const MAX_PROBE_HOPS = 24;
const SINGLE_REVEAL_PROBE_LIMIT = 256;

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
  budget?: PointerProbeBudget,
): IndexedElement['scrollToReveal'] {
  if (
    !el.matches(EDITABLE_CONTROL_SELECTOR) ||
    el.matches(':disabled, [readonly], [aria-readonly="true"]') ||
    composedClosest(el, '[inert], [aria-disabled="true"]')
  ) {
    return;
  }

  return planScrollToReveal(el, target, occluders, cache, undefined, budget)?.direction;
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
  sharedBudget?: PointerProbeBudget,
): ScrollRevealPlan | undefined {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  if (!win || target.width <= 0 || target.height <= 0 || occluders.size === 0) return;
  if (isClippedOutOfView(el, target, win)) return;

  const { innerWidth, innerHeight } = win;
  if (innerWidth <= 0 || innerHeight <= 0) return;

  const elVisLeft = Math.max(0, target.left);
  const elVisRight = Math.min(innerWidth, target.right);
  const elVisTop = Math.max(0, target.top);
  const elVisBottom = Math.min(innerHeight, target.bottom);
  if (elVisRight <= elVisLeft || elVisBottom <= elVisTop) return;

  const trueCenterY = target.top + target.height / 2;

  const root = doc.scrollingElement || doc.documentElement;
  if (!root) return;
  const styleOf = (node: Element) => getCachedComputedStyle(node, win, cache);

  const blockingOccluders: Element[] = [];
  for (const hit of occluders) {
    if (!isBlockingLayer(hit, styleOf(hit))) continue;
    if (isVerifiedModalBlocker(hit, el, win, styleOf)) return;
    blockingOccluders.push(hit);
  }
  if (blockingOccluders.length === 0) return;

  const probes =
    sharedBudget ??
    createPointerProbeBudget(
      SINGLE_REVEAL_PROBE_LIMIT,
      hitTestOverride ?? ((x, y) => deepElementFromPoint(x, y, doc)),
      (x, y) => getHitStackAt(x, y, doc),
    );

  const containers = collectScrollableAncestors(el, root, doc, styleOf);
  for (const container of containers) {
    if (probes.exhausted) break;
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
    // A pinned sticky layer stays stationary even though its containing block scrolls.
    let hasStationaryOccluder = false;
    for (const hit of blockingOccluders) {
      if (
        !movesWithContainer(hit) ||
        isStickyPinnedWithin(hit, container, root, doc, win, styleOf)
      ) {
        hasStationaryOccluder = true;
        break;
      }
    }
    if (!hasStationaryOccluder) continue;

    const clip = visibleClipBox(container, root, doc, win, cache, styleOf);
    if (clip.right <= clip.left || clip.bottom <= clip.top) {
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

    let best: { chosen: DirectionalCandidate; span: number; absDelta: number } | undefined;
    for (const px of candidateColumns(target, blockingOccluders, innerWidth, cache)) {
      if (probes.exhausted) break;
      if (px <= clip.left || px >= clip.right) continue;

      // Reject a co-moving blocker only in this exact column, because other
      // columns of a wide control may be open.
      if (
        hasCoMovingCenterOccluder(
          el,
          px,
          Math.max(0, Math.min(innerHeight - 1, elVisTop + (elVisBottom - elVisTop) / 2)),
          doc,
          styleOf,
          probes,
          movesWithContainer,
        )
      ) {
        continue;
      }

      const probe = (y: number): ProbeResult =>
        probePoint(
          px,
          y,
          el,
          container,
          root,
          doc,
          cache,
          styleOf,
          probes.hitAt,
          movesWithContainer,
        );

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
              probes,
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
              probes,
            )
          : null;

      const chosen = selectBestCandidate(downCandidate, upCandidate, clip.top, clip.bottom, probe);
      if (!chosen) continue;
      const span =
        chosen.boundedOpenSpan ??
        measureOpenSpan(chosen.gapEdgeY, chosen.direction, clip.top, clip.bottom, probe);
      const absDelta = Math.abs(chosen.deltaY);
      if (!best || absDelta < best.absDelta || (absDelta === best.absDelta && span > best.span)) {
        best = { chosen, span, absDelta };
      }
    }
    if (best) {
      return {
        direction: best.chosen.direction,
        container,
        deltaY: best.chosen.deltaY,
        targetY: best.chosen.targetY,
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
  budget: PointerProbeBudget,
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

  while (
    !budget.exhausted &&
    (isDown ? cursorY >= yMin : cursorY <= yMax) &&
    hops++ < MAX_PROBE_HOPS
  ) {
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
                if (!fallback || Math.abs(bounded.deltaY) < Math.abs(fallback.deltaY)) {
                  fallback = bounded;
                }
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
  visTop: number,
  visBottom: number,
  probe: (y: number) => ProbeResult,
): DirectionalCandidate | null {
  if (!down) return up;
  if (!up) return down;

  const downSpan =
    down.boundedOpenSpan ?? measureOpenSpan(down.gapEdgeY, 'down', visTop, visBottom, probe);
  const upSpan = up.boundedOpenSpan ?? measureOpenSpan(up.gapEdgeY, 'up', visTop, visBottom, probe);

  // Prefer the smallest verified movement. Only then prefer the placement with
  // the larger open span; there is no arbitrary "spacious" height multiple.
  const downDist = Math.abs(down.deltaY);
  const upDist = Math.abs(up.deltaY);
  if (downDist !== upDist) return downDist < upDist ? down : up;
  if (downSpan !== upSpan) return downSpan > upSpan ? down : up;
  return down.tier >= up.tier ? down : up;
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
  hitTest: PointerProbeBudget['hitAt'],
  movesWithContainer: (node: Element) => boolean,
): ProbeResult {
  const hit = hitTest(px, y);
  if (!hit) return { blocked: true, top: y, bottom: y, rectCoversY: false };
  if (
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
  probes: PointerProbeBudget,
  movesWithContainer: (node: Element) => boolean,
): boolean {
  const stack = probes.stackAt(px, py);
  if (stack === undefined) return true;
  if (stack?.length) {
    for (const layer of stack) {
      // Paint order stops resolving blockers once the target is reached:
      // everything after it is painted behind the target.
      if (layer === targetEl || composedContains(layer, targetEl)) break;
      if (layer === doc.body || layer === doc.documentElement) continue;
      if (composedContains(targetEl, layer)) continue;
      if (isLabelForElement(layer, targetEl)) continue;
      if (!isBlockingLayer(layer, styleOf(layer))) continue;
      if (movesWithContainer(layer)) return true;
    }
    return false;
  }

  const top = probes.hitAt(px, py);
  if (top === undefined) return true;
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

function candidateColumns(
  target: DOMRect,
  blockers: ReadonlyArray<Element>,
  vpWidth: number,
  cache: DomQueryCache,
): number[] {
  const left = Math.max(0, target.left);
  const right = Math.min(vpWidth, target.right);
  const width = right - left;
  if (width <= 0) return [];
  const inset = Math.min(4, width * 0.08);
  const values: number[] = [left + width / 2, left + inset, right - inset];
  for (const blocker of blockers) {
    try {
      const rect = getCachedBoundingClientRect(blocker, cache);
      if (rect.width <= 0 || rect.bottom <= target.top || rect.top >= target.bottom) continue;
      values.push(rect.left - 2, rect.right + 2);
    } catch {}
  }
  const seen = new Set<string>();
  const columns: number[] = [];
  for (const value of values) {
    const x = Math.max(left + 0.5, Math.min(right - 0.5, value));
    const key = Math.round(x);
    if (seen.has(String(key))) continue;
    seen.add(String(key));
    columns.push(x);
  }
  return columns;
}

interface StickyClampInterval {
  inset: number;
  edge: 'top' | 'bottom';
  containingBlock: Element;
  clampStart: number;
  clampEnd: number;
}

/**
 * Resolve a sticky element's clamped interval in its containing block. The
 * interval replaces the old "sticky => moves/does not move" boolean when
 * deciding whether an occluder can be separated by scrolling.
 */
function stickyClampInterval(
  node: Element,
  container: Element,
  root: Element,
  doc: Document,
  win: Window,
  styleOf: (node: Element) => CSSStyleDeclaration | null,
): StickyClampInterval | null {
  const style = styleOf(node);
  if (!style || style.position !== 'sticky') return null;
  const topInset = parseStickyInset(style.top);
  const bottomInset = parseStickyInset(style.bottom);
  if (topInset === null && bottomInset === null) return null;

  let containingBlock: Element | null = null;
  for (let cur = composedParent(node); cur; cur = composedParent(cur)) {
    if (cur === doc.body || cur === doc.documentElement) break;
    if (isScrollBoundary(styleOf(cur))) {
      containingBlock = cur;
      break;
    }
    if (cur === container) break;
  }
  if (!containingBlock) containingBlock = container;

  let cbRect: DOMRect;
  let nodeRect: DOMRect;
  try {
    cbRect = containingBlock.getBoundingClientRect();
    nodeRect = node.getBoundingClientRect();
  } catch {
    return null;
  }
  const edge: 'top' | 'bottom' = topInset !== null ? 'top' : 'bottom';
  const inset = topInset ?? bottomInset ?? 0;
  const vpHeight = win.innerHeight || doc.documentElement?.clientHeight || 0;
  if (edge === 'top') {
    const clampStart = Math.max(0, inset);
    const clampEnd = Math.max(clampStart, cbRect.bottom - nodeRect.height);
    return { inset, edge, containingBlock, clampStart, clampEnd };
  }
  const clampEnd = Math.min(vpHeight, vpHeight - inset);
  const clampStart = Math.min(clampEnd, cbRect.top);
  return { inset, edge, containingBlock, clampStart, clampEnd };
}

function parseStickyInset(value: string | undefined): number | null {
  if (!value || value === 'auto') return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isStickyPinnedWithin(
  node: Element,
  container: Element,
  root: Element,
  doc: Document,
  win: Window,
  styleOf: (node: Element) => CSSStyleDeclaration | null,
): boolean {
  const interval = stickyClampInterval(node, container, root, doc, win, styleOf);
  if (!interval) return false;
  let rect: DOMRect;
  try {
    rect = node.getBoundingClientRect();
  } catch {
    return false;
  }
  if (interval.edge === 'top') {
    return rect.top <= interval.clampStart + 1 && rect.top >= interval.clampStart - 1;
  }
  return rect.bottom >= interval.clampEnd - 1 && rect.bottom <= interval.clampEnd + 1;
}

function isVerifiedModalBlocker(
  node: Element,
  targetEl: Element,
  win: Window,
  styleOf: (node: Element) => CSSStyleDeclaration | null,
): boolean {
  if (composedContains(node, targetEl)) return false;
  try {
    if (node.matches(':modal')) return true;
  } catch {}
  const tag = node.tagName.toLowerCase();
  if (tag === 'dialog' && (node as HTMLDialogElement).open) {
    try {
      if (node.matches(':modal')) return true;
    } catch {}
  }
  try {
    if (node.matches(':popover-open')) {
      const role = (node.getAttribute('role') || '').toLowerCase();
      if (
        role === 'dialog' ||
        role === 'alertdialog' ||
        node.getAttribute('aria-modal') === 'true'
      ) {
        return true;
      }
    }
  } catch {}

  const role = (node.getAttribute('role') || '').toLowerCase();
  const explicitModal =
    role === 'dialog' || role === 'alertdialog' || node.getAttribute('aria-modal') === 'true';
  let rect: DOMRect;
  try {
    rect = node.getBoundingClientRect();
  } catch {
    return false;
  }
  const vw = win.innerWidth || 0;
  const vh = win.innerHeight || 0;
  const coversViewport =
    rect.width >= vw * 0.95 &&
    rect.height >= vh * 0.95 &&
    rect.left <= 1 &&
    rect.top <= 1 &&
    rect.right >= vw * 0.95 &&
    rect.bottom >= vh * 0.95;

  // A full-viewport interactive scrim blocks scrolling by construction.
  if (coversViewport && isBlockingLayer(node, styleOf(node))) return true;
  if (!explicitModal) return false;

  // Semantic modal + real interaction blocking evidence. Paint order was already
  // established by the caller's hit test.
  const active = getDeepActiveElement();
  if (active && composedContains(node, active)) return true;
  for (let cur: Element | null = node; cur; cur = composedParent(cur)) {
    if (cur.hasAttribute?.('inert') || cur.getAttribute?.('aria-hidden') === 'true') return true;
  }
  const siblings = node.parentElement?.children || [];
  for (const sibling of Array.from(siblings)) {
    if (sibling === node) continue;
    if (sibling.hasAttribute('inert') || sibling.getAttribute('aria-hidden') === 'true') {
      return true;
    }
  }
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
