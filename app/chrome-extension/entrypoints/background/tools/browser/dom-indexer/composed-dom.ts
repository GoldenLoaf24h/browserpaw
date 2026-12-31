/**
 * Composed-tree DOM primitives shared across perception, extraction, scrolling,
 * occlusion, and locator pipelines.
 *
 * Leaf module with zero imports from sibling indexer files to avoid circular
 * initialization issues inside the bundled in-page engine.
 */
import { getCachedComputedStyle, getSubtreeHiddenCache, type DomQueryCache } from './dom-cache';

const NON_CONTENT_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'head',
  'meta',
  'link',
  'title',
]);

const STANDARD_BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tr',
  'ul',
]);

const BLOCK_DISPLAY_VALUES = new Set([
  'block',
  'flex',
  'grid',
  'list-item',
  'table',
  'table-row',
  'table-caption',
  'flow-root',
]);

const INLINE_DISPLAY_VALUES = new Set([
  'inline',
  'inline-block',
  'inline-flex',
  'inline-grid',
  'inline-table',
  'contents',
]);

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
// Per WHATWG DOM attachShadow(), only these HTML elements and custom elements
// (tag containing '-') can host an author open/closed ShadowRoot.
const SHADOW_HOST_TAGS = new Set([
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'BODY',
  'DIV',
  'FOOTER',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'MAIN',
  'NAV',
  'P',
  'SECTION',
  'SPAN',
  'article',
  'aside',
  'blockquote',
  'body',
  'div',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'main',
  'nav',
  'p',
  'section',
  'span',
]);

let activeShadowRootCache: WeakMap<Element, ShadowRoot | null> | null = null;

/**
 * Memoize `getShadowRoot` lookups across a single synchronous DOM walk so
 * `chrome.dom.openOrClosedShadowRoot` is not crossed repeatedly for the same host.
 */
export function withShadowRootCache<T>(fn: () => T): T {
  if (activeShadowRootCache) return fn();
  activeShadowRootCache = new WeakMap<Element, ShadowRoot | null>();
  try {
    return fn();
  } finally {
    activeShadowRootCache = null;
  }
}

/**
 * Pierce open or closed ShadowRoot using chrome.dom.openOrClosedShadowRoot when available,
 * falling back to native el.shadowRoot.
 */
export function getShadowRoot(node: Node | null | undefined): ShadowRoot | null {
  if (!node || node.nodeType !== 1) return null;
  const element = node as Element;
  if (activeShadowRootCache) {
    const cached = activeShadowRootCache.get(element);
    if (cached !== undefined) return cached;
  }
  const openRoot = element.shadowRoot;
  if (openRoot) {
    activeShadowRootCache?.set(element, openRoot);
    return openRoot;
  }
  let resolved: ShadowRoot | null = null;
  const tag = element.tagName || '';
  const namespace = element.namespaceURI;
  if (
    (!namespace || namespace === HTML_NAMESPACE) &&
    (SHADOW_HOST_TAGS.has(tag) || tag.indexOf('-') !== -1)
  ) {
    try {
      const openOrClosed =
        typeof chrome !== 'undefined' ? chrome?.dom?.openOrClosedShadowRoot : undefined;
      if (openOrClosed) {
        resolved = openOrClosed(element as HTMLElement) || null;
      }
    } catch {}
  }
  activeShadowRootCache?.set(element, resolved);
  return resolved;
}

/**
 * Check if a node is an autonomous or customized Web Component custom element.
 */
export function isCustomElement(node: Node | null | undefined): boolean {
  if (!node || (typeof Element !== 'undefined' && !(node instanceof Element))) return false;
  const tag = ((node as Element).tagName || '').toLowerCase();
  return tag.includes('-') || Boolean((node as Element).getAttribute?.('is'));
}

/**
 * Resolve parent element in the flat/composed tree, crossing <slot> projections
 * and open/closed ShadowRoot host boundaries.
 */
export function composedParent(element: Element | null): Element | null {
  if (!element) return null;
  if ((element as any).assignedSlot) return (element as any).assignedSlot;
  if (element.parentElement) return element.parentElement;
  const root = element.getRootNode ? element.getRootNode() : null;
  if (root && root.nodeType === 11 && (root as ShadowRoot).host) {
    return (root as ShadowRoot).host as Element;
  }
  const parentNode = element.parentNode;
  if (parentNode && parentNode.nodeType === 11 && (parentNode as ShadowRoot).host) {
    return (parentNode as ShadowRoot).host as Element;
  }
  return null;
}

/**
 * Resolve direct element children in the flat/composed tree.
 * - For <slot>: returns flattened assigned elements when present, else fallback children.
 * - For a shadow host: returns shadow root children.
 * - Otherwise: returns light-DOM element children.
 */
export function composedChildren(element: Element): Element[] {
  if (!element) return [];
  if (element.tagName.toUpperCase() === 'SLOT') {
    try {
      const slot = element as HTMLSlotElement;
      const assignedNodes =
        typeof slot.assignedNodes === 'function' ? slot.assignedNodes({ flatten: true }) : null;
      if (assignedNodes && assignedNodes.length > 0) {
        return typeof slot.assignedElements === 'function'
          ? slot.assignedElements({ flatten: true })
          : (assignedNodes.filter((n) => n.nodeType === 1) as Element[]);
      }
    } catch {}
    return Array.from(element.children || []) as Element[];
  }
  const container = getShadowRoot(element) || element;
  return Array.from(container.children || []) as Element[];
}

/**
 * Resolve direct child nodes (elements + text) in the flat/composed tree.
 */
export function composedChildNodes(node: Node): Node[] {
  if (!node) return [];
  if (node.nodeType === 1) {
    const el = node as Element;
    if (el.tagName.toUpperCase() === 'SLOT') {
      try {
        const assigned = (el as HTMLSlotElement).assignedNodes?.({ flatten: true }) || [];
        if (assigned.length > 0) return assigned;
      } catch {}
      return Array.from(el.childNodes || []);
    }
    const shadow = getShadowRoot(el);
    if (shadow) return Array.from(shadow.childNodes || []);
  }
  return Array.from(node.childNodes || []);
}

/**
 * Resolve the nearest containing Element for any Node (including Text nodes
 * directly mounted under a ShadowRoot or slotted into a <slot>).
 */
export function composedContainingElement(node: Node | null): Element | null {
  if (!node) return null;
  if (typeof Element !== 'undefined' && node instanceof Element) return node;
  if ((node as any).assignedSlot) return (node as any).assignedSlot as Element;
  if ((node as any).parentElement) return (node as any).parentElement as Element;
  const parent = node.parentNode;
  if (parent) {
    if (typeof Element !== 'undefined' && parent instanceof Element) return parent;
    if (parent.nodeType === 11 && (parent as ShadowRoot).host) {
      return (parent as ShadowRoot).host as Element;
    }
  }
  return null;
}

/**
 * Checks whether an ancestor node contains a descendant across open/closed
 * ShadowRoot and <slot> boundaries.
 */
export function composedContains(ancestor: Node | null, descendant: Node | null): boolean {
  if (!ancestor || !descendant) return false;
  if (ancestor === descendant) return true;
  if (descendant.parentNode === ancestor) return true;
  let cur: Element | null = composedContainingElement(descendant);
  const seen = new Set<Element>();
  while (cur && !seen.has(cur)) {
    if (cur === ancestor) return true;
    seen.add(cur);
    cur = composedParent(cur);
  }
  return false;
}

/**
 * Shadow- and slot-piercing equivalent of Element.prototype.closest().
 */
export function composedClosest(element: Element | null, selector: string): Element | null {
  if (!element || !selector) return null;
  let cur: Element | null = element;
  const seen = new Set<Element>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    try {
      if (typeof cur.matches === 'function' && cur.matches(selector)) {
        return cur;
      }
    } catch {}
    cur = composedParent(cur);
  }
  return null;
}

export function isDisabledInComposedTree(
  element: Element,
  inherited = new WeakMap<Element, boolean>(),
): boolean {
  if (element.matches?.(':disabled') || element.hasAttribute('disabled')) return true;
  const trail = new Set<Element>();
  let disabled = false;
  for (let node: Element | null = element; node && !trail.has(node); node = composedParent(node)) {
    const cached = inherited.get(node);
    if (cached !== undefined) {
      disabled = cached;
      break;
    }
    trail.add(node);
    if (
      node.getAttribute('aria-disabled')?.trim().toLowerCase() === 'true' ||
      node.hasAttribute('inert')
    ) {
      disabled = true;
      break;
    }
  }
  for (const node of trail) inherited.set(node, disabled);
  return disabled;
}

/**
 * Check whether an element or any of its composed ancestors hides it from layout/assistive perception.
 * Respects CSS visibility inheritance semantics: only the element's own computed `visibility`
 * determines hidden/collapse (since a descendant can override `visibility: visible`), whereas
 * `display: none`, `opacity <= 0`, `[hidden]`, `[inert]`, and `aria-hidden="true"` propagate down.
 */
export function isElementHiddenInComposedTree(
  el: Element | null,
  win?: Window | null,
  options?: { checkAriaHidden?: boolean; checkOpacity?: boolean; cache?: DomQueryCache },
): boolean {
  if (!el) return true;
  const view =
    win || el.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
  const checkAriaHidden = options?.checkAriaHidden !== false;
  const checkOpacity = options?.checkOpacity !== false;
  const cache = options?.cache;

  const ownStyle = getCachedComputedStyle(el, view, cache);
  if (ownStyle && (ownStyle.visibility === 'hidden' || ownStyle.visibility === 'collapse')) {
    return true;
  }

  const subtreeHiddenMap = cache
    ? getSubtreeHiddenCache(cache, checkAriaHidden, checkOpacity)
    : null;

  let cur: Element | null = el;
  const seen = new Set<Element>();
  const trail: Element[] = [];
  let hidden = false;

  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (subtreeHiddenMap && subtreeHiddenMap.has(cur)) {
      hidden = subtreeHiddenMap.get(cur) === true;
      break;
    }
    trail.push(cur);
    if (
      (cur as HTMLElement).hidden === true ||
      cur.hasAttribute?.('hidden') ||
      (cur as any).inert === true ||
      cur.hasAttribute?.('inert') ||
      (checkAriaHidden && cur.getAttribute?.('aria-hidden')?.trim().toLowerCase() === 'true')
    ) {
      hidden = true;
      break;
    }
    const style = cur === el ? ownStyle : getCachedComputedStyle(cur, view, cache);
    if (style) {
      if (style.display === 'none') {
        hidden = true;
        break;
      }
      if (checkOpacity && style.opacity !== '' && Number.parseFloat(style.opacity) <= 0) {
        hidden = true;
        break;
      }
    }
    cur = composedParent(cur);
  }
  if (subtreeHiddenMap) {
    for (let index = 0; index < trail.length; index++) {
      subtreeHiddenMap.set(trail[index], hidden);
    }
  }
  return hidden;
}

/**
 * Returns true if the element creates a visual block boundary (standard block HTML tags,
 * block/flex/grid/list-item CSS display, or non-inline custom elements).
 */
export function isBlockLikeElement(
  el: Element,
  win?: Window | null,
  precomputedStyle?: CSSStyleDeclaration | null,
  cache?: DomQueryCache,
): boolean {
  const tag = (el.tagName || '').toLowerCase();
  if (STANDARD_BLOCK_TAGS.has(tag)) return true;
  const view =
    win || el.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
  let display = (precomputedStyle?.display || '').toLowerCase();
  if (!display) {
    const style = getCachedComputedStyle(el, view, cache);
    display = (style?.display || '').toLowerCase();
  }
  if (BLOCK_DISPLAY_VALUES.has(display)) return true;
  if (isCustomElement(el) && !INLINE_DISPLAY_VALUES.has(display)) {
    return true;
  }
  return false;
}

export interface ComposedVisibleTextOptions {
  maxLen?: number;
  exclude?: (element: Element) => boolean;
  alternative?: (element: Element) => string | undefined;
  maxNodes?: number;
  includeSvgTitle?: boolean;
  includeHidden?: boolean;
  skipAriaHidden?: boolean;
  stripPua?: boolean;
  /**
   * When true and a shadow root contains no <slot> elements, also inspect unvisited
   * light-DOM children so semantic light-DOM fallbacks in slotless hosts are not lost.
   */
  fallbackLightDomWithoutSlot?: boolean;
  cache?: DomQueryCache;
}

interface VisibleTextRange {
  start: number;
  end: number;
}

interface VisibleTextIndexLimits {
  maxNodes: number;
  maxCharacters: number;
  maxCandidates: number;
  candidatesOnly?: boolean;
  isCandidate(element: Element): boolean;
}

interface VisibleTextBranch {
  children: ArrayLike<Node>;
  lightChildren?: NodeListOf<ChildNode>;
  cursor: number;
  insideSvg: boolean;
  visibilityHidden: boolean;
  block?: boolean;
  ownTextElement?: HTMLElement;
  beforeCount?: number;
  range?: VisibleTextRange;
}

function collectComposedVisibleText(
  root: Node,
  options: ComposedVisibleTextOptions,
  limits?: VisibleTextIndexLimits,
): { text: string; ranges: Map<Element, VisibleTextRange> } | null {
  const maxLen = options.maxLen ?? 0;
  const includeSvgTitle = options.includeSvgTitle === true;
  const includeHidden = options.includeHidden === true;
  const skipAriaHidden = options.skipAriaHidden !== false;
  const stripPua = options.stripPua !== false;
  const fallbackLightDomWithoutSlot = options.fallbackLightDomWithoutSlot === true;
  const cache = options.cache;

  const ownerDoc = root.nodeType === 9 ? (root as Document) : root.ownerDocument;
  const view = ownerDoc?.defaultView || (typeof window !== 'undefined' ? window : null);

  const visited = new Set<Node>();
  const ranges = new Map<Element, VisibleTextRange>();
  const stack: VisibleTextBranch[] = [];
  const parts: string[] = [];
  let nodesVisited = 0;
  let charCount = 0;
  let normalizedLength = 0;
  let trailingSpace = false;

  const inspectNodeVisibility = (
    el: Element,
    parentVisibilityHidden: boolean,
  ): { pruneSubtree: boolean; visibilityHidden: boolean; style: CSSStyleDeclaration | null } => {
    if (includeHidden) {
      return { pruneSubtree: false, visibilityHidden: false, style: null };
    }
    if (
      (el as HTMLElement).hidden === true ||
      el.hasAttribute?.('hidden') ||
      (el as any).inert === true ||
      el.hasAttribute?.('inert') ||
      (skipAriaHidden && el.getAttribute?.('aria-hidden')?.trim().toLowerCase() === 'true')
    ) {
      return { pruneSubtree: true, visibilityHidden: true, style: null };
    }
    const style = getCachedComputedStyle(el, view, cache);
    if (style) {
      if (style.display === 'none') {
        return { pruneSubtree: true, visibilityHidden: true, style };
      }
      if (style.opacity !== '' && Number.parseFloat(style.opacity) <= 0) {
        return { pruneSubtree: true, visibilityHidden: true, style };
      }
      if (style.visibility === 'hidden' || style.visibility === 'collapse') {
        return { pruneSubtree: false, visibilityHidden: true, style };
      }
      if (style.visibility === 'visible') {
        return { pruneSubtree: false, visibilityHidden: false, style };
      }
    }
    return { pruneSubtree: false, visibilityHidden: parentVisibilityHidden, style };
  };

  const pushChunk = (raw: string) => {
    if (!raw || limits?.candidatesOnly) return;
    if (!limits) {
      let chunk = raw.replace(stripPua ? /[\s\uE000-\uF8FF]+/g : /\s+/g, ' ');
      if ((!charCount || trailingSpace) && chunk.startsWith(' ')) chunk = chunk.slice(1);
      if (!chunk) return;
      charCount += chunk.length;
      trailingSpace = chunk.endsWith(' ');
      parts.push(chunk);
      return;
    }
    charCount += raw.length;
    if (charCount > limits.maxCharacters) return;
    let chunk = raw.replace(/[\s\uE000-\uF8FF]+/g, ' ');
    if (trailingSpace && chunk[0] === ' ') chunk = chunk.slice(1);
    if (!chunk) return;
    parts.push(chunk);
    normalizedLength += chunk.length;
    trailingSpace = chunk.endsWith(' ');
  };

  const visit = (node: Node, insideSvg: boolean, visibilityHidden: boolean): void => {
    nodesVisited++;
    if (visited.has(node)) return;
    visited.add(node);

    if (node.nodeType === 3) {
      if (visibilityHidden || limits?.candidatesOnly) return;
      const val = node.textContent || '';
      if (val) pushChunk(val);
      return;
    }

    if (node.nodeType === 11 || node.nodeType === 9) {
      stack.push({ children: node.childNodes, cursor: 0, insideSvg, visibilityHidden });
      return;
    }

    if (node.nodeType !== 1) return;

    const el = node as Element;
    if (el !== root && options.exclude?.(el)) return;
    const tag = (el.tagName || '').toLowerCase();

    if (tag === 'title') {
      if (includeSvgTitle && insideSvg && !visibilityHidden) {
        const val = (el.textContent || '').trim();
        if (val) pushChunk(` ${val} `);
      }
      return;
    }

    if (NON_CONTENT_TAGS.has(tag)) return;
    const vis = inspectNodeVisibility(el, visibilityHidden);
    if (vis.pruneSubtree) return;
    if (el !== root && !vis.visibilityHidden && options.alternative) {
      const replacement = options.alternative(el);
      if (replacement !== undefined) {
        if (replacement) pushChunk(' ' + replacement + ' ');
        return;
      }
    }

    if (tag === 'br') {
      if (!vis.visibilityHidden) pushChunk(' ');
      return;
    }

    const nextInsideSvg = insideSvg || tag === 'svg';
    const range =
      limits && !vis.visibilityHidden && limits.isCandidate(el)
        ? { start: normalizedLength, end: normalizedLength }
        : undefined;
    if (range) ranges.set(el, range);

    if (tag === 'slot') {
      let assigned: Node[] = [];
      try {
        if (typeof (el as HTMLSlotElement).assignedNodes === 'function') {
          assigned = (el as HTMLSlotElement).assignedNodes({ flatten: true });
        }
      } catch {}
      stack.push({
        children: assigned.length > 0 ? assigned : el.childNodes,
        cursor: 0,
        insideSvg: nextInsideSvg,
        visibilityHidden: vis.visibilityHidden,
        range,
      });
      return;
    }

    const block = isBlockLikeElement(el, view, vis.style, cache);
    if (block && charCount > 0) pushChunk(' ');

    const shadow = getShadowRoot(el);
    stack.push({
      children: shadow?.childNodes ?? el.childNodes,
      lightChildren:
        shadow && fallbackLightDomWithoutSlot && !shadow.querySelector?.('slot')
          ? el.childNodes
          : undefined,
      cursor: 0,
      insideSvg: nextInsideSvg,
      visibilityHidden: vis.visibilityHidden,
      block,
      ownTextElement:
        !shadow && !vis.visibilityHidden && !limits?.candidatesOnly
          ? (el as HTMLElement)
          : undefined,
      beforeCount: charCount,
      range,
    });
  };

  const exceedsLimits = () =>
    limits &&
    (charCount > limits.maxCharacters ||
      ranges.size > limits.maxCandidates ||
      nodesVisited > limits.maxNodes);

  visit(root, false, false);
  while (stack.length > 0) {
    if (exceedsLimits() || (options.maxNodes !== undefined && nodesVisited > options.maxNodes))
      return null;
    const branch = stack[stack.length - 1];
    const child =
      branch.cursor < branch.children.length
        ? branch.children[branch.cursor]
        : branch.lightChildren?.[branch.cursor - branch.children.length];
    if (child) {
      if (maxLen > 0 && charCount >= maxLen + Number(trailingSpace)) {
        branch.cursor = branch.children.length + (branch.lightChildren?.length ?? 0);
      } else {
        branch.cursor++;
        visit(child, branch.insideSvg, branch.visibilityHidden);
      }
      continue;
    }

    stack.pop();
    const ownTextElement = branch.ownTextElement;
    // jsdom does not back innerText with child Text nodes; own-property check avoids native reflow.
    if (
      ownTextElement &&
      charCount === branch.beforeCount &&
      Object.prototype.hasOwnProperty.call(ownTextElement, 'innerText')
    ) {
      const ownInnerText = ownTextElement.innerText;
      if (typeof ownInnerText === 'string') {
        pushChunk(ownInnerText);
      }
    }
    if (branch.block && charCount > 0) pushChunk(' ');
    if (branch.range) branch.range.end = normalizedLength;
  }

  if (exceedsLimits()) return null;
  let text = parts.join('');
  if (limits) return { text, ranges };
  if (stripPua) {
    text = text.replace(/[\uE000-\uF8FF]/g, ' ');
  }
  text = text.replace(/\s+/g, ' ').trim();
  return { text: maxLen > 0 ? text.slice(0, maxLen) : text, ranges };
}

/**
 * Extract clean visible text from a subtree across Shadow DOM and <slot> boundaries.
 * Never leaks <style>, <script>, <noscript>, <template>, or hidden descendant text.
 */
export function extractComposedVisibleText(
  root: Node | null | undefined,
  options: ComposedVisibleTextOptions = {},
): string {
  if (!root) return '';
  const maxLen = options.maxLen ?? 0;
  const rawCache = options.cache;
  const cache =
    rawCache && typeof rawCache === 'object' && rawCache.visibleText ? rawCache : undefined;
  const isDefaultOptions =
    !options.exclude &&
    !options.alternative &&
    options.maxNodes === undefined &&
    !options.includeSvgTitle &&
    !options.includeHidden &&
    options.skipAriaHidden !== false &&
    options.stripPua !== false &&
    !options.fallbackLightDomWithoutSlot;

  if (root.nodeType === 1) {
    const el = root as Element;
    if (cache && isDefaultOptions) {
      const cached = cache.visibleText.get(el);
      if (cached !== undefined) {
        return maxLen > 0 && cached.length > maxLen ? cached.slice(0, maxLen) : cached;
      }
    }

    // Fast path for leaf elements (no child elements, no shadow root, not <slot>):
    // avoids allocating visited Set, ranges Map, stack, and block-layout checks.
    if (el.childElementCount === 0 && !getShadowRoot(el)) {
      const tag = (el.tagName || '').toLowerCase();
      if (tag !== 'slot' && tag !== 'title') {
        if (NON_CONTENT_TAGS.has(tag) || tag === 'br') {
          if (cache && isDefaultOptions) cache.visibleText.set(el, '');
          return '';
        }
        const includeHidden = options.includeHidden === true;
        const skipAriaHidden = options.skipAriaHidden !== false;
        let hidden = false;
        if (!includeHidden) {
          if (
            (el as HTMLElement).hidden === true ||
            el.hasAttribute?.('hidden') ||
            (el as any).inert === true ||
            el.hasAttribute?.('inert') ||
            (skipAriaHidden && el.getAttribute?.('aria-hidden')?.trim().toLowerCase() === 'true')
          ) {
            hidden = true;
          } else {
            const view =
              el.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
            const style = getCachedComputedStyle(el, view, cache);
            if (
              style &&
              (style.display === 'none' ||
                style.visibility === 'hidden' ||
                style.visibility === 'collapse' ||
                (style.opacity !== '' && Number.parseFloat(style.opacity) <= 0))
            ) {
              hidden = true;
            }
          }
        }
        if (hidden) {
          if (cache && isDefaultOptions) cache.visibleText.set(el, '');
          return '';
        }
        let raw = el.textContent || '';
        if (
          !raw &&
          Object.prototype.hasOwnProperty.call(el, 'innerText') &&
          typeof (el as HTMLElement).innerText === 'string'
        ) {
          raw = (el as HTMLElement).innerText;
        }
        if (options.stripPua !== false) {
          raw = raw.replace(/[\uE000-\uF8FF]/g, ' ');
        }
        const normalized = raw.replace(/\s+/g, ' ').trim();
        if (cache && isDefaultOptions) cache.visibleText.set(el, normalized);
        return maxLen > 0 && normalized.length > maxLen ? normalized.slice(0, maxLen) : normalized;
      }
    }

    if (cache && isDefaultOptions && maxLen === 0) {
      const full = collectComposedVisibleText(el, options)?.text ?? '';
      cache.visibleText.set(el, full);
      return full;
    }
  }

  return collectComposedVisibleText(root, options)?.text ?? '';
}

export function indexComposedVisibleText(
  root: Node,
  cache: DomQueryCache,
  limits: VisibleTextIndexLimits,
) {
  return collectComposedVisibleText(root, { cache }, limits);
}
