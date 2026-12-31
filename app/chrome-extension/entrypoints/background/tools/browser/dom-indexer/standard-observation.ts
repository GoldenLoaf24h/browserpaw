import { renderCompactElementLine } from './compact-renderer';
import { parseExplicitRole, resolveAriaRole } from './aria-roles';
import { compileObservationHint } from '@/utils/observation-hint';
import { getControlGroupName, getLocatorAccessibleName } from './accessible-names';
import {
  composedClosest,
  composedContains,
  composedParent,
  getShadowRoot,
  isCustomElement,
  withShadowRootCache,
  isDisabledInComposedTree,
} from './composed-dom';
import { getDeepActiveElement } from './composed-focus';
import { flattenCompositeCards } from './composite-cards';
import { querySelectorAllDeep } from './deep-query';
import { hasExplicitDismissSemantics } from './dismiss-overlays';
import { createDomQueryCache, getCachedComputedStyle } from './dom-cache';
import { detectEditorSemantics, isInteractiveSvgNode } from './element-semantics';
import { extractCleanElementText } from './element-text';
import {
  isAriaInvalidToken,
  observationFocusScope,
  readFormObservationMetadata,
  withinObservationFocusScope,
} from './form-observation';
import { inPageRenderHighlights } from './highlights';
import {
  isSensitiveControl,
  isSensitiveFieldDescriptor,
  omitSensitiveEcho,
} from './input-value-preview';
import { indexObservedElement, pruneDetachedIndices, safeClickPointWeakMap } from './index-state';
import { computeSemanticSignatures, createRemountResolver } from './semantic-refs';
import {
  buildScopedScrollInfo,
  computeInteractionScope,
  modalContainsFrame,
  type InteractionScopeInfo,
} from './modal-scope';
import { buildExcludeChecker, queryWithHasText } from './observation-selectors';
import {
  isAdOrTrackingElement,
  isInformationalNode,
  isInteractive,
} from './observation-node-classification';
import { createVisualShapeInference } from './visual-shape';
import { scrollToRevealOccludedControl } from './occlusion-scroll';
import { samplePage, type SamplingCandidate } from './page-sampling';
import { createPointerProbeBudget } from './pointer-probe-budget';
import {
  deepElementFromPoint,
  getHitStackAt,
  getNativeChoiceLabels,
  type PointerPoint,
  probeElementPointerReachability,
  probeNativeChoiceLabel,
} from './pointer-reachability';
import { computeElementScopeHash } from './scope-identity';
import {
  buildTableObservation,
  createTableObservationCache,
  getTableObservationRole,
} from './table-observation';
import { observationPriority } from '@/utils/observation-priority';
import { type IndexedElement, type PrunedDOMTreeResult } from 'chrome-mcp-shared';

/**
 * Extract clean, high-signal text from an element:
 * - For <select>, extracts only currently selected option text (saving 90%+ tokens and exposing form state)
 * - For elements without text, checks ::before and ::after pseudo-element content
 */
const PRUNER_ATTRS_TO_KEEP = [
  'id',
  'name',
  'type',
  'placeholder',
  'aria-label',
  'role',
  'href',
  'title',
  'disabled',
  'aria-disabled',
  'readonly',
  'aria-readonly',
  'contenteditable',
  'aria-checked',
  'aria-selected',
  'aria-expanded',
  'aria-pressed',
  'aria-haspopup',
  'aria-current',
  'aria-valuenow',
  'aria-invalid',
  'aria-required',
  'aria-describedby',
  'aria-errormessage',
  'aria-controls',
  'aria-owns',
  'accept',
  'for',
  'multiple',
  'size',
] as const;

const FORM_CONSTRAINT_ATTRS = ['pattern', 'min', 'max', 'minlength', 'maxlength', 'step'] as const;

export { isSensitiveFieldDescriptor };

/**
 * DOM In-Page Indexer & Pruner
 * Evaluated inside the active tab context.
 */
export const STANDARD_OBSERVATION_ELEMENT_LIMIT = 500;

const STANDARD_OBSERVATION_PROBE_LIMIT = STANDARD_OBSERVATION_ELEMENT_LIMIT * 8;

export function inPageDOMPruner(options?: {
  hint?: string;
  viewportThreshold?: number;
  highlight?: boolean;
  startingIndex?: number;
  frameId?: string;
  maxElements?: number;
  maxTextLength?: number;
  format?: 'compact' | 'html';
  viewportOnly?: boolean;
  activeViewportOnly?: boolean;
  mainOnly?: boolean;
  selector?: string;
  scope?: string;
  exclude?: string | string[];
  isolateModal?: boolean;
  virtualizeViewport?: boolean;
  flattenCards?: boolean;
}): PrunedDOMTreeResult {
  return withShadowRootCache(() => runInPageDOMPruner(options));
}

function runInPageDOMPruner(options?: Parameters<typeof inPageDOMPruner>[0]): PrunedDOMTreeResult {
  const isActiveViewportOnly =
    options?.activeViewportOnly === true || (options?.activeViewportOnly as any) === 'true';
  const isViewportOnly =
    options?.viewportOnly === true || (options?.viewportOnly as any) === 'true';
  const match = options?.hint ? compileObservationHint(options.hint) : undefined;
  const threshold = isActiveViewportOnly
    ? 0
    : isViewportOnly
      ? 150
      : (options?.viewportThreshold ?? (match ? Infinity : 1000));
  const startingIndex = options?.startingIndex ?? 1;
  const frameId = options?.frameId;
  const tableObservationCache = createTableObservationCache();

  const baseIsExcluded = buildExcludeChecker(options?.exclude);
  const mainOnly = options?.mainOnly === true || (options?.mainOnly as any) === 'true';
  const maxTextLength =
    typeof options?.maxTextLength === 'number' && options.maxTextLength > 0
      ? options.maxTextLength
      : 120;
  const outputFormat = options?.format === 'html' ? 'html' : 'compact';
  const winHeight = window.innerHeight;
  const winWidth = window.innerWidth;
  const requestedElements = options?.maxElements;
  const maxElements =
    requestedElements && Number.isSafeInteger(requestedElements) && requestedElements > 0
      ? Math.min(requestedElements, STANDARD_OBSERVATION_ELEMENT_LIMIT)
      : STANDARD_OBSERVATION_ELEMENT_LIMIT;

  // Number of nodes retained in the pruned tree (interactive + informational + files).
  // Previously this counter was never incremented, so elementCount was always 0 and
  // compressionRatio was always 1 — both self-contradictory next to interactiveCount.
  let prunedElementCount = 0;
  const indexedElements: IndexedElement[] = [];
  const indexMap: Record<
    number,
    { selector?: string; backendNodeId?: number; frameId?: string; tagName?: string }
  > = {};

  const g = globalThis as any;
  g[Symbol.for('__browser_use_last_snapshot_type__')] = 'standard';
  pruneDetachedIndices();
  const domCache = createDomQueryCache();
  const scopeHashes = new WeakMap<Element, string>();
  const pointerBudget = createPointerProbeBudget(
    STANDARD_OBSERVATION_PROBE_LIMIT,
    (x, y) => deepElementFromPoint(x, y, document),
    (x, y) => getHitStackAt(x, y, document),
  );

  interface OcclusionResult {
    isFullyOccluded: boolean;
    isOccluded: boolean;
    occludedBy?: string;
    occludingElements?: Set<Element>;
    safeClickPoint?: PointerPoint;
  }

  function checkOcclusionGrid(el: Element, rect: DOMRect): OcclusionResult {
    const labels = getNativeChoiceLabels(el, window, domCache);
    if (labels.length > 0) {
      const scopedLabels = interactionScope?.focusTrapped
        ? labels.filter((label) =>
            interactionScope?.roots.some((root) => composedContains(root, label)),
          )
        : labels;
      const hit = probeNativeChoiceLabel(el, scopedLabels, window, {
        budget: pointerBudget,
        domCache,
      });
      return { isFullyOccluded: false, isOccluded: !hit, safeClickPoint: hit?.point };
    }
    const probe = probeElementPointerReachability(el, rect, window, {
      budget: pointerBudget,
      domCache,
    });
    return {
      isFullyOccluded: probe.status === 'blocked',
      isOccluded: probe.blockedSamples > 0,
      occludedBy: probe.occludedBy,
      occludingElements: probe.blockers.size > 0 ? probe.blockers : undefined,
      safeClickPoint: probe.point,
    };
  }

  const shouldVirtualize =
    options?.virtualizeViewport === true ||
    (!match && options?.virtualizeViewport !== false && !options?.selector && !options?.scope);
  const focusForVirtualization = getDeepActiveElement();

  let roots: Element[] = [];
  let selectorMatched = false;
  let modalIsolated = false;
  let restrictToMainContent = false;
  let interactionScope: InteractionScopeInfo | undefined;

  const targetSelector = options?.scope || options?.selector;
  if (targetSelector) {
    interactionScope = computeInteractionScope(window, { explicitScope: true, cache: domCache });
    try {
      const allRoots = targetSelector.includes(':has-text(')
        ? queryWithHasText(document, targetSelector, false)
        : querySelectorAllDeep(targetSelector, document);
      selectorMatched = allRoots.length > 0;
      const matchingRoots = new Set(allRoots);
      const ancestorMatches = new WeakMap<Element, boolean>();
      roots = allRoots.filter((root) => {
        const path: Element[] = [];
        let matched = false;
        for (let ancestor = composedParent(root); ancestor; ancestor = composedParent(ancestor)) {
          const cached = ancestorMatches.get(ancestor);
          if (matchingRoots.has(ancestor) || cached !== undefined) {
            matched = matchingRoots.has(ancestor) || cached === true;
            break;
          }
          path.push(ancestor);
        }
        for (const ancestor of path) ancestorMatches.set(ancestor, matched);
        return !matched;
      });
    } catch {
      roots = [];
      selectorMatched = false;
    }
  } else if (mainOnly) {
    interactionScope = computeInteractionScope(window, { cache: domCache });
    if (interactionScope.modalIsolated) {
      roots = interactionScope.roots;
      modalIsolated = true;
      selectorMatched = roots.length > 0;
    } else {
      const isVisibleMain = (element: Element) => {
        const style = window.getComputedStyle(element);
        if (style.visibility === 'hidden' || style.display === 'none') return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const mainElement = querySelectorAllDeep('main, [role="main"]', document).find(isVisibleMain);
      if (mainElement) {
        roots = [mainElement];
      } else if (document.body) {
        roots = [document.body];
        restrictToMainContent = true;
      }
      selectorMatched = roots.length > 0;
    }
  } else if (options?.isolateModal !== false) {
    interactionScope = computeInteractionScope(window, { cache: domCache });
    roots = interactionScope.roots;
    modalIsolated = interactionScope.modalIsolated;
    selectorMatched = roots.length > 0;
  } else if (document.body) {
    interactionScope = {
      ...computeInteractionScope(window, { explicitScope: true, cache: domCache }),
      roots: [document.body],
    };
    roots = [document.body];
    selectorMatched = true;
  }

  const MAIN_ONLY_CHROME_SELECTOR =
    'nav, aside, footer, [role="navigation"], [role="complementary"], [role="contentinfo"]';
  const isExcluded = (element: Element, isRoot = false): boolean => {
    if (baseIsExcluded(element, isRoot)) return true;
    if (!restrictToMainContent || !element) return false;
    try {
      if (
        element.matches('input[type="file"], label, [aria-controls], [data-testid]') ||
        element.closest('label')
      )
        return false;
      if (
        interactionScope?.modalIsolated &&
        interactionScope.roots.some(
          (root) => root === element || root.contains(element) || element.contains(root),
        )
      )
        return false;
      return Boolean(element.closest(MAIN_ONLY_CHROME_SELECTOR));
    } catch {
      return false;
    }
  };

  const {
    candidates,
    assets,
    assetRegistry,
    totalOriginalNodes,
    scanTruncated,
    selectOptionOmissions,
    virtualizedCount,
    virtualizedSummary,
  } = samplePage({
    roots,
    winWidth,
    winHeight,
    threshold,
    ...(match ? { scanBudget: { nodes: 12000, candidates: 4096 } } : {}),
    shouldVirtualize,
    focusForVirtualization,
    isExcluded,
    isInteractive,
    isAdOrTrackingElement: (element) => isAdOrTrackingElement(element, domCache),
    isInformationalNode: (element, children) => isInformationalNode(element, domCache, children),
    maxTextLength,
    excludeText: options?.exclude ? baseIsExcluded : undefined,
    getShadowRoot,
    isInteractiveSvgNode,
    isCustomElement,
    getTableObservationRole,
    composedContains,
    domCache,
  });

  type TreeOutputItem = { type: 'element'; el: IndexedElement } | { type: 'marker'; line: string };
  const treeOutputItems: TreeOutputItem[] = [];
  const floatingBlockers = new Set<Element>();
  const reachableControls = new Map<Element, number>();

  const rememberBlocker = (blocker: Element) => {
    let positioned: Element | undefined;
    for (
      let node: Element | null = blocker;
      node && node !== document.body;
      node = composedParent(node)
    ) {
      const position = getCachedComputedStyle(node, window, domCache)?.position;
      if (position === 'fixed' || position === 'sticky') {
        positioned = node;
        break;
      }
      if (position === 'absolute') positioned = node;
    }
    if (positioned) floatingBlockers.add(positioned);
  };

  const inferVisualShape = createVisualShapeInference();

  // Phase 2: Decoupled batch hit-testing & indexing pass (eliminates layout thrashing)
  let flattenedCardCount = 0;
  if (options?.flattenCards ?? !match) {
    flattenedCardCount = flattenCompositeCards(
      candidates,
      maxTextLength,
      domCache,
      options?.exclude ? baseIsExcluded : undefined,
    );
  }

  const deepActiveElement = getDeepActiveElement();
  const focusScope = observationFocusScope(deepActiveElement);
  const eligible = candidates.filter(
    (candidate) => !(candidate as any).isCardSecondary && !(candidate as any).isVirtualMarker,
  );
  // Durable semantic signatures for cross-rerender ref recovery. Computed in
  // candidate (document) order so duplicate role+name pairs get ::0, ::1, ...
  const ambiguous = new WeakSet<Element>();
  const resolveRemount = createRemountResolver(domCache);
  const semanticSignatures = computeSemanticSignatures(
    eligible.map((candidate) => candidate.node),
    domCache,
    ambiguous,
  );
  const totalCandidates = eligible.length;
  const disabledCache = new WeakMap<Element, boolean>();
  const omittedCandidates = Math.max(0, totalCandidates - maxElements);
  let selectedCandidates: Set<SamplingCandidate> | undefined;
  if (omittedCandidates > 0) {
    const buckets = new Map<number, SamplingCandidate[]>();
    for (const candidate of eligible) {
      const node = candidate.parentSelect ?? candidate.node;
      const { rect } = candidate;
      const onScreen =
        rect.right > 0 && rect.bottom > 0 && rect.left < winWidth && rect.top < winHeight;
      const priority = observationPriority({
        focused: candidate.node === deepActiveElement,
        invalid:
          isAriaInvalidToken(node.getAttribute('aria-invalid')) ||
          (node as HTMLInputElement).validity?.valid === false,
        role: node.getAttribute('role') ?? undefined,
        attributes: { 'aria-live': node.getAttribute('aria-live') ?? undefined },
        withinFocusScope: withinObservationFocusScope(node, focusScope),
      });
      let rank = priority * 4 + Number(onScreen) * 2 + Number(candidate.isInteractive);
      if (match) {
        const element = candidate.node;
        const score = match({
          tagName: candidate.tag,
          role: resolveAriaRole(element) || undefined,
          text:
            (element as HTMLElement).isContentEditable || element.hasAttribute('contenteditable')
              ? undefined
              : omitSensitiveEcho(element, candidate.optionLabel || candidate.text || ''),
          attributes: {
            label: getLocatorAccessibleName(element, domCache),
            groupLabel: candidate.isInteractive ? getControlGroupName(element, domCache) : '',
            placeholder: omitSensitiveEcho(element, element.getAttribute('placeholder') || ''),
            title: omitSensitiveEcho(element, element.getAttribute('title') || ''),
            alt: element.getAttribute('alt') || '',
          },
        });
        if (score > 0) {
          const enabled = candidate.isInteractive && !isDisabledInComposedTree(node, disabledCache);
          rank += (score + (enabled ? 250 : 0)) * 20;
        }
      }
      const bucket = buckets.get(rank) ?? [];
      bucket.push(candidate);
      buckets.set(rank, bucket);
    }
    selectedCandidates = new Set(
      [...buckets]
        .sort(([left], [right]) => right - left)
        .flatMap(([, bucket]) => bucket)
        .slice(0, maxElements),
    );
  }
  const selectedNodes = selectedCandidates
    ? new Set(Array.from(selectedCandidates, (candidate) => candidate.node))
    : undefined;
  const assignCandidateIndex = (node: Element): number =>
    indexObservedElement(
      node,
      semanticSignatures.get(node),
      !scanTruncated && !ambiguous.has(node),
      resolveRemount,
      startingIndex,
      domCache,
    );
  const indexTableReference = selectedNodes
    ? (node: Element) => (selectedNodes.has(node) ? assignCandidateIndex(node) : undefined)
    : undefined;

  const insideDialogMemo = new WeakMap<Element, boolean>();
  const isInsideDialog = (el: Element): boolean => {
    const cached = insideDialogMemo.get(el);
    if (cached !== undefined) return cached;
    const path: Element[] = [];
    const seen = new Set<Element>();
    let found = false;
    for (let cur: Element | null = el; cur && !seen.has(cur); cur = composedParent(cur)) {
      const curCached = insideDialogMemo.get(cur);
      if (curCached !== undefined) {
        found = curCached;
        break;
      }
      seen.add(cur);
      path.push(cur);
      const tag = cur.tagName;
      if (tag === 'DIALOG' || tag === 'dialog') {
        found = true;
        break;
      }
      const role = cur.getAttribute('role');
      if (role === 'dialog' || role === 'alertdialog') {
        found = true;
        break;
      }
      if (cur.classList?.contains('modal')) {
        found = true;
        break;
      }
    }
    for (const node of path) insideDialogMemo.set(node, found);
    return found;
  };

  for (const cand of candidates) {
    if ((cand as any).isCardSecondary) {
      continue;
    }

    if ((cand as any).isVirtualMarker) {
      const virtualMarkerText =
        outputFormat === 'html'
          ? `<!-- [virtualized: ${(cand as any).virtualCount} similar offscreen items in <${(cand as any).virtualSig}> folded (scroll down or use scope/selector to reveal)] -->`
          : `~ [virtualized: ${(cand as any).virtualCount} similar offscreen items in <${(cand as any).virtualSig}> folded (scroll down or use selector to reveal)]`;
      treeOutputItems.push({ type: 'marker', line: virtualMarkerText });
      continue;
    }

    if (selectedCandidates && !selectedCandidates.has(cand)) continue;

    const occlusion = checkOcclusionGrid(cand.node, cand.rect);
    if (!modalIsolated && occlusion.occludingElements && !occlusion.safeClickPoint) {
      const first = occlusion.occludingElements.values().next().value;
      if (first) rememberBlocker(first);
    }
    const scrollToReveal =
      !occlusion.safeClickPoint &&
      occlusion.occludingElements &&
      !pointerBudget.exhausted &&
      (!interactionScope?.focusTrapped ||
        interactionScope.roots.some((root) => composedContains(root, cand.node)))
        ? scrollToRevealOccludedControl(
            cand.node,
            cand.rect,
            occlusion.occludingElements,
            domCache,
            pointerBudget,
          )
        : undefined;
    if (occlusion.safeClickPoint) {
      safeClickPointWeakMap.set(cand.node, occlusion.safeClickPoint);
    } else {
      safeClickPointWeakMap.delete(cand.node);
      if (occlusion.isFullyOccluded && !scrollToReveal && !pointerBudget.exhausted) continue;
    }

    const semanticSignature = semanticSignatures.get(cand.node) ?? null;
    const assignedIndex = assignCandidateIndex(cand.node);

    // Detect visual geometric shape if styled or transformed (diamond, circle, hex, triangle, square)
    let detectedShape: string | undefined = undefined;
    try {
      detectedShape = inferVisualShape(cand.node) ?? undefined;
    } catch {}

    const attributes: Record<string, string> = {};
    if (
      match &&
      (cand.rect.bottom <= 0 ||
        cand.rect.right <= 0 ||
        cand.rect.top >= winHeight ||
        cand.rect.left >= winWidth)
    ) {
      attributes['outside-viewport'] = 'true';
    }
    for (const attr of PRUNER_ATTRS_TO_KEEP) {
      const val = cand.node.getAttribute(attr);
      if (val) {
        attributes[attr] = val.slice(0, 100);
      } else if (val !== null && attr === 'multiple') {
        attributes[attr] = '';
      }
    }
    if (typeof cand.node.getAttributeNames === 'function') {
      for (const attr of cand.node.getAttributeNames()) {
        if (attr.startsWith('data-') && !attributes[attr]) {
          const val = cand.node.getAttribute(attr);
          if (val) attributes[attr] = val.slice(0, 100);
        }
      }
    }
    if (cand.isFile) {
      attributes['type'] = 'file';
    }
    if (detectedShape) {
      attributes['visual-shape'] = detectedShape;
    }

    // Task B1: Compute scopeHash for Local Scope Guard
    const scopeHash = computeElementScopeHash(cand.node, scopeHashes, domCache);
    if (scopeHash) {
      attributes['data-scope-hash'] = scopeHash;
    }

    // Task B4: Select option attributes
    if (cand.isSelectOption) {
      if (cand.optionValue !== undefined) {
        attributes['value'] = cand.optionValue;
      }
      attributes['selected'] = (cand.node as HTMLOptionElement).selected ? 'true' : 'false';
    }

    if (
      (cand.node as HTMLElement).isContentEditable ||
      cand.node.getAttribute('contenteditable') === 'true' ||
      cand.node.getAttribute('contenteditable') === '' ||
      cand.node.getAttribute('contenteditable') === 'plaintext-only'
    ) {
      attributes['contenteditable'] = 'true';
    }
    if (
      isDisabledInComposedTree(cand.node, disabledCache) ||
      (cand.parentSelect && isDisabledInComposedTree(cand.parentSelect, disabledCache))
    ) {
      attributes['disabled'] = 'true';
    }
    if (
      (cand.node as any).readOnly === true ||
      cand.node.hasAttribute('readonly') ||
      cand.node.getAttribute('aria-readonly') === 'true'
    ) {
      attributes['readonly'] = 'true';
    }

    // Expose live toggle state. React controlled inputs update the IDL property
    // (`el.checked`) without touching the content attribute, so the attribute
    // layer alone cannot tell a checked box from an unchecked one — agents had
    // to fall back to screenshots to verify form state.
    try {
      const node = cand.node as HTMLInputElement;
      const inputType = (attributes.type || node.getAttribute('type') || '').toLowerCase();
      if (cand.tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')) {
        attributes['checked'] =
          inputType === 'checkbox' && node.indeterminate ? 'mixed' : String(node.checked);
      }
      if (cand.tag === 'option') {
        attributes['selected'] = (node as unknown as HTMLOptionElement).selected ? 'true' : 'false';
      }
    } catch {}

    // Scrollable container hint (P1-7)
    try {
      if (
        cand.node.scrollHeight > cand.node.clientHeight + 2 &&
        /(auto|scroll)/.test(getCachedComputedStyle(cand.node, window, domCache)?.overflowY || '')
      ) {
        attributes['scrollable'] = 'true';
      }
    } catch {}

    // Form validation state. Agents previously had to submit a form and watch
    // for a re-render to learn whether a field was valid, and React/Angular
    // validators set aria-invalid without ever setting the DOM validity flags.
    // Report both: the native constraint state and the ARIA hint.
    try {
      const el = cand.node as HTMLInputElement;
      const supportsValidity =
        cand.tag === 'input' || cand.tag === 'textarea' || cand.tag === 'select';
      const formMeta = readFormObservationMetadata(cand.node, domCache);
      if (formMeta?.valid !== undefined) attributes['valid'] = String(formMeta.valid);
      if (formMeta?.invalidReason) attributes['invalidReason'] = formMeta.invalidReason;
      if (formMeta?.validationMessage) attributes['validationMessage'] = formMeta.validationMessage;
      if (formMeta?.required) attributes['required'] = 'true';
      // Constraint hints so an agent can satisfy the field without guessing.
      for (const attr of FORM_CONSTRAINT_ATTRS) {
        if (attributes[attr]) continue;
        const val = cand.node.getAttribute(attr);
        if (val) attributes[attr] = val.slice(0, 100);
      }

      if (formMeta) {
        const rawValue = supportsValidity
          ? typeof (el as any).value === 'string'
            ? String((el as any).value).trim()
            : ''
          : (cand.node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (formMeta.label && formMeta.label !== rawValue) {
          attributes['label'] = formMeta.label;
        }
        if (formMeta.invalid) {
          attributes['invalid'] = 'true';
          delete attributes['valid'];
          if (!attributes['invalidReason']) attributes['invalidReason'] = 'aria-invalid';
          if (formMeta.invalidRaw) attributes['aria-invalid'] = formMeta.invalidRaw;
        } else {
          delete attributes['aria-errormessage'];
        }

        const existingTexts = new Set(
          [attributes['validationMessage'], attributes['label'], rawValue].filter(Boolean),
        );
        if (formMeta.errormessage && !existingTexts.has(formMeta.errormessage)) {
          attributes['errormessage'] = formMeta.errormessage;
          existingTexts.add(formMeta.errormessage);
        }
        if (formMeta.description && !existingTexts.has(formMeta.description)) {
          attributes['description'] = formMeta.description;
        }
      }
    } catch {}

    if (deepActiveElement === cand.node) {
      attributes['focused'] = 'true';
    }

    // Dialog / modal status (P1-7)
    try {
      if (isInsideDialog(cand.node)) {
        attributes['dialog'] = 'true';
      }
    } catch {}

    // Form value extraction with sensitive field masking (P1-7)
    let elemValue: string | undefined = undefined;
    if (cand.tag === 'input' || cand.tag === 'textarea' || cand.tag === 'select') {
      try {
        const rawVal = (cand.node as any).value;
        if (typeof rawVal === 'string' && rawVal.length > 0) {
          const type = (attributes.type || cand.node.getAttribute('type') || '').toLowerCase();
          const name = (attributes.name || cand.node.getAttribute('name') || '').toLowerCase();
          const id = (attributes.id || cand.node.getAttribute('id') || '').toLowerCase();
          const autocomplete = (cand.node.getAttribute('autocomplete') || '').toLowerCase();
          const ariaLabel = (
            attributes['aria-label'] ||
            cand.node.getAttribute('aria-label') ||
            ''
          ).toLowerCase();
          const placeholder = (
            attributes['placeholder'] ||
            cand.node.getAttribute('placeholder') ||
            ''
          ).toLowerCase();
          const label = (attributes['label'] || '').toLowerCase();
          const isSensitive =
            isSensitiveControl(cand.node) ||
            isSensitiveFieldDescriptor(
              `${name} ${id} ${autocomplete} ${ariaLabel} ${placeholder} ${label}`,
              type,
            );

          if (isSensitive) {
            elemValue = '••••••••';
          } else {
            elemValue = rawVal.slice(0, 200);
          }
        }
      } catch {}
    }

    const isCard = (cand as any).isCard === true;
    const tableObservation = cand.isTableStructure
      ? buildTableObservation(cand.node, maxTextLength, tableObservationCache, indexTableReference)
      : null;
    let text = tableObservation
      ? tableObservation.text || ''
      : isCard
        ? (cand as any).aggregatedText
        : (cand.text ??
          extractCleanElementText(
            cand.node,
            maxTextLength,
            domCache,
            options?.exclude ? baseIsExcluded : undefined,
          ));
    const editorSemantics = detectEditorSemantics(cand.node);
    if (
      cand.isInteractive &&
      !attributes.label &&
      !editorSemantics.isEditor &&
      !editorSemantics.isComposer
    ) {
      const name = getLocatorAccessibleName(cand.node, domCache);
      if (
        name &&
        name !== text &&
        name !== attributes['aria-label'] &&
        name !== attributes.alt &&
        name !== attributes.title &&
        name !== elemValue
      ) {
        attributes.label = name.slice(0, 160);
      }
    }
    if (cand.tag === 'input' || cand.tag === 'textarea' || cand.tag === 'label') {
      text = omitSensitiveEcho(cand.node, text || '');
      for (const key of [
        'aria-label',
        'label',
        'title',
        'placeholder',
        'description',
        'errormessage',
        'validationMessage',
      ]) {
        if (attributes[key] && !omitSensitiveEcho(cand.node, attributes[key]))
          delete attributes[key];
      }
    }
    const reflectedRole =
      typeof (cand.node as { role?: unknown }).role === 'string'
        ? (cand.node as { role?: string }).role
        : undefined;
    let role =
      tableObservation?.role ||
      (isCard ? 'card' : parseExplicitRole(cand.node.getAttribute('role') || reflectedRole));
    if (tableObservation) Object.assign(attributes, tableObservation.attributes);

    // Task B4: Virtual select option text and role
    if (cand.isSelectOption) {
      const parentName =
        cand.parentSelect?.getAttribute('name') ||
        cand.parentSelect?.getAttribute('aria-label') ||
        cand.parentSelect?.getAttribute('id') ||
        'select';
      const optText =
        cand.optionLabel || (cand.node as HTMLOptionElement).text || cand.optionValue || '';
      text = `${parentName} → ${optText}`;
      role = 'option';
      if (!elemValue && cand.optionValue !== undefined) {
        elemValue = cand.optionValue;
      }
    }

    if (match && cand.isInteractive) {
      role ??= resolveAriaRole(cand.node) || undefined;
      const group = getControlGroupName(cand.node, domCache);
      if (
        group &&
        group !== text &&
        group !== attributes.label &&
        group !== attributes['aria-label']
      )
        attributes.groupLabel = group;
    }
    const indexedElem: IndexedElement = {
      index: assignedIndex,
      tagName: cand.tag,
      role: role,
      text: text || undefined,
      value: elemValue,
      attributes,
      rect: {
        x: Math.round(cand.rect.x),
        y: Math.round(cand.rect.y),
        width: Math.round(cand.rect.width),
        height: Math.round(cand.rect.height),
      },
      isInteractive: cand.isInteractive,
      ...(withinObservationFocusScope(cand.node, focusScope) ? { withinFocusScope: true } : {}),
      isOccluded: occlusion.isOccluded,
      occludedBy: occlusion.occludedBy,
      ...(scrollToReveal ? { scrollToReveal } : {}),
      inShadowDom: cand.inShadowDom,
      safeClickPoint:
        !occlusion.safeClickPoint || (cand.isTableStructure && !cand.isInteractive)
          ? undefined
          : {
              x: occlusion.safeClickPoint.x,
              y: occlusion.safeClickPoint.y,
            },
      isComposer: editorSemantics.isComposer || undefined,
      isEditor: editorSemantics.isEditor || undefined,
      isSearch: editorSemantics.isSearch || undefined,
      isClosedShadowHost: cand.isClosedShadowHost || undefined,
      isActionTrigger: (cand as any).isActionTrigger || undefined,
      actionTriggerType: (cand as any).actionTriggerType || undefined,
      ...(semanticSignature ? { semanticRef: semanticSignature } : {}),
    };

    indexedElements.push(indexedElem);
    if (cand.isInteractive && occlusion.safeClickPoint && !attributes.disabled) {
      reachableControls.set(cand.node, assignedIndex);
    }
    treeOutputItems.push({ type: 'element', el: indexedElem });
    prunedElementCount++;
    indexMap[assignedIndex] = {
      selector: attributes.id ? `#${attributes.id}` : `${cand.tag}`,
      frameId,
      tagName: cand.tag,
    };

    const omittedOptions =
      cand.tag === 'select' ? selectOptionOmissions.get(cand.node as HTMLSelectElement) : undefined;
    if (omittedOptions) {
      const omitted = omittedOptions.total - omittedOptions.shown;
      const selectName =
        attributes.label ||
        attributes.name ||
        attributes.id ||
        cand.node.textContent?.replace(/\s+/g, ' ').trim().slice(0, 60) ||
        'select';
      const readPath = `browserpaw select ${assignedIndex}`;
      const message = `${omitted} enabled options omitted for select "${selectName}" (showing ${omittedOptions.shown} of ${omittedOptions.total}); use ${readPath} to read all`;
      treeOutputItems.push({
        type: 'marker',
        line: outputFormat === 'html' ? `<!-- [${message}] -->` : `~ [${message}]`,
      });
    }
  }

  // Scroll guidance uses the same roots as the observation. Explicit scope is
  // allowed to inspect background content, but the default modal scope never
  // falls back to scrolling the obscured page.
  const usePrecomputedContainers =
    !targetSelector && options?.isolateModal !== false && interactionScope !== undefined;
  const scrollInfo = buildScopedScrollInfo(roots, window, {
    modalActive: Boolean(
      interactionScope?.focusTrapped && !targetSelector && options?.isolateModal !== false,
    ),
    ...(usePrecomputedContainers ? { containers: interactionScope?.scrollContainers ?? [] } : {}),
  });
  const pages_up = scrollInfo.pages_up;
  const pages_down = scrollInfo.pages_down;

  const compressionRatio =
    totalOriginalNodes > 0
      ? Number(((totalOriginalNodes - prunedElementCount) / totalOriginalNodes).toFixed(4))
      : 0;

  const treeLines = treeOutputItems.map((item) => {
    if (item.type === 'marker') {
      return item.line;
    }
    const el = item.el;
    if (outputFormat === 'html') {
      const attrStr = Object.entries(el.attributes)
        .map(([k, v]) => `${k}="${v}"`)
        .join(' ');
      const valPart = el.value ? ` value="${el.value}"` : '';
      const textPart = el.text ? ` "${el.text}"` : '';
      const occludedPart = el.isOccluded
        ? el.scrollToReveal
          ? ` [occluded by ${el.occludedBy || 'overlay'}, scroll ${el.scrollToReveal} to reveal]`
          : ` [occluded: partially by ${el.occludedBy || 'overlay'}]`
        : '';
      const shadowPart = el.isClosedShadowHost
        ? ' [closed-shadow-host]'
        : el.inShadowDom
          ? ' [shadow]'
          : '';
      return `[${el.index}]${shadowPart} <${el.tagName}${attrStr ? ' ' + attrStr : ''}${valPart}>${textPart}</${el.tagName}>${occludedPart}`;
    }
    return renderCompactElementLine(el);
  });

  let treeString = treeLines.join('\n');

  const activeModal = interactionScope?.activeModal;
  const focusTrapped = interactionScope?.focusTrapped === true;
  const isConfirmationTrap = interactionScope?.isConfirmationTrap === true;
  const blockingOverlays: NonNullable<PrunedDOMTreeResult['blockingOverlays']> = [];
  const closeRefIn = (containers: Element[]) => {
    for (const [control, ref] of reachableControls) {
      if (
        containers.some((root) => composedContains(root, control)) &&
        hasExplicitDismissSemantics(control)
      )
        return ref;
    }
    return undefined;
  };

  if (activeModal) {
    const closeRef =
      isConfirmationTrap || interactionScope?.modalAmbiguous
        ? undefined
        : closeRefIn(interactionScope?.roots ?? []);
    blockingOverlays.push({ kind: 'modal', closeRef });
    const dismissHint =
      closeRef !== undefined
        ? `If nonessential, close with browserpaw click ${closeRef}, then re-observe.`
        : 'For a nonessential popup only, use browserpaw dismiss --max 1 or browserpaw press Escape, then re-observe.';
    const modalNotice = isConfirmationTrap
      ? `[Modal Guidance: CRITICAL CONFIRMATION TRAP DETECTED (${activeModal}). A secondary confirmation dialog is open. Do not discard, submit or confirm without authorization.]\n`
      : `[Modal Guidance: Active modal focus trap (${activeModal}). ${dismissHint}]\n`;
    treeString = modalNotice + treeString;
  } else {
    for (const blocker of floatingBlockers) {
      const closeRef = closeRefIn([blocker]);
      if (
        closeRef === undefined &&
        !/(?:popup|overlay|modal|advert|ad[-_]?(?:banner|container)|promo|cookie|consent)/i.test(
          `${blocker.id} ${blocker.getAttribute('class') || ''}`,
        )
      )
        continue;
      blockingOverlays.push({ kind: 'floating', closeRef });
      const command =
        closeRef === undefined ? 'browserpaw dismiss --max 1' : `browserpaw click ${closeRef}`;
      treeString =
        `[Overlay Blocking Content: If nonessential, use ${command}, then re-observe.]\n` +
        treeString;
      if (blockingOverlays.length >= 3) break;
    }
  }

  if (modalIsolated) {
    const isolateNotice = `[MODAL_ACTIVE: Focus locked to active modal "${activeModal || 'dialog'}". Background page elements pruned to prevent misclicks.]\n`;
    treeString = isolateNotice + treeString;
  }

  if (pages_down > 0 || pages_up > 0) {
    treeString =
      `[Scroll Guidance: ${pages_up} pages above, ${pages_down} pages below. Use browserpaw click / scroll to reveal more content.]\n` +
      treeString;
  }

  // Handle visual Set-of-Mark badges if highlight is enabled
  if (options?.highlight) {
    inPageRenderHighlights(indexedElements.filter((element) => !element.scrollToReveal));
  }

  (globalThis as any)[Symbol.for('__browser_use_page_assets__')] = assetRegistry;
  const lightNodeCount =
    typeof document.getElementsByTagName === 'function'
      ? document.getElementsByTagName('*').length
      : 0;
  const documentNodeCount = Math.max(totalOriginalNodes, lightNodeCount);

  return {
    treeString,
    elementCount: prunedElementCount,
    totalCandidates,
    ...(omittedCandidates > 0 ? { omittedCandidates } : {}),
    ...(scanTruncated || (match && selectOptionOmissions.size > 0) ? { scanTruncated: true } : {}),
    ...(pointerBudget.exhausted ? { occlusionBudgetExhausted: true } : {}),
    ...(documentNodeCount > 0 ? { documentNodeCount } : {}),
    // Informational nodes (h1-h6, th, role=alert/status/heading, aria-live) are
    // indexed with isInteractive:false, so counting every indexed element here
    // made interactiveCount identical to elementCount and told the agent nothing.
    interactiveCount: indexedElements.filter((el) => el.isInteractive).length,
    compressionRatio,
    indexMap,
    indexedElements,
    assets,
    pages_up,
    pages_down,
    scrollInfo,
    activeModal,
    ...(blockingOverlays.length ? { blockingOverlays } : {}),
    focusTrapped: focusTrapped || undefined,
    isConfirmationTrap: isConfirmationTrap || undefined,
    selectorMatched:
      options?.selector !== undefined || options?.scope !== undefined ? selectorMatched : undefined,
    modalIsolated: modalIsolated || undefined,
    ...(modalIsolated ? { modalContainsFrame: modalContainsFrame(roots) } : {}),
    virtualizedCount: virtualizedCount > 0 ? virtualizedCount : undefined,
    virtualizedSummary: virtualizedSummary.length > 0 ? virtualizedSummary : undefined,
    flattenedCardCount: flattenedCardCount > 0 ? flattenedCardCount : undefined,
  };
}
