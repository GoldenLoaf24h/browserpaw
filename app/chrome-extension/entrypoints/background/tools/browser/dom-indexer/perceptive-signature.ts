import {
  derefElement,
  getIsolatedIndexMap,
  indexElement,
  querySelectorAllDeep,
} from '../dom-indexer';
import { getInputValuePreview, type InputValuePreview } from './input-value-preview';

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
 * - Active question heading, preferring form/legend/ARIA associations over bare headings
 * - Step progress indicator, preferring native <progress> / [role="progressbar"] semantics
 * - Currently visible active inputs/controls
 * - Active validation alerts and error banners
 */
export function inPageDetectPerceptiveSignature(): PerceptiveSignature {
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

  const FORM_CONTROL_SELECTOR =
    'input:not([type="hidden"]), textarea, select, [contenteditable="true"], [role="textbox"]';
  const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6, [role="heading"]';
  const EXCLUDED_LANDMARK_SELECTOR =
    'header, nav, aside, footer, [role="banner"], [role="navigation"], [role="contentinfo"], [role="complementary"]';
  const PROGRESS_WORD = /\b(?:step|question|progress|page|part|wizard|pagination)\b/i;
  const PROGRESS_ZH = /[第题步共进度页]/;
  const MAX_QUESTION_LENGTH = 500;
  const MAX_PROGRESS_TEXT_LENGTH = 80;
  const MAX_ALERT_DISPLAY_LENGTH = 1000;

  function normalizeText(el: Element | null | undefined): string {
    return (el?.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function isPlausibleQuestion(text: string): boolean {
    return text.length >= 2 && text.length <= MAX_QUESTION_LENGTH;
  }

  function byTopmost(a: Element, b: Element): number {
    return a.getBoundingClientRect().top - b.getBoundingClientRect().top;
  }

  function firstVisibleText(
    elements: ArrayLike<Element>,
    skipLandmarks: boolean,
  ): string | undefined {
    const candidates = Array.from(elements)
      .filter(isVisibleInViewport)
      .filter((el) => !skipLandmarks || el.closest(EXCLUDED_LANDMARK_SELECTOR) === null);
    candidates.sort(byTopmost);
    for (const el of candidates) {
      const text = normalizeText(el);
      if (isPlausibleQuestion(text)) return text;
    }
    return undefined;
  }

  function resolveReferencedText(value: string | null): string {
    if (!value) return '';
    const parts: string[] = [];
    for (const id of value.trim().split(/\s+/)) {
      if (!id) continue;
      const ref = doc.getElementById(id);
      if (!ref || !isVisibleInViewport(ref)) continue;
      const text = normalizeText(ref);
      if (text) parts.push(text);
    }
    return parts.join(' ').trim();
  }

  const visibleControls = Array.from(doc.querySelectorAll(FORM_CONTROL_SELECTOR)).filter(
    isVisibleInViewport,
  );

  // 1. Detect the current question, preferring structural form semantics over bare headings.
  let question: string | undefined;

  // Tier 1: a fieldset legend associated with a visible form control.
  const seenFieldsets = new Set<Element>();
  for (const control of visibleControls) {
    const fieldset = control.closest('fieldset');
    if (!fieldset || seenFieldsets.has(fieldset)) continue;
    seenFieldsets.add(fieldset);
    const legend = Array.from(fieldset.children).find((child) => child.tagName === 'LEGEND');
    if (!legend) continue;
    const text = normalizeText(legend);
    if (isPlausibleQuestion(text)) {
      question = text;
      break;
    }
  }

  // Tier 2: aria-labelledby / aria-describedby of the focused or first visible control.
  if (!question) {
    const active = doc.activeElement;
    const focusedControl =
      active instanceof Element &&
      active.matches(FORM_CONTROL_SELECTOR) &&
      isVisibleInViewport(active)
        ? active
        : undefined;
    const controlsToProbe = focusedControl
      ? [focusedControl, ...visibleControls.filter((control) => control !== focusedControl)]
      : visibleControls;
    for (const control of controlsToProbe) {
      for (const attr of ['aria-labelledby', 'aria-describedby'] as const) {
        const text = resolveReferencedText(control.getAttribute(attr));
        if (isPlausibleQuestion(text)) {
          question = text;
          break;
        }
      }
      if (question) break;
    }
  }

  // Tier 3: a heading inside the nearest form / [role="form"] / fieldset of a visible control.
  if (!question) {
    const seenRegions = new Set<Element>();
    for (const control of visibleControls) {
      let region: Element | null = control.closest('fieldset, form, [role="form"]');
      while (region && !seenRegions.has(region)) {
        seenRegions.add(region);
        const text = firstVisibleText(region.querySelectorAll(HEADING_SELECTOR), false);
        if (text) {
          question = text;
          break;
        }
        region = region.parentElement?.closest('fieldset, form, [role="form"]') ?? null;
      }
      if (question) break;
    }
  }

  // Tier 4: a heading inside the main content region.
  if (!question) {
    for (const main of Array.from(doc.querySelectorAll('main, [role="main"]'))) {
      const text = firstVisibleText(main.querySelectorAll(HEADING_SELECTOR), true);
      if (text) {
        question = text;
        break;
      }
    }
  }

  // Tier 5: explicitly marked question text (still avoiding page chrome landmarks).
  if (!question) {
    question = firstVisibleText(
      doc.querySelectorAll(
        '.question-text, [data-qa*="question" i], [data-qa*="prompt" i], [class*="question" i]',
      ),
      true,
    );
  }

  // Tier 6: generic headings, never page chrome such as a brand h1 in the header.
  if (!question) {
    question = firstVisibleText(doc.querySelectorAll('h1, h2, h3, h4, [role="heading"]'), true);
  }

  // 2. Detect progress indicators from native/ARIA semantics first, then contextual text.
  let progress: string | undefined;
  let stepCurrent: number | undefined;
  let stepTotal: number | undefined;

  function parseNumericAttribute(el: Element, name: string): number | undefined {
    const raw = el.getAttribute(name);
    if (raw === null) return undefined;
    const value = Number(raw.trim());
    return Number.isFinite(value) ? value : undefined;
  }

  function isDateLikeText(text: string): boolean {
    return (
      /(?:^|\D)(?:19|20)\d{2}(?:\D|$)/.test(text) ||
      /(?:^|\D)\d{1,4}\s*[./／-]\s*\d{1,2}\s*[./／-]\s*\d{1,4}(?:\D|$)/.test(text)
    );
  }

  function isDateContext(el: Element): boolean {
    if (el.tagName === 'TIME' || el.hasAttribute('datetime')) return true;
    return (
      el.closest(
        '[class*="date" i], [id*="date" i], [class*="calendar" i], [id*="calendar" i], [class*="datetime" i]',
      ) !== null
    );
  }

  function hasProgressKeyword(text: string): boolean {
    return PROGRESS_WORD.test(text) || PROGRESS_ZH.test(text);
  }

  function hasProgressContext(el: Element): boolean {
    let node: Element | null = el;
    for (let depth = 0; node && depth < 8; depth++, node = node.parentElement) {
      if (node === doc.body || node === doc.documentElement) break;
      const haystack = [
        node.getAttribute('class') || '',
        node.id || '',
        node.getAttribute('role') || '',
        node.getAttribute('aria-label') || '',
      ].join(' ');
      if (PROGRESS_WORD.test(haystack) || PROGRESS_ZH.test(haystack)) return true;
    }
    return false;
  }

  function isBareOfRatio(text: string): boolean {
    return /^[^\w\d]{0,12}\d{1,4}\s+of\s+\d{1,4}[^\w\d]{0,12}$/i.test(text);
  }

  function parseProgressText(
    rawText: string,
    contextKnown: boolean,
  ): { current: number; total?: number; label: string } | undefined {
    const text = rawText.replace(/\s+/g, ' ').trim();
    if (!text || text.length > MAX_PROGRESS_TEXT_LENGTH) return undefined;
    if (isDateLikeText(text)) return undefined;

    const keyword = hasProgressKeyword(text);
    const ratio = /(\d{1,4})\s*(?:of|\/|／)\s*(\d{1,4})/i.exec(text);
    if (ratio) {
      const current = Number(ratio[1]);
      const total = Number(ratio[2]);
      if (
        Number.isFinite(current) &&
        Number.isFinite(total) &&
        current >= 1 &&
        total >= 1 &&
        current <= total &&
        (contextKnown || keyword || isBareOfRatio(text))
      ) {
        return { current, total, label: text };
      }
      return undefined;
    }

    const step = /\bstep\s*(\d{1,4})\b/i.exec(text);
    if (step && (contextKnown || keyword)) {
      return { current: Number(step[1]), label: text };
    }

    const zhStep = /第\s*(\d{1,4})\s*(?:题|步|页|部分)/.exec(text);
    if (zhStep) {
      return { current: Number(zhStep[1]), label: text };
    }

    return undefined;
  }

  // Tier 1: native <progress>. A missing value attribute means indeterminate; never invent a step.
  for (const bar of Array.from(doc.querySelectorAll('progress')).filter(isVisibleInViewport)) {
    const current = parseNumericAttribute(bar, 'value');
    const total = parseNumericAttribute(bar, 'max');
    if (current === undefined) continue;
    if (total === undefined || total <= 0 || current < 0 || current > total) continue;
    stepCurrent = current;
    stepTotal = total;
    progress = `${current} / ${total}`;
    break;
  }

  // Tier 2: ARIA progressbar attributes, then its accessible text.
  if (!progress) {
    for (const bar of Array.from(doc.querySelectorAll('[role="progressbar"]')).filter(
      isVisibleInViewport,
    )) {
      const current = parseNumericAttribute(bar, 'aria-valuenow');
      const total = parseNumericAttribute(bar, 'aria-valuemax');
      if (
        current !== undefined &&
        total !== undefined &&
        total > 0 &&
        current >= 0 &&
        current <= total
      ) {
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

  // Tier 3: text progress only with explicit progress context.
  interface TextProgressCandidate {
    text: string;
    hasContext: boolean;
    isDateContext: boolean;
  }
  let textProgressCandidates: TextProgressCandidate[] | undefined;

  function getTextProgressCandidates(): TextProgressCandidate[] {
    if (textProgressCandidates) return textProgressCandidates;
    const selector =
      'span, div, p, li, dt, dd, strong, b, small, label, td, th, h1, h2, h3, h4, h5, h6, [role="heading"]';
    const candidates: TextProgressCandidate[] = [];
    for (const candidate of Array.from(doc.querySelectorAll(selector)).filter(
      isVisibleInViewport,
    )) {
      if (candidate.children.length > 3) continue;
      const text = normalizeText(candidate);
      if (!text || text.length > MAX_PROGRESS_TEXT_LENGTH) continue;
      candidates.push({
        text,
        hasContext: hasProgressContext(candidate),
        isDateContext: isDateContext(candidate),
      });
    }
    textProgressCandidates = candidates;
    return candidates;
  }

  function findTextProgress(requireContext: boolean): ReturnType<typeof parseProgressText> {
    for (const candidate of getTextProgressCandidates()) {
      if (requireContext && !candidate.hasContext) continue;
      if (candidate.isDateContext && !hasProgressKeyword(candidate.text)) continue;
      const parsed = parseProgressText(candidate.text, candidate.hasContext);
      if (parsed) return parsed;
    }
    return undefined;
  }

  if (!progress) {
    const parsed = findTextProgress(true) ?? findTextProgress(false);
    if (parsed) {
      stepCurrent = parsed.current;
      stepTotal = parsed.total;
      progress = parsed.total === undefined ? parsed.label : `${parsed.current} / ${parsed.total}`;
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
    if (typeof inpIndex !== 'number') {
      inpIndex = indexElement(inp);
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
      idx = indexElement(el);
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

  const questionChanged = Boolean(
    (p1.question && p2.question && p1.question !== p2.question) ||
    (!p1.question && p2.question) ||
    (p1.question && !p2.question),
  );
  const progressChanged = Boolean(
    (p1.progress && p2.progress && p1.progress !== p2.progress) ||
    (!p1.progress && p2.progress) ||
    (p1.progress && !p2.progress),
  );
  const inputsDisappeared = Boolean(
    p1.activeInputs &&
    p1.activeInputs.length > 0 &&
    (!p2.activeInputs || p2.activeInputs.length === 0),
  );
  const stepAdvanced =
    (typeof p2.stepCurrent === 'number' &&
      typeof p1.stepCurrent === 'number' &&
      p2.stepCurrent > p1.stepCurrent) ||
    (typeof p2.stepCurrent === 'number' && p1.stepCurrent === undefined) ||
    progressChanged ||
    questionChanged ||
    inputsDisappeared;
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
