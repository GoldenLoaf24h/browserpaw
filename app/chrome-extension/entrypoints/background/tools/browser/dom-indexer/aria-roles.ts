/**
 * Single source of truth for HTML-to-ARIA role resolution.
 *
 * This module is intentionally dependency-free (it must not import the
 * dom-indexer barrel) so the same rules can run in jsdom unit tests, the
 * compact renderer, locators, and the fast snapshot.
 */

/** ARIA 1.2 abstract roles. They are valid tokens but never resolved roles. */
export const ABSTRACT_ROLES: ReadonlySet<string> = new Set([
  'roletype',
  'widget',
  'window',
  'command',
  'composite',
  'input',
  'landmark',
  'range',
  'section',
  'sectionhead',
  'select',
  'structure',
]);

/** Ordered ARIA 1.2 non-abstract role tokens. */
export const STANDARD_ARIA_ROLES: readonly string[] = [
  'alert',
  'alertdialog',
  'application',
  'article',
  'banner',
  'blockquote',
  'button',
  'caption',
  'cell',
  'checkbox',
  'code',
  'columnheader',
  'combobox',
  'complementary',
  'contentinfo',
  'definition',
  'deletion',
  'dialog',
  'directory',
  'document',
  'emphasis',
  'feed',
  'figure',
  'form',
  'generic',
  'grid',
  'gridcell',
  'group',
  'heading',
  'img',
  'insertion',
  'link',
  'list',
  'listbox',
  'listitem',
  'log',
  'main',
  'marquee',
  'math',
  'menu',
  'menubar',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'meter',
  'navigation',
  'none',
  'note',
  'option',
  'paragraph',
  'presentation',
  'progressbar',
  'radio',
  'radiogroup',
  'region',
  'row',
  'rowgroup',
  'rowheader',
  'scrollbar',
  'search',
  'searchbox',
  'separator',
  'slider',
  'spinbutton',
  'status',
  'strong',
  'subscript',
  'superscript',
  'switch',
  'tab',
  'table',
  'tablist',
  'tabpanel',
  'term',
  'textbox',
  'time',
  'timer',
  'toolbar',
  'tooltip',
  'tree',
  'treegrid',
  'treeitem',
];

const STANDARD_ARIA_ROLE_SET: ReadonlySet<string> = new Set(STANDARD_ARIA_ROLES);

/** Returns true only for a standard, non-abstract ARIA role token. */
export function isValidAriaRoleToken(token: string): boolean {
  if (typeof token !== 'string') return false;
  const normalized = token.trim().toLowerCase();
  return normalized.length > 0 && STANDARD_ARIA_ROLE_SET.has(normalized);
}

/**
 * W3C explicit-role parsing: split on whitespace and return the first token
 * that is a valid non-abstract ARIA role. Invalid and abstract tokens are
 * skipped rather than rejecting the whole attribute.
 */
export function parseExplicitRole(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  for (const rawToken of value.split(/\s+/)) {
    const token = rawToken.trim().toLowerCase();
    if (!token || ABSTRACT_ROLES.has(token)) continue;
    if (STANDARD_ARIA_ROLE_SET.has(token)) return token;
  }
  return undefined;
}

export interface RoleSnapshot {
  tagName: string;
  attributes?: Readonly<Record<string, string | null | undefined>>;
  /** Optional accessible name, needed for `section` -> `region`. */
  accessibleName?: string;
  /** Ancestor tag names, needed for header/footer banner/contentinfo scoping. */
  sectioningAncestors?: readonly string[];
  /** DOM `isContentEditable` value, when available. */
  isContentEditable?: boolean;
}

function attribute(snapshot: RoleSnapshot, name: string): string | undefined {
  const attributes = snapshot.attributes;
  if (!attributes) return undefined;
  const direct = attributes[name];
  if (direct !== undefined) return direct ?? undefined;
  for (const key of Object.keys(attributes)) {
    if (key.toLowerCase() === name) {
      const value = attributes[key];
      return value === null ? undefined : value;
    }
  }
  return undefined;
}

function hasAttribute(snapshot: RoleSnapshot, name: string): boolean {
  const attributes = snapshot.attributes;
  if (!attributes) return false;
  for (const key of Object.keys(attributes)) {
    if (key.toLowerCase() !== name) continue;
    const value = attributes[key];
    return value !== undefined && value !== null;
  }
  return false;
}

function attributeLower(snapshot: RoleSnapshot, name: string): string {
  return (attribute(snapshot, name) || '').trim().toLowerCase();
}

function normalizeName(value: string | null | undefined): string {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isContentEditableHost(snapshot: RoleSnapshot): boolean {
  if (snapshot.isContentEditable === true) return true;
  if (!hasAttribute(snapshot, 'contenteditable')) return false;
  const value = attributeLower(snapshot, 'contenteditable');
  return value === '' || value === 'true' || value === 'plaintext-only';
}

function isInSectioningContent(snapshot: RoleSnapshot): boolean {
  const sectioning = new Set(['article', 'section', 'main', 'aside', 'nav']);
  return (snapshot.sectioningAncestors || []).some((tag) =>
    sectioning.has(String(tag).toLowerCase()),
  );
}

function inputRole(snapshot: RoleSnapshot): string | undefined {
  const type = attributeLower(snapshot, 'type') || 'text';
  switch (type) {
    case 'checkbox':
      return 'checkbox';
    case 'radio':
      return 'radio';
    case 'range':
      return 'slider';
    case 'number':
      return 'spinbutton';
    case 'search':
      return 'searchbox';
    case 'button':
    case 'submit':
    case 'reset':
    case 'image':
    case 'file':
      return 'button';
    case 'password':
    case 'email':
    case 'tel':
    case 'url':
    case 'text':
      return 'textbox';
    case 'hidden':
      return undefined;
    default:
      return undefined;
  }
}

function selectRole(snapshot: RoleSnapshot): string {
  if (hasAttribute(snapshot, 'multiple')) return 'listbox';
  const sizeValue = attribute(snapshot, 'size');
  const size = sizeValue === undefined ? NaN : Number.parseInt(sizeValue, 10);
  if (Number.isFinite(size) && size > 1) return 'listbox';
  return 'combobox';
}

/**
 * Derive the implicit HTML-AAM role from a data-only element snapshot.
 */
export function resolveImplicitRoleFromSnapshot(snapshot: RoleSnapshot): string | undefined {
  const tag = String(snapshot.tagName || '').toLowerCase();
  if (!tag) return undefined;

  if (
    tag !== 'input' &&
    tag !== 'textarea' &&
    tag !== 'select' &&
    tag !== 'button' &&
    isContentEditableHost(snapshot)
  ) {
    return 'textbox';
  }

  switch (tag) {
    case 'select':
      return selectRole(snapshot);
    case 'input':
      return inputRole(snapshot);
    case 'button':
    case 'summary':
      return 'button';
    case 'a':
    case 'area':
      return hasAttribute(snapshot, 'href') ? 'link' : undefined;
    case 'textarea':
      return 'textbox';
    case 'progress':
      return 'progressbar';
    case 'option':
      return 'option';
    case 'optgroup':
    case 'details':
    case 'fieldset':
      return 'group';
    case 'dialog':
      return 'dialog';
    case 'output':
      return 'status';
    case 'table':
      return 'table';
    case 'tr':
      return 'row';
    case 'th':
      return attributeLower(snapshot, 'scope') === 'row' ? 'rowheader' : 'columnheader';
    case 'td':
      return 'cell';
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6':
      return 'heading';
    case 'img': {
      if (!hasAttribute(snapshot, 'alt')) return 'img';
      return normalizeName(attribute(snapshot, 'alt')) === '' ? undefined : 'img';
    }
    case 'ul':
    case 'ol':
      return 'list';
    case 'li':
      return 'listitem';
    case 'hr':
      return 'separator';
    case 'nav':
      return 'navigation';
    case 'main':
      return 'main';
    case 'header':
      return isInSectioningContent(snapshot) ? undefined : 'banner';
    case 'footer':
      return isInSectioningContent(snapshot) ? undefined : 'contentinfo';
    case 'aside':
      return 'complementary';
    case 'form':
      return 'form';
    case 'article':
      return 'article';
    case 'section': {
      const name = normalizeName(snapshot.accessibleName ?? attribute(snapshot, 'aria-label'));
      return name ? 'region' : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Resolve a role from a data-only snapshot: a valid explicit role wins,
 * otherwise derive the implicit HTML-AAM role.
 */
export function resolveRoleFromSnapshot(snapshot: RoleSnapshot): string | undefined {
  const explicit = parseExplicitRole(attribute(snapshot, 'role'));
  if (explicit) return explicit;
  return resolveImplicitRoleFromSnapshot(snapshot);
}

function collectSectioningAncestors(el: Element): string[] {
  const ancestors: string[] = [];
  let current: Element | null = el.parentElement;
  while (current) {
    ancestors.push(current.tagName.toLowerCase());
    const root = current.getRootNode();
    current =
      current.parentElement ??
      (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot ? root.host : null);
  }
  return ancestors;
}

function referencedText(el: Element, id: string): string {
  const root = el.getRootNode();
  const lookup = (root as Document).getElementById;
  const target =
    typeof lookup === 'function'
      ? lookup.call(root, id)
      : (el.ownerDocument?.getElementById(id) ?? null);
  return normalizeName(target?.textContent);
}

function sectionAccessibleName(el: Element): string {
  const ariaLabel = normalizeName(el.getAttribute('aria-label'));
  if (ariaLabel) return ariaLabel;
  const labelledBy = (el.getAttribute('aria-labelledby') || '').trim();
  if (labelledBy) {
    const parts = labelledBy
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => referencedText(el, id))
      .filter(Boolean);
    if (parts.length > 0) return normalizeName(parts.join(' '));
  }
  return normalizeName(el.getAttribute('title'));
}

/** Derive the implicit HTML-AAM role for a live DOM element. */
export function resolveImplicitRole(el: Element): string | undefined {
  const tag = el.tagName?.toLowerCase();
  if (!tag) return undefined;

  const attributes: Record<string, string> = {};
  for (const attr of Array.from(el.attributes || [])) {
    attributes[attr.name.toLowerCase()] = attr.value;
  }

  return resolveImplicitRoleFromSnapshot({
    tagName: tag,
    attributes,
    isContentEditable: (el as HTMLElement).isContentEditable === true,
    ...(tag === 'header' || tag === 'footer'
      ? { sectioningAncestors: collectSectioningAncestors(el) }
      : {}),
    ...(tag === 'section' ? { accessibleName: sectionAccessibleName(el) } : {}),
  });
}

/** Resolve the explicit role when valid, else the implicit HTML-AAM role. */
export function resolveAriaRole(el: Element): string | undefined {
  const explicit = parseExplicitRole(el.getAttribute?.('role'));
  if (explicit) return explicit;
  return resolveImplicitRole(el);
}
