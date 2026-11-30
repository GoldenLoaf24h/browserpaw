import type { ScrollUntilFoundOptions, ScrollUntilFoundResult } from 'chrome-mcp-shared';
import { composedParent, extractComposedVisibleText } from './composed-dom';
import { querySelectorAllDeep, querySelectorDeep } from './deep-query';
import { createDomQueryCache } from './dom-cache';
import { findExistingElementIndex, indexElement } from './index-state';
import { collapseNestedLocatorMatches, isLocatorCandidateVisible } from './locators';
import { inPageFindSmartScrollTarget } from './smart-scroll';

const TEXTBOX_INPUT_TYPES = new Set(['text', 'email', 'tel', 'url', 'number', '']);
const MAX_STEPS = 1000;
const MAX_STEP_PX = 100_000;

type ScrollStopReason =
  | 'found'
  | 'not_found'
  | 'at_edge'
  | 'max_steps'
  | 'timeout'
  | 'stalled'
  | 'container_not_found'
  | 'ambiguous';

type ScrollUntilFoundOutcome = ScrollUntilFoundResult & {
  reason?: ScrollStopReason;
  atEdge?: boolean;
  budgetExhausted?: boolean;
  ambiguous?: boolean;
};

function panicMessage(message: string): ScrollUntilFoundOutcome {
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
): Promise<ScrollUntilFoundOutcome> {
  const query = options?.query?.trim();
  const selector = options?.selector?.trim();
  if (!query && !selector) {
    return panicMessage('Either query or selector must be provided for scroll_until_found');
  }

  const maxSteps = Math.min(Math.max(1, options?.maxSteps ?? 10), MAX_STEPS);
  const direction = options?.direction === 'up' ? 'up' : 'down';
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
  if (options?.containerSelector) {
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

  const containerVisibleHeight = () => {
    if (!container) {
      return typeof window !== 'undefined' ? window.innerHeight || 600 : 600;
    }
    const rect =
      typeof container.getBoundingClientRect === 'function'
        ? container.getBoundingClientRect()
        : null;
    const viewportHeight = typeof window !== 'undefined' ? window.innerHeight || 600 : 600;
    const clippedHeight = rect
      ? Math.max(0, Math.min(rect.bottom, viewportHeight) - Math.max(rect.top, 0))
      : 0;
    return Math.max(
      1,
      Math.min(container.clientHeight || 0, clippedHeight || container.clientHeight || 0),
    );
  };

  const stepPx =
    options?.stepPx === undefined
      ? Math.max(40, Math.round(containerVisibleHeight() * 0.8))
      : Math.min(Math.max(1, options.stepPx), MAX_STEP_PX);

  const expectedRole = options?.role?.trim().toLowerCase();
  function inferElementRole(el: Element): string | null {
    const explicitRole = el.getAttribute('role')?.trim().toLowerCase();
    if (explicitRole) return explicitRole;
    const tag = el.tagName.toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').trim().toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'search') return 'searchbox';
      if (TEXTBOX_INPUT_TYPES.has(type)) return 'textbox';
      return null;
    }
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'article') return 'article';
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (tag === 'header') return 'banner';
    if (tag === 'footer') return 'contentinfo';
    if (tag === 'aside') return 'complementary';
    if (tag === 'form') return 'form';
    if (tag === 'dialog') return 'dialog';
    if (tag === 'img') return 'img';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'li') return 'listitem';
    if (tag === 'table') return 'table';
    if (tag === 'tr') return 'row';
    if (tag === 'td') return 'cell';
    if (tag === 'th') return 'columnheader';
    return null;
  }

  function roleMatches(el: Element): boolean {
    if (!expectedRole) return true;
    return inferElementRole(el) === expectedRole;
  }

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
      if (!roleMatches(element) || !isLocatorCandidateVisible(element, stepCache)) continue;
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

  function doScroll(delta: number): void {
    if (!container) {
      window.scrollBy({ top: delta, left: 0, behavior: 'instant' as any });
    } else {
      container.scrollBy({ top: delta, left: 0, behavior: 'instant' as any });
    }
  }

  function atScrollEdge(): boolean {
    if (!container) {
      const scrollY = window.scrollY || document.documentElement?.scrollTop || 0;
      const clientHeight = window.innerHeight || 600;
      const documentScrollHeight = Math.max(
        document.documentElement?.scrollHeight || 0,
        document.body?.scrollHeight || 0,
      );
      if (documentScrollHeight <= 0) return false;
      const scrollHeight = Math.max(documentScrollHeight, clientHeight);
      return direction === 'down' ? scrollY + clientHeight >= scrollHeight - 0.5 : scrollY <= 0.5;
    }
    const scrollHeight = container.scrollHeight || 0;
    const clientHeight = container.clientHeight || 0;
    if (scrollHeight <= 0 || clientHeight <= 0) return false;
    return direction === 'down'
      ? container.scrollTop + clientHeight >= scrollHeight - 0.5
      : container.scrollTop <= 0.5;
  }

  function contentSnapshot(): { height: number; width: number; nodes: number } {
    if (container) {
      return {
        height: container.scrollHeight || 0,
        width: container.scrollWidth || 0,
        nodes: container.querySelectorAll('*').length,
      };
    }
    return {
      height: Math.max(
        document.documentElement?.scrollHeight || 0,
        document.body?.scrollHeight || 0,
      ),
      width: Math.max(document.documentElement?.scrollWidth || 0, document.body?.scrollWidth || 0),
      nodes: document.body?.querySelectorAll('*').length ?? 0,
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

      const target = probeTarget();
      if (target) {
        ambiguous = target.ambiguous;
        const hit = target.element;
        if (options?.actionOnFound === 'focus') {
          try {
            (hit as HTMLElement).focus?.({ preventScroll: true });
          } catch {}
        } else if (options?.actionOnFound !== 'none') {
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

      if (step === maxSteps) {
        budgetExhausted = true;
        break;
      }

      const beforeSnapshot = contentSnapshot();
      const beforeMutationCount = mutationCount;
      const delta = direction === 'up' ? -stepPx : stepPx;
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
        afterSnapshot.nodes !== lastSnapshot.nodes ||
        afterSnapshot.height !== beforeSnapshot.height ||
        afterSnapshot.width !== beforeSnapshot.width;
      const domChanged =
        mutationCount !== beforeMutationCount || mutationCount !== lastMutationCount;
      lastSnapshot = afterSnapshot;
      lastMutationCount = mutationCount;

      if (atScrollEdge()) {
        sawEdge = true;
        if (!contentChanged && !domChanged) break;
      }

      if (moved > 0.5) {
        stallCount = 0;
      } else if (contentChanged || domChanged) {
        // A lazy-loaded/virtualized list can grow while its scroll position is
        // pinned. Treat that as progress rather than a stall.
        stallCount = 0;
      } else {
        if (stallCount === 0 && !container && !options?.containerSelector) {
          try {
            const smart = inPageFindSmartScrollTarget({ direction });
            if (smart.found && !smart.isWindow && smart.selector) {
              const candidate = querySelectorDeep(smart.selector);
              if (candidate instanceof HTMLElement) {
                container = candidate;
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
  const reason: ScrollStopReason = sawEdge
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
