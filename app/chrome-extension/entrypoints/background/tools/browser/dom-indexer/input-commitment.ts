import type { ScrollInfo } from 'chrome-mcp-shared';
import { composedContains } from './composed-dom';
import { getDeepActiveElement } from './composed-focus';
import { querySelectorAllDeep, querySelectorDeep } from './deep-query';
import { detectEditorSemantics } from './element-semantics';
import {
  derefElement,
  findIndexedElement,
  getIsolatedIndexMap,
  indexElement,
  parseElementIndex,
} from './index-state';
import { buildScopedScrollInfo, computeInteractionScope } from './modal-scope';
import { getInputValuePreview, type InputValuePreview } from './input-value-preview';
import { resolveAriaRole } from './aria-roles';

export function cleanAndNormalizeText(str: string): string {
  return str
    .replace(/[\u200B-\u200D\uFEFF]/g, '') // strip zero-width characters (Draft.js/Lexical artifacts)
    .replace(/\u00A0/g, ' ') // non-breaking space to normal space
    .replace(/\r\n|\r/g, '\n') // newline normalization
    .replace(/[ \t]+/g, ' ') // collapse horizontal spaces
    .trim();
}

export function parseStrictBoolean(value: string): boolean | null {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();
  if (['true', '1', 'yes', 'on', 'checked'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off', 'unchecked'].includes(normalized)) return false;
  return null;
}

const COMBOBOX_OPTION_SELECTOR = [
  '[role="option"]',
  '[role="menuitem"]',
  '[role="treemenuitem"]',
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

const COMBOBOX_POPUP_SELECTOR = [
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

function isComboboxElementVisible(el: Element | null): boolean {
  if (!el || !el.isConnected) return false;
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;

  let current: Element | null = el;
  for (let depth = 0; current && depth < 32; depth++) {
    if (current.hasAttribute('hidden') || current.getAttribute('aria-hidden') === 'true') {
      return false;
    }
    let style: CSSStyleDeclaration | null = null;
    try {
      style = window.getComputedStyle?.(current) || null;
    } catch {}
    if (style) {
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      if (style.opacity && Number.parseFloat(style.opacity) <= 0) return false;
    }
    if (current === document.body || current === document.documentElement) break;
    const parent: Element | null =
      current.parentElement ||
      ((current.getRootNode() as ShadowRoot | null)?.host as Element | null) ||
      null;
    if (!parent) break;
    current = parent;
  }

  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (rect && rect.width > 0 && rect.height > 0) return true;
  return rect !== null;
}

function getOwnedComboboxIds(element: Element): string[] {
  return `${element.getAttribute('aria-controls') || ''} ${element.getAttribute('aria-owns') || ''}`
    .split(/\s+/)
    .filter(Boolean);
}

function resolveOwnedComboboxRoots(element: Element, ids: string[]): Element[] {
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

function findVisibleComboboxPopups(): Element[] {
  return querySelectorAllDeep(COMBOBOX_POPUP_SELECTOR, document)
    .filter((el) => !el.matches(COMBOBOX_OPTION_SELECTOR))
    .filter(isComboboxElementVisible);
}

function comboboxPopupHasOptions(popup: Element): boolean {
  return (
    popup.matches(COMBOBOX_OPTION_SELECTOR) ||
    popup.querySelector(COMBOBOX_OPTION_SELECTOR) !== null
  );
}

function collectComboboxOptions(root: Element): Element[] {
  const seen = new Set<Element>();
  const options: Element[] = [];
  if (root.matches(COMBOBOX_OPTION_SELECTOR)) {
    seen.add(root);
    options.push(root);
  }
  for (const option of Array.from(root.querySelectorAll(COMBOBOX_OPTION_SELECTOR))) {
    if (!seen.has(option)) {
      seen.add(option);
      options.push(option);
    }
  }
  return options.filter(isComboboxElementVisible);
}

function clickComboboxTriggerOnce(element: Element): void {
  const htmlEl = element as HTMLElement;
  try {
    htmlEl.focus?.({ preventScroll: true });
  } catch {}
  if (typeof htmlEl.click === 'function') {
    htmlEl.click();
    return;
  }
  element.dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }),
  );
}

function clickComboboxOptionOnce(option: Element, preserveFocus: boolean): void {
  const htmlEl = option as HTMLElement;
  if (!preserveFocus) {
    try {
      htmlEl.focus?.({ preventScroll: true });
    } catch {}
  }
  try {
    option.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true }),
    );
  } catch {}
  option.dispatchEvent(
    new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true }),
  );
  option.dispatchEvent(
    new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true }),
  );
  if (typeof htmlEl.click === 'function') {
    htmlEl.click();
  } else {
    option.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }),
    );
  }
}

async function waitForComboboxPopup(
  element: Element,
  popupsBefore: Set<Element>,
  timeoutMs = 1200,
): Promise<Element | null> {
  const deadline = Date.now() + timeoutMs;

  const find = (): Element | null => {
    const ownedIds = getOwnedComboboxIds(element);
    const owned = resolveOwnedComboboxRoots(element, ownedIds).filter(
      (root) => isComboboxElementVisible(root) && comboboxPopupHasOptions(root),
    );
    if (owned.length === 1) return owned[0];
    if (ownedIds.length > 0) return null;

    const fresh = findVisibleComboboxPopups().filter(
      (popup) => !popupsBefore.has(popup) && comboboxPopupHasOptions(popup),
    );
    if (fresh.length === 1) return fresh[0];
    return null;
  };

  const immediate = find();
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
      const popup = find();
      if (popup) {
        finish(popup);
        return;
      }
      if (Date.now() >= deadline) {
        finish(null);
        return;
      }
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = setTimeout(check, 25);
    };

    try {
      observer = new MutationObserver(() => check());
      observer.observe(document.documentElement || document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          'aria-controls',
          'aria-owns',
          'aria-expanded',
          'aria-hidden',
          'hidden',
          'style',
          'class',
        ],
      });
    } catch {}

    deadlineTimer = setTimeout(() => finish(find()), Math.max(0, deadline - Date.now()));
    check();
  });
}

function readComboboxDisplay(element: Element): { text: string; value: string } {
  const innerInput =
    element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
      ? element
      : element.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea');
  const text =
    cleanAndNormalizeText(
      element.getAttribute('aria-valuetext') ||
        element.getAttribute('data-selected-label') ||
        (element.querySelector(COMBOBOX_OPTION_SELECTOR) ? '' : element.textContent) ||
        '',
    ) || '';
  const value =
    cleanAndNormalizeText(
      innerInput?.value ||
        element.getAttribute('aria-valuenow') ||
        element.getAttribute('data-value') ||
        element.getAttribute('value') ||
        '',
    ) || '';
  return { text, value };
}

function comboboxOptionSelected(option: Element): boolean {
  if (option instanceof HTMLOptionElement && option.selected) return true;
  if (option instanceof HTMLInputElement && option.checked) return true;
  return (
    option.getAttribute('aria-selected') === 'true' ||
    option.getAttribute('aria-checked') === 'true' ||
    option.getAttribute('data-selected') === 'true'
  );
}

async function waitForComboboxCommitment(
  element: Element,
  optionRoot: Element,
  option: Element,
  expectedText: string,
  expectedValue: string,
  before: ReturnType<typeof readComboboxDisplay>,
  wasSelected: boolean,
  timeoutMs = 600,
): Promise<{ committed: boolean; observed: string }> {
  const deadline = Date.now() + timeoutMs;
  const expected = new Set(
    [expectedText, expectedValue]
      .map((value) => cleanAndNormalizeText(value).toLowerCase())
      .filter(Boolean),
  );
  const attached = () => element.isConnected && element.ownerDocument === document;
  const check = () => {
    if (!attached()) return { committed: false, observed: 'the control was replaced or detached' };
    const display = readComboboxDisplay(element);
    if (
      (display.text !== before.text && expected.has(display.text.toLowerCase())) ||
      (display.value !== before.value && expected.has(display.value.toLowerCase()))
    ) {
      return { committed: true, observed: 'control changed to the requested option' };
    }
    if (
      !wasSelected &&
      option.isConnected &&
      composedContains(optionRoot, option) &&
      comboboxOptionSelected(option)
    ) {
      return { committed: true, observed: 'the requested option is selected' };
    }
    return { committed: false, observed: 'the control did not retain the requested option' };
  };

  // Event handlers can roll back the edit in microtasks. Read in the next task.
  await new Promise((resolve) => setTimeout(resolve, 0));
  let latest = check();
  while (!latest.committed && attached() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    latest = check();
  }
  return latest;
}

/**
 * Focus Guard: strictly verifies that document.activeElement is indeed the target element.
 * Traverses shadow roots if present. If the target element was clicked but did not acquire focus,
 * attempts programmatic focus fallback. If activeElement is a previously focused element, returns isFocused: false
 * to prevent misdirected text typing and concatenation.
 */
export function inPageVerifyActiveElement(
  refOrIndex?: number | string,
  selector?: string,
): {
  success: boolean;
  isFocused: boolean;
  targetTag?: string;
  activeTag?: string;
  activeId?: string;
  activeName?: string;
  error?: string;
} {
  let targetEl: Element | null = null;
  // If a CSS selector is provided, prioritize it for dynamic SPAs where indices drift
  if (selector) {
    try {
      targetEl = document.querySelector(selector);
    } catch {}
  }
  if (!targetEl && refOrIndex !== undefined && refOrIndex !== null && refOrIndex !== '') {
    targetEl = findIndexedElement(refOrIndex);
  }
  if (!targetEl && typeof refOrIndex === 'string') {
    try {
      targetEl = document.querySelector(refOrIndex);
    } catch {}
  }

  if (!targetEl) {
    return {
      success: false,
      isFocused: false,
      error: `Target element [${refOrIndex ?? selector}] not found in DOM during active element verification`,
    };
  }

  let active = getDeepActiveElement();

  // Check if active matches targetEl or is contained within targetEl (e.g. contenteditable or custom input inside wrapper)
  let isFocused = composedContains(targetEl, active);

  // If focus failed via mouse click, attempt programmatic focus fallback
  if (!isFocused && typeof (targetEl as HTMLElement).focus === 'function') {
    try {
      (targetEl as HTMLElement).focus({ preventScroll: true });
      active = getDeepActiveElement();
      isFocused = composedContains(targetEl, active);
    } catch {}
  }

  // If still not focused and targetEl is a composite container wrapping an input/textarea/contenteditable
  if (!isFocused && typeof targetEl.querySelector === 'function') {
    const innerFocusable = querySelectorDeep(
      'input:not([type="hidden"]), textarea, [contenteditable="true"]',
      targetEl,
    ) as HTMLElement | null;
    if (innerFocusable && typeof innerFocusable.focus === 'function') {
      try {
        innerFocusable.focus({ preventScroll: true });
        active = getDeepActiveElement();
        isFocused =
          active === targetEl || active === innerFocusable || composedContains(targetEl, active);
      } catch {}
    }
  }

  const targetTag = targetEl.tagName.toLowerCase();
  const activeTag = active?.tagName?.toLowerCase() || 'none';
  const activeId = (active as HTMLElement)?.id || undefined;
  const activeName = (active as HTMLInputElement)?.name || undefined;

  if (!isFocused) {
    const activeDesc = `<${activeTag}${activeId ? '#' + activeId : ''}${activeName ? '[name="' + activeName + '"]' : ''}>`;
    return {
      success: false,
      isFocused: false,
      targetTag,
      activeTag,
      activeId,
      activeName,
      error: `Focus verification failed: target element [${refOrIndex ?? selector}] (<${targetTag}>) is not active. document.activeElement is ${activeDesc}. Target element could not be focused.`,
    };
  }

  return {
    success: true,
    isFocused: true,
    targetTag,
    activeTag,
    activeId,
    activeName,
  };
}

/**
 * Chained Snapshot Helper: extracts lightweight active element & modal state
 * for instant post-action feedback without requiring a full DOM re-scan.
 */
export function inPageGetActiveElementSummary(): InputValuePreview & {
  tagName?: string;
  id?: string;
  role?: string;
  type?: string;
  isInput?: boolean;
  text?: string;
  hasActiveModal?: boolean;
  activeModal?: string;
  focusTrapped?: boolean;
  modalIsolated?: boolean;
  isConfirmationTrap?: boolean;
  scrollInfo?: ScrollInfo;
} {
  try {
    const el = getDeepActiveElement();
    const scope = computeInteractionScope(window);
    const hasActiveModal = scope.focusTrapped;
    const scrollInfo = buildScopedScrollInfo(scope.roots, window, {
      modalActive: scope.focusTrapped,
      containers: scope.scrollContainers,
    });
    const modalState = {
      hasActiveModal,
      activeModal: scope.activeModal,
      focusTrapped: scope.focusTrapped,
      modalIsolated: scope.modalIsolated,
      isConfirmationTrap: scope.isConfirmationTrap,
      scrollInfo,
    };

    if (!el || el === document.body || el === document.documentElement) {
      return modalState;
    }

    const targetEl = el as HTMLElement;
    const tagName = targetEl.tagName.toLowerCase();
    const id = targetEl.id || undefined;
    const role = targetEl.getAttribute('role') || undefined;
    const type = targetEl.getAttribute('type') || undefined;
    const isInput =
      ['input', 'textarea', 'select'].includes(tagName) ||
      targetEl.getAttribute('contenteditable') === 'true';
    const label =
      targetEl instanceof HTMLSelectElement
        ? targetEl.selectedOptions[0]?.label
        : targetEl.textContent;
    const text = label?.trim().slice(0, 60) || undefined;

    return {
      tagName,
      id,
      role,
      type,
      isInput,
      ...(isInput ? getInputValuePreview(targetEl, 60) : {}),
      text,
      ...modalState,
    };
  } catch {
    return {};
  }
}

/**
 * Selects an option on custom div[role="combobox"] / [role="listbox"] elements.
 * The option list is bound to the control by aria-controls/aria-owns or by being
 * newly mounted after a single trigger click. Selection is reported committed
 * only after the control or option state is observed to change.
 */
export async function inPageSelectCustomCombobox(
  refOrIndex?: number | string,
  selector?: string,
  valueToSelect?: string,
  exact = false,
): Promise<{
  success: boolean;
  committed: boolean;
  selectedText?: string;
  selectedValue?: string;
  status?: 'unknown';
  diagnostics?: string;
  error?: string;
}> {
  let element: Element | null = null;
  if (selector) {
    try {
      const matches = querySelectorAllDeep(selector, document);
      if (matches.length > 1) {
        return {
          success: false,
          committed: false,
          error: `Combobox selector "${selector}" matched ${matches.length} elements; an unambiguous target is required`,
        };
      }
      element = matches[0] || document.querySelector(selector);
    } catch {}
  }
  if (!element && refOrIndex !== undefined && refOrIndex !== null && refOrIndex !== '') {
    element = findIndexedElement(refOrIndex);
  }
  if (!element && typeof refOrIndex === 'string') {
    try {
      element = document.querySelector(refOrIndex);
    } catch {}
  }

  if (!element) {
    return {
      success: false,
      committed: false,
      error: `Combobox target [${refOrIndex ?? selector}] not found in active DOM`,
    };
  }

  const targetVal = String(valueToSelect ?? '').trim();
  if (!targetVal) {
    return {
      success: false,
      committed: false,
      error: 'A non-empty option label or value is required',
    };
  }

  // 1. Native <select> or container wrapping a <select>
  const selectEl =
    element.tagName.toLowerCase() === 'select'
      ? (element as HTMLSelectElement)
      : element.querySelector('select');
  if (selectEl) {
    const options = Array.from(selectEl.options);
    const exactValue = options.filter((opt) => opt.value.trim() === targetVal);
    const exactText = options.filter(
      (opt) => opt.label.trim() === targetVal || opt.text.trim() === targetVal,
    );
    const matches = exactValue.length > 0 ? exactValue : exactText;
    if (matches.length === 0) {
      const available = options
        .map((opt) => opt.text.trim())
        .filter(Boolean)
        .slice(0, 8)
        .join(', ');
      return {
        success: false,
        committed: false,
        error: `No select option exactly matches "${targetVal}". Available options: [${available}]`,
      };
    }
    if (matches.length > 1) {
      return {
        success: false,
        committed: false,
        error: `Ambiguous select option "${targetVal}" matches ${matches.length} options; no option was changed`,
      };
    }

    const option = matches[0];
    if (!isComboboxElementVisible(selectEl)) {
      return {
        success: false,
        committed: false,
        error: 'Select is not visible or actionable',
      };
    }

    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    if (nativeSetter) {
      nativeSetter.call(selectEl, option.value);
    } else {
      selectEl.value = option.value;
    }
    selectEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    selectEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

    await new Promise((resolve) => setTimeout(resolve, 0));
    const committed =
      selectEl.isConnected &&
      selectEl.ownerDocument === document &&
      selectEl.selectedOptions.length === 1 &&
      selectEl.selectedOptions[0] === option;
    return {
      success: committed,
      committed,
      selectedText: option.text.trim(),
      selectedValue: option.value,
      ...(committed
        ? {}
        : {
            status: 'unknown',
            error: 'Select did not retain the requested option after dispatch',
          }),
    };
  }

  // 2. Custom ARIA combobox / listbox.
  const role = resolveAriaRole(element);
  if (
    role !== 'combobox' &&
    role !== 'listbox' &&
    element.getAttribute('aria-haspopup') !== 'listbox' &&
    !['list', 'both', 'inline'].includes(element.getAttribute('aria-autocomplete') ?? '')
  ) {
    return {
      success: false,
      committed: false,
      error: 'Target has no selectable options. Use fill for an editable text value.',
    };
  }
  const isEditable =
    (element instanceof HTMLInputElement && !element.readOnly) ||
    (element instanceof HTMLTextAreaElement && !element.readOnly) ||
    (element instanceof HTMLElement && element.isContentEditable);
  if (element.matches(':disabled, [aria-disabled="true"]') || !isComboboxElementVisible(element)) {
    return { success: false, committed: false, error: 'Combobox is disabled or hidden.' };
  }
  const ownedIds = getOwnedComboboxIds(element);
  let optionRoot: Element | null = null;

  const ownedRoots = resolveOwnedComboboxRoots(element, ownedIds).filter(
    (root) => isComboboxElementVisible(root) && comboboxPopupHasOptions(root),
  );
  if (ownedRoots.length === 1) {
    optionRoot = ownedRoots[0];
  } else if (ownedRoots.length > 1) {
    return {
      success: false,
      committed: false,
      error: `Combobox owns ${ownedRoots.length} option lists; refusing to guess`,
    };
  }

  if (!optionRoot && ownedIds.length === 0) {
    const descendantPopups = Array.from(
      element.querySelectorAll('[role="listbox"], [role="menu"]'),
    ).filter((popup) => isComboboxElementVisible(popup) && comboboxPopupHasOptions(popup));
    if (descendantPopups.length > 1) {
      return {
        success: false,
        committed: false,
        error: 'Combobox contains multiple option lists; refusing to guess.',
      };
    }
    optionRoot = descendantPopups[0] ?? null;
  }

  if (!optionRoot && element.getAttribute('aria-expanded') !== 'true') {
    const popupsBefore = new Set(findVisibleComboboxPopups());
    clickComboboxTriggerOnce(element);
    optionRoot = await waitForComboboxPopup(element, popupsBefore);
  }

  if (!optionRoot) {
    return {
      success: false,
      committed: false,
      error: isEditable
        ? 'No owned option list was found. Use fill to enter a search value if the list opens while typing, then select an option.'
        : 'Custom combobox opened, but no owned or newly mounted option list was found',
    };
  }

  const candidates = collectComboboxOptions(optionRoot).filter(
    (option) => !option.matches(':disabled, [aria-disabled="true"]'),
  );
  if (candidates.length === 0) {
    return {
      success: false,
      committed: false,
      error: 'Custom combobox option list is visible but contains no option elements',
    };
  }

  const normTarget = targetVal.toLowerCase();
  const textOf = (option: Element) => (option.textContent || '').trim();
  const valueOf = (option: Element) =>
    (option.getAttribute('data-value') || option.getAttribute('value') || textOf(option)).trim();

  const exactMatches = candidates.filter(
    (option) =>
      textOf(option).toLowerCase() === normTarget || valueOf(option).toLowerCase() === normTarget,
  );
  if (exactMatches.length > 1) {
    return {
      success: false,
      committed: false,
      error: `Ambiguous exact option "${targetVal}" matches ${exactMatches.length} options; no option was clicked`,
    };
  }

  let matchedOption: Element | null = exactMatches[0] || null;
  let matchKind: 'exact' | 'word' | 'prefix' = 'exact';

  if (!exact && !matchedOption) {
    const safeWord = normTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const wordRegex = new RegExp(`(^|\\b|\\s)${safeWord}(\\b|\\s|$)`, 'i');
    const wordMatches = candidates.filter((option) => wordRegex.test(textOf(option)));
    if (wordMatches.length > 1) {
      return {
        success: false,
        committed: false,
        error: `Ambiguous option "${targetVal}" matches ${wordMatches.length} options by word boundary`,
      };
    }
    if (wordMatches.length === 1) {
      matchedOption = wordMatches[0];
      matchKind = 'word';
    }
  }

  if (!exact && !matchedOption) {
    const prefixMatches = candidates.filter(
      (option) =>
        textOf(option).toLowerCase().startsWith(normTarget) ||
        valueOf(option).toLowerCase().startsWith(normTarget),
    );
    if (prefixMatches.length > 1) {
      return {
        success: false,
        committed: false,
        error: `Ambiguous option prefix "${targetVal}" matches ${prefixMatches.length} options`,
      };
    }
    if (prefixMatches.length === 1) {
      matchedOption = prefixMatches[0];
      matchKind = 'prefix';
    }
  }

  if (!matchedOption) {
    const availableTexts = candidates
      .map((candidate) => textOf(candidate))
      .filter(Boolean)
      .slice(0, 8)
      .join(', ');
    return {
      success: false,
      committed: false,
      error: `No matching option found for "${targetVal}" in combobox. Available options: [${availableTexts}]`,
    };
  }

  const selectedText = textOf(matchedOption) || targetVal;
  const selectedValue = valueOf(matchedOption) || selectedText;
  if (!element.isConnected || !composedContains(optionRoot, matchedOption)) {
    return { success: false, committed: false, error: 'Combobox target or option was replaced.' };
  }

  const before = readComboboxDisplay(element);
  const wasSelected = comboboxOptionSelected(matchedOption);
  clickComboboxOptionOnce(matchedOption, isEditable);
  if (!isEditable) {
    element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    element.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  const verification = await waitForComboboxCommitment(
    element,
    optionRoot,
    matchedOption,
    selectedText,
    selectedValue,
    before,
    wasSelected,
  );

  if (!verification.committed) {
    return {
      success: false,
      committed: false,
      status: 'unknown',
      selectedText,
      selectedValue,
      error: `Option "${selectedText}" was clicked once (${matchKind} match), but no post-click commitment was observed (${verification.observed})`,
      diagnostics: verification.observed,
    };
  }

  return {
    success: true,
    committed: true,
    selectedText,
    selectedValue,
    diagnostics: verification.observed,
  };
}

/**
 * Verifies whether input text was truly committed into framework reactive state (React/Draft.js/Lexical).
 * Inspects element value/text and checks for nearby submit/tweet/post buttons disabled state.
 */
export function inPageVerifyInputCommitment(
  refOrIndex: number | string,
  expectedText: string,
  expectedSelectedValues?: string[],
): {
  committed: boolean;
  currentValue: string;
  expectedValue: string;
  length: number;
  tagName: string;
  inputType?: 'checkbox' | 'radio';
  isComposer?: boolean;
  submitButtonState?: {
    found: boolean;
    disabled?: boolean;
    text?: string;
    index?: number;
  };
  diagnostics?: string;
} {
  const parsed = parseElementIndex(refOrIndex);
  if (!parsed) {
    return {
      committed: false,
      currentValue: '',
      expectedValue: expectedText,
      length: 0,
      tagName: 'unknown',
      diagnostics: `Invalid index or ref format: `,
    };
  }
  const index = parsed.numericIndex;

  const el = findIndexedElement(refOrIndex);
  if (!el || !(el instanceof Element)) {
    return {
      committed: false,
      currentValue: '',
      expectedValue: expectedText,
      length: 0,
      tagName: 'unknown',
      diagnostics: `Element [${index}] not found during commitment verification`,
    };
  }

  const semantics = detectEditorSemantics(el);
  let currentValue = '';

  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    currentValue = el.value || '';
  } else {
    const editTarget =
      (el as HTMLElement).isContentEditable || el.getAttribute('contenteditable') === 'true'
        ? (el as HTMLElement)
        : (el.querySelector?.('[contenteditable="true"]') as HTMLElement) || (el as HTMLElement);
    const rawText =
      typeof editTarget.innerText === 'string' && editTarget.innerText.length > 0
        ? editTarget.innerText
        : editTarget.innerHTML
          ? editTarget.innerHTML
              .replace(/<br\s*\/?>/gi, '\n')
              .replace(/<\/div><div>/gi, '\n')
              .replace(/<\/p><p>/gi, '\n')
              .replace(/<[^>]+>/g, '')
          : editTarget.textContent || '';
    currentValue = rawText.trim();
  }

  // Only a native form owner and a real submitter establish submit-button
  // identity. Nearby icons, role=button elements and class-name guesses are not
  // proof that an element is the field's submit control.
  let submitButtonState: { found: boolean; disabled?: boolean; text?: string; index?: number } = {
    found: false,
  };
  try {
    const formOwner =
      (el as HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement | HTMLSelectElement).form ||
      el.closest('form');
    const submitButtons = formOwner
      ? Array.from(formOwner.elements).filter((candidate): candidate is Element => {
          if (candidate instanceof HTMLButtonElement) return candidate.type === 'submit';
          return (
            candidate instanceof HTMLInputElement &&
            (candidate.type === 'submit' || candidate.type === 'image')
          );
        })
      : [];
    // Multiple submitters make the next action ambiguous. Report no submit
    // identity instead of selecting the first one.
    const candidateBtn = submitButtons.length === 1 ? submitButtons[0] : undefined;

    if (candidateBtn) {
      const disabled =
        (candidateBtn as HTMLButtonElement).disabled === true ||
        candidateBtn.getAttribute('aria-disabled') === 'true' ||
        candidateBtn.classList.contains('disabled') ||
        (candidateBtn as HTMLElement).style.pointerEvents === 'none';

      let candidateBtnIndex: number | undefined;
      try {
        const isolatedMap = getIsolatedIndexMap();
        // Pass 1: exact match
        for (const [idx, entry] of isolatedMap.entries()) {
          const target = derefElement(entry);
          if (target === candidateBtn) {
            candidateBtnIndex = idx;
            break;
          }
        }
        // Pass 2: wrapper match
        if (candidateBtnIndex === undefined) {
          for (const [idx, entry] of isolatedMap.entries()) {
            const target = derefElement(entry);
            if (target && candidateBtn.contains(target)) {
              candidateBtnIndex = idx;
              break;
            }
          }
        }
        // Pass 3: allocate new index if still unindexed
        if (candidateBtnIndex === undefined) {
          candidateBtnIndex = indexElement(candidateBtn);
        }
      } catch {}
      submitButtonState = {
        found: true,
        disabled,
        text: (candidateBtn.textContent || (candidateBtn as HTMLInputElement).value || '').trim(),
        ...(typeof candidateBtnIndex === 'number' ? { index: candidateBtnIndex } : {}),
      };
    }
  } catch {}

  // Checkbox and radio inputs
  if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
    const isTruthy = parseStrictBoolean(expectedText);
    if (isTruthy === null) {
      return {
        committed: false,
        currentValue: String(el.checked),
        expectedValue: expectedText,
        length: String(el.checked).length,
        tagName: el.tagName.toLowerCase(),
        isComposer: false,
        submitButtonState: submitButtonState.found ? submitButtonState : undefined,
        diagnostics: `Invalid ${el.type} value "${expectedText}"; expected true/false, 1/0, yes/no, on/off, or checked/unchecked`,
      };
    }
    const isChecked = el.checked;
    const committed = isChecked === isTruthy;
    return {
      committed,
      currentValue: String(isChecked),
      expectedValue: String(isTruthy),
      length: String(isChecked).length,
      tagName: el.tagName.toLowerCase(),
      inputType: el.type,
      isComposer: false,
      submitButtonState: submitButtonState.found ? submitButtonState : undefined,
      diagnostics: committed
        ? undefined
        : `Checkbox checked state (${isChecked}) did not match expected (${isTruthy})`,
    };
  }

  // Select dropdowns
  if (el instanceof HTMLSelectElement) {
    const selectedText = el.selectedOptions?.[0]?.text?.trim() || '';
    const normExpected = cleanAndNormalizeText(expectedText).toLowerCase();
    const normValue = cleanAndNormalizeText(el.value).toLowerCase();
    const normText = cleanAndNormalizeText(selectedText).toLowerCase();
    const currentSelection = Array.from(el.selectedOptions, (option) => option.value);
    const committed = expectedSelectedValues
      ? currentSelection.length === expectedSelectedValues.length &&
        new Set(currentSelection).size === expectedSelectedValues.length &&
        currentSelection.every((value) => expectedSelectedValues.includes(value))
      : normExpected.length > 0 && (normValue === normExpected || normText === normExpected);
    return {
      committed,
      currentValue: el.value,
      expectedValue: expectedText,
      length: el.value.length,
      tagName: 'select',
      isComposer: false,
      submitButtonState: submitButtonState.found ? submitButtonState : undefined,
      diagnostics: committed
        ? undefined
        : `Select value ("${el.value}") did not match expected ("${expectedText}")`,
    };
  }

  // Native editable comboboxes are verified by their value, not option text.
  if (
    !(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
    (el.getAttribute('role') === 'combobox' ||
      el.getAttribute('role') === 'listbox' ||
      el.getAttribute('aria-haspopup') === 'listbox')
  ) {
    const activeDescendant = el.getAttribute('aria-activedescendant');
    let selectedOptionText = '';
    if (activeDescendant) {
      const descEl = el.ownerDocument.getElementById(activeDescendant);
      if (descEl) selectedOptionText = descEl.textContent?.trim() || '';
    }
    const innerInput = el.querySelector('input');
    const innerVal = innerInput?.value || '';
    const currentText = el.textContent?.trim() || '';
    const ariaVal = el.getAttribute('aria-valuenow') || '';
    const dataVal = el.getAttribute('data-value') || el.getAttribute('value') || '';

    // Check for aria-selected option
    const ariaControls = el.getAttribute('aria-controls') || el.getAttribute('aria-owns');
    let ariaSelectedText = '';
    const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    const controlled = ariaControls
      ? (rootNode as ShadowRoot | Document)?.getElementById?.(ariaControls) ||
        el.ownerDocument.getElementById(ariaControls) ||
        document.getElementById(ariaControls)
      : null;
    const selectedEl =
      el.querySelector('[aria-selected="true"], [data-selected="true"]') ||
      controlled?.querySelector('[aria-selected="true"], [data-selected="true"]');
    if (selectedEl) {
      ariaSelectedText =
        selectedEl.textContent?.trim() || selectedEl.getAttribute('data-value') || '';
    }

    const normExp = cleanAndNormalizeText(expectedText).toLowerCase();

    const committed = Boolean(
      (selectedOptionText && cleanAndNormalizeText(selectedOptionText).toLowerCase() === normExp) ||
      (ariaSelectedText && cleanAndNormalizeText(ariaSelectedText).toLowerCase() === normExp) ||
      (ariaVal && cleanAndNormalizeText(ariaVal).toLowerCase() === normExp) ||
      (dataVal && cleanAndNormalizeText(dataVal).toLowerCase() === normExp) ||
      (innerVal && cleanAndNormalizeText(innerVal).toLowerCase() === normExp) ||
      (currentText && cleanAndNormalizeText(currentText).toLowerCase() === normExp),
    );

    const displayVal =
      selectedOptionText || ariaSelectedText || innerVal || currentText || ariaVal || dataVal;
    return {
      committed,
      currentValue: displayVal,
      expectedValue: expectedText,
      length: displayVal.length,
      tagName: el.tagName.toLowerCase(),
      isComposer: false,
      submitButtonState: submitButtonState.found ? submitButtonState : undefined,
      diagnostics: committed
        ? undefined
        : `Combobox value ("${displayVal.slice(0, 50)}") did not match expected ("${expectedText}")`,
    };
  }

  function cleanAndNormalize(str: string): string {
    return cleanAndNormalizeText(str);
  }

  const normExpected = cleanAndNormalize(expectedText);
  const normCurrent = cleanAndNormalize(currentValue);

  let committed = false;
  if (!normExpected) {
    // If clearing, committed means length is 0
    committed = normCurrent.length === 0;
  } else {
    // Check if input element has maxlength constraint
    const maxLen =
      el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
        ? el.maxLength > 0
          ? el.maxLength
          : -1
        : -1;
    const cappedExpected =
      maxLen > 0 && normExpected.length > maxLen ? normExpected.slice(0, maxLen) : normExpected;

    // Strictly committed if current value strictly matches expected text (or matches capped by maxlength)
    // Eliminates permissive normCurrent.includes(cappedExpected) which allowed concatenated multi-field values to falsely pass.
    const isStrictMatch =
      normCurrent.length > 0 &&
      (normCurrent === cappedExpected ||
        (maxLen > 0 && normCurrent === normExpected.slice(0, maxLen)));

    // Formatted-value normalization is limited to controls that declare a
    // phone/masked format. General text and number inputs compare exactly so
    // "5" never satisfies "-5", "12" never satisfies "1.2", and "AB12" never
    // satisfies "AB-12".
    let isCleanMatch = false;
    if (!isStrictMatch && normCurrent.length > 0 && normExpected.length > 0) {
      const isExplicitTel = el instanceof HTMLInputElement && el.type === 'tel';
      const isMaskedInput =
        el instanceof HTMLInputElement &&
        !isExplicitTel &&
        /^(tel|numeric)$/i.test(el.getAttribute('inputmode') || '') &&
        /[-().\s]/.test(normCurrent);
      const formattedCharsOnly =
        /^[+\d\s().-]+$/.test(normCurrent) && /^[+\d\s().-]+$/.test(normExpected);

      if ((isExplicitTel || isMaskedInput) && formattedCharsOnly) {
        const signOf = (value: string) => {
          const trimmed = value.trim();
          if (trimmed.startsWith('-')) return '-';
          if (trimmed.startsWith('+')) return '+';
          return '';
        };
        const digitsCurrent = normCurrent.replace(/\D/g, '');
        const digitsExpected = normExpected.replace(/\D/g, '');
        if (
          digitsCurrent.length >= 7 &&
          digitsCurrent === digitsExpected &&
          signOf(normCurrent) === signOf(normExpected)
        ) {
          isCleanMatch = true;
        }
      }

      // A static currency symbol prefix is presentation, not a value change.
      // Signs and decimal punctuation are deliberately not allowed here.
      if (!isCleanMatch && normCurrent.endsWith(cappedExpected)) {
        const prefix = normCurrent.slice(0, normCurrent.length - cappedExpected.length);
        if (/^[$€£¥]\s*$/.test(prefix)) {
          isCleanMatch = true;
        }
      }
    }

    committed = isStrictMatch || isCleanMatch;
  }

  let diagnostics: string | undefined;
  if (!committed) {
    diagnostics = `Element value ("${normCurrent.slice(0, 50)}") did not reflect expected input ("${normExpected.slice(0, 50)}").`;
  }

  return {
    committed,
    currentValue,
    expectedValue: expectedText,
    length: currentValue.length,
    tagName: el.tagName.toLowerCase(),
    isComposer: semantics.isComposer || semantics.isEditor,
    submitButtonState: submitButtonState.found ? submitButtonState : undefined,
    diagnostics,
  };
}
