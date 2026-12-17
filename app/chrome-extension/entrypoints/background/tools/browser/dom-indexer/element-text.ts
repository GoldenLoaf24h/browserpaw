import {
  getAriaLabelledByText,
  getNativeLabelText,
  getReferencedSvgName,
} from './accessible-names';
import {
  composedParent,
  extractComposedVisibleText,
  getShadowRoot,
  isCustomElement,
} from './composed-dom';
import { querySelectorDeep } from './deep-query';
import { type DomQueryCache } from './dom-cache';

export function extractCleanElementText(
  el: Element,
  maxLen = 120,
  domCache?: DomQueryCache,
  exclude?: (element: Element) => boolean,
): string {
  if (!el) return '';
  const tag = (el.tagName || '').toLowerCase();
  let text = '';

  if (tag === 'select') {
    const selectEl = el as HTMLSelectElement;
    text = (selectEl.selectedOptions?.[0]?.text || selectEl.value || '').trim();
  } else if (tag === 'img') {
    text = el.getAttribute('aria-label')?.trim() || el.getAttribute('alt')?.trim() || '';
  } else {
    text = extractComposedVisibleText(el, { maxLen: maxLen + 1, cache: domCache, exclude });
  }

  if (!text) {
    try {
      const win =
        el.ownerDocument?.defaultView ||
        (typeof window !== 'undefined' ? window : (globalThis as any).window);
      if (win && typeof win.getComputedStyle === 'function') {
        const cleanContent = (c?: string): string => {
          if (!c || c === 'none' || c === 'normal') return '';
          let str = c.replace(/^["']|["']$/g, '').trim();
          // Decode CSS unicode escapes like \00d7, \u00d7, \2715, or \1F50D
          str = str.replace(/\\(?:u([0-9a-fA-F]{4})|([0-9a-fA-F]{1,6})\s?)/g, (_, uHex, hex) => {
            const code = parseInt(uHex || hex, 16);
            try {
              return isNaN(code) || code > 0x10ffff ? _ : String.fromCodePoint(code);
            } catch {
              return _;
            }
          });
          return str.trim();
        };
        let beforeContent: string | undefined;
        let afterContent: string | undefined;
        const isJsdom =
          typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent || '');
        if (!isJsdom) {
          try {
            beforeContent = win.getComputedStyle(el, '::before')?.getPropertyValue('content');
            afterContent = win.getComputedStyle(el, '::after')?.getPropertyValue('content');
          } catch {}
        }
        const bText = cleanContent(beforeContent);
        const aText = cleanContent(afterContent);
        const pseudoText = [bText, aText].filter(Boolean).join(' ').trim();
        if (pseudoText) {
          text = pseudoText;
        }
      }
    } catch {}
  }

  if (!text) {
    // 1. ARIA labelledby (highest priority in W3C accessible name specification)
    text = getAriaLabelledByText(el, domCache);
  }

  if (!text) {
    // 2. Semantic accessibility label extraction (aria-label, title, aria-description)
    const ariaLabel = el.getAttribute?.('aria-label')?.trim();
    if (ariaLabel) {
      text = ariaLabel;
    } else {
      const rawValue = String((el as HTMLInputElement).value ?? '').trim();
      const nativeLabel = getNativeLabelText(el, domCache);
      if (nativeLabel && nativeLabel !== rawValue) {
        text = nativeLabel;
      } else {
        const title = el.getAttribute?.('title')?.trim();
        if (title) {
          text = title;
        } else {
          const ariaDesc = el.getAttribute?.('aria-description')?.trim();
          if (ariaDesc) {
            text = ariaDesc;
          } else if (el.childElementCount > 0 || getShadowRoot(el)) {
            // 3. Inner accessible children ([role="img"][aria-label], [aria-label], SVG titles)
            // Lazy short-circuit avoids running 5 full deep queries on empty/void elements.
            try {
              const innerRoleImg = querySelectorDeep('[role="img"][aria-label]', el)
                ?.getAttribute('aria-label')
                ?.trim();
              if (innerRoleImg) {
                text = innerRoleImg;
              } else {
                const svgAria = querySelectorDeep('svg[aria-label]', el)
                  ?.getAttribute('aria-label')
                  ?.trim();
                if (svgAria) {
                  text = svgAria;
                } else {
                  const svgTitle = querySelectorDeep(
                    'svg title, svg desc',
                    el,
                  )?.textContent?.trim();
                  if (svgTitle) {
                    text = svgTitle;
                  } else {
                    const anyInnerAria = querySelectorDeep('[aria-label]', el)
                      ?.getAttribute('aria-label')
                      ?.trim();
                    if (anyInnerAria) {
                      text = anyInnerAria;
                    } else {
                      text = getReferencedSvgName(querySelectorDeep('svg use', el), domCache);
                    }
                  }
                }
              }
            } catch {}
          }
        }
      }
    }
  }

  // 4. Parent custom element wrapper semantics (e.g. Reddit <faceplate-tracker action="reply"> wrapping button)
  if (!text) {
    const parent = composedParent(el);
    if (parent && isCustomElement(parent)) {
      const parentLabel =
        parent.getAttribute('aria-label') ||
        parent.getAttribute('action') ||
        parent.getAttribute('data-action') ||
        parent.getAttribute('data-testid');
      if (parentLabel && typeof parentLabel === 'string') {
        text = parentLabel.replace(/[-_]/g, ' ').trim();
      }
    }
  }

  // 5. Element's own action/test attributes
  if (!text) {
    const actionAttr =
      el.getAttribute?.('data-action') ||
      el.getAttribute?.('data-testid') ||
      el.getAttribute?.('data-tooltip') ||
      el.getAttribute?.('data-click-id');
    if (actionAttr && typeof actionAttr === 'string') {
      text = actionAttr.replace(/[-_]/g, ' ').trim();
    }
  }

  if (tag === 'input') {
    const inputValue = String((el as HTMLInputElement).value ?? '').trim();
    if (inputValue && text.trim() === inputValue) text = '';
  }

  // Strip Unicode Private Use Area (PUA) characters (\uE000-\uF8FF) used by icon fonts
  // (e.g. \ue610 on JD/Taobao/FontAwesome), which crash Windows GBK console / python stdout.
  const sanitized = text
    .replace(/[\uE000-\uF8FF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return truncateElementText(sanitized, maxLen);
}

export function truncateElementText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const end = /[\uD800-\uDBFF]/.test(text[maxLen - 1]) ? maxLen - 1 : maxLen;
  return `${text.slice(0, end).trimEnd()}…`;
}
