import { findIndexedElement } from '../dom-indexer';
import { composedParent } from './composed-dom';
import { querySelectorAllDeep } from './deep-query';

export interface DropdownOptionItem {
  text: string;
  value: string;
  index: number;
  selected: boolean;
}

export interface DropdownOptionsResult {
  success: boolean;
  type: 'select' | 'aria' | 'custom';
  id?: string;
  name?: string;
  options: DropdownOptionItem[];
  error?: string;
  ambiguous?: boolean;
  opened?: boolean;
}

const OPTION_SELECTOR = [
  '[role="option"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="treeitem"]',
  '[data-radix-collection-item]',
  '[data-combobox-option]',
  '.ant-select-item-option',
  '.el-select-dropdown__item',
  '.MuiMenuItem-root',
  '.v-list-item',
  'li[data-value]',
  '[class*="select-item" i]',
].join(', ');

const POPUP_SELECTOR = [
  '[role="listbox"]',
  '[role="menu"]',
  '[data-radix-popper-content-wrapper]',
  '[data-floating-ui-portal]',
  '.ant-select-dropdown',
  '.el-select-dropdown',
  '.MuiMenu-paper',
  '[class*="select-dropdown" i]',
  '[class*="dropdown-menu" i]',
].join(', ');

const NEGATIVE_STATE_TOKEN =
  /(^|[-_])(inactive|unchecked|unselected|not[_-]?selected|not[_-]?active|not[_-]?checked|deselected)([-_]|$)/;
const POSITIVE_STATE_TOKENS = new Set(['selected', 'active', 'checked', 'current']);

function readComputedStyle(el: Element): CSSStyleDeclaration | null {
  try {
    return window.getComputedStyle?.(el) || null;
  } catch {
    return null;
  }
}

function isElementVisible(el: Element | null): boolean {
  if (!el || !el.isConnected) return false;
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;

  let current: Element | null = el;
  for (let depth = 0; current && depth < 32; depth++) {
    if (current.hasAttribute('hidden') || current.getAttribute('aria-hidden') === 'true') {
      return false;
    }
    const style = readComputedStyle(current);
    if (style) {
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse'
      ) {
        return false;
      }
      if (style.opacity && Number.parseFloat(style.opacity) <= 0) return false;
    }
    if (current === document.body || current === document.documentElement) break;
    const parent = composedParent(current);
    if (!parent) break;
    current = parent;
  }

  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (rect && rect.width > 0 && rect.height > 0) return true;
  // Layout-less environments (unit tests, prerender) report a zero rect for
  // every node. The style/attribute checks above remain authoritative there.
  return rect !== null;
}

function hasSelectedState(el: Element): boolean {
  if (el instanceof HTMLOptionElement && el.selected) return true;
  if (el instanceof HTMLInputElement && el.checked) return true;

  if (el.getAttribute('aria-selected') === 'true') return true;
  if (el.getAttribute('aria-checked') === 'true') return true;
  const ariaCurrent = el.getAttribute('aria-current');
  if (ariaCurrent && ariaCurrent !== 'false') return true;

  const dataState = el.getAttribute('data-state')?.toLowerCase();
  if (dataState === 'checked' || dataState === 'selected' || dataState === 'on') return true;

  const classNames =
    typeof el.className === 'string' ? el.className : el.getAttribute('class') || '';
  for (const rawClass of classNames.split(/\s+/)) {
    const lower = rawClass.toLowerCase();
    if (!lower) continue;
    if (NEGATIVE_STATE_TOKEN.test(lower)) continue;
    const tokens = lower.split(/[-_:]+/).filter(Boolean);
    if (tokens.some((token) => POSITIVE_STATE_TOKENS.has(token))) return true;
  }

  return false;
}

function readOptionValue(el: Element, text: string): string {
  if (el instanceof HTMLOptionElement) return el.value;
  return el.getAttribute('data-value') || el.getAttribute('value') || text;
}

function collectOptions(root: Element): DropdownOptionItem[] {
  const items: Element[] = [];
  if (root.matches(OPTION_SELECTOR)) items.push(root);
  items.push(...Array.from(root.querySelectorAll(OPTION_SELECTOR)));

  const options: DropdownOptionItem[] = [];
  for (const item of items) {
    if (!isElementVisible(item)) continue;
    const text = item.textContent?.trim() || '';
    if (!text) continue;
    options.push({
      text,
      value: readOptionValue(item, text),
      index: options.length,
      selected: hasSelectedState(item),
    });
  }
  return options;
}

function resolveOwnedRoots(element: Element, ids: string[]): Element[] {
  const roots: Element[] = [];
  const seen = new Set<Element>();
  const rootNode = typeof element.getRootNode === 'function' ? element.getRootNode() : null;
  for (const id of ids) {
    let candidate: Element | null = null;
    try {
      candidate =
        (rootNode as ShadowRoot | Document | null)?.getElementById?.(id) ||
        document.getElementById(id);
    } catch {
      candidate = document.getElementById(id);
    }
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      roots.push(candidate);
    }
  }
  return roots;
}

function findVisiblePopups(): Element[] {
  return querySelectorAllDeep(POPUP_SELECTOR, document)
    .filter((el) => !el.matches(OPTION_SELECTOR))
    .filter(isElementVisible);
}

function popupOwnsOptions(popup: Element): boolean {
  return popup.matches(OPTION_SELECTOR) || popup.querySelector(OPTION_SELECTOR) !== null;
}

function resolveSelectorTarget(targetSelector: string): {
  element?: Element;
  error?: string;
} {
  let matches: Element[] = [];
  try {
    matches = querySelectorAllDeep(targetSelector, document);
  } catch {
    try {
      matches = Array.from(document.querySelectorAll(targetSelector));
    } catch {
      return {
        error: `Invalid selector "${targetSelector}"`,
      };
    }
  }
  if (matches.length > 1) {
    return {
      error: `Selector "${targetSelector}" matched ${matches.length} elements; an unambiguous dropdown target is required`,
    };
  }
  if (matches.length === 1) return { element: matches[0] };

  try {
    const fallback = document.querySelector(targetSelector);
    return fallback ? { element: fallback } : {};
  } catch {
    return {};
  }
}

function clickTriggerOnce(el: Element): void {
  const htmlEl = el as HTMLElement;
  try {
    htmlEl.focus?.({ preventScroll: true });
  } catch {}
  if (typeof htmlEl.click === 'function') {
    htmlEl.click();
    return;
  }
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
}

async function waitForPopupMount(
  element: Element,
  ownedIds: string[],
  popupsBefore: Set<Element>,
  timeoutMs = 1200,
): Promise<Element | null> {
  const deadline = Date.now() + timeoutMs;

  const findTarget = (): Element | null => {
    const owned = resolveOwnedRoots(element, ownedIds).filter(
      (root) => isElementVisible(root) && popupOwnsOptions(root),
    );
    if (owned.length === 1) return owned[0];
    if (owned.length > 1) return null;

    const newPopups = findVisiblePopups().filter(
      (popup) => !popupsBefore.has(popup) && popupOwnsOptions(popup),
    );
    if (newPopups.length === 1) return newPopups[0];
    return null;
  };

  const immediate = findTarget();
  if (immediate) return immediate;

  return new Promise<Element | null>((resolve) => {
    let done = false;
    let observer: MutationObserver | null = null;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (observer) {
        try {
          observer.disconnect();
        } catch {}
        observer = null;
      }
      if (pollTimer) clearTimeout(pollTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
    };

    const finish = (popup: Element | null) => {
      if (done) return;
      done = true;
      cleanup();
      resolve(popup);
    };

    const check = () => {
      if (done) return;
      const popup = findTarget();
      if (popup) {
        finish(popup);
        return;
      }
      if (Date.now() >= deadline) {
        finish(null);
        return;
      }
      pollTimer = setTimeout(check, 25);
    };

    try {
      observer = new MutationObserver(() => check());
      observer.observe(document.documentElement || document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-expanded', 'aria-hidden', 'hidden', 'style', 'class'],
      });
    } catch {}

    deadlineTimer = setTimeout(() => finish(findTarget()), Math.max(0, deadline - Date.now()));
    check();
  });
}

/**
 * In-page dropdown options extractor.
 * Supports native <select>/<datalist>, ARIA comboboxes/menus, and common custom UI dropdowns.
 * Lives here (not get-dropdown-options.ts) so the bundled inpage-engine script
 * can register it for file-based injection.
 */
export async function inPageExtractDropdownOptions(
  targetIndex?: number,
  targetSelector?: string,
): Promise<DropdownOptionsResult> {
  let element: Element | null = null;
  if (typeof targetIndex === 'number' && targetIndex > 0) {
    element = findIndexedElement(targetIndex);
  }
  if (!element && targetSelector) {
    const resolved = resolveSelectorTarget(targetSelector);
    if (resolved.error) {
      return {
        success: false,
        type: 'select',
        options: [],
        error: resolved.error,
        ambiguous: true,
      };
    }
    element = resolved.element || null;
  }

  if (!element) {
    return {
      success: false,
      type: 'select',
      options: [],
      error: `Element not found for index: ${targetIndex} or selector: ${targetSelector}`,
    };
  }

  const tagName = element.tagName.toLowerCase();

  // 1. Native <select> element (or a container wrapping exactly one <select>).
  const selectMatches =
    tagName === 'select'
      ? [element as HTMLSelectElement]
      : Array.from(element.querySelectorAll('select'));
  if (selectMatches.length > 1) {
    return {
      success: false,
      type: 'select',
      options: [],
      error: `Target <${tagName}> contains ${selectMatches.length} native selects; target one select explicitly`,
      ambiguous: true,
    };
  }
  if (selectMatches.length === 1) {
    const selectEl = selectMatches[0];
    const options: DropdownOptionItem[] = Array.from(selectEl.options).map((opt, idx) => ({
      text: opt.text.trim(),
      value: opt.value,
      index: idx,
      selected: opt.selected,
    }));
    return {
      success: true,
      type: 'select',
      id: selectEl.id || undefined,
      name: selectEl.name || undefined,
      options,
    };
  }

  // 1b. Datalist input: <input list="..."> is owned by the input itself.
  if (element instanceof HTMLInputElement && element.list) {
    const options: DropdownOptionItem[] = Array.from(element.list.options).map((opt, idx) => ({
      text: (opt.label || opt.value).trim(),
      value: opt.value,
      index: idx,
      selected: opt.selected,
    }));
    return {
      success: true,
      type: 'custom',
      id: element.id || undefined,
      name: element.getAttribute('aria-label') || element.name || undefined,
      options,
    };
  }

  const role = element.getAttribute('role')?.toLowerCase();
  const ownedIds = `${element.getAttribute('aria-controls') || ''} ${
    element.getAttribute('aria-owns') || ''
  }`
    .split(/\s+/)
    .filter(Boolean);

  const activeDescendantId = element.getAttribute('aria-activedescendant')?.trim();
  if (activeDescendantId && !ownedIds.includes(activeDescendantId)) {
    let activeDescendant: Element | null = null;
    try {
      activeDescendant = document.getElementById(activeDescendantId);
    } catch {}
    const listbox = activeDescendant?.closest('[role="listbox"], [role="menu"]');
    const ownedId = listbox?.id || activeDescendantId;
    if (ownedId && !ownedIds.includes(ownedId)) ownedIds.push(ownedId);
  }

  const isAriaWidget =
    role === 'combobox' ||
    role === 'listbox' ||
    role === 'menu' ||
    role === 'menubar' ||
    ownedIds.length > 0;

  if (isAriaWidget) {
    // Already-owned options: never mutate the trigger just to read its data.
    const ownedRoots = resolveOwnedRoots(element, ownedIds);
    for (const root of ownedRoots) {
      if (!isElementVisible(root)) continue;
      const options = collectOptions(root);
      if (options.length > 0) {
        return {
          success: true,
          type: 'aria',
          id: element.id || undefined,
          name: element.getAttribute('aria-label') || undefined,
          options,
          opened: false,
        };
      }
    }

    const descendantPopup = Array.from(
      element.querySelectorAll('[role="listbox"], [role="menu"]'),
    ).find((popup) => isElementVisible(popup) && popupOwnsOptions(popup));
    if (descendantPopup) {
      const options = collectOptions(descendantPopup);
      if (options.length > 0) {
        return {
          success: true,
          type: 'aria',
          id: element.id || undefined,
          name: element.getAttribute('aria-label') || undefined,
          options,
          opened: false,
        };
      }
    }

    const expanded = element.getAttribute('aria-expanded') === 'true';
    if (!expanded) {
      // A visible, already-mounted popup means the dropdown is open even when
      // the trigger omits aria-expanded. Only reuse a single unambiguous popup.
      const visiblePopups = findVisiblePopups().filter(popupOwnsOptions);
      if (visiblePopups.length === 1) {
        const options = collectOptions(visiblePopups[0]);
        if (options.length > 0) {
          return {
            success: true,
            type: 'aria',
            id: element.id || undefined,
            name: element.getAttribute('aria-label') || undefined,
            options,
            opened: false,
          };
        }
      }
      if (visiblePopups.length > 1) {
        return {
          success: false,
          type: 'aria',
          options: [],
          error:
            'Multiple visible listbox/menu popups are mounted without an ownership link; target the trigger with aria-controls/aria-owns',
          ambiguous: true,
        };
      }

      const popupsBefore = new Set(findVisiblePopups());
      clickTriggerOnce(element);
      const popup = await waitForPopupMount(element, ownedIds, popupsBefore);
      if (popup) {
        const options = collectOptions(popup);
        if (options.length > 0) {
          return {
            success: true,
            type: 'aria',
            id: element.id || undefined,
            name: element.getAttribute('aria-label') || undefined,
            options,
            opened: true,
          };
        }
      }
      return {
        success: false,
        type: 'aria',
        options: [],
        error:
          'Dropdown trigger clicked once, but no linked or newly mounted option list appeared within 1200ms',
      };
    }

    // Expanded: use an owned popup or a single visible popup. Never scan globally
    // for an unrelated hidden listbox.
    const visiblePopups = findVisiblePopups().filter(popupOwnsOptions);
    if (visiblePopups.length === 1) {
      const options = collectOptions(visiblePopups[0]);
      if (options.length > 0) {
        return {
          success: true,
          type: 'aria',
          id: element.id || undefined,
          name: element.getAttribute('aria-label') || undefined,
          options,
          opened: false,
        };
      }
    }
    if (visiblePopups.length > 1) {
      return {
        success: false,
        type: 'aria',
        options: [],
        error: 'Multiple visible listbox/menu popups are mounted; an ownership link is required',
        ambiguous: true,
      };
    }

    return {
      success: false,
      type: 'aria',
      options: [],
      error: 'Trigger is expanded but no visible option list was found for it',
    };
  }

  // 3. Custom non-ARIA dropdowns (Semantic UI, Bootstrap, Tailwind, etc.)
  const customItems = element.querySelectorAll('.item, .option, li[data-value], [data-value]');
  if (customItems.length > 0) {
    const options: DropdownOptionItem[] = [];
    customItems.forEach((item) => {
      const text = item.textContent?.trim() || '';
      if (!text) return;
      options.push({
        text,
        value: item.getAttribute('data-value') || text,
        index: options.length,
        selected: hasSelectedState(item),
      });
    });

    if (options.length > 0) {
      return {
        success: true,
        type: 'custom',
        id: element.id || undefined,
        name: element.getAttribute('aria-label') || undefined,
        options,
      };
    }
  }

  return {
    success: false,
    type: 'select',
    options: [],
    error: `Target element <${tagName}> is neither a native select nor an ARIA/custom dropdown menu`,
  };
}
