import type { IndexedElement, ScrollInfo } from 'chrome-mcp-shared';
import { observationPriority } from '@/utils/observation-priority';
import { resolveAriaRole } from './dom-indexer/aria-roles';
import {
  composedClosest,
  composedContains,
  composedParent,
  getShadowRoot,
} from './dom-indexer/composed-dom';
import { getDeepActiveElement } from './dom-indexer/composed-focus';
import { querySelectorAllDeep } from './dom-indexer/deep-query';
import { getSameRootReference } from './dom-indexer/element-references';
import {
  observationFocusScope,
  readFormObservationMetadata,
  withinObservationFocusScope,
} from './dom-indexer/form-observation';
import { isSensitiveFieldDescriptor } from './dom-indexer/input-value-preview';
import {
  adoptReplacedIndex,
  findIndexedElement,
  indexElement,
  pruneDetachedIndices,
  safeClickPointWeakMap,
  setElementSemanticSignature,
} from './dom-indexer/index-state';
import { computeSemanticSignatures } from './dom-indexer/semantic-refs';
import { buildScopedScrollInfo, computeInteractionScope } from './dom-indexer/modal-scope';
import { createDomQueryCache } from './dom-indexer/dom-cache';
import {
  deepElementFromPoint,
  getNativeChoiceLabels,
  isNativeCheckable,
  probeElementPointerReachability,
  probeNativeChoiceLabel,
  probeTargetPoint,
} from './dom-indexer/pointer-reachability';
import {
  buildTableObservation,
  createTableObservationCache,
  getTableObservationRole,
  hasDirectTableAction,
  isPresentationalNativeTable,
} from './dom-indexer/table-observation';

/**
 * BrowserPaw Ultrafast Atomic DOM Snapshot & Perception Engine
 *
 * Single-pass TreeWalker traversal, WeakMap metric caching, native checkVisibility,
 * and code-owned WeakMap/Map node identity registry (`window.__pawFast` / `window.__clawFast`).
 *
 * Bounded by a 250 unique-element budget and 6000 text characters.
 */

export interface FastSnapshotOptions {
  legacyVisibility?: boolean;
  selector?: string;
  scope?: string;
  exclude?: string | string[];
  viewportThreshold?: number;
  viewportOnly?: boolean;
  activeViewportOnly?: boolean;
  mainOnly?: boolean;
  isolateModal?: boolean;
  limit?: number;
  maxTextLength?: number;
}

export interface FastAction {
  id: string;
  node?: number;
  domId?: string;
  role?: string;
  label: string;
  rect?: { x: number; y: number; w: number; h: number };
  kind: 'click' | 'fill' | 'select' | 'scroll' | 'wait';
  value?: string;
  current_value?: string;
  checked?: string;
  selected?: string;
  expanded?: string;
  invalid?: boolean;
  invalidReason?: string;
  validationMessage?: string;
  required?: boolean;
  valid?: boolean;
  ariaInvalid?: string;
  errormessage?: string;
  description?: string;
  focused?: boolean;
  withinFocusScope?: boolean;
  delta?: number;
  containerIndex?: number;
  /** Durable semantic signature (`role::normalizedName::nth`) for ref recovery. */
  semanticRef?: string;
}

export interface FastSnapshotResult {
  url: string;
  title: string;
  w: number;
  h: number;
  text: string;
  scroll: { y: number; height: number };
  scrollInfo?: ScrollInfo;
  actions: FastAction[];
  structuralElements?: IndexedElement[];
  marker: any[];
  page_key: any[];
  guards: Record<string | number, any>;
  omitted_actions: number;
  omitted_elements?: number;
  selectorMatched?: boolean;
  textTruncated?: boolean;
  omitted_text?: number;
  activeModal?: string;
  modalIsolated?: boolean;
}

export interface PawFastCache {
  ids: WeakMap<Element, number>;
  nodes: Map<number, Element>;
  actionElements?: Map<string | number, Element>;
  next: number;
  pageKey?: () => any[];
  guard?: (e: Element | null | undefined) => any[] | null;
  snapshot?: (options?: FastSnapshotOptions) => FastSnapshotResult | null;
}

export function inPageValidateObservedGuard(
  index: number,
  expected: unknown[],
  // Optional, additive metadata only: a remounted node with the same semantic
  // signature still fails the strict guard here. Semantic recovery is a separate
  // explicit path; relaxing this check would let a replacement node slip through.
  semanticRef?: string,
): boolean {
  void semanticRef;
  const cache = getPawFastCache();
  const actual = cache.guard?.(findIndexedElement(index));
  return (
    Array.isArray(expected) &&
    expected.length >= 3 &&
    Array.isArray(actual) &&
    JSON.stringify(actual) === JSON.stringify(expected)
  );
}

const MAX_SELECT_ACTIONS_PER_ELEMENT = 50;

export function getPawFastCache(): PawFastCache {
  const g = globalThis as any;
  if (!g.__pawFast && !g.__clawFast) {
    const cache: PawFastCache = {
      ids: new WeakMap<Element, number>(),
      nodes: new Map<number, Element>(),
      actionElements: new Map<string | number, Element>(),
      next: 1,
    };
    g.__pawFast = cache;
    g.__clawFast = cache;
  } else if (!g.__pawFast && g.__clawFast) {
    g.__pawFast = g.__clawFast;
  } else if (g.__pawFast && !g.__clawFast) {
    g.__clawFast = g.__pawFast;
  }
  const active = g.__pawFast as PawFastCache;
  if (!active.actionElements) {
    active.actionElements = new Map<string | number, Element>();
  }
  return active;
}

export const getClawFastCache = getPawFastCache;

// Module-scoped ephemeral DOM cache for single snapshot pass (Nanobrowser pattern)
const DOM_CACHE = {
  boundingRects: new WeakMap<Element, DOMRect>(),
  computedStyles: new WeakMap<Element, CSSStyleDeclaration>(),
  clearCache: () => {
    DOM_CACHE.boundingRects = new WeakMap();
    DOM_CACHE.computedStyles = new WeakMap();
  },
};

function getCachedBoundingRect(element: Element): DOMRect {
  let rect = DOM_CACHE.boundingRects.get(element);
  if (!rect) {
    rect = element.getBoundingClientRect();
    DOM_CACHE.boundingRects.set(element, rect);
  }
  return rect;
}

function getCachedComputedStyle(element: Element): CSSStyleDeclaration {
  let style = DOM_CACHE.computedStyles.get(element);
  if (!style) {
    style = window.getComputedStyle(element);
    DOM_CACHE.computedStyles.set(element, style);
  }
  return style;
}

/**
 * Get native value setter by climbing the element's actual prototype chain.
 * Essential for React 16-19 and Vue 3 controlled inputs where value setter is intercepted.
 */
export function getNativeValueSetter(
  element: HTMLInputElement | HTMLTextAreaElement,
): ((v: string) => void) | null {
  if (!element || typeof element !== 'object') return null;
  let proto = Object.getPrototypeOf(element);
  while (proto) {
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc?.set) {
      return desc.set;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return null;
}

/**
 * Execute ultrafast atomic snapshot of visible DOM interactive elements and body text.
 */
export function clearFastSnapshotMetrics(): void {
  DOM_CACHE.clearCache();
}

export function fastSnapshot(options?: FastSnapshotOptions): FastSnapshotResult | null {
  if (typeof document === 'undefined' || !document.body) return null;

  DOM_CACHE.clearCache();
  try {
    (globalThis as any)[Symbol.for('__browser_use_last_snapshot_type__')] = 'fast';
    const tableObservationCache = createTableObservationCache();
    const scopeDomCache = createDomQueryCache();
    scopeDomCache.rects = DOM_CACHE.boundingRects;
    scopeDomCache.styles = DOM_CACHE.computedStyles as WeakMap<Element, CSSStyleDeclaration | null>;

    pruneDetachedIndices();
    const cache = getClawFastCache();

    const identity = (e: Element): number => {
      if (!cache.ids.has(e)) {
        cache.ids.set(e, cache.next++);
      }
      const id = cache.ids.get(e)!;
      cache.nodes.set(id, e);
      return id;
    };

    // Clean up detached nodes to prevent memory leaks on SPA re-renders
    for (const [id, e] of cache.nodes) {
      if (!e.isConnected) {
        cache.nodes.delete(id);
      }
    }
    cache.actionElements?.clear();

    const fastActiveElement = getDeepActiveElement();
    const targetSelector = options?.scope || options?.selector;
    const isolateModal = options?.isolateModal !== false;
    const interactionScope = computeInteractionScope(window, {
      explicitScope: Boolean(targetSelector) || !isolateModal,
      cache: scopeDomCache,
    });
    const focusScope = isolateModal
      ? (interactionScope.modalElement ?? observationFocusScope(fastActiveElement))
      : observationFocusScope(fastActiveElement);

    const safe = (e: any): boolean => !['password', 'file', 'hidden'].includes(e.type);

    const hiddenByAncestorMemo = new WeakMap<Element, boolean>();
    const hiddenByAncestor = (element: Element): boolean => {
      const cached = hiddenByAncestorMemo.get(element);
      if (cached !== undefined) return cached;
      const path: Element[] = [];
      const seen = new Set<Element>();
      let hidden = false;
      for (
        let node: Element | null = element;
        node && !seen.has(node);
        node = composedParent(node)
      ) {
        const nodeCached = hiddenByAncestorMemo.get(node);
        if (nodeCached !== undefined) {
          hidden = nodeCached;
          break;
        }
        seen.add(node);
        path.push(node);
        if (
          node.getAttribute('aria-hidden') === 'true' ||
          node.hasAttribute('inert') ||
          (node as HTMLElement).inert === true
        ) {
          hidden = true;
          break;
        }
      }
      for (const node of path) hiddenByAncestorMemo.set(node, hidden);
      return hidden;
    };

    const styleHiddenAncestorMemo = new WeakMap<Element, boolean>();
    const isStyleHiddenByAncestor = (element: Element): boolean => {
      const cached = styleHiddenAncestorMemo.get(element);
      if (cached !== undefined) return cached;
      const path: Element[] = [];
      const seen = new Set<Element>();
      let hidden = false;
      for (
        let current: Element | null = element;
        current && !seen.has(current);
        current = composedParent(current)
      ) {
        const nodeCached = styleHiddenAncestorMemo.get(current);
        if (nodeCached !== undefined) {
          hidden = nodeCached;
          break;
        }
        seen.add(current);
        path.push(current);
        const style = getCachedComputedStyle(current);
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          parseFloat(style.opacity || '1') === 0
        ) {
          hidden = true;
          break;
        }
      }
      for (const node of path) styleHiddenAncestorMemo.set(node, hidden);
      return hidden;
    };

    const visibleMemo = new WeakMap<Element, boolean>();
    const visible = (e: Element | null): boolean => {
      if (!e) return false;
      const cached = visibleMemo.get(e);
      if (cached !== undefined) return cached;
      let result: boolean;
      if (hiddenByAncestor(e)) {
        result = false;
      } else if (getNativeChoiceLabels(e, window).length > 0) {
        const rect = getCachedBoundingRect(e);
        result = rect.width > 0 && rect.height > 0;
      } else if (options?.legacyVisibility || typeof (e as any).checkVisibility !== 'function') {
        if (isStyleHiddenByAncestor(e)) {
          result = false;
        } else {
          const r = getCachedBoundingRect(e);
          result = r.width > 0 && r.height > 0;
        }
      } else {
        result = Boolean(
          (e as any).checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
        );
      }
      visibleMemo.set(e, result);
      return result;
    };

    const name = (e: Element | null, seen = new Set<Element>()): string => {
      if (!e || seen.has(e)) return '';
      seen.add(e);
      const referenced = (e.getAttribute('aria-labelledby') || '')
        .split(/\s+/)
        .filter(Boolean)
        .map((id) => name(getSameRootReference(e, id), seen))
        .filter(Boolean)
        .join(' ');
      if (referenced) return referenced;
      const ariaLabel = e.getAttribute('aria-label');
      if (ariaLabel) return ariaLabel;
      const labels = [...((e as any).labels || [])]
        .map((l: Element) => name(l, seen))
        .filter(Boolean)
        .join(' ');
      if (labels) return labels;
      if (['button', 'submit', 'reset'].includes((e as any).type)) {
        const v = (e as HTMLInputElement).value;
        if (v) return v;
      }
      const alt = e.getAttribute('alt');
      if (alt) return alt;
      if (e.tagName !== 'INPUT') {
        const textChildren = [...e.childNodes]
          .map((n) => {
            if (n.nodeType === 3) return n.textContent || '';
            if (n.nodeType === 1 && (n as Element).getAttribute('aria-hidden') !== 'true') {
              return name(n as Element, seen);
            }
            return '';
          })
          .join(' ')
          .trim();
        if (textChildren) return textChildren;
      }
      return e.getAttribute('title') || e.getAttribute('placeholder') || '';
    };

    const roles = [
      'button',
      'link',
      'checkbox',
      'radio',
      'switch',
      'tab',
      'menuitem',
      'menuitemradio',
      'option',
      'gridcell',
      'combobox',
      'textbox',
      'searchbox',
      'spinbutton',
      'slider',
      'listbox',
    ];

    const candidateRoleSet = new Set([
      ...roles,
      'table',
      'grid',
      'row',
      'cell',
      'gridcell',
      'columnheader',
      'rowheader',
      'alert',
      'status',
    ]);
    const candidateTagSet = new Set([
      'BUTTON',
      'INPUT',
      'TEXTAREA',
      'SELECT',
      'SUMMARY',
      'TABLE',
      'TR',
      'TD',
      'TH',
    ]);
    const tableStructuralTagSet = new Set(['TABLE', 'TR', 'TD', 'TH']);
    const tableStructuralRoleSet = new Set([
      'table',
      'grid',
      'row',
      'cell',
      'gridcell',
      'columnheader',
      'rowheader',
    ]);
    const actionRoleSet = new Set([
      ...roles,
      'table',
      'grid',
      'row',
      'cell',
      'gridcell',
      'columnheader',
      'rowheader',
    ]);
    const isActionElement = (el: Element): boolean => {
      const tag = el.tagName;
      if (candidateTagSet.has(tag)) return true;
      if (tag === 'A' && el.hasAttribute('href')) return true;
      if (el.getAttribute('contenteditable') === 'true') return true;
      const role = el.getAttribute('role');
      return role !== null && actionRoleSet.has(role);
    };
    const isCandidateElement = (el: Element): boolean => {
      if (isActionElement(el)) return true;
      if (el.hasAttribute('aria-live')) return true;
      const role = el.getAttribute('role');
      return role === 'alert' || role === 'status';
    };
    const isTableStructuralElement = (el: Element): boolean => {
      if (tableStructuralTagSet.has(el.tagName)) return true;
      const role = el.getAttribute('role');
      return role !== null && tableStructuralRoleSet.has(role);
    };

    const getRole = (e: Element): string | null => {
      const tableRole = getTableObservationRole(e);
      if (tableRole) return tableRole;
      if (isTableStructuralElement(e)) return null;
      return resolveAriaRole(e) ?? null;
    };

    const isLiveRegion = (element: Element): boolean => {
      const role = (element.getAttribute('role') || '').trim().toLowerCase();
      const live = (element.getAttribute('aria-live') || '').trim().toLowerCase();
      return role === 'alert' || role === 'status' || (live !== '' && live !== 'off');
    };

    const disabledFieldsetByRoot = new WeakMap<Node, boolean>();
    const hasDisabledFieldsetInRoot = (el: Element): boolean => {
      const root = el.getRootNode?.() ?? document;
      const cached = disabledFieldsetByRoot.get(root);
      if (cached !== undefined) return cached;
      let found = false;
      try {
        found = Boolean(
          typeof (root as ParentNode).querySelector === 'function' &&
          (root as ParentNode).querySelector('fieldset[disabled]'),
        );
      } catch {
        found = false;
      }
      disabledFieldsetByRoot.set(root, found);
      return found;
    };
    const isDisabledElement = (el: Element): boolean => {
      if ((el as HTMLButtonElement).disabled === true) return true;
      if (hasDisabledFieldsetInRoot(el) && typeof el.matches === 'function') {
        try {
          return el.matches(':disabled');
        } catch {
          return false;
        }
      }
      return false;
    };

    cache.pageKey = () => {
      const controls: Element[] = [];
      const seenControls = new Set<Element>();
      const walkControls = (rootNode: Node) => {
        if (typeof document.createTreeWalker !== 'function') return;
        const walker = document.createTreeWalker(rootNode, 1 /* NodeFilter.SHOW_ELEMENT */);
        let node: Node | null = walker.nextNode();
        while (node) {
          const el = node as Element;
          const t = el.tagName;
          if (
            (t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT') &&
            !seenControls.has(el) &&
            safe(el)
          ) {
            seenControls.add(el);
            controls.push(el);
          }
          const sr = getShadowRoot(el);
          if (sr) walkControls(sr);
          node = walker.nextNode();
        }
      };
      walkControls(document);
      return [
        performance.timeOrigin,
        location.href,
        window.scrollX,
        window.scrollY,
        window.innerWidth,
        window.innerHeight,
        controls.map((e: any) => [
          identity(e),
          e.value,
          e.checked,
          e.selectedIndex,
          e.disabled,
          e.readOnly,
        ]),
      ];
    };

    const closestGuardContainerMemo = new WeakMap<Element, Element | null>();
    const isGuardScopeContainer = (el: Element): boolean => {
      const tag = el.tagName;
      if (tag === 'FORM' || tag === 'DIALOG' || tag === 'ARTICLE' || tag === 'LI' || tag === 'TR') {
        return true;
      }
      const role = el.getAttribute('role');
      return role === 'dialog' || role === 'row';
    };
    const closestGuardContainer = (element: Element): Element | null => {
      const cached = closestGuardContainerMemo.get(element);
      if (cached !== undefined) return cached;
      const path: Element[] = [];
      const seen = new Set<Element>();
      let found: Element | null = null;
      for (let cur: Element | null = element; cur && !seen.has(cur); cur = composedParent(cur)) {
        const curCached = closestGuardContainerMemo.get(cur);
        if (curCached !== undefined) {
          found = curCached;
          break;
        }
        seen.add(cur);
        if (isGuardScopeContainer(cur)) {
          found = cur;
          break;
        }
        path.push(cur);
      }
      for (const node of path) closestGuardContainerMemo.set(node, found);
      if (found) closestGuardContainerMemo.set(found, found);
      return found;
    };
    const guardScope = (element: Element): Element | null =>
      closestGuardContainer(element) || element.parentElement;
    const scopeTextMemo = new WeakMap<Element, string>();
    const scopeText = (scope: Element | null): string => {
      if (!scope || scope === document.body || scope === document.documentElement) return '';
      const cached = scopeTextMemo.get(scope);
      if (cached !== undefined) return cached;
      const text = (scope as HTMLElement).innerText?.slice(0, 100) ?? '';
      scopeTextMemo.set(scope, text);
      return text;
    };
    const buildGuard = (
      element: Element,
      role: string | null,
      label: string,
      contextText: string,
    ) => {
      const control = element as HTMLInputElement & HTMLSelectElement;
      return [
        identity(element),
        role,
        label,
        control.value ?? null,
        control.checked ?? null,
        control.selectedIndex ?? null,
        control.readOnly ?? null,
        isDisabledElement(element),
        element.getAttribute('aria-disabled'),
        element.getAttribute('aria-expanded'),
        element.getAttribute('aria-checked'),
        element.getAttribute('aria-selected'),
        element.getAttribute('href'),
        contextText,
      ];
    };
    cache.guard = (element) =>
      element?.isConnected && visible(element) && safe(element)
        ? buildGuard(element, getRole(element), name(element), scopeText(guardScope(element)))
        : null;

    let actions: FastAction[] = [];
    const actionNames = new WeakMap<Element, { role: string; label: string }>();
    const maxElementTextLen =
      typeof options?.maxTextLength === 'number' && options.maxTextLength > 0
        ? options.maxTextLength
        : 120;
    let hasTextTruncated = false;
    let omittedTextChars = 0;
    let omittedOptionActions = 0;

    const excludeList: string[] = [];
    if (options?.exclude) {
      const rawExclude = Array.isArray(options.exclude) ? options.exclude : [options.exclude];
      for (const item of rawExclude) {
        if (typeof item === 'string' && item.trim()) {
          const sel = item.trim();
          try {
            document.querySelector(sel);
          } catch (err) {
            throw new Error(
              'Invalid exclude selector: "' + sel + '" (' + ((err as Error)?.message || err) + ')',
            );
          }
          excludeList.push(sel);
        }
      }
    }

    const mainOnly = options?.mainOnly === true || (options?.mainOnly as any) === 'true';
    const mainOnlyActive =
      mainOnly && !targetSelector && !(isolateModal && interactionScope.modalIsolated);
    const mainOnlyElement = mainOnlyActive
      ? querySelectorAllDeep('main, [role="main"]', document).find((element) => {
          const style = window.getComputedStyle(element);
          if (style.visibility === 'hidden' || style.display === 'none') return false;
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        })
      : null;
    const mainOnlyFallback = mainOnlyActive && !mainOnlyElement;
    if (mainOnlyFallback) {
      excludeList.push(
        'nav',
        'aside',
        'footer',
        '[role="navigation"]',
        '[role="complementary"]',
        '[role="contentinfo"]',
      );
    }

    const matchesExcludeMemo = new WeakMap<Element, boolean>();
    const matchesExclude = (element: Element): boolean => {
      const cached = matchesExcludeMemo.get(element);
      if (cached !== undefined) return cached;
      const path: Element[] = [];
      const seen = new Set<Element>();
      let matched = false;
      for (
        let node: Element | null = element;
        node && !seen.has(node);
        node = composedParent(node)
      ) {
        const nodeCached = matchesExcludeMemo.get(node);
        if (nodeCached !== undefined) {
          matched = nodeCached;
          break;
        }
        seen.add(node);
        path.push(node);
        for (const sel of excludeList) {
          if (typeof node.matches === 'function' && node.matches(sel)) {
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
      for (const node of path) matchesExcludeMemo.set(node, matched);
      return matched;
    };

    const isExcluded = (e: Element | null): boolean => {
      if (!e || excludeList.length === 0 || !matchesExclude(e)) return false;
      if (mainOnlyFallback) {
        try {
          if (
            e.matches('input[type="file"], label, [aria-controls], [data-testid]') ||
            e.closest('label')
          )
            return false;
        } catch {}
      }
      return true;
    };

    const ariaDisabledMemo = new WeakMap<Element, boolean>();
    const ariaDisabled = (element: Element): boolean => {
      const cached = ariaDisabledMemo.get(element);
      if (cached !== undefined) return cached;
      const path: Element[] = [];
      const seen = new Set<Element>();
      let disabled = false;
      for (
        let node: Element | null = element;
        node && !seen.has(node);
        node = composedParent(node)
      ) {
        const nodeCached = ariaDisabledMemo.get(node);
        if (nodeCached !== undefined) {
          disabled = nodeCached;
          break;
        }
        seen.add(node);
        path.push(node);
        if (node.getAttribute('aria-disabled') === 'true') {
          disabled = true;
          break;
        }
      }
      for (const node of path) ariaDisabledMemo.set(node, disabled);
      return disabled;
    };

    let roots: Element[] = [];
    let selectorMatched: boolean | undefined = undefined;

    if (targetSelector) {
      try {
        document.querySelector(targetSelector);
      } catch (err) {
        throw new Error(
          'Invalid scope/selector: "' +
            targetSelector +
            '" (' +
            ((err as Error)?.message || err) +
            ')',
        );
      }
      try {
        const matched = querySelectorAllDeep(targetSelector, document);
        selectorMatched = matched.length > 0;
        roots = matched.filter(
          (root) => !matched.some((other) => other !== root && composedContains(other, root)),
        );
      } catch {
        selectorMatched = false;
        roots = [];
      }
      if (roots.length === 0) {
        return {
          url: location.href,
          title: document.title,
          w: window.innerWidth,
          h: window.innerHeight,
          text: '',
          scroll: {
            y: window.scrollY,
            height: document.documentElement
              ? document.documentElement.scrollHeight
              : document.body.scrollHeight,
          },
          actions: [],
          marker: [],
          page_key: cache.pageKey ? cache.pageKey() : [],
          guards: {},
          omitted_actions: 0,
          selectorMatched: false,
        };
      }
    } else if (mainOnlyActive) {
      roots = mainOnlyElement ? [mainOnlyElement] : document.body ? [document.body] : [];
    } else {
      roots = isolateModal ? interactionScope.roots : document.body ? [document.body] : [];
    }

    const scrollInfo = buildScopedScrollInfo(roots, window, {
      modalActive: !targetSelector && isolateModal && interactionScope.focusTrapped,
      ...(!targetSelector
        ? { containers: isolateModal ? interactionScope.scrollContainers : undefined }
        : {}),
    });

    let pad = 0;
    let checkViewport = true;
    if (options?.activeViewportOnly === true || (options?.activeViewportOnly as any) === 'true') {
      pad = 0;
      checkViewport = true;
    } else if (typeof options?.viewportThreshold === 'number') {
      pad = options.viewportThreshold;
      checkViewport = true;
    } else if (options?.viewportOnly === true || (options?.viewportOnly as any) === 'true') {
      pad = 150;
      checkViewport = true;
    } else if (options?.viewportOnly === false || (options?.viewportOnly as any) === 'false') {
      checkViewport = false;
    }

    const inViewport = (rect: DOMRect): boolean => {
      if (rect.width <= 0 || rect.height <= 0) return false;
      if (!checkViewport) return true;
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      return x >= -pad && y >= -pad && x < window.innerWidth + pad && y < window.innerHeight + pad;
    };

    const isPrunableSubtree = (el: Element): boolean => {
      if (
        el.getAttribute('aria-hidden') === 'true' ||
        el.hasAttribute('inert') ||
        (el as HTMLElement).inert === true
      ) {
        return true;
      }
      if (el.hasAttribute('hidden') || (el as HTMLElement).hidden === true) {
        const style = getCachedComputedStyle(el);
        if (style.display === 'none') return true;
      }
      const inlineDisplay = (el as HTMLElement).style?.display;
      if (inlineDisplay === 'none') return true;
      // Only prune opacity:0 on container elements; leaf inputs (e.g. proxy checkboxes/radios
      // with opacity:0 paired with a visible <label>) are handled by visible().
      const isContainer = el.childElementCount > 0 || Boolean(getShadowRoot(el));
      if (isContainer && (el as HTMLElement).style?.opacity === '0') return true;
      if (excludeList.length > 0 && isExcluded(el)) return true;
      if (options?.legacyVisibility || typeof (el as any).checkVisibility !== 'function') {
        const style = getCachedComputedStyle(el);
        if (style.display === 'none' || (isContainer && parseFloat(style.opacity || '1') === 0)) {
          return true;
        }
      }
      return false;
    };

    const rawElements: Element[] = [];
    const seenCandidates = new Set<Element>();
    const visitedCandidateRoots = new Set<Node>();
    const pushCandidate = (element: Element | null) => {
      if (!element || seenCandidates.has(element)) return;
      seenCandidates.add(element);
      rawElements.push(element);
    };
    const collectCandidates = (rootNode: Node) => {
      if (!rootNode || visitedCandidateRoots.has(rootNode)) return;
      visitedCandidateRoots.add(rootNode);
      if (rootNode.nodeType === 1) {
        const rootEl = rootNode as Element;
        if (isPrunableSubtree(rootEl)) return;
        if (isCandidateElement(rootEl)) pushCandidate(rootEl);
        const rootShadow = getShadowRoot(rootEl);
        if (rootShadow) collectCandidates(rootShadow);
      }
      const walker = document.createTreeWalker(rootNode, 1 /* NodeFilter.SHOW_ELEMENT */, {
        acceptNode(n) {
          const el = n as Element;
          if (isPrunableSubtree(el)) return 2; /* NodeFilter.FILTER_REJECT */
          return 1; /* NodeFilter.FILTER_ACCEPT */
        },
      });
      let node: Node | null = walker.nextNode();
      while (node) {
        const el = node as Element;
        if (isCandidateElement(el)) pushCandidate(el);
        const sr = getShadowRoot(el);
        if (sr) collectCandidates(sr);
        if (
          (el.tagName === 'SLOT' || el.tagName === 'slot') &&
          typeof (el as HTMLSlotElement).assignedElements === 'function'
        ) {
          try {
            for (const assigned of (el as HTMLSlotElement).assignedElements({ flatten: true })) {
              collectCandidates(assigned);
            }
          } catch {}
        }
        node = walker.nextNode();
      }
    };
    for (const root of roots) {
      collectCandidates(root);
    }

    // Durable semantic signatures for cross-rerender ref recovery (document order).
    const visibleElements = rawElements.filter((e) => !isExcluded(e) && visible(e));
    const semanticSignatures = computeSemanticSignatures(visibleElements, scopeDomCache);

    let structuralElements: IndexedElement[] = [];
    const rank = new Map<number, number>();
    const remember = (masterId: number, priority: number) => {
      rank.set(masterId, Math.max(rank.get(masterId) || 0, priority));
    };

    for (const e of visibleElements) {
      const rect = getCachedBoundingRect(e);
      if (!inViewport(rect)) continue;
      const inScope = withinObservationFocusScope(e, focusScope);
      let masterId: number | null = null;
      const ensureId = (): number => {
        if (masterId === null) {
          const signature = semanticSignatures.get(e);
          masterId =
            (signature ? adoptReplacedIndex(e, signature, '') : undefined) ?? indexElement(e, '');
          if (signature) setElementSemanticSignature(masterId, signature);
        }
        return masterId as number;
      };
      const roundedRect = {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };

      if (isActionElement(e) && safe(e) && !isDisabledElement(e) && !ariaDisabled(e)) {
        const rname = getRole(e);
        const blockedTable = !!getTableObservationRole(e) && !hasDirectTableAction(e);
        const blockedGrid = rname === 'gridcell' && !!e.querySelector('button,[role="button"]');
        if (rname && !blockedTable && !blockedGrid) {
          const id = ensureId();
          const semanticRef = e.id ? undefined : semanticSignatures.get(e);
          const formMeta = readFormObservationMetadata(e, scopeDomCache);
          const accessibleName = name(e);
          actionNames.set(e, { role: rname, label: accessibleName });
          remember(
            id,
            observationPriority({
              focused: fastActiveElement === e,
              invalid: !!formMeta?.invalid,
              role: rname,
              withinFocusScope: inScope,
              attributes: {
                role: e.getAttribute('role') || undefined,
                'aria-invalid': e.getAttribute('aria-invalid') || undefined,
                'aria-live': e.getAttribute('aria-live') || undefined,
              },
            }),
          );
          const base: any = {
            id: 'e' + id,
            node: identity(e),
            ...(e.id ? { domId: e.id } : {}),
            role: rname,
            withinFocusScope: inScope || undefined,
            label: (() => {
              const fullLabel = accessibleName || rname;
              if (fullLabel.length > maxElementTextLen) {
                hasTextTruncated = true;
                omittedTextChars += fullLabel.length - maxElementTextLen;
                return fullLabel.slice(0, maxElementTextLen);
              }
              return fullLabel;
            })(),
            rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
          };
          for (const key of ['checked', 'selected', 'expanded']) {
            const val = e.getAttribute('aria-' + key);
            if (val !== null) base[key] = val;
          }
          if (['checkbox', 'radio'].includes((e as any).type)) {
            base.checked = String((e as HTMLInputElement).checked);
          }
          if (formMeta?.invalid) {
            base.invalid = true;
            base.invalidReason = formMeta.invalidReason;
          }
          if (formMeta?.valid !== undefined) base.valid = formMeta.valid;
          if (formMeta?.required) base.required = true;
          if (formMeta?.validationMessage) base.validationMessage = formMeta.validationMessage;
          if (formMeta?.invalidRaw) base.ariaInvalid = formMeta.invalidRaw;
          if (formMeta?.errormessage) base.errormessage = formMeta.errormessage;
          if (formMeta?.description) base.description = formMeta.description;
          if (fastActiveElement === e) base.focused = true;

          if (e.tagName === 'SELECT') {
            const selEl = e as HTMLSelectElement;
            const currentSelectValue = [...selEl.selectedOptions]
              .map((option) => option.label)
              .join(', ');
            actions.push({
              ...base,
              kind: 'click',
              current_value: currentSelectValue,
              ...(semanticRef ? { semanticRef } : {}),
            });
            let emittedSelectActions = 0;
            for (const o of selEl.options) {
              const parentOptgroup = o.parentElement;
              const inDisabledOptgroup =
                parentOptgroup?.tagName === 'OPTGROUP' &&
                (parentOptgroup as HTMLOptGroupElement).disabled;
              if (!o.selected && !o.disabled && !inDisabledOptgroup) {
                if (emittedSelectActions >= MAX_SELECT_ACTIONS_PER_ELEMENT) {
                  omittedOptionActions++;
                  continue;
                }
                actions.push({
                  ...base,
                  kind: 'select',
                  value: o.value,
                  current_value: currentSelectValue,
                  label: base.label + ' → ' + o.label,
                });
                emittedSelectActions++;
              }
            }
          } else {
            const isReadOnly = (e as any).readOnly || e.getAttribute('aria-readonly') === 'true';
            const editable =
              !isReadOnly &&
              (['textbox', 'searchbox', 'spinbutton'].includes(rname) ||
                (rname === 'combobox' && ['INPUT', 'TEXTAREA'].includes(e.tagName)));
            const rawValue =
              'value' in e
                ? String((e as any).value)
                : (e as HTMLElement).isContentEditable || rname === 'combobox'
                  ? (e as HTMLElement).innerText?.trim() || ''
                  : '';
            const descriptor = [
              e.getAttribute('name'),
              e.id,
              e.getAttribute('autocomplete'),
              e.getAttribute('aria-label'),
              e.getAttribute('placeholder'),
              accessibleName,
            ]
              .filter(Boolean)
              .join(' ');
            const value =
              rawValue && isSensitiveFieldDescriptor(descriptor, e.getAttribute('type') || '')
                ? '••••••••'
                : rawValue;
            actions.push({
              ...base,
              kind: editable ? 'fill' : 'click',
              value,
              ...(semanticRef ? { semanticRef } : {}),
            });
            if (editable) {
              actions.push({ ...base, kind: 'click', value, label: 'Open ' + base.label });
            }
          }
        }
      }

      if (isLiveRegion(e)) {
        const full = (e.textContent || '').replace(/\s+/g, ' ').trim();
        if (!full) continue;
        const id = ensureId();
        const role = (e.getAttribute('role') || '').trim().toLowerCase();
        const liveRole = role === 'alert' || role === 'status' ? role : undefined;
        let text = full;
        if (full.length > maxElementTextLen) {
          hasTextTruncated = true;
          omittedTextChars += full.length - maxElementTextLen;
          text = full.slice(0, maxElementTextLen);
        }
        remember(
          id,
          observationPriority({
            focused: fastActiveElement === e,
            role: liveRole,
            withinFocusScope: inScope,
            attributes: {
              role: role || undefined,
              'aria-live': e.getAttribute('aria-live') || undefined,
            },
          }),
        );
        structuralElements.push({
          index: id,
          tagName: e.tagName.toLowerCase(),
          role: liveRole,
          text,
          attributes: {
            ...(e.id ? { id: e.id } : {}),
            ...(role ? { role } : {}),
            ...(e.getAttribute('aria-live') ? { 'aria-live': e.getAttribute('aria-live')! } : {}),
          },
          rect: roundedRect,
          isInteractive: false,
          withinFocusScope: inScope || undefined,
          inShadowDom: e.getRootNode() !== document || undefined,
        });
        continue;
      }

      if (!getTableObservationRole(e)) continue;
      const observation = buildTableObservation(e, maxElementTextLen, tableObservationCache);
      if (!observation) continue;
      const id = ensureId();
      remember(
        id,
        observationPriority({
          focused: fastActiveElement === e,
          role: observation.role,
          withinFocusScope: inScope,
          attributes: {
            role: e.getAttribute('role') || undefined,
            'aria-live': e.getAttribute('aria-live') || undefined,
          },
        }),
      );
      structuralElements.push({
        index: id,
        tagName: e.tagName.toLowerCase(),
        role: observation.role,
        text: observation.text,
        attributes: {
          ...(e.id ? { id: e.id } : {}),
          ...(e.getAttribute('role') ? { role: e.getAttribute('role')! } : {}),
          ...observation.attributes,
        },
        rect: roundedRect,
        isInteractive: false,
        withinFocusScope: inScope || undefined,
        inShadowDom: e.getRootNode() !== document || undefined,
      });
    }

    const BODY_TEXT_BUDGET = 6000;
    const words: string[] = [];
    const walkerRoots = roots;
    const range = document.createRange();
    let bodyTextLength = 0;
    const visitedTextRoots = new Set<Node>();
    const nativeControl = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

    const textParentEligibleMemo = new WeakMap<Element, boolean>();
    const NON_CONTENT_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
    const isTextParentEligible = (parent: Element): boolean => {
      const cached = textParentEligibleMemo.get(parent);
      if (cached !== undefined) return cached;
      let nonContent = false;
      let tableAncestor: Element | null = null;
      for (let cur: Element | null = parent; cur; cur = cur.parentElement) {
        const tag = cur.tagName;
        if (NON_CONTENT_TEXT_TAGS.has(tag)) {
          nonContent = true;
          break;
        }
        if (!tableAncestor) {
          if (tag === 'TABLE') {
            tableAncestor = cur;
          } else {
            const role = cur.getAttribute('role');
            if (role === 'table' || role === 'grid') tableAncestor = cur;
          }
        }
      }
      const eligible = !(
        nonContent ||
        (tableAncestor && !isPresentationalNativeTable(tableAncestor)) ||
        isExcluded(parent) ||
        !visible(parent)
      );
      textParentEligibleMemo.set(parent, eligible);
      return eligible;
    };

    const consumeText = (node: Node) => {
      const rawVal = node.textContent?.trim() || '';
      const parent = node.parentElement;
      if (!rawVal || !parent || !isTextParentEligible(parent)) {
        return;
      }
      if (bodyTextLength >= BODY_TEXT_BUDGET) {
        hasTextTruncated = true;
        omittedTextChars += rawVal.length;
        return;
      }
      // Cheap pre-filter: a Range measurement forces layout on every text node.
      // Reuse the memoized parent border-box rect and skip nodes whose parent lies
      // entirely outside the viewport (the text cannot be visible in that case).
      if (checkViewport) {
        const parentRect = getCachedBoundingRect(parent);
        if (
          parentRect.width > 0 &&
          parentRect.height > 0 &&
          (parentRect.bottom <= -pad ||
            parentRect.top >= window.innerHeight + pad ||
            parentRect.right <= -pad ||
            parentRect.left >= window.innerWidth + pad)
        ) {
          // Only skip when the parent actually clips its children. With
          // `overflow: visible` text can spill outside the parent's border box and
          // still be on screen, so a parent-only viewport test would drop it.
          let clipsOverflow = false;
          try {
            const parentStyle = getCachedComputedStyle(parent);
            clipsOverflow = [
              parentStyle.overflow,
              parentStyle.overflowX,
              parentStyle.overflowY,
            ].some(
              (value) =>
                value === 'hidden' || value === 'clip' || value === 'scroll' || value === 'auto',
            );
          } catch {
            // Access to computed style is best-effort; keep the node when unknown.
          }
          if (clipsOverflow) return;
        }
      }
      const pushText = (val: string, omitted: number) => {
        if (omitted > 0) {
          hasTextTruncated = true;
          omittedTextChars += omitted;
        }
        words.push(val);
        bodyTextLength += val.length;
      };
      try {
        range.selectNodeContents(node);
        const r = range.getBoundingClientRect();
        if (
          r.width > 0 &&
          r.height > 0 &&
          (!checkViewport ||
            (r.bottom > -pad &&
              r.top < window.innerHeight + pad &&
              r.right > -pad &&
              r.left < window.innerWidth + pad))
        ) {
          const remaining = BODY_TEXT_BUDGET - bodyTextLength;
          const val = rawVal.length > remaining ? rawVal.slice(0, remaining) : rawVal;
          pushText(val, rawVal.length > remaining ? rawVal.length - remaining : 0);
        }
      } catch {
        const remaining = BODY_TEXT_BUDGET - bodyTextLength;
        const val = rawVal.length > remaining ? rawVal.slice(0, remaining) : rawVal;
        pushText(val, rawVal.length > remaining ? rawVal.length - remaining : 0);
      }
    };

    const walkTextRoot = (container: ParentNode) => {
      if (!container || visitedTextRoots.has(container)) return;
      visitedTextRoots.add(container);
      if (container instanceof Element && !nativeControl.has(container.tagName)) {
        const ownShadow = getShadowRoot(container);
        if (ownShadow) walkTextRoot(ownShadow);
      }
      const walker = document.createTreeWalker(
        container,
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
        {
          acceptNode(n) {
            if (n.nodeType === 1) {
              const el = n as Element;
              if (NON_CONTENT_TEXT_TAGS.has(el.tagName) || isPrunableSubtree(el)) {
                return 2; /* NodeFilter.FILTER_REJECT */
              }
            }
            return 1; /* NodeFilter.FILTER_ACCEPT */
          },
        },
      );
      let node: Node | null;
      while ((node = walker.nextNode())) {
        if (node.nodeType === Node.TEXT_NODE) {
          consumeText(node);
          continue;
        }
        const element = node as Element;
        if (nativeControl.has(element.tagName)) continue;
        const shadow = getShadowRoot(element);
        if (shadow) walkTextRoot(shadow);
      }
    };

    for (const rootNode of walkerRoots) {
      if (isExcluded(rootNode)) continue;
      walkTextRoot(rootNode);
    }

    const text = words.join('\n').slice(0, BODY_TEXT_BUDGET);
    const maxElements =
      typeof options?.limit === 'number' && options.limit > 0 ? Math.min(options.limit, 250) : 250;
    const ranked = [...rank.entries()].sort((a, b) => b[1] - a[1]);
    const keptElementIds = new Set(ranked.slice(0, maxElements).map(([id]) => id));
    const omittedElements = Math.max(0, rank.size - keptElementIds.size);
    const originalActionCount = actions.length;
    actions = actions.filter((action) => keptElementIds.has(Number(action.id.slice(1))));
    const omitted_actions = omittedOptionActions + originalActionCount - actions.length;
    structuralElements = structuralElements.filter((element) => keptElementIds.has(element.index));
    // Public actions and executor guards share the document's stable ref namespace.
    actions.forEach((a) => {
      if (typeof a.node === 'number') {
        const el = cache.nodes.get(a.node);
        if (el) {
          const actNum = indexElement(el);
          a.id = 'e' + actNum;
          a.node = actNum;
          cache.actionElements?.set(a.id, el);
          cache.actionElements?.set(actNum, el);
        }
      }
    });
    const page_key = cache.pageKey();
    const guards: Record<string | number, any> = {};
    const scopeSummaries = new WeakMap<Element, string>();

    for (const action of actions) {
      if (typeof action.node !== 'number' || action.node in guards) continue;
      const element = findIndexedElement(action.node);
      const semantics = element ? actionNames.get(element) : undefined;
      if (!element || !semantics) continue;
      const scope = guardScope(element);
      let contextText = '';
      if (scope) {
        contextText = scopeSummaries.get(scope) ?? scopeText(scope);
        scopeSummaries.set(scope, contextText);
      }
      guards[action.node] = buildGuard(element, semantics.role, semantics.label, contextText);
    }

    const semantics = actions.map(({ rect, ...rest }) => rest);
    const marker = [
      performance.timeOrigin,
      location.href,
      window.scrollX,
      window.scrollY,
      window.innerWidth,
      window.innerHeight,
      document.title,
      text,
      semantics,
      page_key[6],
    ];
    if (scrollInfo.pages_down > 0) {
      actions.push({
        id: 'scroll_down',
        kind: 'scroll',
        label: 'Scroll down',
        delta: 560,
        ...(typeof scrollInfo.containerIndex === 'number'
          ? { containerIndex: scrollInfo.containerIndex }
          : {}),
      });
    }
    if (scrollInfo.pages_up > 0) {
      actions.push({
        id: 'scroll_up',
        kind: 'scroll',
        label: 'Scroll up',
        delta: -560,
        ...(typeof scrollInfo.containerIndex === 'number'
          ? { containerIndex: scrollInfo.containerIndex }
          : {}),
      });
    }
    actions.push({ id: 'wait', kind: 'wait', label: 'Wait for the page to update' });
    if (interactionScope.activeModal) {
      marker.push({
        modal: interactionScope.activeModal,
        isolated: interactionScope.modalIsolated,
      });
    }
    if (scrollInfo.ambiguous || scrollInfo.backgroundBlocked) {
      marker.push({ scrollInfo });
    }

    return {
      url: location.href,
      title: document.title,
      w: window.innerWidth,
      h: window.innerHeight,
      text,
      scroll: {
        y: scrollInfo.scroll_y ?? 0,
        height: scrollInfo.total_height ?? window.innerHeight,
      },
      scrollInfo,
      actions,
      structuralElements,
      marker,
      page_key,
      guards,
      omitted_actions,
      omitted_elements: omittedElements,
      ...(interactionScope.activeModal ? { activeModal: interactionScope.activeModal } : {}),
      ...(interactionScope.modalIsolated ? { modalIsolated: true } : {}),
      ...(selectorMatched !== undefined ? { selectorMatched } : {}),
      ...(hasTextTruncated ? { textTruncated: true, omitted_text: omittedTextChars } : {}),
    };
  } finally {
    // Always clear single-pass layout cache, including on early returns or thrown errors.
    DOM_CACHE.clearCache();
  }
}

interface PointerTargetOptions {
  node?: number | string;
  kind?: string;
  point?: { x: number; y: number };
  pointToken?: string;
}

type PointerTargetPoint = {
  x: number;
  y: number;
  pointToken?: string;
  tagName?: string;
  nativeChoice?: { type: 'checkbox' | 'radio'; expectedChecked: boolean };
};
type PointerTargetFailure = {
  reason:
    | 'detached'
    | 'disabled'
    | 'read_only'
    | 'hidden'
    | 'out_of_scope'
    | 'out_of_viewport'
    | 'occluded'
    | 'unverified'
    | 'no_dom_target';
  occludedBy?: string;
  detail?: string;
};

const coordinatePointReservations = new Map<string, Element>();
let coordinatePointSequence = 0;

function describePointerNode(node: Element): string {
  const tag = node.tagName?.toLowerCase() || 'element';
  const id = node.id ? `#${node.id}` : '';
  return `${tag}${id}`;
}

function reserveCoordinatePoint(x: number, y: number): PointerTargetPoint | PointerTargetFailure {
  if (typeof document === 'undefined') return { reason: 'unverified' };
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { reason: 'unverified' };
  if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
    return { reason: 'out_of_viewport' };
  }
  const hit = deepElementFromPoint(x, y);
  if (!hit) {
    return {
      reason: 'no_dom_target',
      detail: 'hit testing returned no DOM element at the exact coordinate',
    };
  }
  if (hit.matches(':disabled') || composedClosest(hit, '[aria-disabled="true"],[inert]')) {
    return { reason: 'disabled' };
  }
  const view = hit.ownerDocument.defaultView || window;
  const interactionScope = computeInteractionScope(view, { includeScrollContainers: false });
  if (
    interactionScope.focusTrapped &&
    !interactionScope.roots.some((root) => composedContains(root, hit))
  ) {
    return { reason: 'out_of_scope' };
  }
  if (coordinatePointReservations.size >= 256) {
    for (const [token, element] of coordinatePointReservations) {
      if (!element.isConnected) coordinatePointReservations.delete(token);
    }
    while (coordinatePointReservations.size >= 256) {
      const oldestKey = coordinatePointReservations.keys().next().value;
      if (oldestKey === undefined) break;
      coordinatePointReservations.delete(oldestKey);
    }
  }
  const pointToken = `paw-point-${Date.now().toString(36)}-${++coordinatePointSequence}`;
  coordinatePointReservations.set(pointToken, hit);
  return {
    x,
    y,
    pointToken,
    tagName: hit.tagName?.toLowerCase(),
  };
}

function verifyReservedCoordinatePoint(
  pointToken: string,
  point: { x: number; y: number },
): PointerTargetPoint | PointerTargetFailure {
  if (typeof document === 'undefined') return { reason: 'unverified' };
  const target = coordinatePointReservations.get(pointToken);
  if (!target || !target.isConnected || target.ownerDocument !== document) {
    return { reason: 'detached' };
  }
  if (
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y) ||
    point.x < 0 ||
    point.y < 0 ||
    point.x >= window.innerWidth ||
    point.y >= window.innerHeight
  ) {
    return { reason: 'out_of_viewport' };
  }
  const view = target.ownerDocument.defaultView || window;
  const probe = probeTargetPoint(target, point.x, point.y, view);
  if (probe.status === 'reachable') {
    return { x: point.x, y: point.y, pointToken, tagName: target.tagName?.toLowerCase() };
  }
  if (probe.status === 'blocked') {
    const blocker = probe.blockers[0] || probe.top;
    return {
      reason: 'occluded',
      ...(blocker ? { occludedBy: describePointerNode(blocker) } : {}),
    };
  }
  return {
    reason: 'unverified',
    detail: 'hit testing could not prove the reserved coordinate still reaches its DOM target',
  };
}

function resolvePointerTarget(
  action: PointerTargetOptions,
): PointerTargetPoint | PointerTargetFailure {
  if (typeof document === 'undefined') return { reason: 'unverified' };
  if (action.pointToken) {
    if (!action.point) {
      return { reason: 'unverified', detail: 'pointToken requires the exact point to verify' };
    }
    return verifyReservedCoordinatePoint(action.pointToken, action.point);
  }
  if (action.node === undefined) {
    if (!action.point) {
      return { reason: 'unverified', detail: 'coordinate target requires an exact point' };
    }
    return reserveCoordinatePoint(action.point.x, action.point.y);
  }
  const target = findIndexedElement(action.node);
  if (!target?.isConnected) return { reason: 'detached' };
  const view = target.ownerDocument.defaultView || window;
  const interactionScope = computeInteractionScope(view, { includeScrollContainers: false });
  if (
    interactionScope.focusTrapped &&
    !interactionScope.roots.some((root) => composedContains(root, target))
  ) {
    return { reason: 'out_of_scope' };
  }
  if (target.matches(':disabled') || composedClosest(target, '[aria-disabled="true"],[inert]')) {
    return { reason: 'disabled' };
  }
  if (
    action.kind === 'fill' &&
    ((target as HTMLInputElement).readOnly || target.getAttribute('aria-readonly') === 'true')
  ) {
    return { reason: 'read_only' };
  }
  if ((action.kind === 'click' || action.kind === 'fill') && isNativeCheckable(target)) {
    const labels = getNativeChoiceLabels(target, view);
    if (labels.length > 0) {
      const scopedLabels = interactionScope.focusTrapped
        ? labels.filter((label) =>
            interactionScope.roots.some((root) => composedContains(root, label)),
          )
        : labels;
      if (scopedLabels.length === 0) return { reason: 'out_of_scope' };
      const point = action.point;
      if (
        point &&
        (point.x < 0 || point.y < 0 || point.x >= view.innerWidth || point.y >= view.innerHeight)
      ) {
        return { reason: 'out_of_viewport' };
      }
      const hit = probeNativeChoiceLabel(target, scopedLabels, view, { point });
      if (!hit) return { reason: 'occluded' };
      return {
        x: hit.point.x,
        y: hit.point.y,
        nativeChoice: {
          type: target.type,
          expectedChecked: target.type === 'radio' || !target.checked,
        },
      };
    }
  }
  if (isNativeCheckable(target) && view.getComputedStyle(target).opacity === '0') {
    return { reason: 'hidden' };
  }
  if (
    typeof target.checkVisibility === 'function' &&
    !target.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  ) {
    return { reason: 'hidden' };
  }

  const rect = target.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return { reason: 'hidden' };
  if (
    rect.right <= 0 ||
    rect.bottom <= 0 ||
    rect.left >= view.innerWidth ||
    rect.top >= view.innerHeight
  ) {
    return { reason: 'out_of_viewport' };
  }

  const inViewport = ({ x, y }: PointerTargetPoint) =>
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    x >= 0 &&
    y >= 0 &&
    x < view.innerWidth &&
    y < view.innerHeight;
  if (action.point) {
    if (!inViewport(action.point)) return { reason: 'out_of_viewport' };
    const probe = probeTargetPoint(target, action.point.x, action.point.y, view);
    if (probe.status === 'reachable') return action.point;
    if (probe.status === 'blocked') return { reason: 'occluded' };
    return { reason: 'unverified' };
  }

  const hint = safeClickPointWeakMap.get(target);
  if (hint) {
    const point = { x: rect.left + hint.offsetX, y: rect.top + hint.offsetY };
    if (
      inViewport(point) &&
      probeTargetPoint(target, point.x, point.y, view).status === 'reachable'
    ) {
      return point;
    }
  }
  const probe = probeElementPointerReachability(target, rect, view);
  if (probe.status === 'reachable' && probe.point) {
    return { x: probe.point.x, y: probe.point.y };
  }
  if (probe.status === 'blocked') {
    return { reason: 'occluded', occludedBy: probe.occludedBy };
  }
  return { reason: 'unverified' };
}

export function inPageCheckOcclusion(
  action: PointerTargetOptions & { detailed: true },
): PointerTargetPoint | PointerTargetFailure;
export function inPageCheckOcclusion(action: PointerTargetOptions): PointerTargetPoint | null;
export function inPageCheckOcclusion(
  action: PointerTargetOptions & { detailed?: true },
): PointerTargetPoint | PointerTargetFailure | null {
  const result = resolvePointerTarget(action);
  return 'reason' in result && !action.detailed ? null : result;
}
