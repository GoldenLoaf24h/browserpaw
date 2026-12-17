import type { ScrollInfo } from 'chrome-mcp-shared';
import {
  composedChildren,
  composedContains,
  composedParent,
  extractComposedVisibleText,
  getShadowRoot,
  isElementHiddenInComposedTree,
} from './composed-dom';
import {
  createDomQueryCache,
  getCachedBoundingClientRect,
  getCachedComputedStyle,
  type DomQueryCache,
} from './dom-cache';
import { querySelectorAllDeep, querySelectorDeep } from './deep-query';
import { indexElement } from './index-state';
import { getDeepActiveElement } from './composed-focus';
import { getSameRootReference } from './element-references';
import { describeConfirmationTrap } from './confirmation-trap';
export interface ActiveModalBlockerInfo {
  el: HTMLElement;
  coverage: number;
  stackingScore: number;
  kind: 'modal' | 'mask';
  name: string;
  isTrap?: boolean;
}

export interface InteractionScopeInfo {
  activeModal?: string;
  modalAmbiguous?: true;
  focusTrapped: boolean;
  modalIsolated: boolean;
  isConfirmationTrap: boolean;
  blockingLayerKind?: 'modal' | 'mask';
  modalElement?: HTMLElement;
  roots: Element[];
  scrollContainers: HTMLElement[];
}

interface ModalCandidate {
  el: HTMLElement;
  rect: DOMRect;
  coverage: number;
  kind: 'modal' | 'mask';
  tier: 1 | 2 | 3;
  desc: string;
}

const MODAL_SURFACE_CONTROL_SELECTOR =
  'input, textarea, select, button, a[href], [role="button"], [role="link"], [role="menuitem"], [role="option"], [role="tab"], [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [tabindex]:not([tabindex="-1"]), dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';

function hasPositionedOverlayAncestor(
  el: Element,
  win: Window,
  cache?: DomQueryCache,
  memo?: WeakMap<Element, boolean>,
): boolean {
  const path: Element[] = [];
  let result = false;
  const seen = new Set<Element>();
  for (let cur = composedParent(el); cur && !seen.has(cur); cur = composedParent(cur)) {
    seen.add(cur);
    if (cur === win.document.body || cur === win.document.documentElement) break;
    if (memo) {
      const cached = memo.get(cur);
      if (cached !== undefined) {
        result = cached;
        break;
      }
      path.push(cur);
    }
    const style = getCachedComputedStyle(cur, win, cache);
    const pos = style?.position;
    if (pos === 'fixed' || pos === 'absolute' || pos === 'sticky') {
      result = true;
      break;
    }
  }
  if (memo) {
    for (const node of path) memo.set(node, result);
  }
  return result;
}

function isElementVisibleInViewport(
  el: Element,
  win: Window,
  vpWidth: number,
  vpHeight: number,
): boolean {
  if (!elementIsVisibleForScope(el, win)) return false;
  try {
    const rect = el.getBoundingClientRect();
    return rect.right > 0 && rect.left < vpWidth && rect.bottom > 0 && rect.top < vpHeight;
  } catch {
    return false;
  }
}

function maskHasVisibleModalSurface(
  maskEl: HTMLElement,
  win: Window,
  vpWidth: number,
  vpHeight: number,
): boolean {
  const active = getDeepActiveElement();
  if (active && active !== maskEl && composedContains(maskEl, active)) {
    return true;
  }
  const surfaceRoot = modalSurfaceRoot(maskEl, win);
  const candidateRoots = outerMostRoots(
    [
      surfaceRoot,
      ...modalPortalRoots(maskEl, win, surfaceRoot),
      ...referencedModalRoots(surfaceRoot, win),
      focusedOverlayRoot(maskEl, win),
    ],
    win,
  );
  for (const root of candidateRoots) {
    if (
      root !== maskEl &&
      isTopLayerSurface(root) &&
      isElementVisibleInViewport(root, win, vpWidth, vpHeight)
    ) {
      return true;
    }
    const descendants = querySelectorAllDeep(MODAL_SURFACE_CONTROL_SELECTOR, root);
    for (const el of descendants) {
      if (el === maskEl) continue;
      if (isElementVisibleInViewport(el, win, vpWidth, vpHeight)) return true;
    }
  }
  return false;
}

const MODAL_CLASS_HINT_RE = /modal|dialog|backdrop|overlay|mask/;
const MODAL_ID_HINT_RE = /modal|dialog|overlay/;
const MODAL_STYLE_HINT_RE = /fixed|absolute/;

function matchesModalDiscoveryHint(el: Element, body: Element | null, inShadow: boolean): boolean {
  if (!inShadow && body && el.parentElement === body) return true;
  const tag = el.tagName;
  if ((tag === 'DIALOG' || tag === 'dialog') && el.hasAttribute('open')) return true;
  if (el.hasAttribute('popover')) return true;
  const ariaModal = el.getAttribute('aria-modal');
  if (ariaModal === 'true') return true;
  const role = el.getAttribute('role');
  if (role === 'dialog' || role === 'alertdialog') return true;
  const cls = typeof el.className === 'string' ? el.className : el.getAttribute('class') || '';
  if (cls && MODAL_CLASS_HINT_RE.test(cls)) return true;
  if (!inShadow) {
    const id = el.id;
    if (id && MODAL_ID_HINT_RE.test(id)) return true;
    const styleAttr = el.getAttribute('style');
    if (styleAttr && MODAL_STYLE_HINT_RE.test(styleAttr)) return true;
  }
  return false;
}

function collectModalCandidatesFast(doc: Document, win: Window): HTMLElement[] {
  const out: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  const body = doc.body;

  const walk = (rootNode: Node, inShadow: boolean) => {
    if (typeof doc.createTreeWalker !== 'function') return;
    const walker = doc.createTreeWalker(rootNode, 1 /* NodeFilter.SHOW_ELEMENT */);
    let node: Node | null = walker.nextNode();
    while (node) {
      const el = node as Element;
      if (
        matchesModalDiscoveryHint(el, body, inShadow) &&
        isHTMLElementInWindow(el, win) &&
        !seen.has(el)
      ) {
        seen.add(el);
        out.push(el);
      }
      const sr = getShadowRoot(el);
      if (sr) walk(sr, true);
      node = walker.nextNode();
    }
  };

  walk(doc, false);
  return out;
}

function findFrontModalCandidates(win: Window, cache?: DomQueryCache): ModalCandidate[] {
  try {
    const doc = win.document;
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const vpWidth = win.innerWidth || doc.documentElement?.clientWidth || 1280;
    const vpHeight = win.innerHeight || doc.documentElement?.clientHeight || 800;
    const vpArea = vpWidth * vpHeight;

    // Class/id markers are discovery hints only. Qualification below uses
    // top-layer truth, explicit dialog semantics, or a verified full-viewport
    // scrim with a real surface.
    const positionedCandidates = collectModalCandidatesFast(doc, win);

    const candidates: ModalCandidate[] = [];
    const styles = new WeakMap<Element, CSSStyleDeclaration>();
    const positionedAncestorMemo = new WeakMap<Element, boolean>();
    const canHitTest = hasUsableHitTest(doc, vpWidth, vpHeight);

    for (const d of positionedCandidates) {
      if (!d || isLikelyNonOverlayLeaf(d) || isElementHiddenInComposedTree(d, win, { cache }))
        continue;
      const style = getCachedComputedStyle(d, win, cache);
      if (!style) continue;
      styles.set(d, style);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        style.pointerEvents === 'none' ||
        (style.opacity !== '' && Number.parseFloat(style.opacity) <= 0)
      )
        continue;
      const pos = style.position;
      const isPositioned =
        pos === 'fixed' ||
        pos === 'absolute' ||
        pos === 'sticky' ||
        hasPositionedOverlayAncestor(d, win, cache, positionedAncestorMemo);
      const tag = d.tagName.toLowerCase();
      const role = (d.getAttribute('role') || '').toLowerCase();
      const ariaModal = (d.getAttribute('aria-modal') || '').toLowerCase();

      const isNativeOpenDialog = tag === 'dialog' && Boolean((d as HTMLDialogElement).open);
      let isNativeModalDialog = false;
      let isPopoverOpen = false;
      if (isNativeOpenDialog) {
        try {
          isNativeModalDialog = (d as HTMLDialogElement).matches(':modal');
        } catch {
          isNativeModalDialog = false;
        }
      }
      try {
        isPopoverOpen = Boolean((d as any).matches?.(':popover-open'));
      } catch {
        isPopoverOpen = false;
      }
      const isPopover = isPopoverOpen || d.hasAttribute('popover');
      const explicitModalSemantics =
        ariaModal === 'true' || role === 'dialog' || role === 'alertdialog';
      const isTopLayer = isNativeModalDialog || (isPopoverOpen && explicitModalSemantics);

      if (ariaModal === 'false' && !isNativeModalDialog) continue;
      // An open non-modal <dialog> and a non-modal popover are normal layers.
      if (isNativeOpenDialog && !isNativeModalDialog && ariaModal !== 'true') continue;
      if (isPopover && !isPopoverOpen) continue;
      if (isPopoverOpen && !explicitModalSemantics) continue;
      const isExplicitModal = explicitModalSemantics || isNativeModalDialog;
      if (!isTopLayer && !isPositioned && !isNativeOpenDialog) continue;

      const rect = getCachedBoundingClientRect(d, cache);
      const ix = Math.max(0, Math.min(rect.right, vpWidth) - Math.max(rect.left, 0));
      const iy = Math.max(0, Math.min(rect.bottom, vpHeight) - Math.max(rect.top, 0));
      const cov = vpArea > 0 ? (ix * iy) / vpArea : 0;
      const declaredWidth = Number.parseFloat(style.width || d.style.width || '0');
      const declaredHeight = Number.parseFloat(style.height || d.style.height || '0');
      const hasBox =
        rect.width > 0 ||
        rect.height > 0 ||
        d.offsetWidth > 0 ||
        d.offsetHeight > 0 ||
        declaredWidth > 0 ||
        declaredHeight > 0;

      const fullViewportScrim =
        style.position === 'fixed' &&
        cov >= 0.95 &&
        rect.left <= 1 &&
        rect.top <= 1 &&
        rect.right >= vpWidth * 0.95 &&
        rect.bottom >= vpHeight * 0.95 &&
        isBlockingForModal(d, style);

      let kind: 'modal' | 'mask' | null = null;
      let tier: 1 | 2 | 3 = 1;
      if (isTopLayer) {
        kind = 'modal';
        tier = 3;
      } else if (isExplicitModal && hasBox) {
        const verifiedBlocking =
          hasModalInteractionEvidence(d, win, vpWidth, vpHeight, rect) || !canHitTest;
        if (!verifiedBlocking) continue;
        kind = 'modal';
        tier = 2;
      } else if (
        fullViewportScrim &&
        scrimParticipatesAcrossViewport(d, win, vpWidth, vpHeight) &&
        maskHasVisibleModalSurface(d, win, vpWidth, vpHeight)
      ) {
        kind = 'mask';
        tier = 1;
      }
      if (!kind) continue;

      const id = d.id ? `#${d.id}` : '';
      const name =
        d.getAttribute('aria-label') ||
        extractComposedVisibleText(querySelectorDeep('h1, h2, h3, [role="heading"]', d), {
          maxLen: 40,
        }) ||
        undefined;
      const desc = name
        ? `${tag}${id} "${name}"`
        : `${tag}${id || (kind === 'mask' ? '.mask' : '.modal')}`;
      candidates.push({ el: d, rect, coverage: cov, kind, tier, desc });
    }

    if (candidates.length <= 1) return candidates;
    const compare = createModalComparator(win, styles, vpWidth, vpHeight);
    const winner = candidates.reduce((front, candidate) =>
      compare(candidate, front) === 1 ? candidate : front,
    );
    return candidates.filter((candidate) => compare(winner, candidate) !== 1);
  } catch {
    return [];
  }
}

function describeModalCandidate(candidate: ModalCandidate, win: Window): ActiveModalBlockerInfo {
  const trap = describeConfirmationTrap(candidate.el, win);
  return {
    el: candidate.el,
    coverage: candidate.coverage,
    stackingScore: candidate.tier * 500_000,
    kind: candidate.kind,
    name: trap.detected ? `${candidate.desc} [CONFIRMATION_TRAP]` : candidate.desc,
    isTrap: trap.detected,
  };
}

export function detectActiveModalBlocker(win: Window = window): ActiveModalBlockerInfo | null {
  const candidates = findFrontModalCandidates(win);
  return candidates.length === 1 ? describeModalCandidate(candidates[0], win) : null;
}

function isBlockingForModal(node: Element, style: CSSStyleDeclaration): boolean {
  if (
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    style.visibility === 'collapse'
  ) {
    return false;
  }
  return style.pointerEvents !== 'none';
}

function scrimParticipatesAcrossViewport(
  scrim: Element,
  win: Window,
  vpWidth: number,
  vpHeight: number,
): boolean {
  const doc = scrim.ownerDocument;
  if (typeof (doc as any).elementsFromPoint !== 'function') return true;
  const shadowProxies = new Set<Element>();
  for (
    let cur = composedParent(scrim);
    cur && cur !== doc.body && cur !== doc.documentElement;
    cur = composedParent(cur)
  ) {
    shadowProxies.add(cur);
  }
  let sampled = 0;
  for (const fx of [0.1, 0.5, 0.9]) {
    for (const fy of [0.1, 0.5, 0.9]) {
      let stack: Element[] = [];
      try {
        stack = (doc as any).elementsFromPoint(
          Math.max(1, Math.min(vpWidth - 1, Math.round(vpWidth * fx))),
          Math.max(1, Math.min(vpHeight - 1, Math.round(vpHeight * fy))),
        );
      } catch {
        continue;
      }
      if (!Array.isArray(stack) || stack.length === 0) continue;
      sampled++;
      if (
        !stack.some(
          (layer) => layer === scrim || composedContains(scrim, layer) || shadowProxies.has(layer),
        )
      ) {
        return false;
      }
    }
  }
  return sampled > 0;
}

function hasUsableHitTest(doc: Document, vpWidth: number, vpHeight: number): boolean {
  if (typeof (doc as any).elementFromPoint !== 'function') return false;
  try {
    const hit = (doc as any).elementFromPoint(
      Math.max(1, Math.min(vpWidth - 1, Math.round(vpWidth / 2))),
      Math.max(1, Math.min(vpHeight - 1, Math.round(vpHeight / 2))),
    );
    return Boolean(hit);
  } catch {
    return false;
  }
}

function hasModalInteractionEvidence(
  el: HTMLElement,
  win: Window,
  vpWidth: number,
  vpHeight: number,
  rect: DOMRect,
): boolean {
  const active = getDeepActiveElement();
  if (active && composedContains(el, active)) return true;

  for (let cur: Element | null = el; cur; cur = composedParent(cur)) {
    if (cur.hasAttribute?.('inert') || cur.getAttribute?.('aria-hidden') === 'true') return true;
  }
  const siblings = el.parentElement?.children || [];
  for (const sibling of Array.from(siblings)) {
    if (sibling === el) continue;
    if (
      sibling.hasAttribute('inert') ||
      sibling.getAttribute?.('aria-hidden') === 'true' ||
      isBackdropElement(sibling, win, vpWidth, vpHeight)
    ) {
      return true;
    }
  }

  // A large surface that owns the pointer across probes outside its own box is
  // interaction-blocking even when the page uses JS focus traps without inert.
  const probes = [
    { x: Math.max(1, rect.left - 8), y: Math.max(1, rect.top - 8) },
    { x: Math.min(vpWidth - 1, rect.right + 8), y: Math.min(vpHeight - 1, rect.bottom + 8) },
  ];
  let blocked = 0;
  for (const point of probes) {
    if (point.x <= 0 || point.y <= 0 || point.x >= vpWidth || point.y >= vpHeight) continue;
    let hit: Element | null = null;
    try {
      hit =
        (el.ownerDocument as any).elementFromPoint?.(point.x, point.y) ||
        (el.ownerDocument as any).elementsFromPoint?.(point.x, point.y)?.[0] ||
        null;
    } catch {}
    if (hit && hit !== el && !composedContains(el, hit)) {
      try {
        const hitStyle = win.getComputedStyle(hit);
        const hitRect = hit.getBoundingClientRect();
        if (
          (hitStyle.position === 'fixed' || hitStyle.position === 'absolute') &&
          hitStyle.pointerEvents !== 'none' &&
          hitRect.width >= vpWidth * 0.9 &&
          hitRect.height >= vpHeight * 0.9
        ) {
          blocked++;
        }
      } catch {}
    }
  }
  return blocked > 0;
}

function isBackdropElement(el: Element, win: Window, vpWidth: number, vpHeight: number): boolean {
  try {
    const style = win.getComputedStyle(el);
    if (style.pointerEvents === 'none' || style.display === 'none') return false;
    const rect = el.getBoundingClientRect();
    return (
      rect.width >= vpWidth * 0.95 &&
      rect.height >= vpHeight * 0.95 &&
      rect.left <= 2 &&
      rect.top <= 2
    );
  } catch {
    return false;
  }
}

const STACKING_EFFECTS = [
  'transform',
  'translate',
  'rotate',
  'scale',
  'perspective',
  'filter',
  'backdrop-filter',
  'clip-path',
  'mask-image',
  'mask-border-source',
] as const;

interface StackingLevel {
  element: Element;
  z: number;
  positioned: boolean;
}

function createModalComparator(
  win: Window,
  styles: WeakMap<Element, CSSStyleDeclaration>,
  width: number,
  height: number,
): (left: ModalCandidate, right: ModalCandidate) => -1 | 0 | 1 | undefined {
  const paths = new WeakMap<Element, StackingLevel[] | null>();
  const stacks = new WeakMap<Document | ShadowRoot, Map<string, Element[]>>();
  const getStyle = (el: Element): CSSStyleDeclaration => {
    const cached = styles.get(el);
    if (cached) return cached;
    const style = win.getComputedStyle(el);
    styles.set(el, style);
    return style;
  };
  const isFlexOrGrid = (el: Element | null): boolean =>
    !!el && /\b(flex|grid)\b/.test(getStyle(el).display);

  function stackingPath(element: HTMLElement): StackingLevel[] | null {
    const cached = paths.get(element);
    if (cached !== undefined) return cached;

    const path: StackingLevel[] = [];
    try {
      let node: Element | null = element;
      while (node && node !== win.document.documentElement) {
        const style = getStyle(node);
        const parent = composedParent(node);
        if (style.transformStyle === 'preserve-3d') break;

        if (style.display !== 'contents') {
          const positioned = /^(fixed|sticky|absolute|relative)$/.test(style.position);
          let boxParent = parent;
          while (boxParent && getStyle(boxParent).display === 'contents') {
            boxParent = composedParent(boxParent);
          }
          const zApplies = positioned || isFlexOrGrid(boxParent);
          const level = zApplies ? Number.parseInt(style.zIndex, 10) : NaN;
          const blend = style.mixBlendMode;
          const willChange = (style.willChange || '').split(',').map((value) => value.trim());
          const createsContext =
            Number.isFinite(level) ||
            style.position === 'fixed' ||
            style.position === 'sticky' ||
            style.isolation === 'isolate' ||
            (blend && blend !== 'normal') ||
            Number.parseFloat(style.opacity) < 1 ||
            /\b(paint|layout|strict|content)\b/.test(style.contain) ||
            /^(auto|hidden)$/.test(style.contentVisibility) ||
            STACKING_EFFECTS.some((property) => {
              const value = style.getPropertyValue?.(property);
              return (value && value !== 'none') || willChange.includes(property);
            }) ||
            willChange.some((value) =>
              ['opacity', 'isolation', 'mix-blend-mode', 'mask', 'mask-border', 'contain'].includes(
                value,
              ),
            ) ||
            (zApplies && willChange.includes('z-index'));
          if (node === element || createsContext) {
            path.push({ element: node, z: Number.isFinite(level) ? level : 0, positioned });
          }
        }
        node = parent;
      }
      if (node === win.document.documentElement) {
        const result = path.reverse();
        paths.set(element, result);
        return result;
      }
    } catch {}
    paths.set(element, null);
    return null;
  }

  function hitStack(root: Document | ShadowRoot, x: number, y: number): Element[] {
    let samples = stacks.get(root);
    if (!samples) {
      samples = new Map();
      stacks.set(root, samples);
    }
    const key = `${x},${y}`;
    const cached = samples.get(key);
    if (cached) return cached;
    let stack: Element[] = [];
    try {
      stack = root.elementsFromPoint?.(x, y) || [];
    } catch {}
    samples.set(key, stack);
    return stack;
  }

  function compareHits(left: ModalCandidate, right: ModalCandidate): -1 | 0 | 1 | undefined {
    const startX = Math.max(0, left.rect.left, right.rect.left);
    const startY = Math.max(0, left.rect.top, right.rect.top);
    const endX = Math.min(width, left.rect.right, right.rect.right);
    const endY = Math.min(height, left.rect.bottom, right.rect.bottom);
    if (endX <= startX || endY <= startY) return;
    const leftRoot = left.el.getRootNode() as Document | ShadowRoot;
    const root = leftRoot === right.el.getRootNode() ? leftRoot : win.document;
    let order: -1 | 1 | undefined;
    for (const fraction of [0.5, 0.25, 0.75]) {
      const x = startX + (endX - startX) * fraction;
      const y = startY + (endY - startY) * fraction;
      const stack = hitStack(root, x, y);
      const depth = (modal: Element, other: Element) =>
        stack.findIndex(
          (hit) => hit === modal || (composedContains(modal, hit) && !composedContains(other, hit)),
        );
      const leftDepth = depth(left.el, right.el);
      const rightDepth = depth(right.el, left.el);
      if (leftDepth < 0 || rightDepth < 0 || leftDepth === rightDepth) continue;
      const current = leftDepth < rightDepth ? 1 : -1;
      if (order !== undefined && order !== current) return 0;
      order = current;
    }
    return order;
  }

  return (left, right) => {
    if (left === right) return 0;
    if (left.tier !== right.tier) return left.tier > right.tier ? 1 : -1;
    const observed = compareHits(left, right);
    if (observed !== undefined || left.tier === 3) return observed;

    const leftPath = stackingPath(left.el);
    const rightPath = stackingPath(right.el);
    if (!leftPath || !rightPath) return;
    let shared = 0;
    const commonLength = Math.min(leftPath.length, rightPath.length);
    while (shared < commonLength && leftPath[shared].element === rightPath[shared].element) {
      shared++;
    }
    const leftLevel = leftPath[shared];
    const rightLevel = rightPath[shared];
    if (!leftLevel || !rightLevel) {
      if (leftLevel && leftLevel.z >= 0) return 1;
      if (rightLevel && rightLevel.z >= 0) return -1;
      return;
    }
    if (leftLevel.z !== rightLevel.z) return leftLevel.z > rightLevel.z ? 1 : -1;

    const parent = leftLevel.element.parentNode;
    if (
      leftLevel.positioned &&
      rightLevel.positioned &&
      parent &&
      parent === rightLevel.element.parentNode &&
      !leftLevel.element.assignedSlot &&
      !rightLevel.element.assignedSlot &&
      !isFlexOrGrid(composedParent(leftLevel.element))
    ) {
      const order = leftLevel.element.compareDocumentPosition(rightLevel.element);
      if (order & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (order & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    }
    return;
  };
}

function elementIsVisibleForScope(el: Element, win: Window): boolean {
  try {
    if (isElementHiddenInComposedTree(el, win)) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  } catch {
    return false;
  }
}

function isHTMLElementInWindow(
  value: Element | null | undefined,
  win: Window,
): value is HTMLElement {
  const ctor = (win as unknown as { HTMLElement?: typeof HTMLElement }).HTMLElement;
  return Boolean(value && ctor && value instanceof ctor);
}

function isTopLayerSurface(el: Element): boolean {
  const html = el as HTMLElement;
  try {
    if (html.matches(':popover-open')) return true;
  } catch {}
  return (
    el.tagName.toLowerCase() === 'dialog' &&
    Boolean((el as HTMLDialogElement).open) &&
    (() => {
      try {
        return (el as HTMLDialogElement).matches(':modal');
      } catch {
        return el.getAttribute('aria-modal') === 'true';
      }
    })()
  );
}

function isOverlaySurfaceElement(el: Element): boolean {
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (role === 'dialog' || role === 'alertdialog') return true;
  if (el.getAttribute('aria-modal') === 'true' || isTopLayerSurface(el)) return true;
  const identity = [
    el.id,
    el.getAttribute('class'),
    el.getAttribute('data-testid'),
    el.getAttribute('data-state'),
    el.tagName,
  ]
    .filter(Boolean)
    .join(' ');
  return /(?:modal|dialog|overlay|popup|popover|sheet|drawer|portal|backdrop|mask)/i.test(identity);
}

function isOverlaySurfaceContainer(parent: Element, child: Element): boolean {
  if (isOverlaySurfaceElement(parent)) return true;
  // Custom elements are structural overlay hosts even when the component
  // author did not expose a framework-specific class or role.
  return parent.tagName.includes('-') && composedContains(parent, child);
}

function modalSurfaceRoot(blocker: HTMLElement, win: Window): HTMLElement {
  let current = blocker;
  const seen = new Set<Element>();
  while (!seen.has(current)) {
    seen.add(current);
    const parent = composedParent(current);
    if (
      !isHTMLElementInWindow(parent, win) ||
      parent === win.document.body ||
      parent === win.document.documentElement ||
      !isOverlaySurfaceContainer(parent, current)
    ) {
      break;
    }
    current = parent;
  }
  return current;
}

function referencedModalRoots(root: HTMLElement, win: Window): HTMLElement[] {
  const roots: HTMLElement[] = [];
  const controls = querySelectorAllDeep(
    '[aria-controls], [aria-owns], [popovertarget], [commandfor]',
    root,
  );
  for (const control of controls) {
    if (!isHTMLElementInWindow(control, win)) continue;
    if (
      control.getAttribute('aria-expanded') === 'false' ||
      !elementIsVisibleForScope(control, win)
    )
      continue;
    if ((control as HTMLButtonElement).disabled) continue;
    const ids = [
      control.getAttribute('aria-controls'),
      control.getAttribute('aria-owns'),
      control.getAttribute('popovertarget'),
      control.getAttribute('commandfor'),
    ]
      .filter((value): value is string => Boolean(value))
      .flatMap((value) => value.split(/\s+/))
      .filter(Boolean);
    for (const id of ids) {
      const target = getSameRootReference(control, id);
      if (
        isHTMLElementInWindow(target, win) &&
        target !== control &&
        elementIsVisibleForScope(target, win)
      ) {
        roots.push(target);
      }
    }
  }
  return roots;
}

function focusedOverlayRoot(blocker: HTMLElement, win: Window): HTMLElement | null {
  const active = getDeepActiveElement();
  if (!active || composedContains(blocker, active)) return null;
  for (let current: Element | null = active; current; current = composedParent(current)) {
    if (current === win.document.body || current === win.document.documentElement) break;
    if (isHTMLElementInWindow(current, win) && isTopLayerSurface(current)) return current;
  }
  return null;
}

function outerMostRoots(roots: Array<Element | null | undefined>, win: Window): HTMLElement[] {
  const unique = Array.from(
    new Set(
      roots.filter(
        (root): root is HTMLElement => isHTMLElementInWindow(root, win) && root.isConnected,
      ),
    ),
  );
  return unique.filter(
    (root) =>
      !unique.some(
        (other) =>
          other !== root && composedContains(other, root) && !composedContains(root, other),
      ),
  );
}

function portalHasOpenOwner(portal: HTMLElement, ownerRoot: HTMLElement, win: Window): boolean {
  const portalId = portal.id;
  if (!portalId) return false;
  const controls = querySelectorAllDeep(
    '[aria-controls], [aria-owns], [popovertarget], [commandfor]',
    ownerRoot,
  );
  for (const control of controls) {
    if (!elementIsVisibleForScope(control, win)) continue;
    const references = [
      control.getAttribute('aria-controls'),
      control.getAttribute('aria-owns'),
      control.getAttribute('popovertarget'),
    ]
      .filter((value): value is string => Boolean(value))
      .flatMap((value) => value.split(/\s+/));
    if (!references.includes(portalId)) continue;
    if (control.getAttribute('aria-expanded') === 'false') continue;
    return true;
  }
  return false;
}

function modalPortalRoots(
  blocker: HTMLElement,
  win: Window,
  ownerRoot: HTMLElement = blocker,
): HTMLElement[] {
  const portalSelector = [
    '[data-radix-popper-content-wrapper]',
    '[data-radix-portal]',
    '[data-floating-ui-portal]',
    '[data-headlessui-portal]',
    '[data-portal]',
    ':popover-open',
    'dialog[open]',
    '[role="dialog"]',
    '[role="alertdialog"]',
    '[aria-modal="true"]',
    '.ant-select-dropdown',
    '.ant-picker-dropdown',
    '.ant-dropdown',
    '.ant-message',
    '.ant-notification',
    '.MuiMenu-root',
    '.MuiPopover-root',
    '.MuiAutocomplete-popper',
    '.el-select-dropdown',
    '.el-dropdown-menu',
    '[role="menu"]',
    '[role="listbox"]',
    '[role="tooltip"]',
  ].join(',');
  const zIndex = (el: Element): number => {
    const raw = win.getComputedStyle(el).zIndex;
    const parsed = raw === 'auto' ? 0 : Number.parseInt(raw || '0', 10);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const blockerZ = zIndex(blocker);
  const all = querySelectorAllDeep('*', win.document);
  return all.filter((el): el is HTMLElement => {
    if (!isHTMLElementInWindow(el, win) || el === blocker) return false;
    if (isLikelyNonOverlayLeaf(el)) return false;
    if (
      (!el.matches(portalSelector) && !isOverlaySurfaceElement(el)) ||
      !elementIsVisibleForScope(el, win)
    )
      return false;
    if (composedContains(blocker, el)) return true;
    if (composedContains(el, blocker)) return false;
    // Class names and generic portal markers only discover a candidate. A
    // detached portal enters the interaction scope only when it is a real
    // top-layer surface, declares modal semantics, or an open trigger owns it.
    const role = (el.getAttribute('role') || '').toLowerCase();
    const explicitModal =
      role === 'dialog' || role === 'alertdialog' || el.getAttribute('aria-modal') === 'true';
    if (!isTopLayerSurface(el) && !explicitModal && !portalHasOpenOwner(el, ownerRoot, win))
      return false;

    const portalZ = zIndex(el);
    if (isTopLayerSurface(el) && !isTopLayerSurface(blocker)) return true;
    if (portalZ !== blockerZ) return portalZ > blockerZ;
    return Boolean(blocker.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
}

function selectorForScopeElement(el: Element): string | undefined {
  const escapeSelector = (value: string) =>
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(value)
      : value.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
  if (el.id) return `#${escapeSelector(el.id)}`;
  const testId = el.getAttribute('data-testid');
  if (testId) return `[data-testid="${escapeSelector(testId)}"]`;
  const role = el.getAttribute('role');
  if (role) return `${el.tagName.toLowerCase()}[role="${escapeSelector(role)}"]`;
  return undefined;
}

const NON_SCROLL_CONTAINER_TAGS = new Set([
  'textarea',
  'input',
  'select',
  'option',
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'path',
  'img',
  'br',
  'hr',
  'canvas',
  'video',
  'audio',
]);

// Inline / leaf tags essentially never host a modal or portal surface on their
// own. Skipping them before style and hit-test work avoids full-DOM layout
// thrashing; explicit dialog semantics (role / aria-modal / popover) opt back in.
const NON_OVERLAY_TAGS = new Set([
  'span',
  'b',
  'i',
  'em',
  'strong',
  'small',
  'svg',
  'path',
  'img',
  'br',
  'hr',
  'option',
  'code',
  'td',
  'th',
  'tr',
  'li',
  'a',
]);

const PORTAL_OVERLAY_MARKER =
  /(modal|dialog|drawer|portal|overlay|backdrop|popover|sheet|mask|scrim)/i;

function isLikelyNonOverlayLeaf(el: Element): boolean {
  if (
    el.hasAttribute('role') ||
    el.hasAttribute('aria-modal') ||
    el.hasAttribute('popover') ||
    el.hasAttribute('data-portal')
  ) {
    return false;
  }
  const tag = (el.tagName || '').toLowerCase();
  if (!NON_OVERLAY_TAGS.has(tag)) return false;
  // A span/a/li that carries a modal/overlay class or id is a real overlay
  // surface, not a throwaway inline leaf, so it must stay in the candidate set.
  const identity = [
    typeof el.className === 'string' ? el.className : el.getAttribute('class') || '',
    el.id,
    el.getAttribute('data-testid'),
  ]
    .filter(Boolean)
    .join(' ');
  if (identity && PORTAL_OVERLAY_MARKER.test(identity)) return false;
  return true;
}

function isSecondaryScrollChrome(el: HTMLElement, win: Window): boolean {
  const tag = (el.tagName || '').toLowerCase();
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (tag === 'main' || tag === 'article' || role === 'main') return false;
  if (
    tag === 'nav' ||
    tag === 'aside' ||
    tag === 'header' ||
    tag === 'footer' ||
    role === 'navigation' ||
    role === 'complementary' ||
    role === 'banner' ||
    role === 'contentinfo' ||
    role === 'menu' ||
    role === 'menubar' ||
    role === 'tablist'
  ) {
    return true;
  }
  const identity = [
    el.id,
    typeof el.className === 'string' ? el.className : el.getAttribute('class') || '',
    el.getAttribute('data-testid'),
    el.getAttribute('aria-label'),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  if (
    /(sidebar|side-nav|sidenav|navigation|navbar|rail|drawer|menu-list|toc|left-rail|right-rail)/i.test(
      identity,
    )
  ) {
    return true;
  }
  try {
    const rect = el.getBoundingClientRect();
    const vw = win.innerWidth || win.document.documentElement?.clientWidth || 1280;
    if (rect.width > 0 && rect.width < Math.min(320, vw * 0.3)) {
      return true;
    }
  } catch {}
  return false;
}

function scrollContainersInRoots(
  roots: Element[],
  win: Window,
  cache?: DomQueryCache,
): HTMLElement[] {
  const found: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  const doc = win.document;

  const inspectElement = (el: Element) => {
    if (!isHTMLElementInWindow(el, win) || seen.has(el)) return;
    if (el === doc.body || el === doc.documentElement) return;
    const tag = (el.tagName || '').toLowerCase();
    if (NON_SCROLL_CONTAINER_TAGS.has(tag)) return;
    // Vertical scroll containers must actually scroll vertically. A wide table
    // that only overflows horizontally (overflow-x: auto) must not be counted
    // as the page's vertical scroll container.
    if (!(el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 2)) return;
    const style = getCachedComputedStyle(el, win, cache);
    if (!style || !/(auto|scroll|overlay)/.test(style.overflowY)) return;
    if (isElementHiddenInComposedTree(el, win, { cache })) return;
    seen.add(el);
    found.push(el);
  };

  const visitedRoots = new Set<Node>();
  const visitElement = (element: Element) => {
    inspectElement(element);
    const shadow = getShadowRoot(element);
    if (shadow) walkRoot(shadow);
    if (element.localName === 'slot') {
      for (const assigned of composedChildren(element)) walkRoot(assigned);
    }
  };
  const walkRoot = (rootNode: Node) => {
    if (visitedRoots.has(rootNode)) return;
    visitedRoots.add(rootNode);
    if (rootNode.nodeType === 1) {
      visitElement(rootNode as Element);
    }
    if (typeof doc.createTreeWalker !== 'function') {
      if (rootNode instanceof Element || rootNode instanceof ShadowRoot) {
        for (const el of querySelectorAllDeep('*', rootNode)) {
          inspectElement(el);
        }
      }
      return;
    }
    const walker = doc.createTreeWalker(rootNode, 1 /* NodeFilter.SHOW_ELEMENT */);
    let node: Node | null = walker.nextNode();
    while (node) {
      visitElement(node as Element);
      node = walker.nextNode();
    }
  };

  for (const root of roots) {
    walkRoot(root);
  }
  return found;
}

export function buildScopedScrollInfo(
  roots: Element[],
  win: Window = window,
  options?: { modalActive?: boolean; containers?: HTMLElement[] },
): ScrollInfo {
  const containers = options?.containers ?? scrollContainersInRoots(roots, win);
  const doc = win.document;
  const docViewportHeight = win.innerHeight || doc.documentElement?.clientHeight || 1;
  const docScrollY = Math.max(
    0,
    win.scrollY || win.pageYOffset || doc.documentElement?.scrollTop || doc.body?.scrollTop || 0,
  );
  const docTotalHeight = Math.max(
    doc.body?.scrollHeight || 0,
    doc.documentElement?.scrollHeight || 0,
    doc.body?.offsetHeight || 0,
    doc.documentElement?.offsetHeight || 0,
    docViewportHeight,
  );
  const docScrolls = docTotalHeight > docViewportHeight + 2;

  if (
    containers.length === 1 &&
    (options?.modalActive || !docScrolls || !isSecondaryScrollChrome(containers[0], win))
  ) {
    const container = containers[0];
    const viewportHeight = Math.max(1, container.clientHeight || 1);
    const totalHeight = Math.max(container.scrollHeight, viewportHeight);
    const scrollY = Math.max(0, container.scrollTop || 0);
    return {
      pages_up: Number((scrollY / viewportHeight).toFixed(1)),
      pages_down: Number(
        (Math.max(0, totalHeight - (scrollY + viewportHeight)) / viewportHeight).toFixed(1),
      ),
      scroll_y: Math.round(scrollY),
      total_height: Math.round(totalHeight),
      viewport_height: Math.round(viewportHeight),
      containerIndex: indexElement(container),
      containerTag: container.tagName.toLowerCase(),
      ...(selectorForScopeElement(container)
        ? { containerSelector: selectorForScopeElement(container) }
        : {}),
      ambiguous: false,
      scope: 'element',
    };
  }

  if (containers.length > 1 && (options?.modalActive || !docScrolls)) {
    return {
      pages_up: 0,
      pages_down: 0,
      scroll_y: 0,
      total_height: 0,
      viewport_height: 0,
      ambiguous: true,
      scope: 'ambiguous',
    };
  }

  if (options?.modalActive) {
    const viewportHeight = Math.max(
      1,
      win.innerHeight || win.document.documentElement?.clientHeight || 1,
    );
    return {
      pages_up: 0,
      pages_down: 0,
      scroll_y: 0,
      total_height: viewportHeight,
      viewport_height: viewportHeight,
      ambiguous: false,
      scope: 'none',
      backgroundBlocked: true,
    };
  }

  return {
    pages_up: Number((docScrollY / docViewportHeight).toFixed(1)),
    pages_down: Number(
      (Math.max(0, docTotalHeight - (docScrollY + docViewportHeight)) / docViewportHeight).toFixed(
        1,
      ),
    ),
    scroll_y: Math.round(docScrollY),
    total_height: Math.round(docTotalHeight),
    viewport_height: Math.round(docViewportHeight),
    ambiguous: false,
    scope: 'page',
  };
}

export function modalContainsFrame(roots: Element[]): boolean {
  return roots.some(
    (root) => root.matches('iframe, frame') || Boolean(querySelectorDeep('iframe, frame', root)),
  );
}

export function computeInteractionScope(
  win: Window = window,
  options?: { explicitScope?: boolean; includeScrollContainers?: boolean; cache?: DomQueryCache },
): InteractionScopeInfo {
  const cache = options?.cache ?? createDomQueryCache();
  const candidates = findFrontModalCandidates(win, cache);
  const blocker = candidates.length === 1 ? describeModalCandidate(candidates[0], win) : null;
  const modalAmbiguous = candidates.length > 1;
  const focusTrapped = candidates.length > 0;
  const modalIsolated = focusTrapped && !options?.explicitScope;
  let roots: Element[] = [];
  let modalElement: HTMLElement | undefined;

  if (blocker) {
    const surfaceRoot = modalSurfaceRoot(blocker.el, win);
    modalElement = surfaceRoot;
    roots = outerMostRoots(
      [
        surfaceRoot,
        blocker.el,
        ...modalPortalRoots(blocker.el, win, surfaceRoot),
        ...referencedModalRoots(surfaceRoot, win),
        focusedOverlayRoot(blocker.el, win),
      ],
      win,
    );
  } else if (modalAmbiguous) {
    roots = outerMostRoots(
      candidates.map((candidate) => candidate.el),
      win,
    );
  } else if (win.document.body) {
    roots = [win.document.body];
  }

  return {
    activeModal: modalAmbiguous
      ? 'Multiple modal layers (stacking order ambiguous)'
      : blocker?.name,
    ...(modalAmbiguous ? { modalAmbiguous: true } : {}),
    focusTrapped,
    modalIsolated,
    isConfirmationTrap: blocker?.isTrap === true,
    blockingLayerKind: blocker?.kind,
    modalElement,
    roots,
    scrollContainers:
      options?.includeScrollContainers === false ? [] : scrollContainersInRoots(roots, win, cache),
  };
}

/**
 * Focus Trap and Modal Focus Guard:
 * Pulls and locks DOM keyboard focus into the active modal dialog or specified modal root.
 * Ensures subsequent Tab, Enter, and keyboard shortcuts don't bleed into background DOM.
 */
export function inPageEnsureModalFocus(modalEl?: Element): boolean {
  if (typeof document === 'undefined') return false;
  let target = modalEl;
  if (!target) {
    const blocker = detectActiveModalBlocker(typeof window !== 'undefined' ? window : undefined);
    if (blocker?.el) {
      target = blocker.el;
    }
  }
  if (!target) return false;

  // Check if current active element is already inside target
  if (composedContains(target, getDeepActiveElement())) {
    return true;
  }

  // Find first focusable element inside the modal (penetrating Shadow DOM)
  const focusable = querySelectorAllDeep(
    'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"], a[href]',
    target,
  );
  for (const el of focusable) {
    if (el instanceof HTMLElement) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        try {
          el.focus();
          return true;
        } catch {}
      }
    }
  }

  // Fallback: focus modal container itself
  if (target instanceof HTMLElement) {
    if (!target.hasAttribute('tabindex')) {
      target.setAttribute('tabindex', '-1');
    }
    try {
      target.focus();
      return true;
    } catch {}
  }
  return false;
}
