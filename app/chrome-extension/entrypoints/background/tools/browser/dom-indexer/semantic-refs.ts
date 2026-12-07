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
import { resolveAriaRole } from './aria-roles';
import { composedChildren, isElementHiddenInComposedTree } from './composed-dom';
import { querySelectorDeep } from './deep-query';

const DEFAULT_MAX_SEMANTIC_NAME_LEN = 100;
const DEFAULT_MAX_NODES = 5000;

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

/** Collapse whitespace, trim, and cap at `maxLen` characters. */
export function normalizeSemanticName(raw: string, maxLen = DEFAULT_MAX_SEMANTIC_NAME_LEN): string {
  const collapsed = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const limit =
    Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : DEFAULT_MAX_SEMANTIC_NAME_LEN;
  return collapsed.length > limit ? collapsed.slice(0, limit) : collapsed;
}

/** A signature is only trustable for recovery when role + name are meaningful. */
export function isReliableSemanticSignature(role: string, name: string): boolean {
  if (!role || !name) return false;
  return !NON_SEMANTIC_ROLES.has(role.trim().toLowerCase());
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
export function buildSemanticSignatureKey(el: Element): SemanticSignatureKey | null {
  const role = resolveSemanticRole(el);
  const name = normalizeSemanticName(getLocatorAccessibleName(el));
  if (!isReliableSemanticSignature(role, name)) return null;
  return { role, name, baseKey: `${role}::${name}` };
}

/**
 * Assign a stable, per-`baseKey` ordinal signature to each recoverable element
 * in input order: `${role}::${name}::${nth}` (nth is 0-based). Duplicate buttons
 * therefore become `::0`, `::1`, ... rather than colliding.
 */
export function computeSemanticSignatures(elements: readonly Element[]): Map<Element, string> {
  const counts = new Map<string, number>();
  const signatures = new Map<Element, string>();
  for (const el of elements) {
    const key = buildSemanticSignatureKey(el);
    if (!key) continue;
    const nth = counts.get(key.baseKey) ?? 0;
    counts.set(key.baseKey, nth + 1);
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
  const stack: Array<{ el: Element; hidden: boolean }> = [{ el: root, hidden: false }];
  let visited = 0;
  let matched = 0;

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (++visited > maxNodes) return null;

    const hidden = current.hidden || isElementHiddenInComposedTree(current.el, view);
    if (!hidden) {
      const role = resolveSemanticRole(current.el);
      if (role === parsed.role) {
        const name = normalizeSemanticName(getLocatorAccessibleName(current.el));
        if (name === parsed.name) {
          if (matched === parsed.nth) {
            const el = current.el;
            return el.isConnected && el.ownerDocument === document ? el : null;
          }
          matched++;
        }
      }
    }

    const children = composedChildren(current.el);
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({ el: children[i], hidden });
    }
  }

  return null;
}
