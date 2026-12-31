import { screenshotContextManager } from './screenshot-context';

const CAPTURE_TTL_MS = 5 * 60 * 1000;
const VALIDITY_STORAGE_KEY = 'browserpaw_screenshot_validity_v1';
const SCROLL_COMPARISON_TOLERANCE_CSS_PX = 0.25;
const MAX_TRACKED_SCROLL_CONTAINERS = 200;

export const SCREENSHOT_CAPTURE_VALIDATION_BOUNDARY =
  'DOM, route, document, viewport, DPR, page and inner-container scroll, and stylesheet mutations; isolated clock text is ignored. Canvas-only changes, CSS animation and cross-origin frame interiors are not fully observable';

export interface ScreenshotRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotScrollContainerState {
  key: string;
  scrollTop: number;
  scrollLeft: number;
  /**
   * Viewport-space rect at capture time. Compared at action time so a CSS
   * transform or layout shift that moves the container (without changing its
   * scroll offsets) still invalidates stale screenshot coordinates.
   */
  rect?: ScreenshotRect;
}

export interface ScreenshotPageState {
  documentId: string;
  documentURL?: string;
  width: number;
  height: number;
  dpr: number;
  scrollX: number;
  scrollY: number;
  scrollContainers?: ScreenshotScrollContainerState[];
}

export interface ScreenshotPageStateProbe extends ScreenshotPageState {
  domRevision: number;
  observerInitializedNow: boolean;
}

export interface ScreenshotCaptureRecord extends ScreenshotPageState {
  captureId: string;
  tabId: number;
  capturedAt: number;
  contextTimestamp: number;
  domRevision?: number;
  coordinateValidationSupported: boolean;
  unsupportedReason?: string;
  invalidationReason?: string;
}

export interface ScreenshotCaptureValidation {
  valid: boolean;
  reason?: string;
  record?: ScreenshotCaptureRecord;
}

export interface ScreenshotCoordinateBindingOptions {
  tabId: number;
  captureId?: string;
  coordinateSpace?: 'viewport' | 'screenshot';
}

export interface ScreenshotCoordinateBindingValidation {
  captureId?: string;
  record?: ScreenshotCaptureRecord;
  error?: string;
}

const captures = new Map<string, ScreenshotCaptureRecord>();
const activeCaptureByTab = new Map<number, string>();
const locallyModifiedTabs = new Set<number>();
let validityClearGeneration = 0;
let validityHydrated = false;
let validityHydratePromise: Promise<void> | null = null;

function getValiditySessionStorage(): chrome.storage.SessionStorageArea | null {
  if (
    typeof chrome !== 'undefined' &&
    typeof chrome.storage?.session?.get === 'function' &&
    typeof chrome.storage?.session?.set === 'function'
  ) {
    return chrome.storage.session;
  }
  return null;
}

function persistValidityState(): void {
  const storage = getValiditySessionStorage();
  if (!storage) return;
  const now = Date.now();
  const captureEntries: Array<[string, ScreenshotCaptureRecord]> = [];
  for (const [captureId, record] of captures.entries()) {
    if (now - record.capturedAt <= CAPTURE_TTL_MS) {
      captureEntries.push([captureId, record]);
    }
  }
  const activeEntries: Array<[number, string]> = [];
  for (const [tabId, captureId] of activeCaptureByTab.entries()) {
    if (captures.has(captureId)) {
      activeEntries.push([tabId, captureId]);
    }
  }
  void Promise.resolve(
    storage.set({
      [VALIDITY_STORAGE_KEY]: {
        captures: captureEntries,
        activeCaptureByTab: activeEntries,
      },
    }),
  ).catch(() => {});
}

async function hydrateValidityFromSessionStorage(): Promise<void> {
  const storage = getValiditySessionStorage();
  if (!storage) {
    validityHydrated = true;
    return;
  }
  const startGeneration = validityClearGeneration;
  try {
    const stored = await storage.get(VALIDITY_STORAGE_KEY);
    if (validityClearGeneration !== startGeneration) return;
    const payload = stored?.[VALIDITY_STORAGE_KEY];
    if (payload && typeof payload === 'object') {
      const now = Date.now();
      const storedCaptures = Array.isArray((payload as any).captures)
        ? ((payload as any).captures as Array<[string, ScreenshotCaptureRecord]>)
        : [];
      const storedActive = Array.isArray((payload as any).activeCaptureByTab)
        ? ((payload as any).activeCaptureByTab as Array<[number, string]>)
        : [];
      let prunedAny = false;
      for (const entry of storedCaptures) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [captureId, record] = entry;
        if (
          typeof captureId !== 'string' ||
          !record ||
          typeof record !== 'object' ||
          typeof record.tabId !== 'number' ||
          typeof record.capturedAt !== 'number'
        ) {
          continue;
        }
        if (locallyModifiedTabs.has(record.tabId)) continue;
        if (now - record.capturedAt > CAPTURE_TTL_MS) {
          prunedAny = true;
          continue;
        }
        if (!captures.has(captureId)) {
          captures.set(captureId, record);
        }
      }
      for (const entry of storedActive) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [tabId, captureId] = entry;
        if (
          typeof tabId !== 'number' ||
          typeof captureId !== 'string' ||
          locallyModifiedTabs.has(tabId)
        ) {
          continue;
        }
        if (captures.has(captureId) && !activeCaptureByTab.has(tabId)) {
          activeCaptureByTab.set(tabId, captureId);
        }
      }
      if (prunedAny) {
        persistValidityState();
      }
    }
    validityHydrated = true;
  } catch {
    validityHydrated = true;
  }
}

export async function ensureScreenshotValidityHydrated(force = false): Promise<void> {
  if (force) {
    validityClearGeneration += 1;
    validityHydrated = false;
    validityHydratePromise = null;
    locallyModifiedTabs.clear();
  }
  if (validityHydrated) return;
  if (!validityHydratePromise) {
    const hydration = hydrateValidityFromSessionStorage().finally(() => {
      if (validityHydratePromise === hydration) {
        validityHydratePromise = null;
      }
    });
    validityHydratePromise = hydration;
  }
  await validityHydratePromise;
}

function normalizeScrollContainers(value: unknown): ScreenshotScrollContainerState[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const normalized: ScreenshotScrollContainerState[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const key = typeof record.key === 'string' ? record.key : '';
    const scrollTop = Number(record.scrollTop);
    const scrollLeft = Number(record.scrollLeft);
    if (!key || !Number.isFinite(scrollTop) || !Number.isFinite(scrollLeft)) continue;
    const entry: ScreenshotScrollContainerState = { key, scrollTop, scrollLeft };
    const rect = record.rect;
    if (rect && typeof rect === 'object') {
      const rawRect = rect as Record<string, unknown>;
      const x = Number(rawRect.x);
      const y = Number(rawRect.y);
      const width = Number(rawRect.width);
      const height = Number(rawRect.height);
      if (
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Number.isFinite(width) &&
        Number.isFinite(height)
      ) {
        entry.rect = { x, y, width, height };
      }
    }
    normalized.push(entry);
    if (normalized.length >= MAX_TRACKED_SCROLL_CONTAINERS) break;
  }
  return normalized;
}

function compareScrollContainers(
  before?: ScreenshotScrollContainerState[],
  after?: ScreenshotScrollContainerState[],
  options?: { allowWidthChange?: boolean },
): string | undefined {
  if (!before || !after) return undefined;
  if (before.length === 0 && after.length === 0) return undefined;
  const afterByKey = new Map(after.map((entry) => [entry.key, entry]));
  for (const expected of before) {
    const actual = afterByKey.get(expected.key);
    if (!actual) {
      return `Inner scroll container ${expected.key} disappeared since screenshot capture`;
    }
    if (
      Math.abs(expected.scrollTop - actual.scrollTop) > SCROLL_COMPARISON_TOLERANCE_CSS_PX ||
      Math.abs(expected.scrollLeft - actual.scrollLeft) > SCROLL_COMPARISON_TOLERANCE_CSS_PX
    ) {
      return `Inner scroll container ${expected.key} scrolled since screenshot capture: expected (${expected.scrollLeft},${expected.scrollTop}), got (${actual.scrollLeft},${actual.scrollTop})`;
    }
    if (expected.rect && actual.rect) {
      const dx = Math.abs(expected.rect.x - actual.rect.x);
      const dy = Math.abs(expected.rect.y - actual.rect.y);
      const dw = Math.abs(expected.rect.width - actual.rect.width);
      const dh = Math.abs(expected.rect.height - actual.rect.height);
      const rightEdgeDelta = Math.abs(
        expected.rect.x + expected.rect.width - (actual.rect.x + actual.rect.width),
      );
      const horizontalDelta = options?.allowWidthChange
        ? Math.min(dx, rightEdgeDelta)
        : Math.max(dx, dw);
      const delta = Math.max(horizontalDelta, dy, dh);
      if (delta > SCROLL_COMPARISON_TOLERANCE_CSS_PX) {
        return `Inner scroll container ${expected.key} moved or resized since screenshot capture, possibly from a CSS transform or layout shift: expected (${expected.rect.x},${expected.rect.y},${expected.rect.width}x${expected.rect.height}), got (${actual.rect.x},${actual.rect.y},${actual.rect.width}x${actual.rect.height})`;
      }
    }
  }
  for (const actual of after) {
    if (before.some((entry) => entry.key === actual.key)) continue;
    if (
      Math.abs(actual.scrollTop) > SCROLL_COMPARISON_TOLERANCE_CSS_PX ||
      Math.abs(actual.scrollLeft) > SCROLL_COMPARISON_TOLERANCE_CSS_PX
    ) {
      return `Inner scroll container ${actual.key} appeared scrolled since screenshot capture`;
    }
  }
  return undefined;
}

export function inPageReadScreenshotState(): ScreenshotPageStateProbe {
  const DOM_REVISION_KEY = '__browserpaw_dom_revision_v1__';
  const g = globalThis as any;
  let state = g[DOM_REVISION_KEY];
  let observerInitializedNow = false;
  if (
    !state ||
    state.document !== document ||
    !state.observer ||
    typeof state.isRelevantMutation !== 'function'
  ) {
    const isRelevantMutation = (record: MutationRecord): boolean => {
      if (typeof Node === 'undefined') return false;
      const target = record.target;
      const element =
        target.nodeType === Node.ELEMENT_NODE
          ? (target as Element)
          : (target.parentElement ?? null);
      const isBrowserPawOwned = (node: Node | null): boolean => {
        const candidate =
          node?.nodeType === Node.ELEMENT_NODE ? (node as Element) : (node?.parentElement ?? null);
        if (!candidate) return false;
        if (candidate.closest?.('#codex-agent-overlay-root, #__mcp_som_overlay_container__')) {
          return true;
        }
        if (
          candidate.matches?.(
            'link[data-browserpaw-injected="true"], link[data-browserpaw-original-favicon], link[data-browserpaw-original-rel]',
          )
        ) {
          return true;
        }
        return false;
      };
      if (isBrowserPawOwned(element)) return false;
      if (
        record.type === 'attributes' &&
        (record.attributeName === 'data-browserpaw-scroll-target' ||
          record.attributeName?.startsWith('data-browserpaw-ref-') ||
          record.attributeName?.startsWith('data-browserpaw-original-') ||
          record.attributeName === 'data-browserpaw-injected')
      ) {
        return false;
      }
      if (record.type === 'childList') {
        const changedNodes = [...record.addedNodes, ...record.removedNodes];
        if (changedNodes.length > 0 && changedNodes.every(isBrowserPawOwned)) {
          return false;
        }
      }
      if (
        element &&
        (record.type === 'characterData' ||
          (record.type === 'childList' &&
            [...record.removedNodes, ...record.addedNodes].every(
              (node) => node.nodeType === Node.TEXT_NODE,
            ))) &&
        !element.childElementCount &&
        /^[\d:.\s]{1,24}$/.test(element.textContent || '') &&
        !element.closest(
          'button, input, select, option, a, label, summary, [tabindex], [contenteditable], [onclick], [role]:not([role="timer"])',
        )
      ) {
        const style = window.getComputedStyle(element);
        if (
          style.contain === 'strict' ||
          (style.contain.includes('size') &&
            style.contain.includes('paint') &&
            style.contain.includes('layout'))
        )
          return false;
      }
      return true;
    };
    state = {
      document,
      revision: 0,
      observer: null,
      isRelevantMutation,
      frameStates: new WeakMap(),
      observedRoots: new WeakSet(),
    };
    state.observer = new MutationObserver((records: MutationRecord[]) => {
      state.revision += records.filter(state.isRelevantMutation).length;
    });
    document.addEventListener(
      'load',
      (event) => {
        if ((event.target as Element)?.tagName === 'IFRAME') state.revision++;
      },
      true,
    );
    g[DOM_REVISION_KEY] = state;
    observerInitializedNow = true;
  }
  const observeRoot = (root: Document | ShadowRoot) => {
    if (state.observedRoots.has(root)) return;
    state.observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    state.observedRoots.add(root);
  };
  observeRoot(document);
  const pending = state.observer.takeRecords?.() || [];
  state.revision += pending.filter(state.isRelevantMutation).length;
  const doc = document;
  const win = window;
  const docEl = doc.documentElement;
  const body = doc.body;
  const rawScrollX = win.scrollX ?? win.pageXOffset ?? docEl?.scrollLeft ?? body?.scrollLeft ?? 0;
  const rawScrollY = win.scrollY ?? win.pageYOffset ?? docEl?.scrollTop ?? body?.scrollTop ?? 0;
  const documentId =
    (doc as any)._browserpaw_doc_id ||
    'doc_' + Math.random().toString(36).slice(2, 11) + '_' + Date.now();
  try {
    (doc as any)._browserpaw_doc_id = documentId;
  } catch {}

  // Snapshot inner scroll containers too. A scrolled result list or modal body
  // moves the target without changing window scroll, DOM revision, or viewport
  // size, so a screenshot coordinate would otherwise silently point elsewhere.
  const scrollContainers: ScreenshotScrollContainerState[] = [];
  try {
    const maxTracked = 200;
    const maxScan = 6000;
    const scopes: (Document | ShadowRoot)[] = [doc];
    let scanned = 0;
    for (
      let scopeIndex = 0;
      scopeIndex < scopes.length && scanned < maxScan && scrollContainers.length < maxTracked;
      scopeIndex++
    ) {
      const scope = scopes[scopeIndex];
      const walker = (scope.ownerDocument ?? doc).createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
      while (scanned < maxScan && scrollContainers.length < maxTracked && walker.nextNode()) {
        scanned++;
        const element = walker.currentNode as Element;
        if (element === docEl || element === body) continue;
        if (
          element.shadowRoot &&
          element.id !== 'codex-agent-overlay-root' &&
          element.id !== '__mcp_som_overlay_container__'
        ) {
          observeRoot(element.shadowRoot);
          scopes.push(element.shadowRoot);
        }
        if (element.tagName === 'IFRAME') {
          const frame = element as HTMLIFrameElement;
          const child = frame.contentDocument;
          if (child) {
            observeRoot(child);
            scopes.push(child);
          }
          const rect = frame.getBoundingClientRect();
          const signature = JSON.stringify([
            child?.URL,
            child?.defaultView?.scrollX,
            child?.defaultView?.scrollY,
            rect.left,
            rect.top,
            rect.width,
            rect.height,
          ]);
          const previous = state.frameStates.get(frame);
          if (previous && (previous.child !== child || previous.signature !== signature))
            state.revision++;
          state.frameStates.set(frame, { child, signature });
        }
        const scrollHeight = Number((element as HTMLElement).scrollHeight) || 0;
        const clientHeight = Number((element as HTMLElement).clientHeight) || 0;
        const scrollWidth = Number((element as HTMLElement).scrollWidth) || 0;
        const clientWidth = Number((element as HTMLElement).clientWidth) || 0;
        const canScrollY = scrollHeight - clientHeight > 1;
        const canScrollX = scrollWidth - clientWidth > 1;
        if (!canScrollY && !canScrollX) continue;
        let style: CSSStyleDeclaration;
        try {
          style = (element.ownerDocument.defaultView ?? win).getComputedStyle(element);
        } catch {
          continue;
        }
        const scrollableY =
          canScrollY &&
          (style.overflowY === 'auto' ||
            style.overflowY === 'scroll' ||
            style.overflowY === 'overlay');
        const scrollableX =
          canScrollX &&
          (style.overflowX === 'auto' ||
            style.overflowX === 'scroll' ||
            style.overflowX === 'overlay');
        if (!scrollableY && !scrollableX) continue;

        const pathParts: string[] = [];
        let node: Element | null = element;
        while (node && node !== docEl) {
          const parent: Element | null = node.parentElement;
          if (!parent) break;
          let siblingIndex = 0;
          let sibling: Element | null = node;
          while ((sibling = sibling.previousElementSibling)) siblingIndex++;
          pathParts.push(`${node.tagName}:${siblingIndex}`);
          node = parent;
        }
        pathParts.reverse();
        const containerState: ScreenshotScrollContainerState = {
          key: (scopeIndex ? `scope:${scopeIndex}/` : '') + pathParts.join('/'),
          scrollTop: Number((element as HTMLElement).scrollTop) || 0,
          scrollLeft: Number((element as HTMLElement).scrollLeft) || 0,
        };
        try {
          const rect = element.getBoundingClientRect();
          const x = Number(rect.x);
          const y = Number(rect.y);
          const width = Number(rect.width);
          const height = Number(rect.height);
          if (
            Number.isFinite(x) &&
            Number.isFinite(y) &&
            Number.isFinite(width) &&
            Number.isFinite(height)
          ) {
            containerState.rect = { x, y, width, height };
          }
        } catch {
          // Scroll offsets alone still guard the most common stale-coordinate case.
        }
        scrollContainers.push(containerState);
      }
    }
  } catch {
    // Keep the page-level scroll guard even when container inspection fails.
  }

  return {
    documentId,
    documentURL: doc.URL || win.location?.href || '',
    width: win.innerWidth || docEl?.clientWidth || 1280,
    height: win.innerHeight || docEl?.clientHeight || 800,
    dpr: win.devicePixelRatio || 1,
    scrollX: Number(rawScrollX),
    scrollY: Number(rawScrollY),
    domRevision: state.revision,
    observerInitializedNow,
    scrollContainers,
  };
}

function pruneCaptures(): void {
  const now = Date.now();
  let removed = false;
  for (const [captureId, record] of captures) {
    if (now - record.capturedAt > CAPTURE_TTL_MS) {
      captures.delete(captureId);
      removed = true;
      if (activeCaptureByTab.get(record.tabId) === captureId) {
        activeCaptureByTab.delete(record.tabId);
      }
    }
  }
  if (removed) {
    persistValidityState();
  }
}

if (typeof chrome !== 'undefined' && chrome.tabs?.onRemoved?.addListener) {
  try {
    chrome.tabs.onRemoved.addListener((tabId: number) => clearScreenshotValidity(tabId));
  } catch {}
}

export async function readScreenshotPageState(tabId: number): Promise<ScreenshotPageStateProbe> {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: inPageReadScreenshotState,
  });
  const state = results?.[0]?.result;
  if (
    !state ||
    !state.documentId ||
    !Number.isFinite(state.width) ||
    !Number.isFinite(state.height) ||
    !Number.isFinite(state.dpr) ||
    !Number.isFinite(state.scrollX) ||
    !Number.isFinite(state.scrollY) ||
    !Number.isFinite(state.domRevision)
  ) {
    throw new Error('Failed to read current page state for screenshot validity');
  }
  return state;
}

export function assertScreenshotCaptureStable(
  before: ScreenshotPageState,
  after: ScreenshotPageState,
  options?: { allowScrollChange?: boolean; compareDpr?: boolean; allowInnerWidthChange?: boolean },
): void {
  if (before.documentId !== after.documentId) {
    throw new Error(
      `Document changed during screenshot capture: pre="${before.documentId}" post="${after.documentId}"`,
    );
  }
  if (before.documentURL && before.documentURL !== after.documentURL) {
    throw new Error('Document route changed during screenshot capture');
  }
  if (before.width !== after.width || before.height !== after.height) {
    throw new Error(
      `Viewport changed during screenshot capture: pre=${before.width}x${before.height} post=${after.width}x${after.height}`,
    );
  }
  if (options?.compareDpr !== false && before.dpr !== after.dpr) {
    throw new Error(
      `Device pixel ratio changed during screenshot capture: pre=${before.dpr} post=${after.dpr}`,
    );
  }
  if (!options?.allowScrollChange) {
    if (
      Math.abs(before.scrollX - after.scrollX) > SCROLL_COMPARISON_TOLERANCE_CSS_PX ||
      Math.abs(before.scrollY - after.scrollY) > SCROLL_COMPARISON_TOLERANCE_CSS_PX
    ) {
      throw new Error(
        `Page scrolled during screenshot capture: pre=(${before.scrollX},${before.scrollY}) post=(${after.scrollX},${after.scrollY})`,
      );
    }
  }
  const innerScrollReason = compareScrollContainers(
    before.scrollContainers,
    after.scrollContainers,
    {
      allowWidthChange: options?.allowInnerWidthChange,
    },
  );
  if (innerScrollReason) {
    throw new Error(innerScrollReason);
  }
}

export function createScreenshotCapture(input: {
  tabId: number;
  state: ScreenshotPageState;
  contextTimestamp: number;
  domRevision?: number;
  coordinateValidationSupported: boolean;
  unsupportedReason?: string;
}): Readonly<ScreenshotCaptureRecord> {
  pruneCaptures();
  const previousId = activeCaptureByTab.get(input.tabId);
  if (previousId) {
    const previous = captures.get(previousId);
    if (previous) {
      previous.invalidationReason = 'Superseded by a subsequent screenshot capture';
    }
    activeCaptureByTab.delete(input.tabId);
  }

  const captureId = `cap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const state: ScreenshotPageState = {
    documentId: input.state.documentId,
    documentURL: input.state.documentURL,
    width: input.state.width,
    height: input.state.height,
    dpr: input.state.dpr,
    scrollX: input.state.scrollX,
    scrollY: input.state.scrollY,
    scrollContainers: normalizeScrollContainers(input.state.scrollContainers),
  };
  const record: ScreenshotCaptureRecord = {
    ...state,
    captureId,
    tabId: input.tabId,
    capturedAt: Date.now(),
    contextTimestamp: input.contextTimestamp,
    domRevision: input.domRevision,
    coordinateValidationSupported: input.coordinateValidationSupported,
    unsupportedReason: input.unsupportedReason,
  };
  captures.set(captureId, record);
  activeCaptureByTab.set(input.tabId, captureId);
  locallyModifiedTabs.add(input.tabId);
  persistValidityState();
  return record;
}

export function validateScreenshotCapture(
  captureId: string,
  tabId: number,
  current: ScreenshotPageState,
  contextTimestamp?: number,
  currentDomRevision?: number,
): ScreenshotCaptureValidation {
  pruneCaptures();
  const record = captures.get(captureId);
  if (!record || record.invalidationReason) {
    return {
      valid: false,
      reason: `Screenshot capture ${captureId} not found or superseded`,
    };
  }
  if (record.tabId !== tabId) {
    return {
      valid: false,
      reason: `Screenshot capture belongs to tab ${record.tabId}, not ${tabId}`,
    };
  }
  if (activeCaptureByTab.get(tabId) !== captureId) {
    return {
      valid: false,
      reason: `Screenshot capture ${captureId} not found or superseded`,
    };
  }
  if (!record.coordinateValidationSupported) {
    return {
      valid: false,
      reason:
        record.unsupportedReason ||
        'Screenshot capture does not provide a reliable coordinate space',
    };
  }
  if (record.documentId !== current.documentId) {
    return { valid: false, reason: 'Document changed since screenshot capture' };
  }
  if (record.documentURL && record.documentURL !== current.documentURL) {
    return { valid: false, reason: 'Document route changed since screenshot capture' };
  }
  if (record.width !== current.width || record.height !== current.height) {
    return {
      valid: false,
      reason: `Viewport changed since screenshot capture: expected ${record.width}x${record.height}, got ${current.width}x${current.height}`,
    };
  }
  if (record.dpr !== current.dpr) {
    return {
      valid: false,
      reason: `Device pixel ratio changed since screenshot capture: expected ${record.dpr}, got ${current.dpr}`,
    };
  }
  if (
    Math.abs(record.scrollX - current.scrollX) > SCROLL_COMPARISON_TOLERANCE_CSS_PX ||
    Math.abs(record.scrollY - current.scrollY) > SCROLL_COMPARISON_TOLERANCE_CSS_PX
  ) {
    return {
      valid: false,
      reason: `Page scroll changed since screenshot capture: expected (${record.scrollX},${record.scrollY}), got (${current.scrollX},${current.scrollY})`,
    };
  }
  const innerScrollReason = compareScrollContainers(
    record.scrollContainers,
    normalizeScrollContainers(current.scrollContainers),
  );
  if (innerScrollReason) {
    return { valid: false, reason: innerScrollReason };
  }
  if (record.domRevision === undefined || currentDomRevision === undefined) {
    return { valid: false, reason: 'DOM revision could not be verified' };
  }
  if (record.domRevision !== currentDomRevision) {
    return {
      valid: false,
      reason: `DOM changed since screenshot capture: expected revision ${record.domRevision}, got ${currentDomRevision}`,
    };
  }
  if (contextTimestamp !== record.contextTimestamp) {
    return {
      valid: false,
      reason: 'Screenshot scaling context changed since capture',
    };
  }
  return { valid: true, record };
}

export async function validateScreenshotCoordinateBinding(
  options: ScreenshotCoordinateBindingOptions,
): Promise<ScreenshotCoordinateBindingValidation> {
  await Promise.all([
    screenshotContextManager.ensureHydrated(),
    ensureScreenshotValidityHydrated(),
  ]);
  const captureId = options.captureId?.trim() || undefined;

  if (!captureId) {
    if (options.coordinateSpace === 'screenshot') {
      return {
        error:
          'coordinateSpace "screenshot" requires an explicit captureId from a fresh screenshot; the latest screenshot context is not a valid identity. Capture a fresh screenshot and pass its captureId before dispatching coordinates.',
      };
    }
    return {};
  }

  const context = screenshotContextManager.getContext(options.tabId);
  if (!context) {
    return {
      error: `Screenshot context expired or not found for captureId ${captureId}. Capture a fresh screenshot before dispatching coordinates.`,
    };
  }

  let current: ScreenshotPageStateProbe;
  try {
    current = await readScreenshotPageState(options.tabId);
  } catch (error) {
    return {
      error: `Failed to validate screenshot captureId ${captureId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  if (current.observerInitializedNow) {
    return {
      error:
        'Invalid screenshot captureId: DOM mutation observer continuity was lost. Capture a fresh screenshot before dispatching coordinates.',
    };
  }

  const validation = validateScreenshotCapture(
    captureId,
    options.tabId,
    current,
    context.timestamp,
    current.domRevision,
  );
  if (!validation.valid) {
    return {
      error: `Invalid screenshot captureId: ${validation.reason}. Capture a fresh screenshot before dispatching coordinates.`,
    };
  }
  return { captureId, record: validation.record };
}

export function clearScreenshotValidity(tabId?: number): void {
  if (typeof tabId === 'number') {
    locallyModifiedTabs.add(tabId);
    for (const [captureId, record] of captures) {
      if (record.tabId === tabId) captures.delete(captureId);
    }
    activeCaptureByTab.delete(tabId);
    persistValidityState();
    return;
  }
  validityClearGeneration += 1;
  locallyModifiedTabs.clear();
  captures.clear();
  activeCaptureByTab.clear();
  persistValidityState();
}
