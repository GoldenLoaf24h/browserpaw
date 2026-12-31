/**
 * Semantic stable refs: durable `role::normalizedName::nth` signatures that let
 * the indexer recover a target across framework re-renders (React/Vue remount a
 * node with a fresh identity but the same accessible semantics). The signature
 * re-resolution walks the *composed* DOM (open shadow roots + slots) so recovery
 * also works inside web components.
 *
 * Leaf-ish module: it may import role/name/composed helpers, but nothing that
 * imports `index-state` back, to avoid a circular initialization inside the
 * bundled in-page engine.
 */
import { getLocatorAccessibleName } from './accessible-names';
import { omitSensitiveEcho } from './input-value-preview';
import { resolveAriaRole } from './aria-roles';
import { composedChildren, composedParent } from './composed-dom';
import { querySelectorDeep } from './deep-query';
import { createDomQueryCache, getCachedComputedStyle, type DomQueryCache } from './dom-cache';

const DEFAULT_MAX_SEMANTIC_NAME_LEN = 100;
const DEFAULT_MAX_NODES = 5000;

const SKIP_SUBTREE_TAGS: ReadonlySet<string> = new Set([
  'head',
  'script',
  'style',
  'noscript',
  'template',
]);

/** Roles that never carry a durable, agent-meaningful identity. */
const NON_SEMANTIC_ROLES: ReadonlySet<string> = new Set([
  'generic',
  'none',
  'presentation',
  'div',
  'span',
  'section',
  'group',
  'text',
  'body',
  'html',
]);

/**
 * Resolve a lowercased semantic role using the project's single ARIA/implicit
 * role resolver, with a small tag-based fallback for a couple of HTML-AAM edge
 * cases the generic resolver intentionally returns `undefined` for
 * (`<img alt="">`, bare `<option>`/`<dialog>`/`<textarea>`/`<button>`).
 */
export function resolveSemanticRole(el: Element): string {
  if (!el || typeof el.tagName !== 'string') return '';
  const resolved = resolveAriaRole(el);
  if (resolved) return resolved.toLowerCase();

  const tag = el.tagName.toLowerCase();
  switch (tag) {
    case 'button':
    case 'summary':
      return 'button';
    case 'textarea':
      return 'textbox';
    case 'option':
      return 'option';
    case 'dialog':
      return 'dialog';
    case 'img':
      return 'img';
    default:
      if (/^h[1-6]$/.test(tag)) return 'heading';
      return '';
  }
}

/**
 * Normalize compatibility Unicode (full-width spaces, punctuation, ASCII
 * variants), collapse whitespace, trim, and cap at `maxLen` characters.
 * Display casing is preserved; only the signature key lowercases names.
 */
export function normalizeSemanticName(raw: string, maxLen = DEFAULT_MAX_SEMANTIC_NAME_LEN): string {
  const collapsed = String(raw ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
  const limit =
    Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : DEFAULT_MAX_SEMANTIC_NAME_LEN;
  return collapsed.length > limit ? collapsed.slice(0, limit) : collapsed;
}

/** Canonical comparison form used only for matching/index keys. */
export function normalizeSemanticKeyPart(raw: string): string {
  return normalizeSemanticName(raw).toLowerCase();
}

/** A signature is only trustable for recovery when role + name are meaningful. */
export function isReliableSemanticSignature(role: string, name: string): boolean {
  if (!role || !name) return false;
  return !NON_SEMANTIC_ROLES.has(role.trim().toLowerCase());
}

/**
 * Resolve a durable semantic name for an element. Prefers its accessible name
 * and falls back to HTML-AAM `placeholder` (for text controls) and `name` (for
 * form controls) when the control has no explicit label.
 */
export function resolveSemanticName(el: Element, cache?: DomQueryCache): string {
  const accessible = normalizeSemanticName(getLocatorAccessibleName(el, cache));
  if (accessible) return accessible;

  const tag = el.tagName?.toLowerCase();
  if (tag === 'input' || tag === 'textarea') {
    const placeholder = normalizeSemanticName(
      omitSensitiveEcho(el, el.getAttribute?.('placeholder') || ''),
    );
    if (placeholder) return placeholder;
  }
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    const fieldName = normalizeSemanticName(omitSensitiveEcho(el, el.getAttribute?.('name') || ''));
    if (fieldName) return fieldName;
  }
  return '';
}

export interface SemanticSignatureKey {
  role: string;
  name: string;
  baseKey: string;
}

/**
 * Build the `{role, name, baseKey}` triple for an element, or `null` when the
 * element has no reliable semantic identity (anonymous/generic container).
 */
export function buildSemanticSignatureKey(
  el: Element,
  cache?: DomQueryCache,
): SemanticSignatureKey | null {
  const role = resolveSemanticRole(el);
  if (!role || NON_SEMANTIC_ROLES.has(role)) return null;
  const name = resolveSemanticName(el, cache);
  if (!isReliableSemanticSignature(role, name)) return null;
  return { role, name, baseKey: `${role}::${name}` };
}

/**
 * Assign a stable, per-`baseKey` ordinal signature to each recoverable element
 * in input order: `${role}::${name}::${nth}` (nth is 0-based). Duplicate buttons
 * therefore become `::0`, `::1`, ... rather than colliding.
 */
export function computeSemanticSignatures(
  elements: readonly Element[],
  cache?: DomQueryCache,
  ambiguous?: WeakSet<Element>,
): Map<Element, string> {
  const domCache = cache ?? createDomQueryCache();
  const counts = new Map<string, { first: Element; count: number }>();
  const signatures = new Map<Element, string>();
  for (const el of elements) {
    if (signatures.has(el)) continue;
    const key = buildSemanticSignatureKey(el, domCache);
    if (!key) continue;
    // Ordinals are assigned on the case/width-insensitive canonical form, while
    // the emitted signature keeps the original display casing for readability.
    const canonicalKey = `${key.role}::${normalizeSemanticKeyPart(key.name)}`;
    const entry = counts.get(canonicalKey) ?? { first: el, count: 0 };
    const nth = entry.count++;
    if (nth > 0) {
      ambiguous?.add(entry.first);
      ambiguous?.add(el);
    }
    counts.set(canonicalKey, entry);
    signatures.set(el, `${key.baseKey}::${nth}`);
  }
  return signatures;
}

export interface ParsedSemanticSignature {
  role: string;
  name: string;
  nth: number;
}

/**
 * Parse `role::name::nth`. The accessible name itself may contain `::`, so the
 * role is taken from the first separator and the ordinal from the last one.
 */
export function parseSemanticRefSignature(sig: string): ParsedSemanticSignature | null {
  if (typeof sig !== 'string' || !sig) return null;
  const firstSep = sig.indexOf('::');
  const lastSep = sig.lastIndexOf('::');
  if (firstSep < 0 || lastSep <= firstSep + 1) return null;
  const role = sig.slice(0, firstSep).trim();
  const nthText = sig.slice(lastSep + 2).trim();
  const name = sig.slice(firstSep + 2, lastSep);
  if (!role || !name) return null;
  if (!/^\d+$/.test(nthText)) return null;
  const nth = Number.parseInt(nthText, 10);
  if (!Number.isSafeInteger(nth) || nth < 0) return null;
  return { role, name, nth };
}

export interface ResolveSemanticRefOptions {
  scopeSelector?: string;
  maxNodes?: number;
  requireUnique?: boolean;
}

function isSubtreePruned(
  el: Element,
  view: Window | null,
  cache: DomQueryCache,
): { pruned: boolean; selfHidden: boolean } {
  const tag = el.tagName?.toLowerCase() ?? '';
  if (SKIP_SUBTREE_TAGS.has(tag)) return { pruned: true, selfHidden: true };
  if (
    (el as HTMLElement).hidden === true ||
    el.hasAttribute?.('hidden') ||
    (el as any).inert === true ||
    el.hasAttribute?.('inert') ||
    el.getAttribute?.('aria-hidden') === 'true'
  ) {
    return { pruned: true, selfHidden: true };
  }
  const style = getCachedComputedStyle(el, view, cache);
  if (style) {
    if (style.display === 'none') return { pruned: true, selfHidden: true };
    const opacity = Number.parseFloat(style.opacity);
    if (Number.isFinite(opacity) && opacity <= 0) return { pruned: true, selfHidden: true };
    if (style.visibility === 'hidden' || style.visibility === 'collapse') {
      return { pruned: false, selfHidden: true };
    }
  }
  return { pruned: false, selfHidden: false };
}

function hasPrunedAncestor(root: Element, view: Window | null, cache: DomQueryCache): boolean {
  const seen = new Set<Element>();
  for (let cur = composedParent(root); cur && !seen.has(cur); cur = composedParent(cur)) {
    seen.add(cur);
    if (isSubtreePruned(cur, view, cache).pruned) return true;
  }
  return false;
}

/**
 * Re-resolve a semantic signature to the exact `nth` connected element by
 * walking the composed DOM in document order. Bounded by `maxNodes` so a huge
 * page can never turn a recovery attempt into an unbounded scan.
 */
export function inPageResolveSemanticRef(
  signature: string,
  options?: ResolveSemanticRefOptions,
): Element | null {
  const parsed = parseSemanticRefSignature(signature);
  if (!parsed || typeof document === 'undefined') return null;
  const maxNodes =
    typeof options?.maxNodes === 'number' &&
    Number.isFinite(options.maxNodes) &&
    options.maxNodes > 0
      ? Math.floor(options.maxNodes)
      : DEFAULT_MAX_NODES;

  let root: Element | null = null;
  if (options?.scopeSelector) {
    root = querySelectorDeep(options.scopeSelector, document);
    if (!root) return null;
  } else {
    root = document.documentElement ?? document.body ?? null;
    if (!root) return null;
  }

  const view = root.ownerDocument?.defaultView ?? null;
  const domCache = createDomQueryCache();
  if (options?.scopeSelector && hasPrunedAncestor(root, view, domCache)) return null;

  const targetName = normalizeSemanticKeyPart(parsed.name);
  if (options?.requireUnique && parsed.nth !== 0) return null;
  let soleMatch: Element | null = null;
  const stack: Element[] = [root];
  let visited = 0;
  let matched = 0;

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (++visited > maxNodes) return null;

    const { pruned, selfHidden } = isSubtreePruned(current, view, domCache);
    if (pruned) continue;

    if (!selfHidden) {
      const role = resolveSemanticRole(current);
      if (role === parsed.role) {
        const name = resolveSemanticName(current, domCache);
        if (normalizeSemanticKeyPart(name) === targetName) {
          if (options?.requireUnique) {
            if (soleMatch) return null;
            soleMatch = current;
          } else if (matched === parsed.nth) {
            return current.isConnected && current.ownerDocument === document ? current : null;
          }
          matched++;
        }
      }
    }

    const children = composedChildren(current);
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]);
    }
  }

  return soleMatch?.isConnected && soleMatch.ownerDocument === document ? soleMatch : null;
}

export function createRemountResolver(cache: DomQueryCache) {
  let byIdentity: Map<string, Element | null> | undefined;
  const key = (role: string, name: string) => role + '::' + normalizeSemanticKeyPart(name);
  return (signature: string): Element | null => {
    const parsed = parseSemanticRefSignature(signature);
    if (!parsed || parsed.nth !== 0 || !document.documentElement) return null;
    if (!byIdentity) {
      byIdentity = new Map();
      const queue = [document.documentElement as Element];
      let visited = 0;
      while (queue.length) {
        const current = queue.pop()!;
        if (++visited > DEFAULT_MAX_NODES) {
          byIdentity.clear();
          return null;
        }
        const { pruned, selfHidden } = isSubtreePruned(current, document.defaultView, cache);
        if (pruned) continue;
        if (!selfHidden) {
          const role = resolveSemanticRole(current);
          if (role && !NON_SEMANTIC_ROLES.has(role)) {
            const name = resolveSemanticName(current, cache);
            if (name) {
              const id = key(role, name);
              byIdentity.set(id, byIdentity.has(id) ? null : current);
            }
          }
        }
        for (const child of composedChildren(current)) queue.push(child);
      }
    }
    return byIdentity.get(key(parsed.role, parsed.name)) ?? null;
  };
}
