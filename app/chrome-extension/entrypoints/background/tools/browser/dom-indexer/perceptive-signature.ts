import { querySelectorAllDeep } from './deep-query';
import {
  adoptDetachedIndexForElement,
  derefElement,
  getIsolatedIndexMap,
  indexElement,
} from './index-state';
import { getInputValuePreview, type InputValuePreview } from './input-value-preview';
import { extractComposedVisibleText, isElementHiddenInComposedTree } from './composed-dom';
import {
  createDomQueryCache,
  getCachedBoundingClientRect,
  getCachedComputedStyle,
} from './dom-cache';
import { parseExplicitRole } from './aria-roles';

export interface PerceptiveSignature {
  question?: string;
  progress?: string;
  stepCurrent?: number;
  stepTotal?: number;
  activeInputs: Array<
    InputValuePreview & {
      index?: number;
      tagName: string;
      type?: string;
      name?: string;
      placeholder?: string;
      ariaLabel?: string;
    }
  >;
  alerts: string[];
  url: string;
  title: string;
}

/**
 * Extracts key semantic perception signature from the active viewport:
 * - Active question heading associated with visible form controls
 * - Step progress indicator, preferring native <progress> / [role="progressbar"] semantics
 * - Currently visible active inputs/controls
 * - Active validation alerts and error banners
 */
export function inPageDetectPerceptiveSignature(options?: {
  readOnly?: boolean;
}): PerceptiveSignature {
  const win = window;
  const doc = document;
  const vh = win.innerHeight || 800;
  const vw = win.innerWidth || 1280;
  const cache = createDomQueryCache();

  function isVisibleInViewport(el: Element): boolean {
    if (!el || !(el instanceof Element)) return false;
    if (!el.isConnected) return false;
    if (
      typeof (el as any).checkVisibility === 'function' &&
      !(el as any).checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    ) {
      return false;
    }
    if (isElementHiddenInComposedTree(el, win, { cache })) {
      return false;
    }
    const rect = getCachedBoundingClientRect(el, cache);
    if (rect.width <= 0 || rect.height <= 0) return false;
    return rect.top < vh && rect.bottom > 0 && rect.left < vw && rect.right > 0;
  }

  const FORM_CONTROL_SELECTOR =
    'input:not([type="hidden"]), textarea, select, [contenteditable="true"], [role="textbox"]';
  const FORM_REGION_SELECTOR =
    'fieldset, form, [role~="form"], [role~="group"], [role~="radiogroup"]';
  const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6, [role~="heading"]';
  const EXCLUDED_LANDMARK_SELECTOR =
    'nav, aside, footer, [role~="banner"], [role~="navigation"], [role~="contentinfo"], [role~="complementary"]';
  const PROGRESS_LABEL =
    /^(?:(?:step|question|task|form)\s+)?progress$|^pagination$|^(?:(?:答题|步骤|任务))?进度$/i;
  const MAX_QUESTION_LENGTH = 500;
  const MAX_PROGRESS_TEXT_LENGTH = 80;
  const MAX_ALERT_DISPLAY_LENGTH = 1000;

  function normalizeText(el: Element | null | undefined): string {
    return (el?.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function isPlausibleQuestion(text: string): boolean {
    return text.length >= 2 && text.length <= MAX_QUESTION_LENGTH;
  }

  function visibleText(el: Element, maxLength: number): string {
    return extractComposedVisibleText(el, { maxLen: maxLength + 1, cache });
  }

  function formHeading(region: Element): string | undefined {
    let nearest: { top: number; text: string } | undefined;
    for (const heading of region.querySelectorAll(HEADING_SELECTOR)) {
      if (
        heading.closest(FORM_REGION_SELECTOR) !== region ||
        heading.closest(EXCLUDED_LANDMARK_SELECTOR) ||
        !isVisibleInViewport(heading)
      )
        continue;
      const top = getCachedBoundingClientRect(heading, cache).top;
      if (nearest && top >= nearest.top) continue;
      const text = visibleText(heading, MAX_QUESTION_LENGTH);
      if (isPlausibleQuestion(text)) nearest = { top, text };
    }
    return nearest?.text;
  }

  function resolveReferencedText(value: string | null): string {
    if (!value) return '';
    const parts: string[] = [];
    for (const id of value.trim().split(/\s+/)) {
      if (!id) continue;
      const ref = doc.getElementById(id);
      if (!ref || !isVisibleInViewport(ref)) continue;
      const text = visibleText(ref, MAX_QUESTION_LENGTH);
      if (text) parts.push(text);
    }
    return parts.join(' ').trim();
  }

  const visibleControls = Array.from(doc.querySelectorAll(FORM_CONTROL_SELECTOR)).filter(
    (control) =>
      isVisibleInViewport(control) &&
      getCachedComputedStyle(control, win, cache)?.pointerEvents !== 'none',
  );
  const active = doc.activeElement;
  const controlsToProbe =
    active && visibleControls.includes(active)
      ? [active, ...visibleControls.filter((control) => control !== active)]
      : visibleControls;

  // 1. Detect the current question, preferring structural form semantics over bare headings.
  let question: string | undefined;

  // Tier 1: a fieldset legend associated with a visible form control.
  const seenFieldsets = new Set<Element>();
  for (const control of controlsToProbe) {
    const fieldset = control.closest('fieldset');
    if (!fieldset || seenFieldsets.has(fieldset)) continue;
    seenFieldsets.add(fieldset);
    const legend = Array.from(fieldset.children).find((child) => child.tagName === 'LEGEND');
    if (!legend || !isVisibleInViewport(legend)) continue;
    const text = visibleText(legend, MAX_QUESTION_LENGTH);
    if (isPlausibleQuestion(text)) {
      question = text;
      break;
    }
  }

  // Tier 2: label text explicitly associated with a visible control.
  if (!question) {
    for (const control of controlsToProbe) {
      const text = resolveReferencedText(control.getAttribute('aria-labelledby'));
      if (isPlausibleQuestion(text)) {
        question = text;
        break;
      }
    }
  }

  // Tier 3: a heading inside the nearest form / [role="form"] / fieldset of a visible control.
  if (!question) {
    const seenRegions = new Set<Element>();
    for (const control of controlsToProbe) {
      let region: Element | null = control.closest(FORM_REGION_SELECTOR);
      while (region && !seenRegions.has(region)) {
        seenRegions.add(region);
        const text = formHeading(region);
        if (text) {
          question = text;
          break;
        }
        region = region.parentElement?.closest(FORM_REGION_SELECTOR) ?? null;
      }
      if (question) break;
    }
  }

  // 2. Detect progress indicators from native/ARIA semantics first, then contextual text.
  let progress: string | undefined;
  let stepCurrent: number | undefined;
  let stepTotal: number | undefined;

  function parseNumericAttribute(el: Element, name: string): number | undefined {
    const raw = el.getAttribute(name)?.trim();
    if (!raw) return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  }

  function parseProgressText(
    rawText: string,
    contextKnown: boolean,
  ): { current: number; total?: number; label: string } | undefined {
    const text = rawText.replace(/\s+/g, ' ').trim();
    if (!text || text.length > MAX_PROGRESS_TEXT_LENGTH) return undefined;
    const match =
      /^(?:step|question|page|part|progress)\b[\s:]+(\d+)(?:\s*(?:\bof\b|[/／])\s*(\d+))?$/i.exec(
        text,
      ) ??
      /^(?:第|进度)\s*(\d+)(?:\s*[/／]\s*(\d+))?\s*(?:题|步|页|部分)$/.exec(text) ??
      (contextKnown ? /^(\d+)\s*(?:\bof\b|[/／])\s*(\d+)$/i.exec(text) : null);
    if (!match) return;
    const current = Number(match[1]);
    const total = match[2] === undefined ? undefined : Number(match[2]);
    if (!Number.isSafeInteger(current) || current < 1) return;
    if (total !== undefined && (!Number.isSafeInteger(total) || current > total)) return;
    return { current, total, label: text };
  }

  // Tier 1: native <progress>. A missing value attribute means indeterminate; never invent a step.
  for (const bar of doc.querySelectorAll('progress')) {
    if (bar.position < 0 || !isVisibleInViewport(bar)) continue;
    const { value: current, max: total } = bar;
    stepCurrent = current;
    stepTotal = total;
    progress = `${current} / ${total}`;
    break;
  }

  // Tier 2: ARIA progressbar attributes, then its accessible text.
  if (!progress) {
    for (const bar of doc.querySelectorAll('[role~="progressbar"]')) {
      if (
        parseExplicitRole(bar.getAttribute('role')) !== 'progressbar' ||
        !isVisibleInViewport(bar)
      ) {
        continue;
      }
      const current = parseNumericAttribute(bar, 'aria-valuenow');
      const minimum = parseNumericAttribute(bar, 'aria-valuemin') ?? 0;
      const total = parseNumericAttribute(bar, 'aria-valuemax') ?? 100;
      if (current !== undefined && total > minimum && current >= minimum && current <= total) {
        stepCurrent = current;
        stepTotal = total;
        progress = `${current} / ${total}`;
        break;
      }
      const ariaText = bar.getAttribute('aria-valuetext') || bar.getAttribute('aria-label');
      if (!ariaText) continue;
      const parsed = parseProgressText(ariaText, true);
      if (!parsed) continue;
      stepCurrent = parsed.current;
      stepTotal = parsed.total;
      progress = parsed.total === undefined ? parsed.label : `${parsed.current} / ${parsed.total}`;
      break;
    }
  }

  if (!progress) {
    const textNodes = doc.createTreeWalker(doc.body || doc, NodeFilter.SHOW_TEXT);
    const checked = new Set<Element>();
    const MAX_PROGRESS_TEXT_NODES = 4000;
    let scannedTextNodes = 0;
    for (let node = textNodes.nextNode(); node; node = textNodes.nextNode()) {
      if (++scannedTextNodes > MAX_PROGRESS_TEXT_NODES) break;
      const parent = node.parentElement;
      const text = node.textContent?.trim();
      if (
        !parent ||
        !parent.isConnected ||
        !text ||
        text.length > MAX_PROGRESS_TEXT_LENGTH ||
        parent.closest('time, [datetime], progress, [role~="progressbar"], script, style, template')
      )
        continue;
      const labelOwner = parent.closest(
        '[aria-label], [aria-current="step"], [aria-current="page"]',
      );
      const contextual = Boolean(
        labelOwner &&
        (PROGRESS_LABEL.test(labelOwner.getAttribute('aria-label')?.trim() || '') ||
          /^(step|page)$/.test(labelOwner.getAttribute('aria-current') || '')),
      );
      if (
        !/^(?:step|question|page|part|progress)\b|^(?:第|进度)/i.test(text) &&
        !(contextual && /^\d/.test(text))
      )
        continue;
      if (checked.has(parent)) continue;
      checked.add(parent);
      if (!isVisibleInViewport(parent)) continue;
      const parsed = parseProgressText(visibleText(parent, MAX_PROGRESS_TEXT_LENGTH), contextual);
      if (!parsed) continue;
      stepCurrent = parsed.current;
      stepTotal = parsed.total;
      progress = parsed.total === undefined ? parsed.label : `${parsed.current} / ${parsed.total}`;
      break;
    }
  }

  // 3. Detect active form inputs in active viewport
  const isolatedMap = getIsolatedIndexMap();
  const indexLookup = new Map<Element, number>();
  for (const [idx, entry] of isolatedMap.entries()) {
    const target = derefElement(entry);
    if (target) indexLookup.set(target, idx);
  }

  const activeInputs: PerceptiveSignature['activeInputs'] = [];
  const inputElements = visibleControls;

  for (const inp of inputElements) {
    const tag = inp.tagName.toLowerCase();
    const type = (inp as HTMLInputElement).type?.toLowerCase();
    const name = inp.getAttribute('name') || undefined;
    const placeholder = inp.getAttribute('placeholder') || undefined;
    const ariaLabel = inp.getAttribute('aria-label') || undefined;

    let inpIndex = indexLookup.get(inp);
    if (typeof inpIndex !== 'number' && !options?.readOnly) {
      inpIndex = adoptDetachedIndexForElement(inp) ?? indexElement(inp);
      indexLookup.set(inp, inpIndex);
    }

    activeInputs.push({
      index: inpIndex,
      tagName: tag,
      type,
      name,
      placeholder,
      ariaLabel,
      ...getInputValuePreview(inp as HTMLElement, 80),
    });
  }

  // 4. Detect alerts and errors in active viewport.
  interface AlertRecord {
    el: Element;
    text: string;
    order: number;
  }
  const alertRecords: AlertRecord[] = [];
  let alertOrder = 0;
  const alertElements = Array.from(
    doc.querySelectorAll(
      '[role="alert"], [role="status"], [aria-invalid="true"], [aria-errormessage], .error-message, [class*="error" i], [class*="invalid" i]',
    ),
  ).filter(isVisibleInViewport);

  for (const element of alertElements) {
    const texts: string[] = [];
    const ownText = normalizeText(element);
    if (ownText) texts.push(ownText);
    const referenced = element.getAttribute('aria-errormessage');
    if (referenced) {
      for (const id of referenced.trim().split(/\s+/)) {
        if (!id) continue;
        const ref = doc.getElementById(id);
        if (!ref || !isVisibleInViewport(ref)) continue;
        const refText = normalizeText(ref);
        if (refText) texts.push(refText);
      }
    }
    for (const text of texts) {
      alertRecords.push({ el: element, text, order: alertOrder++ });
    }
  }

  function elementDepth(el: Element): number {
    let depth = 0;
    let node: Element | null = el;
    while (node) {
      depth++;
      node = node.parentElement;
    }
    return depth;
  }

  const keptAlerts: AlertRecord[] = [];
  const deepestFirst = [...alertRecords].sort(
    (a, b) => elementDepth(b.el) - elementDepth(a.el) || a.order - b.order,
  );
  for (const record of deepestFirst) {
    if (!record.text) continue;
    if (keptAlerts.some((kept) => kept.text === record.text)) continue;
    const isRedundantAncestor = keptAlerts.some(
      (kept) =>
        kept.el !== record.el && record.el.contains(kept.el) && record.text.includes(kept.text),
    );
    if (isRedundantAncestor) continue;
    keptAlerts.push(record);
  }
  keptAlerts.sort((a, b) => a.order - b.order);

  const alerts = keptAlerts.map((record) =>
    record.text.length > MAX_ALERT_DISPLAY_LENGTH
      ? `${record.text.slice(0, MAX_ALERT_DISPLAY_LENGTH - 1)}…`
      : record.text,
  );

  return {
    question,
    progress,
    stepCurrent,
    stepTotal,
    activeInputs,
    alerts,
    url: win.location.href,
    title: doc.title || '',
  };
}

export interface ChoiceCandidateItem {
  index: number;
  tagName: string;
  role?: string;
  text: string;
  ariaLabel?: string;
  value?: string;
}

/**
 * Scans viewport for interactive choice/option elements (buttons, radio buttons, options, tiles, links).
 * Automatically indexes unindexed elements in isolatedMap to enable physical click dispatch.
 */
export function inPageQueryChoiceCandidates(): ChoiceCandidateItem[] {
  const win = window;
  const doc = document;
  const vh = win.innerHeight || 800;
  const vw = win.innerWidth || 1280;

  function isVisibleInViewport(el: Element): boolean {
    if (!el || !(el instanceof Element)) return false;
    let style: CSSStyleDeclaration | null = null;
    try {
      style = win.getComputedStyle(el);
    } catch {}
    if (
      style?.display === 'none' ||
      style?.visibility === 'hidden' ||
      parseFloat(style?.opacity || '1') <= 0 ||
      style?.pointerEvents === 'none' ||
      el.hasAttribute('inert') ||
      (el as any).inert === true ||
      el.getAttribute('aria-hidden') === 'true' ||
      (typeof el.closest === 'function' && el.closest('[aria-hidden="true"], [inert]') !== null)
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    return rect.top < vh && rect.bottom > 0 && rect.left < vw && rect.right > 0;
  }

  const isolatedMap = getIsolatedIndexMap();
  const indexLookup = new Map<Element, number>();
  for (const [idx, entry] of isolatedMap.entries()) {
    const target = derefElement(entry);
    if (target) indexLookup.set(target, idx);
  }

  const selector =
    'button, [role="button"], [role="radio"], [role="option"], label, input[type="radio"], input[type="checkbox"], [role="checkbox"], a, li[role="treeitem"]';
  let elements: Element[];
  try {
    elements = querySelectorAllDeep(selector, doc).filter(isVisibleInViewport);
  } catch {
    elements = Array.from(doc.querySelectorAll(selector)).filter(isVisibleInViewport);
  }

  const results: ChoiceCandidateItem[] = [];
  for (const el of elements) {
    const text = (el.textContent || '').trim().replace(/\s+/g, ' ');
    const ariaLabel = el.getAttribute('aria-label') || undefined;
    const value =
      el instanceof HTMLInputElement || el instanceof HTMLButtonElement ? el.value : undefined;
    const role = el.getAttribute('role') || undefined;
    const tagName = el.tagName.toLowerCase();

    if (!text && !ariaLabel && !value) continue;

    let idx = indexLookup.get(el);
    if (typeof idx !== 'number') {
      idx = adoptDetachedIndexForElement(el) ?? indexElement(el);
      indexLookup.set(el, idx);
    }

    results.push({
      index: idx,
      tagName,
      role,
      text: text || ariaLabel || value || '',
      ariaLabel,
      value,
    });
  }

  return results;
}

/**
 * Compares two perceptive signatures and generates a structured delta.
 */
export function computePerceptiveDelta(
  pre: PerceptiveSignature | null | undefined,
  post: PerceptiveSignature | null | undefined,
):
  | {
      advanced: boolean;
      questionChanged: boolean;
      progressChanged: boolean;
      previousQuestion?: string;
      currentQuestion?: string;
      previousProgress?: string;
      progress?: string;
      activeInputs: PerceptiveSignature['activeInputs'];
      errorMessage?: string;
      urlChanged: boolean;
    }
  | undefined {
  if (!post && !pre) return undefined;
  if (!post && pre) {
    return {
      advanced: false,
      questionChanged: false,
      progressChanged: false,
      previousQuestion: pre.question,
      currentQuestion: undefined,
      previousProgress: pre.progress,
      progress: undefined,
      activeInputs: [],
      urlChanged: false,
    };
  }
  if (post && !pre) {
    return {
      advanced: false,
      questionChanged: false,
      progressChanged: false,
      currentQuestion: post.question,
      progress: post.progress,
      activeInputs: post.activeInputs || [],
      errorMessage: post.alerts && post.alerts.length > 0 ? post.alerts.join('; ') : undefined,
      urlChanged: false,
    };
  }

  const p1 = pre!;
  const p2 = post!;

  const questionChanged = p1.question !== p2.question;
  const progressChanged = p1.progress !== p2.progress;
  const stepAdvanced =
    typeof p2.stepCurrent === 'number' &&
    typeof p1.stepCurrent === 'number' &&
    p1.stepTotal === p2.stepTotal &&
    p2.stepCurrent > p1.stepCurrent;
  const urlChanged = Boolean(p1.url && p2.url && p1.url !== p2.url);
  const advanced = Boolean(stepAdvanced || urlChanged);

  return {
    advanced,
    questionChanged,
    progressChanged,
    previousQuestion: p1.question,
    currentQuestion: p2.question,
    previousProgress: p1.progress,
    progress: p2.progress,
    activeInputs: p2.activeInputs || [],
    errorMessage: p2.alerts && p2.alerts.length > 0 ? p2.alerts.join('; ') : undefined,
    urlChanged,
  };
}

/**
 * Extract clean hierarchical markdown from document.
 * Deeply traverses paragraphs and containers to preserve links, bold, code, and structural elements.
 */
