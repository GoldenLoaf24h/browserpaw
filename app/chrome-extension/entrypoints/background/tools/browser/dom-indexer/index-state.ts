/**
 * Isolated symbol to store element index map in the extension's execution context.
 * Prevents polluting global window scope and prevents host page hijacking.
 * Stored as WeakRef to prevent Detached DOM Trees in Blink C++ memory.
 */
import {
  buildSemanticSignatureKey,
  inPageResolveSemanticRef,
  isReliableSemanticSignature,
  parseSemanticRefSignature,
} from './semantic-refs';

const ISOLATED_INDEX_MAP_KEY = Symbol.for('__browser_use_isolated_index_map__');

export function derefElement(entry: any): Element | null {
  if (!entry) return null;
  if (typeof entry.deref === 'function') {
    return entry.deref() ?? null;
  }
  return (entry as Element) ?? null;
}

export function wrapElement(el: Element): any {
  if (typeof WeakRef !== 'undefined') {
    return new WeakRef(el);
  }
  return el;
}

export function getIsolatedIndexMap(): Map<number, any> {
  const g = globalThis as any;
  if (!g[ISOLATED_INDEX_MAP_KEY]) {
    g[ISOLATED_INDEX_MAP_KEY] = new Map<number, any>();
  }
  return g[ISOLATED_INDEX_MAP_KEY];
}

export const INDEX_NAMESPACE_SIZE = 2 ** 24;
const INDEX_IDENTITY_KEY = Symbol.for('__browser_use_index_identity__');
const MAX_REPLACED_CANDIDATES = 500;

interface IndexState {
  ids: WeakMap<Element, Map<string, number>>;
  next: number;
  base: number;
  /** Durable semantic signature (`role::name::nth`) per issued numeric index. */
  indexToSignature: Map<number, string>;
  /** Recently detached indices keyed by their signature, for remount adoption. */
  replacedCandidates: Map<string, number>;
}

function getIndexState(): IndexState {
  const g = globalThis as any;
  const base = g[Symbol.for('__browser_use_index_namespace__')] ?? 0;
  if (!g[INDEX_IDENTITY_KEY]) {
    const ids = new WeakMap<Element, Map<string, number>>();
    let next = base + 1;
    const map = getIsolatedIndexMap();
    for (const [index, entry] of map) {
      const node = derefElement(entry);
      if (node) ids.set(node, new Map([['', index]]));
      next = Math.max(next, index + 1);
    }
    g[INDEX_IDENTITY_KEY] = {
      ids,
      next,
      base,
      indexToSignature: new Map<number, string>(),
      replacedCandidates: new Map<string, number>(),
    };
  }
  const state = g[INDEX_IDENTITY_KEY] as IndexState;
  // Defensive lazy-init for state created by an older engine build.
  if (!state.indexToSignature) state.indexToSignature = new Map<number, string>();
  if (!state.replacedCandidates) state.replacedCandidates = new Map<string, number>();
  return state;
}

export function inPageSetIndexNamespace(base: number): boolean {
  if (
    !Number.isSafeInteger(base) ||
    base < INDEX_NAMESPACE_SIZE ||
    base % INDEX_NAMESPACE_SIZE !== 0 ||
    base + INDEX_NAMESPACE_SIZE > Number.MAX_SAFE_INTEGER
  ) {
    return false;
  }
  const g = globalThis as any;
  const key = Symbol.for('__browser_use_index_namespace__');
  if (g[key] !== undefined) return true;
  // Invalidate references from an older engine before installing the document namespace.
  getIsolatedIndexMap().clear();
  delete g[INDEX_IDENTITY_KEY];
  for (const cache of [g.__pawFast, g.__clawFast]) {
    cache?.actionElements?.clear();
  }
  g[key] = base;
  return true;
}

export function indexElement(el: Element, key = '', minimum = 1): number {
  const map = getIsolatedIndexMap();
  const state = getIndexState();
  let ids = state.ids.get(el);
  if (!ids) {
    ids = new Map();
    state.ids.set(el, ids);
  }
  let index = ids.get(key);
  if (index === undefined) {
    state.next = Math.max(state.next, minimum);
    while (map.has(state.next)) state.next++;
    if (state.next >= state.base + INDEX_NAMESPACE_SIZE) {
      throw new Error('DOM index namespace exhausted; refusing to reuse an element index');
    }
    index = state.next++;
    ids.set(key, index);
  }
  map.set(index, wrapElement(el));
  return index;
}

export function findExistingElementIndex(el: Element, key = ''): number | undefined {
  const map = getIsolatedIndexMap();
  const state = getIndexState();
  const ids = state.ids.get(el);
  if (ids) {
    const exact = ids.get(key);
    if (exact !== undefined && derefElement(map.get(exact)) === el) {
      return exact;
    }
    for (const idx of ids.values()) {
      if (derefElement(map.get(idx)) === el) {
        return idx;
      }
    }
  }
  return undefined;
}

export function pruneDetachedIndices(): void {
  const state = getIndexState();
  const map = getIsolatedIndexMap();
  for (const [index, entry] of map) {
    const el = derefElement(entry);
    if (!el?.isConnected || el.ownerDocument !== document) {
      map.delete(index);
      // Remember the detached index under its durable semantic signature so a
      // newly remounted element with the exact same signature can adopt it.
      const signature = state.indexToSignature.get(index);
      if (signature) {
        if (state.replacedCandidates.has(signature)) {
          state.replacedCandidates.delete(signature);
        }
        state.replacedCandidates.set(signature, index);
        while (state.replacedCandidates.size > MAX_REPLACED_CANDIDATES) {
          const oldest = state.replacedCandidates.keys().next().value;
          if (oldest === undefined) break;
          state.replacedCandidates.delete(oldest);
        }
      }
    }
  }
}

/** Bind (or clear) the durable semantic signature for an issued numeric index. */
export function setElementSemanticSignature(
  index: number,
  signature: string | null | undefined,
): void {
  if (!Number.isSafeInteger(index) || index <= 0) return;
  const state = getIndexState();
  if (!signature) {
    state.indexToSignature.delete(index);
    return;
  }
  state.indexToSignature.set(index, signature);
}

/** Read the durable semantic signature recorded for an issued numeric index. */
export function getElementSemanticSignature(index: number): string | null {
  if (!Number.isSafeInteger(index) || index <= 0) return null;
  return getIndexState().indexToSignature.get(index) ?? null;
}

/**
 * Adopt a previously detached index for a freshly (re)mounted element when the
 * durable semantic signature matches exactly. `state.next` is never recycled,
 * so adopted indices stay below any future fresh index.
 */
export function adoptReplacedIndex(
  el: Element,
  signature: string | null | undefined,
  key = '',
): number | undefined {
  if (!signature || !el || !el.isConnected || el.ownerDocument !== document) return undefined;
  const state = getIndexState();
  const map = getIsolatedIndexMap();

  // Already indexed for this key -> reuse that index directly.
  const ids = state.ids.get(el);
  if (ids) {
    const existing = ids.get(key);
    if (existing !== undefined) {
      map.set(existing, wrapElement(el));
      return existing;
    }
  }

  const oldIndex = state.replacedCandidates.get(signature);
  if (oldIndex === undefined) return undefined;

  // Only adopt if the previously bound element is genuinely gone.
  const oldEl = derefElement(map.get(oldIndex));
  if (oldEl && oldEl.isConnected && oldEl.ownerDocument === document) {
    return undefined;
  }

  state.replacedCandidates.delete(signature);
  map.set(oldIndex, wrapElement(el));
  let elIds = state.ids.get(el);
  if (!elIds) {
    elIds = new Map<string, number>();
    state.ids.set(el, elIds);
  }
  elIds.set(key, oldIndex);
  state.indexToSignature.set(oldIndex, signature);
  return oldIndex;
}

/**
 * For incremental/post-action indexers that inspect a single freshly-mounted
 * element without running a full observation pass: adopt a matching detached
 * index only when re-resolving that exact `role::name::nth` signature in
 * document order lands on `el`. Prevents auxiliary scanners from minting a
 * competing live index that would block subsequent semantic recovery.
 */
export function adoptDetachedIndexForElement(el: Element, key = ''): number | undefined {
  if (!el || !el.isConnected || el.ownerDocument !== document) return undefined;
  const existing = findExistingElementIndex(el, key);
  if (existing !== undefined) return existing;

  const state = getIndexState();
  if (state.indexToSignature.size === 0) return undefined;

  const sigKey = buildSemanticSignatureKey(el);
  if (!sigKey) return undefined;
  const prefix = `${sigKey.baseKey}::`;
  const map = getIsolatedIndexMap();

  const tryAdopt = (candidateIndex: number, signature: string): number | undefined => {
    if (!signature.startsWith(prefix)) return undefined;
    const bound = derefElement(map.get(candidateIndex));
    if (bound && bound.isConnected && bound.ownerDocument === document) return undefined;
    if (inPageResolveSemanticRef(signature) !== el) return undefined;
    state.replacedCandidates.delete(signature);
    map.set(candidateIndex, wrapElement(el));
    let elIds = state.ids.get(el);
    if (!elIds) {
      elIds = new Map<string, number>();
      state.ids.set(el, elIds);
    }
    elIds.set(key, candidateIndex);
    state.indexToSignature.set(candidateIndex, signature);
    return candidateIndex;
  };

  for (const [signature, candidateIndex] of state.replacedCandidates) {
    const adopted = tryAdopt(candidateIndex, signature);
    if (adopted !== undefined) return adopted;
  }
  for (const [candidateIndex, entry] of map) {
    const bound = derefElement(entry);
    if (bound && bound.isConnected && bound.ownerDocument === document) continue;
    const signature = state.indexToSignature.get(candidateIndex);
    if (!signature) continue;
    const adopted = tryAdopt(candidateIndex, signature);
    if (adopted !== undefined) return adopted;
  }
  return undefined;
}

export interface SemanticRecoveryResult {
  element: Element | null;
  index: number | null;
  recovered: boolean;
}

/**
 * Resolve an index, transparently recovering a detached ref whose element was
 * remounted with the same semantic signature. Critically, this never touches
 * `findIndexedElement` itself: an explicitly detached ref still resolves to
 * `null` there (see the dom-indexer-regressions red-line test).
 */
export function resolveIndexedElementWithSemanticRecovery(
  refOrIndex: unknown,
  expectedSignature?: string,
): SemanticRecoveryResult {
  const direct = findIndexedElement(refOrIndex as number | string);
  if (direct) {
    const parsedDirect = parseElementIndex(refOrIndex);
    return {
      element: direct,
      index: parsedDirect ? parsedDirect.numericIndex : null,
      recovered: false,
    };
  }

  const parsed = parseElementIndex(refOrIndex);
  if (!parsed) return { element: null, index: null, recovered: false };

  const signature = expectedSignature || getElementSemanticSignature(parsed.numericIndex);
  if (!signature) return { element: null, index: parsed.numericIndex, recovered: false };

  const parsedSignature = parseSemanticRefSignature(signature);
  if (
    !parsedSignature ||
    !isReliableSemanticSignature(parsedSignature.role, parsedSignature.name)
  ) {
    return { element: null, index: parsed.numericIndex, recovered: false };
  }

  const resolved = inPageResolveSemanticRef(signature);
  if (!resolved || !resolved.isConnected || resolved.ownerDocument !== document) {
    return { element: null, index: parsed.numericIndex, recovered: false };
  }

  const state = getIndexState();
  const map = getIsolatedIndexMap();

  // If the resolved element is already bound to a different live index, refuse
  // recovery: this happens when an earlier sibling was removed and a distinct
  // live item shifted into its `::nth` position (e.g. row 2 taking Delete::0).
  const existingIds = state.ids.get(resolved);
  if (existingIds) {
    for (const idx of existingIds.values()) {
      if (idx === parsed.numericIndex) continue;
      const bound = derefElement(map.get(idx));
      if (bound === resolved && bound.isConnected && bound.ownerDocument === document) {
        return { element: null, index: parsed.numericIndex, recovered: false };
      }
    }
  }

  map.set(parsed.numericIndex, wrapElement(resolved));
  let resolvedIds = state.ids.get(resolved);
  if (!resolvedIds) {
    resolvedIds = new Map<string, number>();
    state.ids.set(resolved, resolvedIds);
  }
  resolvedIds.set('', parsed.numericIndex);
  state.indexToSignature.set(parsed.numericIndex, signature);
  state.replacedCandidates.delete(signature);
  return { element: resolved, index: parsed.numericIndex, recovered: true };
}

/**
 * Verified unoccluded click points survive in-page engine reinjection through a
 * registered global symbol, just like the element index map.
 */
const SAFE_CLICK_POINT_KEY = Symbol.for('__browser_use_safe_click_point_map__');

function getSafeClickPointMap(): WeakMap<
  Element,
  { x: number; y: number; offsetX: number; offsetY: number }
> {
  const g = globalThis as any;
  if (!g[SAFE_CLICK_POINT_KEY]) {
    g[SAFE_CLICK_POINT_KEY] = new WeakMap<
      Element,
      { x: number; y: number; offsetX: number; offsetY: number }
    >();
  }
  return g[SAFE_CLICK_POINT_KEY];
}

export const safeClickPointWeakMap = getSafeClickPointMap();

export interface ParsedIndex {
  numericIndex: number;
  isExplicitFast: boolean;
  rawString?: string;
}

export function parseElementIndex(refOrIndex: unknown): ParsedIndex | null {
  if (typeof refOrIndex === 'number') {
    if (Number.isSafeInteger(refOrIndex) && refOrIndex > 0) {
      return { numericIndex: refOrIndex, isExplicitFast: false };
    }
    return null;
  }
  if (typeof refOrIndex === 'string') {
    const trimmed = refOrIndex.trim();
    if (!trimmed) return null;
    const fastMatch = trimmed.match(/^e(\d+)$/i);
    if (fastMatch) {
      const num = parseInt(fastMatch[1], 10);
      if (Number.isSafeInteger(num) && num > 0) {
        return { numericIndex: num, isExplicitFast: true, rawString: trimmed };
      }
      return null;
    }
    const refMatch = trimmed.match(/^ref_(\d+)$/i);
    if (refMatch) {
      const num = parseInt(refMatch[1], 10);
      if (Number.isSafeInteger(num) && num > 0) {
        return { numericIndex: num, isExplicitFast: false, rawString: trimmed };
      }
      return null;
    }
    const numMatch = trimmed.match(/^(\d+)$/);
    if (numMatch) {
      const num = parseInt(numMatch[1], 10);
      if (Number.isSafeInteger(num) && num > 0) {
        return { numericIndex: num, isExplicitFast: false, rawString: trimmed };
      }
      return null;
    }
  }
  return null;
}

export function findIndexedElement(index: number | string): Element | null {
  const parsed = parseElementIndex(index);
  if (!parsed) return null;

  const entry = getIsolatedIndexMap().get(parsed.numericIndex);
  const el = derefElement(entry);
  if (!el?.isConnected || el.ownerDocument !== document) return null;
  return el;
}
