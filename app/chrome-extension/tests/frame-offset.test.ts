import { describe, expect, it } from 'vitest';
import { getFrameViewportOffset } from '../entrypoints/background/tools/browser/dom-indexer/frame-offset';

interface FrameStyle {
  borderLeftWidth?: string;
  borderTopWidth?: string;
  zoom?: string;
}

function rect(left: number, top: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + 80,
    bottom: top + 40,
    width: 80,
    height: 40,
    toJSON: () => ({ left, top, width: 80, height: 40 }),
  } as DOMRect;
}

function makeFrameElement(left: number, top: number, style: FrameStyle) {
  return {
    __style: style,
    getBoundingClientRect: () => rect(left, top),
    ownerDocument: { defaultView: undefined as any },
  };
}

function makeTopWindow(): any {
  const top: any = { getComputedStyle: (el: any) => el?.__style ?? {} };
  top.top = top;
  top.parent = top;
  return top;
}

function makeWindow(top: any, parent: any, frameElement: any): any {
  return {
    top,
    parent,
    frameElement,
    getComputedStyle: (el: any) => el?.__style ?? {},
  };
}

// Reference implementation kept verbatim from the three former call sites.
function legacyFrameOffset(win: any): { x: number; y: number } {
  let frameOffsetX = 0;
  let frameOffsetY = 0;
  try {
    let curWin: Window = win;
    while (curWin !== curWin.top) {
      if (curWin.frameElement) {
        const fEl = curWin.frameElement;
        const fRect = fEl.getBoundingClientRect();
        const parentWin = curWin.parent || fEl.ownerDocument?.defaultView || win;
        const fStyle =
          typeof parentWin.getComputedStyle === 'function'
            ? parentWin.getComputedStyle(fEl)
            : undefined;
        const borderLeft = parseFloat(fStyle?.borderLeftWidth || '0') || 0;
        const borderTop = parseFloat(fStyle?.borderTopWidth || '0') || 0;
        const zoom = parseFloat((fStyle as any)?.zoom || '1') || 1;

        frameOffsetX += (fRect.left + borderLeft) / zoom;
        frameOffsetY += (fRect.top + borderTop) / zoom;
        curWin = curWin.parent;
      } else {
        break;
      }
    }
  } catch {}
  return { x: frameOffsetX, y: frameOffsetY };
}

describe('getFrameViewportOffset', () => {
  it('returns zero for the top-level window', () => {
    expect(getFrameViewportOffset(makeTopWindow())).toEqual({ x: 0, y: 0 });
  });

  it('applies the owner border box and CSS zoom for a single subframe', () => {
    const top = makeTopWindow();
    const frame = makeFrameElement(100, 50, {
      borderLeftWidth: '10px',
      borderTopWidth: '5px',
      zoom: '2',
    });
    const child = makeWindow(top, top, frame);

    expect(getFrameViewportOffset(child)).toEqual({ x: 55, y: 27.5 });
  });

  it('accumulates nested subframe offsets with per-frame zoom', () => {
    const top = makeTopWindow();
    const outerFrame = makeFrameElement(100, 50, {
      borderLeftWidth: '10px',
      borderTopWidth: '10px',
    });
    const child = makeWindow(top, top, outerFrame);
    const innerFrame = makeFrameElement(20, 10, {
      borderLeftWidth: '4px',
      borderTopWidth: '2px',
      zoom: '2',
    });
    const grandchild = makeWindow(top, child, innerFrame);

    expect(getFrameViewportOffset(grandchild)).toEqual({ x: 122, y: 66 });
    expect(getFrameViewportOffset(grandchild)).toEqual(legacyFrameOffset(grandchild));
  });

  it('stops at a cross-origin boundary and keeps reachable ancestor offsets', () => {
    const top = makeTopWindow();
    const innerFrame = makeFrameElement(20, 10, {
      borderLeftWidth: '4px',
      borderTopWidth: '2px',
      zoom: '2',
    });
    const crossOriginParent: any = {
      top,
      getComputedStyle: (el: any) => el?.__style ?? {},
    };
    Object.defineProperty(crossOriginParent, 'frameElement', {
      configurable: true,
      get() {
        throw new Error('cross-origin window access denied');
      },
    });
    const grandchild = makeWindow(top, crossOriginParent, innerFrame);

    expect(getFrameViewportOffset(grandchild)).toEqual({ x: 12, y: 6 });
    expect(getFrameViewportOffset(grandchild)).toEqual(legacyFrameOffset(grandchild));
  });
});
