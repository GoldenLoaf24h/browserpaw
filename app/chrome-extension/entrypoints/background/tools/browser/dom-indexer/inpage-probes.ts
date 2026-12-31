import { describeAssetSource } from './asset-source';
import { getFrameViewportOffset } from './frame-offset';
import { findIndexedElement } from './index-state';
import { describeHitTarget, interceptingElementAtPoint } from './pointer-reachability';
import { isIgnoredAgentMutation } from '@/utils/document-observation-cache';

export async function inPageGetAssetImage(assetIndex: number): Promise<{
  success: boolean;
  reason?: string;
  dataUrl?: string;
  rect?: { x: number; y: number; width: number; height: number };
  frameOffsetX?: number;
  frameOffsetY?: number;
  devicePixelRatio?: number;
  kind?: string;
  src?: string;
}> {
  const MAP_KEY = Symbol.for('__browser_use_page_assets__') as any;
  const assets = (globalThis as any)[MAP_KEY];
  const entry = assets && assets[assetIndex - 1];
  if (!entry)
    return {
      success: false,
      reason: `asset ${assetIndex} not found (run browserpaw observe first)`,
    };
  const rect = entry.el.getBoundingClientRect().toJSON();
  // rect is relative to this frame's viewport; the background crops the
  // top-level capture, so also report the frame's cumulative viewport offset
  // (with border and zoom compensation) for the fallback path.
  const { x: frameOffsetX, y: frameOffsetY } = getFrameViewportOffset(window);
  const out: any = {
    success: false,
    reason: 'unsupported',
    dataUrl: undefined,
    rect: {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
    frameOffsetX: Math.round(frameOffsetX),
    frameOffsetY: Math.round(frameOffsetY),
    kind: entry.kind,
    src: entry.src ? describeAssetSource(entry.src).src : undefined,
    devicePixelRatio: (typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1,
  };
  try {
    if (entry.kind === 'canvas') {
      out.dataUrl = (entry.el as HTMLCanvasElement).toDataURL('image/png');
      out.success = true;
      return out;
    }
    const src = entry.src;
    if (!src) {
      out.reason = 'no src (video/streams must be cropped)';
      return out;
    }
    const res = await fetch(src, { credentials: 'include' });
    if (!res.ok) {
      out.reason = `fetch ${res.status}`;
      return out;
    }
    const blob = await res.blob();
    out.dataUrl = await new Promise<string>((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result));
      fr.onerror = () => reject(new Error('FileReader failed'));
      fr.readAsDataURL(blob);
    });
    out.success = true;
    return out;
  } catch (err) {
    out.success = false;
    out.reason = String(err instanceof Error ? err.message : err);
    return out;
  }
}

/**
 * Extract crawlable links (absolute URL, anchor text, internal/external,
 * nofollow). Read-only; runs in the page's isolated world.
 */
export function inPageGetLinks(options?: {
  index?: number;
  selector?: string;
  sameOriginOnly?: boolean;
}): Array<{ url: string; text: string; internal: boolean; nofollow: boolean }> | null {
  const scoped = options?.index !== undefined || options?.selector !== undefined;
  const root = scoped
    ? options?.index !== undefined
      ? findIndexedElement(options.index)
      : document.querySelector(options!.selector!)
    : document;
  if (!root) return null;
  const anchors =
    root instanceof Element && root.matches('a[href]') ? [root] : root.querySelectorAll('a[href]');
  const out: Array<{ url: string; text: string; internal: boolean; nofollow: boolean }> = [];
  const seen = new Set<string>();
  anchors.forEach((a) => {
    const href = (a as HTMLAnchorElement).href;
    if (!href || !/^https?:/i.test(href)) return;
    if (seen.has(href)) return;
    seen.add(href);
    const rel = (a.getAttribute('rel') || '').toLowerCase();
    const nofollow = rel.includes('nofollow');
    const internal = new URL(href, location.href).origin === location.origin;
    if (options?.sameOriginOnly && !internal) return;
    const text = (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    out.push({ url: href, text, internal, nofollow });
  });
  return out;
}
export function inPageCheckInterception(
  index: number,
  x: number,
  y: number,
): {
  intercepted: boolean;
  description?: string;
  canPierce?: boolean;
  pierceReason?: string;
} {
  const el = findIndexedElement(index);
  if (!el || !(el instanceof Element)) return { intercepted: false };

  const intercepting = interceptingElementAtPoint(el, x, y);
  if (
    intercepting &&
    intercepting !== el &&
    !el.contains(intercepting) &&
    !intercepting.contains(el)
  ) {
    const win = intercepting.ownerDocument?.defaultView || window;
    let isTransparentOrTransient = false;
    let pierceReason: string | undefined;

    try {
      const style = win.getComputedStyle(intercepting);
      // 1. Pointer-events: none -> passes straight through
      if (style.pointerEvents === 'none') {
        return { intercepted: false };
      }
      // 2. Hidden display / visibility -> passes straight through
      if (style.display === 'none' || style.visibility === 'hidden') {
        return { intercepted: false };
      }
      // 3. Near-zero opacity -> non-opaque overlay
      const op = parseFloat(style.opacity || '1');
      if (op <= 0.05) {
        isTransparentOrTransient = true;
        pierceReason = 'zero_opacity';
      }

      // 4. Transparent background color (e.g. rgba(0, 0, 0, 0) or transparent)
      const bg = (style.backgroundColor || '').toLowerCase().replace(/\s+/g, '');
      const isTransparentBg =
        bg === 'transparent' || bg === 'rgba(0,0,0,0)' || bg === 'hsla(0,0%,0%,0)';

      // 5. Transient backdrop masks / loading stubs / fading transitions
      const classIdStr =
        `${intercepting.className || ''} ${intercepting.id || ''} ${intercepting.getAttribute('role') || ''}`.toLowerCase();
      const isMaskOrBackdrop =
        /(backdrop|mask|overlay|loading|spinner|shim|transition|fading|fade-out|toast|stub)/i.test(
          classIdStr,
        );
      const isAriaHidden = intercepting.getAttribute('aria-hidden') === 'true';
      const isPresentation = intercepting.getAttribute('role') === 'presentation';

      // Check if intercepting element has no interactive children
      const hasInteractiveChildren = Boolean(
        intercepting.querySelector?.('button, a, input, textarea, select, [role="button"]'),
      );

      if (
        !hasInteractiveChildren &&
        (isMaskOrBackdrop || isAriaHidden || isPresentation || isTransparentBg || op <= 0.1)
      ) {
        isTransparentOrTransient = true;
        pierceReason =
          pierceReason || (isTransparentBg ? 'transparent_background' : 'transient_mask');
      }
    } catch {}

    const desc = describeHitTarget(intercepting);
    if (isTransparentOrTransient) {
      return {
        intercepted: true,
        description: desc,
        canPierce: true,
        pierceReason: pierceReason || 'transient_overlay',
      };
    }

    return { intercepted: true, description: desc };
  }
  return { intercepted: false };
}

export function inPageDispatchSyntheticClick(
  index: number | null | undefined,
  x: number,
  y: number,
  action: 'click' | 'right_click' | 'double_click' = 'click',
): boolean {
  const byRef = typeof index === 'number' && index > 0;
  let el = byRef ? findIndexedElement(index) : null;
  if (byRef && !el) return false;
  if (
    !el &&
    typeof document !== 'undefined' &&
    typeof (document as any).elementsFromPoint === 'function'
  ) {
    const elements = (document as any).elementsFromPoint(x, y) || [];
    for (const cand of elements) {
      if (!(cand instanceof Element)) continue;
      const win = cand.ownerDocument?.defaultView || window;
      let isMask = false;
      try {
        const s = win.getComputedStyle(cand);
        if (s.pointerEvents === 'none' || s.display === 'none' || s.visibility === 'hidden') {
          continue;
        }
        const op = parseFloat(s.opacity || '1');
        const bg = (s.backgroundColor || '').toLowerCase().replace(/\s+/g, '');
        const isTransparentBg = bg === 'transparent' || bg === 'rgba(0,0,0,0)';
        const classId =
          `${cand.className || ''} ${cand.id || ''} ${cand.getAttribute('role') || ''}`.toLowerCase();
        const matchesMask =
          /(backdrop|mask|overlay|loading|spinner|shim|transition|fading|fade-out|toast|stub)/i.test(
            classId,
          );
        const hasInteractive = Boolean(
          cand.querySelector?.('button, a, input, textarea, select, [role="button"]'),
        );
        if (!hasInteractive && (op <= 0.05 || (matchesMask && isTransparentBg))) {
          isMask = true;
        }
      } catch {}
      if (!isMask) {
        el = cand;
        break;
      }
    }
  }
  if (!el && typeof document !== 'undefined' && typeof document.elementFromPoint === 'function') {
    el = document.elementFromPoint(x, y);
  }
  if (!el || !(el instanceof Element)) return false;

  const isRight = action === 'right_click';
  const button = isRight ? 2 : 0;
  const buttons = isRight ? 2 : 1;

  const init: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button,
  };

  try {
    el.dispatchEvent(new PointerEvent('pointerdown', { ...init, buttons, pointerType: 'mouse' }));
  } catch {}
  el.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons }));
  try {
    el.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0, pointerType: 'mouse' }));
  } catch {}
  el.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }));

  if (isRight) {
    el.dispatchEvent(new MouseEvent('contextmenu', { ...init, buttons: 0 }));
  } else if (action === 'double_click') {
    el.dispatchEvent(new MouseEvent('click', { ...init, buttons: 0 }));
    try {
      el.dispatchEvent(new PointerEvent('pointerdown', { ...init, buttons, pointerType: 'mouse' }));
    } catch {}
    el.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons }));
    try {
      el.dispatchEvent(
        new PointerEvent('pointerup', { ...init, buttons: 0, pointerType: 'mouse' }),
      );
    } catch {}
    el.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('click', { ...init, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('dblclick', { ...init, buttons: 0 }));
  } else {
    el.dispatchEvent(new MouseEvent('click', { ...init, buttons: 0 }));
  }

  return true;
}

/**
 * Detect active confirmation trap dialogs (e.g. "Discard draft?", "放弃帖子？") on the page.
 */

export interface InPageReadinessProbe {
  readyState: string;
  url: string;
  visibilityState: string;
  hasBody: boolean;
  bodyChildCount: number;
  bodyTextLength: number;
  interactiveCount: number;
  hasMeaningfulContent: boolean;
}

/**
 * Bounded, synchronous readiness probe. Reads the current document state
 * without forcing layout; when the document is hidden it avoids `innerText`
 * (which would force a reflow) and falls back to `textContent` (O(N), no reflow).
 * MUST stay self-contained in the in-page bundle and never call rAF.
 */
export function inPageProbeReadiness(): InPageReadinessProbe {
  const doc = document;
  const body = doc.body;
  const readyState = doc.readyState;
  const url = typeof location !== 'undefined' ? location.href : '';
  const visibilityState = doc.visibilityState;
  const hasBody = Boolean(body);
  const bodyChildCount = body ? body.children.length : 0;

  let bodyTextLength = 0;
  if (body) {
    if (visibilityState === 'hidden') {
      // Avoid a forced layout: textContent is O(N) but does not trigger reflow.
      bodyTextLength = (body.textContent ?? '').trim().length;
    } else {
      bodyTextLength = (body.innerText ?? body.textContent ?? '').trim().length;
    }
  }

  let interactiveCount = 0;
  try {
    interactiveCount = doc.querySelectorAll(
      'a[href],button,input,select,textarea,[role="button"],[role="link"],[role="textbox"]',
    ).length;
  } catch {
    interactiveCount = 0;
  }

  const hasMeaningfulContent = Boolean(
    body && (bodyChildCount > 0 || bodyTextLength > 0 || interactiveCount > 0),
  );

  return {
    readyState,
    url,
    visibilityState,
    hasBody,
    bodyChildCount,
    bodyTextLength,
    interactiveCount,
    hasMeaningfulContent,
  };
}

export interface InPageMutationStabilityResult {
  settled: boolean;
  mutations: number;
  durationMs: number;
  timedOut: boolean;
}

/**
 * Wait for DOM mutations to go quiet using ONLY Date.now() + setTimeout and a
 * single MutationObserver. Zero `requestAnimationFrame` so Chrome background
 * tabs (which throttle/drop rAF) can never freeze this wait. Resolves as soon
 * as a `quietMs` window passes without mutations, or once `maxWaitMs` expires.
 * The observer and every timer are always torn down in `cleanup()`.
 */
export function inPageWaitForMutationStability(options?: {
  quietMs?: number;
  maxWaitMs?: number;
}): Promise<InPageMutationStabilityResult> {
  const start = Date.now();
  const requestedQuiet = typeof options?.quietMs === 'number' ? options.quietMs : 150;
  const requestedMax = typeof options?.maxWaitMs === 'number' ? options.maxWaitMs : 1500;
  const quietMs = Math.max(20, requestedQuiet);
  const maxWaitMs = Math.max(quietMs, requestedMax);

  let pollFn: (() => InPageMutationStabilityResult | undefined) | undefined;
  let cancelFn: (() => void) | undefined;

  const promise = new Promise<InPageMutationStabilityResult>((resolve) => {
    let mutations = 0;
    let done = false;
    let settledResult: InPageMutationStabilityResult | undefined;
    let lastMutationAt = start;
    let quietTimer: any = null;
    let maxTimer: any = null;
    let observer: MutationObserver | null = null;

    const cleanup = () => {
      if (quietTimer) {
        clearTimeout(quietTimer);
        quietTimer = null;
      }
      if (maxTimer) {
        clearTimeout(maxTimer);
        maxTimer = null;
      }
      if (observer) {
        try {
          observer.disconnect();
        } catch {}
        observer = null;
      }
    };

    const finish = (settled: boolean, timedOut: boolean): InPageMutationStabilityResult => {
      if (done && settledResult) return settledResult;
      done = true;
      cleanup();
      settledResult = { settled, mutations, durationMs: Date.now() - start, timedOut };
      resolve(settledResult);
      return settledResult;
    };

    const recordMutations = (records: MutationRecord[]): boolean => {
      let relevant = 0;
      for (let index = 0; index < records.length; index++) {
        if (!isIgnoredAgentMutation(records[index])) relevant++;
      }
      if (relevant === 0) return false;
      mutations += relevant;
      lastMutationAt = Date.now();
      return true;
    };

    const armQuiet = () => {
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => finish(true, false), quietMs);
    };

    // Exposed on the returned promise so the unthrottled service-worker poller
    // can settle background tabs on schedule even when Chrome clamps page timers to >= 1s.
    pollFn = (): InPageMutationStabilityResult | undefined => {
      if (done) return settledResult;
      if (observer) recordMutations(observer.takeRecords());
      const now = Date.now();
      if (now - lastMutationAt >= quietMs) return finish(true, false);
      if (now - start >= maxWaitMs) return finish(false, true);
      return undefined;
    };
    cancelFn = () => {
      if (!done) finish(false, true);
    };

    maxTimer = setTimeout(() => finish(false, true), maxWaitMs);

    try {
      const root = document.documentElement || document.body;
      if (!root || typeof MutationObserver === 'undefined') {
        finish(true, false);
        return;
      }
      observer = new MutationObserver((records) => {
        if (done) return;
        if (!recordMutations(records)) return;
        armQuiet();
      });
      observer.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          'class',
          'style',
          'hidden',
          'disabled',
          'aria-busy',
          'aria-expanded',
          'aria-hidden',
          'open',
        ],
      });
      armQuiet();
    } catch {
      // MutationObserver unavailable or observe() threw: fail open, still cleanup.
      finish(true, false);
    }
  });

  (promise as any)[Symbol.for('__mcp_inpage_poll__')] = pollFn;
  (promise as any)[Symbol.for('__mcp_inpage_cancel__')] = cancelFn;
  return promise;
}
