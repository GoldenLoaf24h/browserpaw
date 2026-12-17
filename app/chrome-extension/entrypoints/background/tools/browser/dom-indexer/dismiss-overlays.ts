import { getDeepActiveElement } from './composed-focus';
import { deepElementFromPoint, describeHitTarget } from './pointer-reachability';
import { composedClosest, composedContains, composedParent, getShadowRoot } from './composed-dom';
import { querySelectorDeep } from './deep-query';

export interface DismissedOverlayInfo {
  id?: string;
  className?: string;
  role?: string;
  title?: string;
  buttonText?: string;
  buttonSelector?: string;
  action:
    | 'clicked_close_button'
    | 'dispatched_escape'
    | 'synthetic_attempted_still_present'
    | 'physical_attempted_still_present'
    | 'close_control_ready'
    | 'close_control_not_actionable'
    | 'escape_ready';
  x?: number;
  y?: number;
  dismissed?: boolean;
  needsPhysicalFallback?: boolean;
  isTrusted?: boolean;
  topLayer?: boolean;
  targetId?: number;
}

export interface DismissOverlaysResult {
  dismissedCount: number;
  overlays: DismissedOverlayInfo[];
}

type DismissScanOptions = { maxDismissals?: number; collectClickTargets?: boolean };
type DismissTargetOptions = { targetId: number; dispatch?: boolean };
type Point = { x: number; y: number };

export interface DismissOverlayTargetState {
  dismissed?: boolean;
  point?: Point;
}

const clickTargets = new Map<
  number,
  {
    container: WeakRef<HTMLElement>;
    topLayer?: boolean;
    button?: { ref: WeakRef<Element>; evidence: string };
  }
>();
let nextTargetId = 0;
const closeClassRegex =
  /(?:^|[\s_-])(?:close|dismiss|headerbtn|shut)(?:$|[\s_-]|btn|button|icon)|(?:modal|dialog|popup|drawer|banner|toast|btn|icon)close/i;
const dismissTextRegex =
  /^(关闭(?:广告|弹窗|窗口|对话框)?|跳过(?:广告)?|我知道了|知道啦|我已知晓|放弃优惠|残忍拒绝|稍后再说|暂不参与|暂不登录|先逛逛|以后再说|收下留情|got it|got it,? thanks|i understand|close|dismiss|skip(?: ad)?|not now|later|no,? thanks|×|✕|✖|✗|x)$/i;
const dismissAttributeRegex =
  /^(?:(?:close|dismiss)(?:[\s_-]+(?:this|the|ad|ads|advertisement|dialog|panel|banner|popup|pop-up|modal|overlay|window|notification|button|menu|search|message|image|icon|btn))*|skip[\s_-]+ad|关闭(?:广告|弹窗|弹框|窗口|对话框|按钮)?|跳过广告)$/i;
const unsafeAction =
  /\b(?:accept|agree|allow|consent|confirm|discard|delete|remove|submit|purchase|pay|save|unsubscribe|account|order|permanently|sign in|log in)\b|同意|接受|授权|确认|删除|提交|购买|付款|保存|注销|账户|账号|订单|放弃(?:修改|草稿)/i;
const ACTION_SELECTOR = 'button, a[href], input, [role="button"], [role="link"]';
const destructiveConfirmationRegex =
  /(discard|abandon|delete|remove|confirm|overwrite|reset|unsaved|放弃|删除|确认|清空|覆盖|未保存)/i;

function isTopLayerOverlay(element: HTMLElement): boolean {
  try {
    if (element.matches(':popover-open')) return true;
  } catch {}
  const tag = element.tagName.toLowerCase();
  if (tag !== 'dialog' || !(element as HTMLDialogElement).open) return false;
  try {
    return element.matches(':modal');
  } catch {
    return element.getAttribute('aria-modal') === 'true';
  }
}

function hasModalSemantics(element: HTMLElement): boolean {
  const tag = element.tagName.toLowerCase();
  const role = (element.getAttribute('role') || '').toLowerCase();
  return (
    isTopLayerOverlay(element) ||
    (tag === 'dialog' && (element as HTMLDialogElement).open) ||
    role === 'dialog' ||
    role === 'alertdialog' ||
    element.getAttribute('aria-modal') === 'true'
  );
}

function isOpenDialog(element: HTMLElement): boolean {
  return element.tagName.toLowerCase() === 'dialog' && (element as HTMLDialogElement).open;
}

function isOutOfFlow(style: CSSStyleDeclaration): boolean {
  return style.position === 'fixed' || style.position === 'sticky' || style.position === 'absolute';
}

function overlayBox(element: HTMLElement): { rect: DOMRect; width: number; height: number } | null {
  const rect = element.getBoundingClientRect();
  const width = rect.width || element.offsetWidth;
  const height = rect.height || element.offsetHeight;
  if (width <= 0 || height <= 0) return null;
  const right = rect.right || rect.left + width;
  const bottom = rect.bottom || rect.top + height;
  if (right <= 0 || bottom <= 0) return null;
  return { rect, width, height };
}

/**
 * Confirm that the candidate is painted above page content at one of its own points.
 * A missing or empty hit test is inconclusive and cannot authorize a click.
 */
function hitTestBelongsToOverlay(
  element: HTMLElement,
  rect: DOMRect,
): 'inside' | 'outside' | 'unknown' {
  const points: Point[] = [
    { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
    { x: rect.left + Math.min(4, rect.width / 4), y: rect.top + Math.min(4, rect.height / 4) },
    { x: rect.right - Math.min(4, rect.width / 4), y: rect.top + Math.min(4, rect.height / 4) },
    { x: rect.left + Math.min(4, rect.width / 4), y: rect.bottom - Math.min(4, rect.height / 4) },
    { x: rect.right - Math.min(4, rect.width / 4), y: rect.bottom - Math.min(4, rect.height / 4) },
  ];
  let sampled = 0;
  for (const point of points) {
    let hit: Element | null = null;
    try {
      hit = deepElementFromPoint(Math.round(point.x), Math.round(point.y));
    } catch {}
    if (!hit) continue;
    sampled++;
    if (hit === element || composedContains(element, hit)) return 'inside';
  }
  return sampled === 0 ? 'unknown' : 'outside';
}

/**
 * A dismissible root must be a top-layer surface, an open dialog, or a positioned
 * floating layer with real hit-test evidence that it paints above page content.
 */
function hasProvenOverlayStatus(element: HTMLElement, win: Window): boolean {
  if (!overlayIsPresent(element)) return false;
  if (isTopLayerOverlay(element)) return true;
  const box = overlayBox(element);
  if (!box) return false;
  const style = win.getComputedStyle(element);
  if (!isOpenDialog(element) && !isOutOfFlow(style)) return false;
  const hit = hitTestBelongsToOverlay(element, box.rect);
  return hit === 'inside';
}

function controlText(control: Element): string {
  const text = (control.textContent || (control as HTMLInputElement).value || '').trim();
  if (text || control.childElementCount || !/^(button|i|span|div)$/i.test(control.tagName))
    return text;
  const view = control.ownerDocument.defaultView;
  if (view && !/jsdom/i.test(view.navigator.userAgent)) {
    for (const pseudo of ['::before', '::after']) {
      const content = view.getComputedStyle(control, pseudo).content?.replace(/^["']|["']$/g, '');
      if (/^[×✕✖✗]$/.test(content)) return content;
    }
  }
  return '';
}

function imageCloseIcon(control: Element): boolean {
  if (control.localName !== 'img') return false;
  return (
    dismissAttributeRegex.test(control.getAttribute('alt') || '') ||
    /(?:^|[/_-])(?:close|dismiss|close[-_]?icon)\.(?:png|svg|gif|webp)(?:[?#]|$)/i.test(
      control.getAttribute('src') || '',
    )
  );
}

function unsafeDismissControl(control: Element, text: string): boolean {
  const action = composedClosest(control, ACTION_SELECTOR) ?? control;
  if (action.matches('a[href]:not([href="#"]):not([href=""]), :disabled, [aria-disabled="true"]'))
    return true;
  if (action.localName === 'button' || action.localName === 'input') {
    const button = action as HTMLButtonElement | HTMLInputElement;
    const method = button.getAttribute('formmethod') ?? button.form?.method;
    if (
      button.type === 'submit' &&
      (button.form || button.hasAttribute('type')) &&
      method !== 'dialog'
    )
      return true;
  }
  return unsafeAction.test(
    `${action === control ? text : action.textContent} ${action.getAttribute('aria-label') || ''} ${action.getAttribute('title') || ''} ${control.getAttribute('alt') || ''}`,
  );
}

export function hasExplicitDismissSemantics(
  control: Element,
  rawText = controlText(control),
): boolean {
  if (unsafeDismissControl(control, rawText)) return false;
  const ariaLabel = control.getAttribute('aria-label') || '';
  const title = control.getAttribute('title') || '';
  const className = control.getAttribute('class') || '';
  if (
    control.hasAttribute('data-dismiss') ||
    control.hasAttribute('data-bs-dismiss') ||
    control.hasAttribute('data-modal-hide') ||
    control.hasAttribute('data-dismiss-target') ||
    control.hasAttribute('data-radix-dialog-close') ||
    control.getAttribute('popovertargetaction') === 'hide'
  ) {
    return true;
  }
  if (
    dismissAttributeRegex.test(ariaLabel) ||
    dismissAttributeRegex.test(title) ||
    imageCloseIcon(control)
  )
    return true;
  if (dismissTextRegex.test(rawText)) return true;
  if (closeClassRegex.test(className)) return true;
  const svg = control.querySelector('svg');
  return Boolean(
    svg &&
    (closeClassRegex.test(svg.getAttribute('class') || '') ||
      dismissAttributeRegex.test(svg.getAttribute('aria-label') || '')),
  );
}

function isDestructiveConfirmation(element: HTMLElement): boolean {
  const role = (element.getAttribute('role') || '').toLowerCase();
  if (role === 'alertdialog') return true;
  const text = `${element.getAttribute('aria-label') || ''} ${element.textContent || ''}`;
  return destructiveConfirmationRegex.test(text);
}

function closeControlEvidence(button: Element): string {
  const icon = button.querySelector('svg');
  return JSON.stringify([
    controlText(button),
    ...[
      'alt',
      'src',
      'formmethod',
      'popovertargetaction',
      'aria-label',
      'title',
      'role',
      'type',
      'href',
      'data-testid',
      'data-dismiss',
      'data-bs-dismiss',
      'data-modal-hide',
      'data-dismiss-target',
      'data-radix-dialog-close',
    ].map((name) => button.getAttribute(name)),
    button.getAttribute('class'),
    icon?.getAttribute('aria-label'),
    closeClassRegex.test(icon?.getAttribute('class') || ''),
  ]);
}

function overlayIsPresent(container: HTMLElement): boolean {
  if (!container.isConnected) return false;
  const style = container.ownerDocument.defaultView!.getComputedStyle(container);
  if (
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    style.visibility === 'collapse'
  ) {
    return false;
  }
  const rect = container.getBoundingClientRect();
  return (rect.width || container.offsetWidth) > 0 && (rect.height || container.offsetHeight) > 0;
}

function getClickPoint(element: Element, forEscape = false): Point | undefined {
  if (!element.isConnected || element.matches(':disabled, [aria-disabled="true"]')) return;
  const rect = element.getBoundingClientRect();
  const width = rect.width || (element as HTMLElement).offsetWidth || 0;
  const height = rect.height || (element as HTMLElement).offsetHeight || 0;
  if (width <= 0 || height <= 0) return;
  const x = Math.round(rect.left + width / 2);
  const y = Math.round(rect.top + height / 2);
  let hit: Element | null = null;
  try {
    hit = deepElementFromPoint(x, y);
  } catch {
    return;
  }
  if (!hit || !composedContains(element, hit)) return;
  if (!forEscape && hit !== element) {
    const action = composedClosest(hit, ACTION_SELECTOR);
    if (action && action !== element && composedContains(element, action)) return;
  }
  return { x, y };
}

function dispatchCloseClick(button: Element, { x, y }: Point): void {
  const eventInit = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y };
  const win = button.ownerDocument.defaultView;
  if (win?.PointerEvent) {
    button.dispatchEvent(
      new win.PointerEvent('pointerdown', { ...eventInit, pointerType: 'mouse', buttons: 1 }),
    );
  }
  button.dispatchEvent(new MouseEvent('mousedown', { ...eventInit, buttons: 1 }));
  if (win?.PointerEvent) {
    button.dispatchEvent(new win.PointerEvent('pointerup', { ...eventInit, pointerType: 'mouse' }));
  }
  button.dispatchEvent(new MouseEvent('mouseup', eventInit));
  button.dispatchEvent(new MouseEvent('click', eventInit));
}

function dispatchEscape(container: HTMLElement): void {
  const keyboardInit: KeyboardEventInit = {
    key: 'Escape',
    code: 'Escape',
    keyCode: 27,
    which: 27,
    bubbles: true,
    cancelable: true,
    composed: true,
  };
  const focused = getDeepActiveElement();
  const target = focused && composedContains(container, focused) ? focused : container;
  target.dispatchEvent(new KeyboardEvent('keydown', keyboardInit));
  target.dispatchEvent(new KeyboardEvent('keyup', keyboardInit));
}

function probeClickTarget({ targetId, dispatch }: DismissTargetOptions): DismissOverlayTargetState {
  const target = clickTargets.get(targetId);
  if (!target) return {};
  const container = target.container.deref();
  if (!container || !overlayIsPresent(container)) return { dismissed: true };
  if (target.topLayer && !isTopLayerOverlay(container)) return { dismissed: false };
  if (!target.button && (isDestructiveConfirmation(container) || !hasModalSemantics(container)))
    return { dismissed: false };
  if (querySelectorDeep('input[type="password"]', container)) return { dismissed: false };
  const control = target.button ? target.button.ref.deref() : container;
  if (
    target.button &&
    control &&
    (unsafeDismissControl(control, controlText(control)) ||
      closeControlEvidence(control) !== target.button.evidence)
  ) {
    return { dismissed: false };
  }
  const point =
    control && composedContains(container, control)
      ? getClickPoint(control, !target.button)
      : undefined;
  if (!dispatch || !point || !control) return { dismissed: false, point };
  if (target.button) dispatchCloseClick(control, point);
  else dispatchEscape(container);
  return { dismissed: !overlayIsPresent(container), point };
}

/**
 * Fast in-page dismiss detector for visible top-level dialogs, marketing popups,
 * promotional modals, and cookie banners.
 */
export function inPageDismissOverlays(options: DismissTargetOptions): DismissOverlayTargetState;
export function inPageDismissOverlays(options?: DismissScanOptions): DismissOverlaysResult;
export function inPageDismissOverlays(
  options?: DismissScanOptions | DismissTargetOptions,
): DismissOverlaysResult | DismissOverlayTargetState {
  if (options && 'targetId' in options) return probeClickTarget(options);
  const collectClickTargets = options?.collectClickTargets === true;
  if (collectClickTargets) clickTargets.clear();
  const requestedLimit = options?.maxDismissals ?? 5;
  const maxCount = Number.isFinite(requestedLimit) ? Math.min(50, Math.ceil(requestedLimit)) : 5;
  const result: DismissOverlaysResult = {
    dismissedCount: 0,
    overlays: [],
  };

  const doc = typeof document !== 'undefined' ? document : null;
  if (!doc) return result;
  const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  if (!win) return result;

  const candidateSelectors = [
    'dialog[open]',
    '[role="dialog"]',
    '[role="alertdialog"]',
    '[aria-modal="true"]',
    '[popover]',
    '[class*="modal"]',
    '[class*="popup"]',
    '[class*="dialog"]',
    '[class*="mask"]',
    '[class*="overlay"]',
    '[class*="coupon"]',
    '[class*="marketing"]',
    '[class*="banner"]',
    '[id*="modal"]',
    '[id*="popup"]',
    '[id*="dialog"]',
    '[id*="overlay"]',
  ];

  const foundElements = new Set<Element>();
  function queryDeep(root: ParentNode, depth = 0): void {
    if (depth > 5) return;
    const view = win;
    if (!view) return;
    try {
      const matched = root.querySelectorAll(candidateSelectors.join(', '));
      for (const el of Array.from(matched)) {
        foundElements.add(el);
      }
    } catch {}
    try {
      const hosts = root.querySelectorAll('*');
      for (const h of Array.from(hosts)) {
        try {
          const position = view.getComputedStyle(h).position;
          if (position === 'fixed' || position === 'sticky') foundElements.add(h);
        } catch {}
        const sr = getShadowRoot(h);
        if (sr) queryDeep(sr, depth + 1);
      }
    } catch {}
  }
  queryDeep(doc);

  // Floating layers can be portalled without taking a semantic class name.
  try {
    const topLevelElements = doc.querySelectorAll(
      'body > div, body > section, body > aside, body > [role], [style*="position: fixed"], [style*="position:fixed"], [style*="position: absolute"], [style*="position:absolute"]',
    );
    for (const el of Array.from(topLevelElements)) {
      foundElements.add(el);
    }
  } catch {}

  try {
    const samplePoints: Point[] = [];
    for (let row = 0; row < 3; row++) {
      for (let column = 0; column < 3; column++) {
        samplePoints.push({
          x: Math.round((win.innerWidth * (column + 1)) / 4),
          y: Math.round((win.innerHeight * (row + 1)) / 4),
        });
      }
    }
    for (const point of samplePoints) {
      let hit: Element | null = null;
      try {
        hit = deepElementFromPoint(point.x, point.y);
      } catch {}
      for (let current = hit; current; current = composedParent(current)) {
        if (current === doc.body || current === doc.documentElement) break;
        let style: CSSStyleDeclaration;
        try {
          style = win.getComputedStyle(current);
        } catch {
          continue;
        }
        if (style.position === 'absolute') foundElements.add(current);
      }
    }
  } catch {}

  interface QualifiedOverlay {
    element: HTMLElement;
    topLayer: boolean;
    title?: string;
  }

  const qualified: QualifiedOverlay[] = [];

  for (const el of foundElements) {
    if (!(el instanceof (win as any).HTMLElement)) continue;
    const tag = el.tagName.toLowerCase();
    if (tag === 'body' || tag === 'html') continue;
    if (el.getAttribute('aria-hidden') === 'true') continue;

    let style: CSSStyleDeclaration;
    try {
      style = win.getComputedStyle(el);
    } catch {
      continue;
    }

    if (style.pointerEvents === 'none' || parseFloat(style.opacity || '1') <= 0.05) {
      continue;
    }

    const htmlEl = el as HTMLElement;
    if (!hasProvenOverlayStatus(htmlEl, win)) continue;
    if (querySelectorDeep('input[type="password"]', el)) continue;

    const title =
      el.getAttribute('aria-label') ||
      el
        .querySelector('h1, h2, h3, [role="heading"], [class*="title"]')
        ?.textContent?.trim()
        ?.slice(0, 50);

    qualified.push({
      element: htmlEl,
      topLayer: isTopLayerOverlay(htmlEl),
      title: title || undefined,
    });
  }

  // Top-layer surfaces paint above everything else. Within one layer, later DOM
  // order is the reliable tie-breaker because separate stacking contexts cannot
  // be compared through their local z-index values.
  qualified.sort((a, b) => {
    if (a.topLayer !== b.topLayer) return a.topLayer ? -1 : 1;
    const order = a.element.compareDocumentPosition(b.element);
    if (order & Node.DOCUMENT_POSITION_DISCONNECTED) return 0;
    return order & Node.DOCUMENT_POSITION_FOLLOWING ? 1 : -1;
  });

  const clickedCloseButtons = new Set<Element>();
  const handledContainers = new Set<Element>();
  let escapeDispatched = false;

  for (const q of qualified) {
    if (result.overlays.length >= maxCount) break;
    const container = q.element;

    if (
      Array.from(handledContainers).some(
        (d) => composedContains(d, container) || composedContains(container, d),
      )
    ) {
      continue;
    }

    try {
      if (!overlayIsPresent(container)) continue;
    } catch {
      continue;
    }

    const candidates: Element[] = [];
    function findCandidatesDeep(root: ParentNode, depth = 0): void {
      if (depth > 4) return;
      try {
        const found = Array.from(
          root.querySelectorAll(
            'button, [role="button"], a, input[type="button"], input[type="submit"], i, span, svg, img, div[class*="close" i], div[class*="btn" i], div[class*="shut" i], [class*="headerbtn" i], [aria-label], [title], [data-testid], [data-dismiss], [data-bs-dismiss], [data-modal-hide], [data-dismiss-target], [data-radix-dialog-close], [popovertargetaction="hide"], [formmethod="dialog"]',
          ),
        );
        candidates.push(...found);
      } catch {}
      try {
        const hosts = root.querySelectorAll('*');
        for (const h of Array.from(hosts)) {
          const sr = getShadowRoot(h);
          if (sr) findCandidatesDeep(sr, depth + 1);
        }
      } catch {}
    }
    findCandidatesDeep(container);

    interface ScoredCandidate {
      element: Element;
      score: number;
      buttonText: string;
    }
    const scoredCandidates: ScoredCandidate[] = [];

    const containerIsDestructive = isDestructiveConfirmation(container);

    for (const c of candidates) {
      if (clickedCloseButtons.has(c)) continue;

      let cStyle: CSSStyleDeclaration;
      try {
        cStyle = win.getComputedStyle(c);
      } catch {
        continue;
      }
      if (
        cStyle.display === 'none' ||
        cStyle.visibility === 'hidden' ||
        cStyle.pointerEvents === 'none' ||
        Number.parseFloat(cStyle.opacity) === 0
      ) {
        continue;
      }

      const cRect = c.getBoundingClientRect();
      const w = cRect.width || (c as HTMLElement).offsetWidth || 0;
      const h = cRect.height || (c as HTMLElement).offsetHeight || 0;
      if (w === 0 && h === 0) continue;

      const rawText = controlText(c);
      if (unsafeDismissControl(c, rawText)) continue;
      const ariaLabel = c.getAttribute('aria-label') || '';
      const title = c.getAttribute('title') || '';
      const className = c.getAttribute('class') || '';
      const dataDismiss = c.getAttribute('data-dismiss') || '';
      const dataBsDismiss = c.getAttribute('data-bs-dismiss') || '';
      const dataModalHide = c.getAttribute('data-modal-hide') || '';
      const dataDismissTarget = c.getAttribute('data-dismiss-target') || '';
      const hasRadixClose = c.hasAttribute('data-radix-dialog-close');
      const dataTestId = c.getAttribute('data-testid') || '';

      const tag = c.tagName.toLowerCase();
      const role = (c.getAttribute('role') || '').toLowerCase();
      const isInteractiveTag =
        tag === 'button' ||
        role === 'button' ||
        tag === 'a' ||
        (tag === 'input' &&
          (c.getAttribute('type') === 'button' || c.getAttribute('type') === 'submit'));
      const isClickable =
        isInteractiveTag ||
        c.hasAttribute('onclick') ||
        cStyle.cursor === 'pointer' ||
        (typeof (c as any).tabIndex === 'number' && (c as any).tabIndex >= 0);

      let score = 0;
      let detectedText = '';

      // 1. Explicit data-dismiss attribute
      if (
        Boolean(dataDismiss) ||
        dataBsDismiss === 'modal' ||
        Boolean(dataModalHide) ||
        Boolean(dataDismissTarget) ||
        hasRadixClose ||
        c.getAttribute('popovertargetaction') === 'hide'
      ) {
        score += 100;
        detectedText = ariaLabel || title || rawText || 'dismiss';
      }

      // 2. Exact text match
      const isExactText = dismissTextRegex.test(rawText);
      const isSymbol = /^[x×✕✖✗]$/i.test(rawText);
      if (isExactText) {
        if (isInteractiveTag) {
          score += 95;
        } else if (isClickable || isSymbol) {
          score += 85;
        } else {
          score += 60;
        }
        detectedText = (!isSymbol && rawText) || ariaLabel || title || rawText || 'close';
      } else if (imageCloseIcon(c)) {
        score += 80;
        detectedText = c.getAttribute('alt') || 'close';
      }

      // 3. ARIA / Title / TestID match
      if (
        dismissAttributeRegex.test(ariaLabel) ||
        dismissAttributeRegex.test(title) ||
        dismissAttributeRegex.test(dataTestId)
      ) {
        if (isInteractiveTag) {
          score += 90;
        } else if (isClickable) {
          score += 80;
        } else {
          score += 55;
        }
        detectedText = detectedText || ariaLabel || title || 'close';
      }

      // 4. Class name match
      if (closeClassRegex.test(className)) {
        if (isInteractiveTag) {
          score += 85;
        } else if (isClickable) {
          score += 75;
        } else {
          score += 50;
        }
        detectedText = detectedText || ariaLabel || title || className || 'close';
      }

      // 5. SVG child match
      const svgChild = c.querySelector('svg');
      if (svgChild) {
        const svgClass = svgChild.getAttribute('class') || '';
        const svgAria = svgChild.getAttribute('aria-label') || '';
        if (closeClassRegex.test(svgClass) || dismissAttributeRegex.test(svgAria)) {
          score += isInteractiveTag ? 80 : isClickable ? 70 : 50;
          detectedText = detectedText || svgAria || 'svg_close';
        }
      }

      if (!isExactText && isClickable && dismissAttributeRegex.test(rawText)) {
        score += isInteractiveTag ? 50 : 35;
        detectedText = detectedText || rawText;
      }

      if (score < 40) continue;
      if (containerIsDestructive && !hasExplicitDismissSemantics(c, rawText)) continue;
      if (isInteractiveTag) score += 10;
      scoredCandidates.push({
        element: c,
        score,
        buttonText: detectedText || rawText || className || 'close',
      });
    }

    scoredCandidates.sort((a, b) => b.score - a.score);
    const bestCandidate =
      scoredCandidates.find((candidate) => getClickPoint(candidate.element)) ?? scoredCandidates[0];
    const overlay = {
      id: container.id || undefined,
      className: container.className.slice(0, 100),
      role: container.getAttribute('role') || container.tagName.toLowerCase(),
      title: q.title,
    };

    if (bestCandidate) {
      const { element: closeButton, buttonText } = bestCandidate;
      const point = getClickPoint(closeButton);
      const entry: DismissedOverlayInfo = {
        ...overlay,
        buttonText,
        buttonSelector: describeHitTarget(closeButton),
        action: 'close_control_not_actionable',
        dismissed: false,
      };
      handledContainers.add(container);
      clickedCloseButtons.add(closeButton);

      if (point && collectClickTargets) {
        entry.action = 'close_control_ready';
        entry.targetId = ++nextTargetId;
        clickTargets.set(entry.targetId, {
          container: new WeakRef(container),
          button: { ref: new WeakRef(closeButton), evidence: closeControlEvidence(closeButton) },
        });
      } else if (point) {
        dispatchCloseClick(closeButton, point);
        entry.x = point.x;
        entry.y = point.y;
        entry.dismissed = !overlayIsPresent(container);
        entry.needsPhysicalFallback = !entry.dismissed;
        entry.action = entry.dismissed
          ? 'clicked_close_button'
          : 'synthetic_attempted_still_present';
        if (entry.dismissed) result.dismissedCount++;
      }
      result.overlays.push(entry);
    } else if (!escapeDispatched && hasModalSemantics(container) && !containerIsDestructive) {
      if (!getClickPoint(container, true)) continue;
      escapeDispatched = true;
      handledContainers.add(container);
      if (collectClickTargets) {
        const targetId = ++nextTargetId;
        clickTargets.set(targetId, { container: new WeakRef(container), topLayer: q.topLayer });
        result.overlays.push({
          ...overlay,
          action: 'escape_ready',
          targetId,
          dismissed: false,
          topLayer: q.topLayer,
        });
      } else {
        dispatchEscape(container);
        const dismissed = !overlayIsPresent(container);
        if (dismissed) result.dismissedCount++;
        result.overlays.push({ ...overlay, action: 'dispatched_escape', dismissed });
      }
    }
  }

  return result;
}
