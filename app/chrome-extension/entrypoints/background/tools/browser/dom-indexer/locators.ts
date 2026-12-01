import {
  getLocatorAccessibleName,
  getLocatorLabelText,
  normalizeLocatorText,
} from './accessible-names';
import { isValidAriaRoleToken, resolveAriaRole, STANDARD_ARIA_ROLES } from './aria-roles';
import { composedParent, indexComposedVisibleText } from './composed-dom';
import { querySelectorAllDeep } from './deep-query';
import {
  createDomQueryCache,
  type DomQueryCache,
  getCachedBoundingClientRect,
  getCachedComputedStyle,
} from './dom-cache';
import { extractElementLocationDetails } from './element-location';
import { detectEditorSemantics } from './element-semantics';
import { getNativeChoiceLabels } from './pointer-reachability';

export {
  getAriaLabelledByText,
  getLocatorAccessibleName,
  getNativeLabelText,
  getReferencedSvgName,
} from './accessible-names';

export function isLocatorCandidateVisible(el: Element, cache?: DomQueryCache): boolean {
  const view = el.ownerDocument?.defaultView || window;
  const ownStyle = getCachedComputedStyle(el, view, cache);
  const visibility = ownStyle?.visibility;
  if (visibility === 'hidden' || visibility === 'collapse') return false;
  const hasVisibleChoiceLabel =
    ownStyle?.opacity === '0' && getNativeChoiceLabels(el, view, cache).length > 0;
  const subtreeHiddenMap = cache?.locatorSubtreeHidden ?? null;
  const trail: Element[] = [];
  let hidden = false;
  for (let current: Element | null = el; current; current = composedParent(current)) {
    if (subtreeHiddenMap && subtreeHiddenMap.has(current)) {
      hidden = subtreeHiddenMap.get(current) === true;
      break;
    }
    trail.push(current);
    if (current.hasAttribute('inert') || current.getAttribute('aria-hidden') === 'true') {
      hidden = true;
      break;
    }
    const style = current === el ? ownStyle : getCachedComputedStyle(current, view, cache);
    const canUseLabel = current === el && hasVisibleChoiceLabel;
    if (
      style &&
      (style.display === 'none' || (!canUseLabel && parseFloat(style.opacity || '1') <= 0))
    ) {
      hidden = true;
      break;
    }
  }
  if (subtreeHiddenMap) {
    for (let index = 0; index < trail.length; index++) {
      subtreeHiddenMap.set(trail[index], hidden);
    }
  }
  if (hidden) return false;
  const rect = getCachedBoundingClientRect(el, cache);
  return (
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

export function inPageLocateBySelector(
  selector: string,
  selectorType?: 'css' | 'xpath',
): {
  success: boolean;
  matchCount?: number;
  notFound?: boolean;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  tagName?: string;
  text?: string;
  value?: string;
  frameOffsetX?: number;
  frameOffsetY?: number;
  error?: string;
} {
  if (!selector || typeof selector !== 'string') {
    return { success: false, error: 'Selector parameter must be a non-empty string' };
  }

  try {
    const isXPath =
      selectorType === 'xpath' ||
      selector.startsWith('//') ||
      selector.startsWith('(') ||
      selector.startsWith('/html');

    let rawElements: Element[] = [];

    if (isXPath && typeof document !== 'undefined' && typeof document.evaluate === 'function') {
      try {
        const xRes = document.evaluate(
          selector,
          document,
          null,
          XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
          null,
        );
        for (let i = 0; i < xRes.snapshotLength; i++) {
          const node = xRes.snapshotItem(i);
          if (node instanceof Element) {
            rawElements.push(node);
          }
        }
      } catch (xpathErr) {
        return {
          success: false,
          error: `XPath evaluation error: ${xpathErr instanceof Error ? xpathErr.message : String(xpathErr)}`,
        };
      }
    } else if (typeof document !== 'undefined') {
      const hasCustomShadowCombinator =
        selector.includes('>>>') || selector.includes('/deep/') || selector.includes(' >> ');

      let mainElements: Element[] = [];
      if (!hasCustomShadowCombinator) {
        try {
          mainElements = Array.from(document.querySelectorAll(selector));
        } catch (cssErr) {
          return {
            success: false,
            error: `Invalid CSS selector "${selector}": ${cssErr instanceof Error ? cssErr.message : String(cssErr)}`,
          };
        }
      } else {
        const segments = selector.split(/>>>|\/deep\/|\s>>\s/);
        for (const seg of segments) {
          const trimmed = seg.trim();
          if (!trimmed) continue;
          try {
            document.createDocumentFragment().querySelector(trimmed);
          } catch (segErr) {
            return {
              success: false,
              error: `Invalid CSS selector segment "${trimmed}": ${segErr instanceof Error ? segErr.message : String(segErr)}`,
            };
          }
        }
      }

      let deepElements: Element[] = [];
      try {
        deepElements = querySelectorAllDeep(selector, document);
      } catch (deepErr) {
        return {
          success: false,
          error: `Invalid CSS selector "${selector}": ${deepErr instanceof Error ? deepErr.message : String(deepErr)}`,
        };
      }

      rawElements = Array.from(new Set([...mainElements, ...deepElements]));
    }

    const uniqueElements = Array.from(new Set(rawElements));
    const eligibleMatches: Element[] = [];
    const visibilityCache = createDomQueryCache();

    for (const el of uniqueElements) {
      if (isLocatorCandidateVisible(el, visibilityCache)) {
        eligibleMatches.push(el);
      }
    }

    if (eligibleMatches.length === 0) {
      return {
        success: false,
        matchCount: 0,
        notFound: true,
        error: `Element not found by selector: ${selector}`,
      };
    }

    if (eligibleMatches.length > 1) {
      return {
        success: false,
        matchCount: eligibleMatches.length,
        error: `Strict mode violation: selector "${selector}" resolved to ${eligibleMatches.length} visible elements in current frame. Specify a more specific selector, text, or ref.`,
      };
    }

    const loc = extractElementLocationDetails(eligibleMatches[0]);
    if (!Number.isFinite(loc.x) || !Number.isFinite(loc.y)) {
      return {
        success: false,
        error: `Element found by selector "${selector}" has non-finite coordinates (x: ${loc.x}, y: ${loc.y})`,
      };
    }

    return {
      ...loc,
      matchCount: 1,
    };
  } catch (err) {
    return {
      success: false,
      error: `Selector lookup error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function locatorIsInteractive(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'body' || tag === 'html') return false;
  if (['button', 'select', 'textarea', 'summary', 'option', 'a'].includes(tag)) return true;
  if (tag === 'input' && (el as HTMLInputElement).type !== 'hidden') return true;
  const role = resolveAriaRole(el);
  if (
    role &&
    [
      'button',
      'link',
      'checkbox',
      'radio',
      'tab',
      'menuitem',
      'option',
      'switch',
      'textbox',
      'combobox',
      'searchbox',
    ].includes(role)
  ) {
    return true;
  }
  return (
    el.hasAttribute('onclick') ||
    el.hasAttribute('data-action') ||
    (typeof (el as HTMLElement).tabIndex === 'number' && (el as HTMLElement).tabIndex >= 0)
  );
}

export function collapseNestedLocatorMatches(
  elements: Element[],
  isInteractive = locatorIsInteractive,
  parentOf = composedParent,
): Element[] {
  if (elements.length <= 1) return elements;
  const interactive = new Map(elements.map((element) => [element, isInteractive(element)]));
  const interactiveAncestors = new Set<Element>();
  const passiveAncestors = new Set<Element>();
  for (const el of elements) {
    const ancestors = interactive.get(el) ? interactiveAncestors : passiveAncestors;
    for (let parent = parentOf(el); parent && !ancestors.has(parent); parent = parentOf(parent)) {
      ancestors.add(parent);
    }
  }

  const hasInteractiveAncestor = new WeakMap<Element, boolean>();
  return elements.filter((el) => {
    if (interactiveAncestors.has(el)) return false;
    if (interactive.get(el)) return true;
    if (passiveAncestors.has(el)) return false;

    const trail: Element[] = [];
    let dominated = false;
    for (let parent = parentOf(el); parent; parent = parentOf(parent)) {
      if (interactive.get(parent)) {
        dominated = true;
        break;
      }
      const cached = hasInteractiveAncestor.get(parent);
      if (cached !== undefined) {
        dominated = cached;
        break;
      }
      trail.push(parent);
    }
    for (const ancestor of trail) hasInteractiveAncestor.set(ancestor, dominated);
    return !dominated;
  });
}

function finalizeLocatorMatches(elements: Element[], descriptor: string) {
  const matches = collapseNestedLocatorMatches(elements);
  if (matches.length === 0) {
    return {
      success: false,
      matchCount: 0,
      notFound: true,
      error: `Element not found matching ${descriptor}`,
    };
  }
  if (matches.length > 1) {
    return {
      success: false,
      matchCount: matches.length,
      error: `Strict mode violation: ${descriptor} resolved to ${matches.length} visible elements in current frame. Specify a unique target.`,
    };
  }
  const location = extractElementLocationDetails(matches[0]);
  if (!Number.isFinite(location.x) || !Number.isFinite(location.y)) {
    return {
      success: false,
      error: `Element found matching ${descriptor} has non-finite coordinates`,
    };
  }
  return { ...location, matchCount: 1 };
}

export interface LocateByLabelOptions {
  exact?: boolean;
}

export function inPageLocateByLabel(label: string, options: LocateByLabelOptions = {}) {
  const target = normalizeLocatorText(label);
  if (!target) return { success: false, error: 'Label must be provided' };
  const targetLower = target.toLowerCase();
  const candidates = querySelectorAllDeep(
    'input:not([type="hidden"]), textarea, select, button, [role], [aria-label], [aria-labelledby]',
    document,
  );
  const visibilityCache = createDomQueryCache();
  const matches = candidates.filter((el) => {
    if (!isLocatorCandidateVisible(el, visibilityCache)) return false;
    const candidate = getLocatorLabelText(el);
    if (!candidate) return false;
    return options.exact ? candidate === target : candidate.toLowerCase().includes(targetLower);
  });
  return finalizeLocatorMatches(matches, `label "${label}"`);
}

export interface LocateByRoleOptions {
  name?: string;
  exact?: boolean;
}

const ROLE_LOCATOR_CANDIDATE_SELECTOR = [
  'button',
  'a',
  'area',
  'input',
  'textarea',
  'select',
  'option',
  'optgroup',
  'summary',
  'details',
  'dialog',
  'progress',
  'output',
  'table',
  'tbody',
  'thead',
  'tfoot',
  'tr',
  'td',
  'th',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'img',
  'ul',
  'ol',
  'li',
  'nav',
  'main',
  'header',
  'footer',
  'aside',
  'form',
  'section',
  'article',
  'fieldset',
  'hr',
  '[role]',
  '[contenteditable]',
].join(',');

export function inPageLocateByRole(role: string, options: LocateByRoleOptions = {}) {
  const targetRole = normalizeLocatorText(role).toLowerCase();
  if (!isValidAriaRoleToken(targetRole)) {
    return {
      success: false,
      error: `Unsupported role locator "${role}". ${STANDARD_ARIA_ROLES.length} standard non-abstract ARIA 1.2 roles are accepted (for example: button, link, textbox, checkbox, radio, combobox, listbox, slider, switch, tab, menuitem, treeitem). Pseudo-roles composer/editor are reserved for text locators.`,
    };
  }
  const targetName = normalizeLocatorText(options.name || '');
  const targetNameLower = targetName.toLowerCase();
  const candidates = querySelectorAllDeep(ROLE_LOCATOR_CANDIDATE_SELECTOR, document);
  const visibilityCache = createDomQueryCache();
  const matches = candidates.filter((el) => {
    if (!isLocatorCandidateVisible(el, visibilityCache)) return false;
    if (resolveAriaRole(el) !== targetRole) return false;
    if (!targetName) return true;
    const accessibleName = getLocatorAccessibleName(el);
    return options.exact
      ? accessibleName === targetName
      : accessibleName.toLowerCase().includes(targetNameLower);
  });
  return finalizeLocatorMatches(
    matches,
    `role "${targetRole}"${targetName ? ` name "${targetName}"` : ''}`,
  );
}

export interface LocateByTextOptions {
  role?: string;
  exact?: boolean;
  visibleOnly?: boolean;
  threshold?: number;
  mode?: 'legacy' | 'text';
}

const MAX_TEXT_LOCATOR_NODES = 16_384;

const MAX_TEXT_LOCATOR_CANDIDATES = 8_192;

const MAX_TEXT_LOCATOR_CHARACTERS = 1024 * 1024;

function indexTextOccurrences(source: string, query: string): Uint32Array {
  const prefixes = new Uint32Array(query.length);
  for (let index = 1, matched = 0; index < query.length; index++) {
    while (matched && query[matched] !== query[index]) matched = prefixes[matched - 1];
    if (query[matched] === query[index]) matched++;
    prefixes[index] = matched;
  }

  const nextOccurrence = new Uint32Array(source.length + 1);
  for (let index = 0, matched = 0; index < source.length; index++) {
    while (matched && query[matched] !== source[index]) matched = prefixes[matched - 1];
    if (query[matched] === source[index]) matched++;
    if (matched === query.length) {
      const start = index - query.length + 1;
      nextOccurrence[start] = start + 1;
      matched = prefixes[matched - 1];
    }
  }
  for (let index = source.length - 1; index >= 0; index--) {
    if (!nextOccurrence[index]) nextOccurrence[index] = nextOccurrence[index + 1];
  }
  return nextOccurrence;
}

/**
 * Locate element coordinates and info by visible text content and/or ARIA role.
 * Enforces strict uniqueness within the frame: multiple matching visible elements fail closed with matchCount and strict error.
 */
export function inPageLocateByText(
  text: string,
  roleOrOptions?: string | LocateByTextOptions,
): {
  success: boolean;
  matchCount?: number;
  notFound?: boolean;
  budgetExceeded?: boolean;
  index?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  tagName?: string;
  inputType?: string;
  text?: string;
  value?: string;
  role?: string;
  isClickable?: boolean;
  frameOffsetX?: number;
  frameOffsetY?: number;
  error?: string;
} {
  const role =
    typeof roleOrOptions === 'string'
      ? roleOrOptions
      : roleOrOptions && typeof roleOrOptions === 'object' && typeof roleOrOptions.role === 'string'
        ? roleOrOptions.role
        : undefined;

  const isExact =
    typeof roleOrOptions === 'object' && roleOrOptions !== null
      ? Boolean(roleOrOptions.exact)
      : false;
  const textOnly =
    typeof roleOrOptions === 'object' && roleOrOptions !== null && roleOrOptions.mode === 'text';

  if (!text && !role) {
    return { success: false, error: 'Either text or role must be provided' };
  }

  const budgetExceeded = {
    success: false,
    budgetExceeded: true,
    error: 'Text lookup exceeded its scan budget. Use a unique CSS selector or a fresh ref.',
  };
  if (text && text.length > MAX_TEXT_LOCATOR_CHARACTERS) return budgetExceeded;

  try {
    const displayTarget = normalizeLocatorText(text || '');
    const normalizedTarget = displayTarget.toLowerCase();
    const isSeekingComposer = role === 'composer' || role === 'editor';
    const normalizedRole = role?.toLowerCase();

    let selector: string;
    if (role) {
      if (isSeekingComposer) {
        selector =
          '[role="textbox"], textarea, [contenteditable], [data-testid*="composer" i], [data-testid*="editor" i], [data-testid*="post" i], [data-testid*="tweet" i], [data-testid*="comment" i], [data-testid*="chat" i], [data-testid*="message" i], .DraftEditor-root, .ProseMirror, .ql-editor, .monaco-editor, .cm-editor, .tiptap, div, span, [role]';
      } else {
        selector = ROLE_LOCATOR_CANDIDATE_SELECTOR;
      }
    } else {
      selector = 'button, a, input, textarea, select, span, p, div, h1, h2, h3, h4, [role]';
    }

    const visibilityCache = createDomQueryCache();
    const projection = indexComposedVisibleText(document, visibilityCache, {
      maxNodes: MAX_TEXT_LOCATOR_NODES,
      maxCharacters: MAX_TEXT_LOCATOR_CHARACTERS,
      maxCandidates: MAX_TEXT_LOCATOR_CANDIDATES,
      candidatesOnly: !displayTarget,
      isCandidate: (el) => el.matches(selector),
    });
    if (!projection) return budgetExceeded;
    const caseSensitive = textOnly && isExact;
    const targetText = caseSensitive ? displayTarget : normalizedTarget;
    const sharedOffsets =
      caseSensitive || !/(?![A-Z])\p{Changes_When_Lowercased}/u.test(projection.text);
    const nextOccurrence =
      targetText && sharedOffsets
        ? indexTextOccurrences(
            caseSensitive ? projection.text : projection.text.toLowerCase(),
            targetText,
          )
        : null;
    const foldedMatches = new Map<string, { full: boolean; partial: boolean }>();
    let remainingCharacters = MAX_TEXT_LOCATOR_CHARACTERS;
    const exactMatches: Element[] = [];
    const substringMatches: Element[] = [];
    const roleOnlyMatches: Element[] = [];

    for (const [el, range] of projection.ranges) {
      if (isSeekingComposer) {
        const semantics = detectEditorSemantics(el);
        if (!semantics.isEditor && !semantics.isComposer) continue;
      } else if (normalizedRole && resolveAriaRole(el) !== normalizedRole) {
        continue;
      }

      if (!targetText) {
        if (isLocatorCandidateVisible(el, visibilityCache)) roleOnlyMatches.push(el);
        continue;
      }

      const start = range.start + Number(projection.text[range.start] === ' ');
      const end = range.end - Number(projection.text[range.end - 1] === ' ');
      let full = false;
      let partial = false;
      if (end > start) {
        if (nextOccurrence) {
          const occurrence = nextOccurrence[start];
          partial = occurrence > 0 && occurrence - 1 + targetText.length <= end;
          full = partial && end - start === targetText.length;
        } else {
          const key = start + ':' + end;
          let matches = foldedMatches.get(key);
          if (!matches) {
            remainingCharacters -= end - start;
            if (remainingCharacters < 0) return budgetExceeded;
            const folded = projection.text.slice(start, end).toLowerCase();
            matches = { full: folded === targetText, partial: folded.includes(targetText) };
            foldedMatches.set(key, matches);
          }
          ({ full, partial } = matches);
        }
      }

      if (!textOnly && !full) {
        const value = (el as HTMLInputElement).value;
        const rawLabel = el.getAttribute('aria-label') || '';
        const rawPlaceholder = el.getAttribute('placeholder') || '';
        const rawValue = typeof value === 'string' ? value : '';
        remainingCharacters -= rawLabel.length + rawPlaceholder.length + rawValue.length;
        if (remainingCharacters < 0) return budgetExceeded;
        const ariaLabel = rawLabel.trim().toLowerCase();
        const placeholder = rawPlaceholder.trim().toLowerCase();
        full =
          ariaLabel === targetText ||
          placeholder === targetText ||
          rawValue.trim().toLowerCase() === targetText;
        partial ||= ariaLabel.includes(targetText) || placeholder.includes(targetText);
      }

      if ((full || (partial && !isExact)) && isLocatorCandidateVisible(el, visibilityCache)) {
        (full ? exactMatches : substringMatches).push(el);
      }
    }

    function isInteractive(el: Element): boolean {
      if (!(el instanceof Element)) return false;
      const tag = el.tagName.toLowerCase();
      if (tag === 'body' || tag === 'html') return false;
      if (
        tag === 'button' ||
        tag === 'select' ||
        tag === 'textarea' ||
        tag === 'summary' ||
        tag === 'option'
      ) {
        return true;
      }
      if (tag === 'input' && (el as HTMLInputElement).type !== 'hidden') {
        return true;
      }
      if (tag === 'a' && ((el as HTMLAnchorElement).href || el.hasAttribute('href'))) {
        return true;
      }
      if (
        (el as HTMLElement).isContentEditable ||
        el.getAttribute('contenteditable') === 'true' ||
        el.getAttribute('contenteditable') === ''
      ) {
        return true;
      }
      const elRole = el.getAttribute('role')?.toLowerCase();
      const interactiveRoles = new Set([
        'button',
        'link',
        'checkbox',
        'radio',
        'tab',
        'menuitem',
        'menuitemcheckbox',
        'menuitemradio',
        'option',
        'switch',
        'textbox',
        'combobox',
        'searchbox',
        'spinbutton',
      ]);
      if (elRole && interactiveRoles.has(elRole)) {
        return true;
      }
      if (
        el.hasAttribute('onclick') ||
        el.hasAttribute('oncontextmenu') ||
        el.hasAttribute('ondblclick') ||
        (typeof (el as HTMLElement).tabIndex === 'number' && (el as HTMLElement).tabIndex >= 0) ||
        el.hasAttribute('data-action') ||
        el.getAttribute('aria-pressed') !== null ||
        el.getAttribute('aria-expanded') !== null ||
        el.getAttribute('aria-selected') !== null ||
        el.getAttribute('aria-checked') !== null
      ) {
        return true;
      }
      return getCachedComputedStyle(el, undefined, visibilityCache)?.cursor === 'pointer';
    }

    function collapseNested(elements: Element[]): Element[] {
      return collapseNestedLocatorMatches(
        elements,
        isInteractive,
        (el) => el?.parentElement ?? null,
      );
    }

    let targetElementList: Element[] = [];
    if (normalizedTarget) {
      const collapsedExact = collapseNested(exactMatches);
      if (collapsedExact.length > 0) {
        targetElementList = collapsedExact;
      } else if (!isExact) {
        targetElementList = collapseNested(substringMatches);
      }
    } else {
      targetElementList = collapseNested(roleOnlyMatches);
    }

    if (targetElementList.length === 0) {
      return {
        success: false,
        matchCount: 0,
        notFound: true,
        error: `Element not found matching text="${text}" role="${role || ''}"`,
      };
    }

    if (targetElementList.length > 1) {
      return {
        success: false,
        matchCount: targetElementList.length,
        error: `Strict mode violation: text "${text || role}" resolved to ${targetElementList.length} visible elements in current frame. Specify a more specific selector, text, or ref.`,
      };
    }

    const loc = extractElementLocationDetails(targetElementList[0]);
    if (!Number.isFinite(loc.x) || !Number.isFinite(loc.y)) {
      return {
        success: false,
        error: `Element found matching text="${text}" has non-finite coordinates (x: ${loc.x}, y: ${loc.y})`,
      };
    }

    return {
      ...loc,
      matchCount: 1,
    };
  } catch (err) {
    return {
      success: false,
      error: `Text lookup error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
