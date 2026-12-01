import type { ScrollUntilFoundOptions, ScrollUntilFoundResult } from 'chrome-mcp-shared';
import { resolveAriaRole } from './aria-roles';
import { composedParent, extractComposedVisibleText } from './composed-dom';
import { querySelectorAllDeep, querySelectorDeep } from './deep-query';
import { createDomQueryCache } from './dom-cache';
import {
  derefElement,
  findExistingElementIndex,
  getIsolatedIndexMap,
  indexElement,
} from './index-state';
import { collapseNestedLocatorMatches, isLocatorCandidateVisible } from './locators';
import { inPageFindSmartScrollTarget } from './smart-scroll';
import {
  computeOverlapSafeScrollStep,
  isVirtualizedScrollContainer,
  measureUnoccludedScrollSpan,
} from './virtualized-scroll';

const MAX_STEPS = 1000;
const MAX_STEP_PX = 100_000;

function panicMessage(message: string): ScrollUntilFoundResult {
  return {
    found: false,
    stepsTaken: 0,
    scrolledPx: 0,
    message,
    reason: 'not_found',
  };
}

/**
 * In-page atomic scroll-until-found loop for virtualized infinite-scroll lists (X/Twitter, Reddit, Notion, Slack).
 * Scrolls incrementally inside the page context at zero IPC overhead until the target text or CSS selector
 * appears in the DOM (penetrating Shadow DOM), stops immediately, scrolls target into center view,
 * and returns its live 1-based interactive index and coordinates.
 */
export async function inPageScrollUntilFound(
  options: ScrollUntilFoundOptions,
): Promise<ScrollUntilFoundResult> {
  const query = options?.query?.trim();
  const selector = options?.selector?.trim();
  if (!query && !selector) {
    return panicMessage('Either query or selector must be provided for scroll_until_found');
  }

  const maxSteps = Math.min(Math.max(1, options?.maxSteps ?? 10), MAX_STEPS);
  const edge = options?.edge;
  const direction = edge ? (edge === 'top' ? 'up' : 'down') : (options?.direction ?? 'down');
  const settleMs = Math.min(Math.max(50, options?.settleMs ?? 150), 1000);
  const timeoutMs = Math.min(Math.max(1000, options?.timeoutMs ?? 15000), 60000);
  const startTime = Date.now();

  let targetRegex: RegExp | null = null;
  if (query) {
    try {
      targetRegex = options.isRegex
        ? new RegExp(query, 'i')
        : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    } catch {
      targetRegex = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    }
  }

  let container: HTMLElement | undefined;
  if (options?.containerRef !== undefined) {
    const match = derefElement(getIsolatedIndexMap().get(options.containerRef));
    if (!(match instanceof HTMLElement) || !match.isConnected || match.ownerDocument !== document) {
      return {
        ...panicMessage(
          `Container ref [${options.containerRef}] is no longer in this document; observe again before scrolling`,
        ),
        reason: 'container_not_found',
      };
    }
    container = match;
  } else if (options?.containerSelector) {
    let matches: Element[] = [];
    try {
      matches = querySelectorAllDeep(options.containerSelector, document);
    } catch {
      return {
        ...panicMessage(`Invalid container selector "${options.containerSelector}"`),
        reason: 'container_not_found',
      };
    }
    if (matches.length === 0) {
      return {
        ...panicMessage(
          `Container selector "${options.containerSelector}" matched no element; refusing to scroll the window`,
        ),
        reason: 'container_not_found',
      };
    }
    if (matches.length > 1) {
      return {
        ...panicMessage(
          `Container selector "${options.containerSelector}" matched ${matches.length} elements; an unambiguous container is required`,
        ),
        reason: 'ambiguous',
        ambiguous: true,
      };
    }
    if (!(matches[0] instanceof HTMLElement)) {
      return {
        ...panicMessage(
          `Container selector "${options.containerSelector}" did not resolve to an HTMLElement`,
        ),
        reason: 'container_not_found',
      };
    }
    container = matches[0];
  }

  const measureEffectiveSpan = () => {
    const win =
      container?.ownerDocument?.defaultView ??
      (typeof window !== 'undefined' ? window : (globalThis as any).window);
    const viewportWidth = win?.innerWidth || 800;
    const viewportHeight = win?.innerHeight || 600;

    if (!container) {
      const span = win
        ? measureUnoccludedScrollSpan(
            null,
            { left: 0, top: 0, width: viewportWidth, height: viewportHeight },
            win,
          )
        : { height: viewportHeight };
      return span.height || viewportHeight;
    }

    const rect =
      typeof container.getBoundingClientRect === 'function'
        ? container.getBoundingClientRect()
        : null;
    const clippedTop = rect ? Math.max(0, rect.top) : 0;
    const clippedBottom = rect ? Math.min(rect.bottom, viewportHeight) : 0;
    const clippedHeight = Math.max(0, clippedBottom - clippedTop);
    const rawHeight = Math.max(
      1,
      Math.min(container.clientHeight || 0, clippedHeight || container.clientHeight || 0),
    );
    if (!win) return rawHeight;

    const spanBox =
      rect && clippedHeight > 0
        ? {
            left: Math.max(0, rect.left),
            top: clippedTop,
            width: Math.max(1, Math.min(rect.right, viewportWidth) - Math.max(0, rect.left)),
            height: rawHeight,
          }
        : {
            left: 0,
            top: 0,
            width: Math.max(1, container.clientWidth || viewportWidth),
            height: rawHeight,
          };
    const span = measureUnoccludedScrollSpan(container, spanBox, win);
    return Math.max(1, Math.min(rawHeight, span.height || rawHeight));
  };

  const computeDefaultStepPx = () => {
    const doc = container?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    const isVirtualized = doc ? isVirtualizedScrollContainer(container ?? null, doc) : false;
    return Math.max(
      40,
      computeOverlapSafeScrollStep(measureEffectiveSpan(), isVirtualized, 'default'),
    );
  };

  let stepPx =
    options?.stepPx === undefined
      ? computeDefaultStepPx()
      : Math.min(Math.max(1, options.stepPx), MAX_STEP_PX);

  const expectedRole = options?.role?.trim().toLowerCase();

  function probeTarget(): { element: Element; text: string; ambiguous: boolean } | null {
    if (typeof document === 'undefined') return null;

    const stepCache = createDomQueryCache();
    const scope: ParentNode = container ?? document;
    let candidates = querySelectorAllDeep(
      selector ||
        'button, a, input, textarea, select, h1, h2, h3, h4, h5, h6, [role], [data-testid], article, p, span, li, div, section, blockquote, label, td, th, dt, dd, strong, b, i, em, code, pre, figcaption',
      scope,
    );
    if (container && selector) {
      try {
        if (container.matches(selector) && !candidates.includes(container)) {
          candidates = [container, ...candidates];
        }
      } catch {}
    }

    const matches = new Map<Element, string>();
    for (const element of candidates) {
      if (expectedRole && resolveAriaRole(element) !== expectedRole) continue;
      if (!isLocatorCandidateVisible(element, stepCache)) continue;
      const label = element.getAttribute('aria-label')?.trim() ?? '';
      const visibleText = extractComposedVisibleText(
        element,
        targetRegex ? { cache: stepCache } : { maxLen: 100, cache: stepCache },
      );
      const control = element as HTMLInputElement;
      const value =
        control.type !== 'password' && typeof control.value === 'string' ? control.value : '';
      const text = targetRegex
        ? [visibleText, label, control.placeholder, value].find(
            (part) => typeof part === 'string' && Boolean(part) && targetRegex.test(part),
          )
        : visibleText || label;
      if (text === undefined) continue;
      matches.set(element, text);
    }

    if (matches.size === 0) return null;
    const collapsed = collapseNestedLocatorMatches([...matches.keys()]);
    const element = collapsed[0];
    if (!element) return null;
    return {
      element,
      text: matches.get(element) ?? '',
      ambiguous: collapsed.length > 1,
    };
  }

  function getScrollPos(): number {
    if (!container) {
      return window.scrollY || document.documentElement?.scrollTop || document.body?.scrollTop || 0;
    }
    return container.scrollTop;
  }

  function getScrollHeight(): number {
    return container
      ? container.scrollHeight
      : Math.max(document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0);
  }

  function doScroll(delta: number): void {
    if (!container) {
      window.scrollBy({ top: delta, left: 0, behavior: 'instant' as any });
    } else {
      container.scrollBy({ top: delta, left: 0, behavior: 'instant' as any });
    }
  }

  function atScrollEdge(): boolean {
    const scrollHeight = getScrollHeight();
    const clientHeight = container?.clientHeight ?? window.innerHeight;
    if (scrollHeight <= 0 || clientHeight <= 0) return false;
    const position = getScrollPos();
    return direction === 'down' ? position + clientHeight >= scrollHeight - 0.5 : position <= 0.5;
  }

  function contentSnapshot(): { height: number; width: number } {
    return {
      height: getScrollHeight(),
      width:
        container?.scrollWidth ??
        Math.max(document.documentElement?.scrollWidth || 0, document.body?.scrollWidth || 0),
    };
  }

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  let stepsTaken = 0;
  let totalScrolledPx = 0;
  let lastPos = getScrollPos();
  let stallCount = 0;
  let timedOut = false;
  let budgetExhausted = false;
  let sawEdge = false;
  let stopAfterProbe = false;
  let ambiguous = false;
  let mutationCount = 0;

  let observer: MutationObserver | null = null;
  const observeRoot = container ?? document.body ?? document.documentElement;
  try {
    observer = new MutationObserver((mutations) => {
      mutationCount += mutations.length;
    });
    observer.observe(observeRoot, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
    });
  } catch {}

  try {
    let lastSnapshot = contentSnapshot();
    let lastMutationCount = mutationCount;

    for (let step = 0; step <= maxSteps; step++) {
      if (Date.now() - startTime > timeoutMs) {
        timedOut = true;
        break;
      }

      if (container && !container.isConnected) {
        return {
          ...panicMessage('The selected scroll container was detached; observe the page again'),
          reason: 'container_not_found',
          stepsTaken,
          scrolledPx: totalScrolledPx,
        };
      }
      const target = probeTarget();
      if (target) {
        ambiguous = target.ambiguous;
        const hit = target.element;
        if (!ambiguous && options?.actionOnFound === 'focus') {
          try {
            (hit as HTMLElement).focus?.({ preventScroll: true });
          } catch {}
        } else if (!ambiguous && options?.actionOnFound !== 'none' && container) {
          const rect = hit.getBoundingClientRect();
          const port = container.getBoundingClientRect();
          const top = port.top + container.clientTop;
          const bottom = top + container.clientHeight;
          if (hit !== container && (rect.top < top || rect.bottom > bottom)) {
            const before = getScrollPos();
            doScroll((rect.top + rect.bottom - top - bottom) / 2);
            totalScrolledPx += Math.abs(getScrollPos() - before);
          }
        } else if (!ambiguous && options?.actionOnFound !== 'none') {
          const windowTop = window.scrollY;
          const ancestorTops = new Map<Element, number>();
          for (let ancestor = composedParent(hit); ancestor; ancestor = composedParent(ancestor)) {
            if (ancestor !== document.scrollingElement)
              ancestorTops.set(ancestor, ancestor.scrollTop);
          }
          try {
            hit.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' as any });
          } catch {}
          await wait(50);
          totalScrolledPx += Math.abs(window.scrollY - windowTop);
          for (const [ancestor, top] of ancestorTops) {
            totalScrolledPx += Math.abs(ancestor.scrollTop - top);
          }
        }

        let targetIndex = findExistingElementIndex(hit);
        if (targetIndex === undefined) {
          targetIndex = indexElement(hit);
        }

        const rect = hit.getBoundingClientRect();
        const coords = {
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
        };

        const matchText = target.text.slice(0, 100);

        return {
          found: true,
          index: targetIndex,
          tagName: hit.tagName.toLowerCase(),
          text: matchText,
          stepsTaken,
          scrolledPx: totalScrolledPx,
          coordinates: coords,
          message: `Found target "${matchText || query || selector}" at index [${targetIndex}] after ${stepsTaken} search step(s) (${totalScrolledPx}px scrolled).${ambiguous ? ' Multiple independent matches were observed; the first was returned.' : ''}`,
          reason: ambiguous ? 'ambiguous' : 'found',
          ...(ambiguous ? { ambiguous: true } : {}),
        };
      }

      if (stopAfterProbe) break;
      if (step === maxSteps) {
        budgetExhausted = true;
        break;
      }

      const beforeSnapshot = contentSnapshot();
      const beforeMutationCount = mutationCount;
      const position = getScrollPos();
      const delta =
        edge === 'top'
          ? -position
          : edge === 'bottom'
            ? Math.max(0, getScrollHeight() - (container?.clientHeight ?? window.innerHeight)) -
              position
            : direction === 'up'
              ? -stepPx
              : stepPx;
      doScroll(delta);
      stepsTaken++;

      await wait(settleMs);

      const currentPos = getScrollPos();
      const moved = Math.abs(currentPos - lastPos);
      lastPos = currentPos;
      totalScrolledPx += moved;

      const afterSnapshot = contentSnapshot();
      const contentChanged =
        afterSnapshot.height !== lastSnapshot.height ||
        afterSnapshot.width !== lastSnapshot.width ||
        afterSnapshot.height !== beforeSnapshot.height ||
        afterSnapshot.width !== beforeSnapshot.width;
      const domChanged =
        mutationCount !== beforeMutationCount || mutationCount !== lastMutationCount;
      lastSnapshot = afterSnapshot;
      lastMutationCount = mutationCount;

      if (atScrollEdge()) {
        sawEdge = true;
        stopAfterProbe = !contentChanged && !domChanged;
      }

      if (moved > 0.5) {
        stallCount = 0;
      } else if (contentChanged || domChanged) {
        // A lazy-loaded/virtualized list can grow while its scroll position is
        // pinned. Treat that as progress rather than a stall.
        stallCount = 0;
      } else {
        if (!stopAfterProbe && stallCount === 0 && !container && !edge) {
          try {
            const smart = inPageFindSmartScrollTarget({ direction });
            if (smart.found && !smart.isWindow && smart.selector) {
              const candidate = querySelectorDeep(smart.selector);
              if (candidate instanceof HTMLElement) {
                container = candidate;
                if (options?.stepPx === undefined) {
                  stepPx = computeDefaultStepPx();
                }
                lastPos = getScrollPos();
                lastSnapshot = contentSnapshot();
                lastMutationCount = mutationCount;
                stallCount = 0;
                continue;
              }
            }
          } catch {}
        }
        stallCount++;
        if (stallCount >= 2) break;
      }
    }
  } finally {
    if (observer) {
      try {
        observer.disconnect();
      } catch {}
    }
  }

  if (atScrollEdge()) sawEdge = true;
  const reason = sawEdge
    ? 'at_edge'
    : budgetExhausted
      ? 'max_steps'
      : timedOut
        ? 'timeout'
        : 'stalled';
  const stopDetail =
    reason === 'at_edge'
      ? 'container reached the requested edge'
      : reason === 'max_steps'
        ? 'step budget exhausted'
        : reason === 'timeout'
          ? 'time budget exhausted'
          : 'no further scroll or content change was observed';

  return {
    found: false,
    stepsTaken,
    scrolledPx: totalScrolledPx,
    message: `Target "${query || selector}" not found after ${stepsTaken} step(s) (${totalScrolledPx}px scrolled); ${stopDetail}.`,
    reason,
    atEdge: sawEdge,
    budgetExhausted,
    ...(ambiguous ? { ambiguous: true } : {}),
  };
}
