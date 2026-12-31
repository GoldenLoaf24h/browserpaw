import type { PageAsset } from 'chrome-mcp-shared';
import { describeAssetSource } from './asset-source';
import {
  composedChildren,
  composedClosest,
  composedParent,
  extractComposedVisibleText,
  isBlockLikeElement,
} from './composed-dom';
import {
  createDomQueryCache,
  getCachedBoundingClientRect,
  getCachedComputedStyle,
  type DomQueryCache,
} from './dom-cache';
import { truncateElementText } from './element-text';
import { INLINE_TEXT_TAGS } from './observation-node-classification';
import { getNativeChoiceLabels } from './pointer-reachability';

export interface SamplingCandidate {
  node: Element;
  tag: string;
  rect: DOMRect;
  isFile: boolean;
  isInteractive: boolean;
  inShadowDom?: boolean;
  isClosedShadowHost?: boolean;
  isSelectOption?: boolean;
  parentSelect?: HTMLSelectElement;
  optionValue?: string;
  optionLabel?: string;
  text?: string;
  isTableStructure?: boolean;
}

export interface PageSamplingResult {
  candidates: SamplingCandidate[];
  assets: PageAsset[];
  assetRegistry: Array<{ kind: string; el: Element; src?: string }>;
  totalOriginalNodes: number;
  scanTruncated?: boolean;
  selectOptionOmissions: Map<HTMLSelectElement, { total: number; shown: number }>;
  virtualizedCount: number;
  virtualizedSummary: Array<{ selector: string; count: number }>;
}

export interface PageSamplingOptions {
  roots: Element[];
  winWidth: number;
  winHeight: number;
  threshold: number;
  scanBudget?: { nodes: number; candidates: number };
  shouldVirtualize: boolean;
  focusForVirtualization: Element | null;
  isExcluded: (element: Element, isRoot?: boolean) => boolean;
  isInteractive: (
    element: Element,
    style: CSSStyleDeclaration,
    parentHasPointer?: boolean,
  ) => boolean;
  isAdOrTrackingElement: (element: Element) => boolean;
  isInformationalNode: (element: Element, children: Element[]) => boolean;
  maxTextLength: number;
  excludeText?: (element: Element) => boolean;
  getShadowRoot: (node: Node | null | undefined) => ShadowRoot | null;
  isInteractiveSvgNode: (
    element: Element,
    style?: CSSStyleDeclaration,
    parentHasPointer?: boolean,
  ) => boolean;
  isCustomElement: (node: Node | null | undefined) => boolean;
  getTableObservationRole: (element: Element) => string | null;
  composedContains: (ancestor: Node | null, descendant: Node | null) => boolean;
  domCache?: DomQueryCache;
}

const DROPPED_TAGS = new Set([
  'script',
  'style',
  'head',
  'meta',
  'link',
  'title',
  'noscript',
  'template',
]);

const SVG_INTERNAL_TAGS = new Set([
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'use',
  'defs',
  'clippath',
  'mask',
  'pattern',
  'text',
  'tspan',
  'g',
]);

const VIRTUALIZATION_PROTECTED_TAGS = new Set([
  'header',
  'nav',
  'footer',
  'dialog',
  'form',
  'main',
]);
const VIRTUALIZATION_PROTECTED_ROLES = new Set([
  'navigation',
  'banner',
  'contentinfo',
  'search',
  'dialog',
  'alertdialog',
  'menu',
  'menubar',
  'tablist',
]);
const FORM_CONTROL_TAGS = new Set(['input', 'select', 'textarea', 'button']);
const FORM_WRAPPER_TAGS = new Set(['label', 'span', 'div']);
const NATIVE_SHADOW_SKIP_TAGS = new Set(['input', 'textarea', 'select']);

function hasFormControlDescendant(children: Element[], depth: number): boolean {
  return children.some(
    (child) =>
      FORM_CONTROL_TAGS.has(child.tagName.toLowerCase()) ||
      (depth > 1 && hasFormControlDescendant(composedChildren(child), depth - 1)),
  );
}

const INTERACTIVE_CONTROL_SELECTOR = [
  'a[href]',
  'button',
  'input:not([type="hidden" i])',
  'select',
  'textarea',
  'summary',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="slider"]',
  '[role="combobox"]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[contenteditable="plaintext-only"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** Normalize dynamic action labels so per-row numbering does not defeat virtualization. */
function normalizeActionLabel(value: string | null | undefined): string {
  return (value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/#+/g, '#');
}

function controlSignature(element: Element): string {
  const tag = (element.tagName || '').toLowerCase();
  const role = (element.getAttribute('role') || '').toLowerCase();
  const type = tag === 'input' ? ((element as HTMLInputElement).type || 'text').toLowerCase() : '';
  const labels = [
    element.getAttribute('aria-label'),
    element.getAttribute('title'),
    element.getAttribute('data-testid'),
    element.getAttribute('data-action'),
    element.getAttribute('name'),
    element.getAttribute('placeholder'),
    element.getAttribute('href'),
    element.getAttribute('value'),
    tag === 'input' &&
    ((element as HTMLInputElement).type === 'button' ||
      (element as HTMLInputElement).type === 'submit' ||
      (element as HTMLInputElement).type === 'reset')
      ? (element as HTMLInputElement).value
      : element.textContent,
  ]
    .map(normalizeActionLabel)
    .filter(Boolean);

  return [tag, role, type, ...new Set(labels)].filter(Boolean).join(':');
}

/**
 * Collect the interactive action set of a row, including open/closed shadow roots.
 * Rows that expose different actions must stay in separate virtualization groups.
 */
function interactiveControlSignature(root: Element): string {
  const signatures: string[] = [];
  const seen = new Set<Element>();

  const visit = (node: Element): void => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (
      (node as HTMLElement).hidden ||
      node.hasAttribute('hidden') ||
      node.getAttribute('aria-hidden') === 'true' ||
      node.hasAttribute('inert')
    ) {
      return;
    }
    try {
      if (node.matches(INTERACTIVE_CONTROL_SELECTOR)) {
        signatures.push(controlSignature(node));
      }
    } catch {}
    for (const child of composedChildren(node)) visit(child);
  };

  visit(root);
  return signatures.sort().join(';');
}

const PROTECTED_LANDMARK_SELECTOR =
  'header, nav, footer, [role="navigation"], [role="banner"], [role="contentinfo"], [role="search"], dialog';

function isProtectedLandmarkNode(element: Element): boolean {
  const tag = (element.tagName || '').toLowerCase();
  if (tag === 'header' || tag === 'nav' || tag === 'footer' || tag === 'dialog') return true;
  const role = (element.getAttribute('role') || '').toLowerCase();
  return role === 'navigation' || role === 'banner' || role === 'contentinfo' || role === 'search';
}

function isProtectedFromVirtualization(
  element: Element,
  focusedAncestors: Set<Element>,
  insideProtectedLandmark: boolean,
  domCache?: DomQueryCache,
): boolean {
  if (insideProtectedLandmark || focusedAncestors.has(element)) return true;
  const tag = (element.tagName || '').toLowerCase();
  if (VIRTUALIZATION_PROTECTED_TAGS.has(tag)) return true;
  const role = (element.getAttribute('role') || '').toLowerCase();
  if (VIRTUALIZATION_PROTECTED_ROLES.has(role)) {
    return true;
  }
  const position = getCachedComputedStyle(element, window, domCache)?.position;
  if (position === 'fixed' || position === 'sticky') return true;
  return false;
}

function structuralChildSignature(element: Element): string {
  const tag = (element.tagName || '').toLowerCase();
  let classSignature = '';
  const rawClass =
    typeof element.className === 'string' ? element.className : element.getAttribute('class') || '';
  if (rawClass.trim()) {
    const parts = rawClass
      .trim()
      .split(/\s+/)
      .filter(
        (part) =>
          !/^(active|selected|hover|focus|current|first|last|odd|even|visible|show|open|hide)$/i.test(
            part,
          ),
      )
      .slice(0, 2)
      .sort()
      .join('.');
    if (parts) classSignature = `.${parts}`;
  }
  const role = element.getAttribute('role');
  const testId = element.getAttribute('data-testid')?.replace(/[-_]\d+$/, '');
  const testIdPart = testId ? `[data-testid*="${testId}"]` : '';
  return role
    ? `${tag}${classSignature}${testIdPart}[role="${role}"]`
    : `${tag}${classSignature}${testIdPart}`;
}

export function samplePage(options: PageSamplingOptions): PageSamplingResult {
  const candidates: SamplingCandidate[] = [];
  const assets: PageAsset[] = [];
  const assetRegistry: Array<{ kind: string; el: Element; src?: string }> = [];
  const selectOptionOmissions = new Map<HTMLSelectElement, { total: number; shown: number }>();
  const virtualizedSummary: Array<{ selector: string; count: number }> = [];
  const domCache = options.domCache ?? createDomQueryCache();
  let totalOriginalNodes = 0;
  let scanTruncated = false;
  const budgetReached = () =>
    options.scanBudget &&
    (totalOriginalNodes >= options.scanBudget.nodes ||
      candidates.length >= options.scanBudget.candidates);
  let assetSequence = 0;
  let virtualizedCount = 0;
  const visited = new Set<Element>();
  const actionSigCache = new WeakMap<Element, string>();
  const focusedAncestors = new Set<Element>();
  for (
    let cur: Element | null = options.focusForVirtualization;
    cur && !focusedAncestors.has(cur);
    cur = composedParent(cur)
  ) {
    focusedAncestors.add(cur);
  }
  const getCachedActionSignature = (el: Element): string => {
    const cached = actionSigCache.get(el);
    if (cached !== undefined) return cached;
    const sig = interactiveControlSignature(el);
    actionSigCache.set(el, sig);
    return sig;
  };

  const pushAsset = (
    kind: PageAsset['kind'],
    element: Element,
    rect: DOMRect,
    src?: string,
    alt?: string,
  ) => {
    if (rect.width < 8 || rect.height < 8 || /^(chrome|moz)-extension:/i.test(src ?? '')) return;
    if (
      rect.bottom < 0 ||
      rect.right < 0 ||
      rect.top > options.winHeight ||
      rect.left > options.winWidth
    ) {
      return;
    }
    assetSequence++;
    assetRegistry.push({ kind, el: element, src });
    assets.push({
      index: assetSequence,
      kind,
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      ...(src ? describeAssetSource(src) : {}),
      ...(alt ? { alt } : {}),
    });
  };

  function traverse(
    node: Element,
    textCovered = false,
    parentHasPointer = false,
    insideShadow = false,
    insideProtectedLandmark = false,
    depth = 0,
  ) {
    if (!node || visited.has(node)) return;
    if (depth > 384 || budgetReached()) {
      scanTruncated = true;
      return;
    }
    if (options.isExcluded(node, false)) return;
    visited.add(node);
    totalOriginalNodes++;

    const tag = (node.tagName || '').toLowerCase();
    if (tag === 'body' || tag === 'html') {
      const style = getCachedComputedStyle(node, window, domCache);
      const nextPointer = style?.cursor === 'pointer' || parentHasPointer;
      const nextProtected = insideProtectedLandmark || isProtectedLandmarkNode(node);
      for (const child of composedChildren(node)) {
        const childInShadow = insideShadow || child.getRootNode?.()?.nodeType === 11;
        traverse(child, textCovered, nextPointer, childInShadow, nextProtected, depth + 1);
      }
      return;
    }

    if (tag === 'option' || DROPPED_TAGS.has(tag)) return;
    let precomputedStyle: CSSStyleDeclaration | null | undefined;
    if (SVG_INTERNAL_TAGS.has(tag)) {
      const insideSvg = Boolean(composedClosest(node, 'svg'));
      if (insideSvg) {
        precomputedStyle = getCachedComputedStyle(node, window, domCache);
        if (!options.isInteractiveSvgNode(node, precomputedStyle ?? undefined, parentHasPointer)) {
          return;
        }
      }
    }
    if (typeof Element !== 'undefined' && !(node instanceof Element)) return;
    if (options.isAdOrTrackingElement(node)) return;
    if (
      (node as HTMLElement).hidden === true ||
      node.hasAttribute('hidden') ||
      node.hasAttribute('inert') ||
      (node as any).inert === true ||
      node.getAttribute('aria-hidden') === 'true'
    ) {
      return;
    }

    const style =
      precomputedStyle !== undefined
        ? precomputedStyle
        : getCachedComputedStyle(node, window, domCache);
    if (!style) return;

    const isFile = tag === 'input' && (node as HTMLInputElement).type === 'file';
    const hasVisibleChoiceLabel =
      style.opacity === '0' && getNativeChoiceLabels(node, window, domCache).length > 0;
    const isSlot = tag === 'slot';
    const isContents = style.display === 'contents' || isSlot;
    if (!isFile) {
      if (style.display === 'none') return;
      if (parseFloat(style.opacity || '1') <= 0 && !hasVisibleChoiceLabel) return;
      if (!isSlot && (style.visibility === 'hidden' || style.visibility === 'collapse')) {
        // CSS visibility:hidden can be overridden by a visibility:visible descendant,
        // so skip indexing this element but continue traversing composed children.
        const hiddenNextPointer = style.cursor === 'pointer' || parentHasPointer;
        const hiddenChildren = NATIVE_SHADOW_SKIP_TAGS.has(tag)
          ? Array.from(node.children)
          : composedChildren(node);
        for (const child of hiddenChildren) {
          const childInShadow = child.getRootNode?.()?.nodeType === 11 || (insideShadow && !isSlot);
          traverse(
            child,
            textCovered,
            hiddenNextPointer,
            childInShadow,
            insideProtectedLandmark,
            depth + 1,
          );
        }
        return;
      }
      if (
        !isContents &&
        !hasVisibleChoiceLabel &&
        typeof (node as any).checkVisibility === 'function'
      ) {
        if (!(node as any).checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
          return;
        }
      }
    }

    const shadowRoot = NATIVE_SHADOW_SKIP_TAGS.has(tag) ? null : options.getShadowRoot(node);
    const rawChildren = NATIVE_SHADOW_SKIP_TAGS.has(tag)
      ? Array.from(node.children)
      : composedChildren(node);
    const effectiveInShadow = insideShadow || node.getRootNode?.()?.nodeType === 11;

    const rect = getCachedBoundingClientRect(node, domCache);
    const isZeroSize = isContents || rect.width <= 0 || rect.height <= 0;
    if (!isFile) {
      if (isZeroSize) {
        if (rawChildren.length === 0 && !shadowRoot) return;
      } else if (
        rect.top > options.winHeight + options.threshold ||
        rect.bottom < -options.threshold ||
        rect.left > options.winWidth + options.threshold ||
        rect.right < -options.threshold
      ) {
        return;
      }
    }

    if (!isZeroSize) {
      if (tag === 'img') {
        const image = node as HTMLImageElement;
        pushAsset(
          'img',
          image,
          rect,
          image.currentSrc || image.src || undefined,
          image.alt || undefined,
        );
      } else if (tag === 'canvas' || tag === 'video') {
        pushAsset(tag, node, rect);
      } else if (assets.length < 40) {
        const background = style.backgroundImage;
        if (background && background !== 'none') {
          const match =
            /(?:^|[\s,(])url\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|((?:\\.|[^()"'\\\s])+))\s*\)/i.exec(
              background,
            );
          const source = match?.[1] ?? match?.[2] ?? match?.[3];
          if (source) pushAsset('bg-image', node, rect, source.replace(/\\(.)/g, '$1'));
        }
      }
    }

    const currentHasPointer = style.cursor === 'pointer';
    const interactive = options.isInteractive(node, style, parentHasPointer);
    const coveredInline =
      textCovered &&
      INLINE_TEXT_TAGS.has(tag) &&
      !node.hasAttribute('role') &&
      !node.hasAttribute('aria-live');
    const informational =
      !interactive &&
      !coveredInline &&
      !isZeroSize &&
      options.isInformationalNode(node, rawChildren);
    const tableRole = options.getTableObservationRole(node);
    const ownInlineText =
      informational && rawChildren.length > 0 && !/^(pre|code|h[1-6]|th)$/.test(tag);
    const text = informational
      ? truncateElementText(
          extractComposedVisibleText(node, {
            maxLen: options.maxTextLength + 1,
            cache: domCache,
            exclude: ownInlineText
              ? (child) =>
                  Boolean(options.excludeText?.(child)) ||
                  (composedParent(child) === node &&
                    isBlockLikeElement(child, window, undefined, domCache))
              : options.excludeText,
          }),
          options.maxTextLength,
        )
      : undefined;
    const isClosedShadowHost =
      options.isCustomElement(node) &&
      shadowRoot === null &&
      (interactive ||
        style.cursor === 'pointer' ||
        node.hasAttribute('aria-label') ||
        node.hasAttribute('role') ||
        (node as HTMLElement).tabIndex >= 0);
    const indexed =
      !isZeroSize &&
      (interactive || isFile || Boolean(text) || isClosedShadowHost || tableRole !== null) &&
      !(interactive && FORM_WRAPPER_TAGS.has(tag) && hasFormControlDescendant(rawChildren, 2));

    if (indexed) {
      candidates.push({
        node,
        tag,
        text,
        rect,
        isFile,
        isInteractive: interactive || isFile || isClosedShadowHost,
        inShadowDom: effectiveInShadow || (isClosedShadowHost ? true : undefined),
        isClosedShadowHost: isClosedShadowHost ? true : undefined,
        isTableStructure: tableRole !== null,
      });
    }

    if (tag === 'select' && (node as HTMLSelectElement).options) {
      const select = node as HTMLSelectElement;
      const enabledOptions = Array.from(select.options).filter(
        (option) => !option.disabled && !composedClosest(option, 'optgroup[disabled]'),
      );
      const shownOptions = enabledOptions.slice(0, 50);
      for (const option of shownOptions) {
        candidates.push({
          node: option,
          tag: 'option',
          rect,
          isFile: false,
          isInteractive: true,
          inShadowDom: effectiveInShadow,
          isSelectOption: true,
          parentSelect: select,
          optionValue: option.value,
          optionLabel: option.label || option.text || option.value,
        });
      }
      if (enabledOptions.length > shownOptions.length) {
        selectOptionOmissions.set(select, {
          total: enabledOptions.length,
          shown: shownOptions.length,
        });
      }
    }

    const nextTextCovered =
      coveredInline ||
      (indexed &&
        (Boolean(text) ||
          tableRole !== null ||
          tag === 'a' ||
          tag === 'button' ||
          tag === 'summary' ||
          /^(button|link|tab|menuitem)$/.test(node.getAttribute('role') ?? '')));
    const nextPointer = currentHasPointer || parentHasPointer;
    const nextProtectedLandmark = insideProtectedLandmark || isProtectedLandmarkNode(node);
    let childrenToTraverse = rawChildren;

    if (
      options.shouldVirtualize &&
      !nextProtectedLandmark &&
      tag !== 'pre' &&
      tag !== 'code' &&
      rawChildren.length >= 4
    ) {
      let containerRect: DOMRect | null = null;
      try {
        const inlineStyle = (node as HTMLElement).style;
        const overflow = `${style.overflowY || inlineStyle?.overflowY || ''} ${style.overflow || inlineStyle?.overflow || ''}`;
        if (/(auto|scroll|hidden|clip)/i.test(overflow)) {
          containerRect = rect;
        }
      } catch {}

      // Phase 1: O(1) structural grouping without walking subtrees.
      const structuralGroups = new Map<string, Element[]>();
      for (const child of rawChildren) {
        const childTag = child.tagName.toLowerCase();
        if (
          DROPPED_TAGS.has(childTag) ||
          /^(br|hr|wbr)$/.test(childTag) ||
          (nextTextCovered && INLINE_TEXT_TAGS.has(childTag)) ||
          child.hasAttribute('hidden') ||
          child.hasAttribute('inert') ||
          child.getAttribute('aria-hidden') === 'true'
        )
          continue;
        const structural = structuralChildSignature(child);
        const group = structuralGroups.get(structural);
        if (group) group.push(child);
        else structuralGroups.set(structural, [child]);
      }

      const folded = new Set<Element>();
      for (const [structural, structuralItems] of structuralGroups) {
        if (structuralItems.length < 4) continue;

        // Pre-check viewport/protection on the structural group before running expensive subtree action signatures.
        const offscreenFlags = new WeakMap<Element, boolean>();
        let candidateOffscreenCount = 0;
        for (const item of structuralItems) {
          if (
            isProtectedFromVirtualization(item, focusedAncestors, nextProtectedLandmark, domCache)
          ) {
            offscreenFlags.set(item, false);
            continue;
          }
          const childRect = getCachedBoundingClientRect(item, domCache);
          if (childRect.width <= 0 || childRect.height <= 0) continue;
          const insideContainer =
            !containerRect ||
            (childRect.bottom >= containerRect.top - 60 &&
              childRect.top <= containerRect.bottom + 60 &&
              childRect.right >= containerRect.left &&
              childRect.left <= containerRect.right);
          const inViewport =
            insideContainer &&
            childRect.bottom >= -60 &&
            childRect.top <= options.winHeight + 100 &&
            childRect.right >= 0 &&
            childRect.left <= options.winWidth;
          const isOffscreen = !inViewport;
          offscreenFlags.set(item, isOffscreen);
          if (isOffscreen) candidateOffscreenCount++;
        }
        if (candidateOffscreenCount < 3) continue;

        // Phase 2: refine only qualifying structural groups by memoized interactive control signature.
        const refinedGroups = new Map<string, Element[]>();
        for (const item of structuralItems) {
          const actions = getCachedActionSignature(item);
          const signature = actions ? `${structural}|actions:${actions}` : structural;
          const group = refinedGroups.get(signature);
          if (group) group.push(item);
          else refinedGroups.set(signature, [item]);
        }

        for (const [signature, items] of refinedGroups) {
          if (items.length < 4) continue;
          const offscreen: Element[] = [];
          for (const item of items) {
            if (offscreenFlags.get(item)) {
              offscreen.push(item);
            }
          }
          if (offscreen.length < 3) continue;
          const foldedItems = offscreen.slice(1);
          for (const item of foldedItems) folded.add(item);
          virtualizedCount += foldedItems.length;
          const parentTag = (node.tagName || '').toLowerCase();
          const parentId = node.id ? `#${node.id}` : '';
          const parentClass =
            typeof node.className === 'string' && node.className.trim()
              ? `.${node.className.trim().split(/\s+/)[0]}`
              : '';
          virtualizedSummary.push({
            selector: `${parentTag}${parentId || parentClass} > ${signature}`,
            count: foldedItems.length,
          });
          const markerRect = getCachedBoundingClientRect(offscreen[0], domCache);
          candidates.push({
            node: items[0],
            tag: 'virtual_marker',
            rect: {
              x: markerRect.x,
              y: markerRect.y,
              top: markerRect.top,
              bottom: markerRect.bottom,
              left: markerRect.left,
              right: markerRect.right,
              width: markerRect.width,
              height: markerRect.height,
            } as DOMRect,
            isFile: false,
            isInteractive: false,
            ...({
              isVirtualMarker: true,
              virtualCount: foldedItems.length,
              virtualSig: signature,
            } as any),
          });
        }
      }
      if (folded.size > 0) {
        childrenToTraverse = rawChildren.filter((child) => !folded.has(child));
      }
    }

    for (const child of childrenToTraverse) {
      if (budgetReached()) {
        scanTruncated = true;
        break;
      }
      const childInShadow =
        Boolean(shadowRoot) ||
        child.getRootNode?.()?.nodeType === 11 ||
        (effectiveInShadow && !isSlot);
      const covered =
        nextTextCovered &&
        !(ownInlineText && isBlockLikeElement(child, window, undefined, domCache));
      traverse(child, covered, nextPointer, childInShadow, nextProtectedLandmark, depth + 1);
    }
  }

  for (const root of options.roots) {
    if (!options.isExcluded(root, true)) {
      const rootInShadow = root.getRootNode?.()?.nodeType === 11;
      const rootProtected = Boolean(composedClosest(root, PROTECTED_LANDMARK_SELECTOR));
      traverse(root, false, false, rootInShadow, rootProtected);
    }
  }

  candidates.sort((a, b) => {
    const deltaY =
      Math.round(a.rect?.y ?? a.rect?.top ?? 0) - Math.round(b.rect?.y ?? b.rect?.top ?? 0);
    if (Math.abs(deltaY) > 4) return deltaY;
    return Math.round(a.rect?.x ?? a.rect?.left ?? 0) - Math.round(b.rect?.x ?? b.rect?.left ?? 0);
  });

  return {
    candidates,
    assets,
    assetRegistry,
    totalOriginalNodes,
    ...(scanTruncated ? { scanTruncated: true } : {}),
    selectOptionOmissions,
    virtualizedCount,
    virtualizedSummary,
  };
}
