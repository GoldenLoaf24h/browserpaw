import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOL_MESSAGE_TYPES } from '../common/message-types';
import { screenshotTool } from '../entrypoints/background/tools/browser/screenshot';
import * as imageUtils from '../utils/image-utils';
import {
  assertScreenshotCaptureStable,
  clearScreenshotValidity,
  createScreenshotCapture,
  inPageReadScreenshotState,
  validateScreenshotCapture,
  type ScreenshotPageState,
} from '../utils/screenshot-validity';

vi.mock('../entrypoints/background/native-host', () => ({
  ensureNativeConnected: vi.fn(async () => true),
  sendFileOperationToNative: vi.fn(() => false),
  cancelFileOperation: vi.fn(),
}));

const VALID_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

class MockOffscreenCanvas {
  width: number;
  height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  getContext() {
    return {
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([255, 255, 255, 255]) })),
    };
  }

  async convertToBlob(options?: { type?: string }) {
    return new Blob(['image'], { type: options?.type || 'image/png' });
  }
}

class MockFileReader {
  result: string | null = null;
  onloadend: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;

  readAsDataURL() {
    this.result = VALID_PNG;
    Promise.resolve().then(() => this.onloadend?.());
  }
}

describe('full-page screenshot coverage and inner-scroll validity', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearScreenshotValidity();
    vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas);
    vi.stubGlobal('FileReader', MockFileReader);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ blob: async () => new Blob(['image']) })),
    );
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 900, height: 600, close: vi.fn() })),
    );
    vi.spyOn(chrome.tabs, 'get').mockResolvedValue({
      id: 5151,
      windowId: 1,
      url: 'https://example.com/',
    } as chrome.tabs.Tab);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete (globalThis as any).__browserpaw_dom_revision_v1__;
    document.body.innerHTML = '';
  });

  it('stitches at the captured viewport width and reports the uncovered document width', async () => {
    vi.spyOn(screenshotTool as any, 'sendToHelperWithRetry').mockResolvedValue({ success: true });
    vi.spyOn(screenshotTool as any, 'sendMessageToTab').mockResolvedValue({ success: true });
    vi.spyOn(screenshotTool as any, 'captureTabPngWithRetry').mockResolvedValue(VALID_PNG);
    const stitch = vi
      .spyOn(imageUtils, 'stitchImages')
      .mockResolvedValue(new MockOffscreenCanvas(900, 2000) as any);

    const capture = await (screenshotTool as any)._captureFullPage(
      5151,
      { fullPage: true, maxHeight: 10_000, resolution: 'compact' },
      {
        totalWidth: 1200,
        totalHeight: 2000,
        viewportWidth: 900,
        viewportHeight: 600,
        devicePixelRatio: 1,
        currentScrollX: 0,
        currentScrollY: 0,
      },
    );

    expect(stitch).toHaveBeenCalledWith(expect.any(Array), 900, 2000);
    expect(capture).toMatchObject({ widthCss: 460, heightCss: 1024 });
    expect(capture.coverage).toMatchObject({
      capturedWidth: 900,
      capturedHeight: 2000,
      totalWidth: 1200,
      totalHeight: 2000,
      truncated: true,
      truncationReason: 'viewport_width_only',
    });
  });

  it('never allocates a wider blank strip than the first captured slice', async () => {
    const canvas = await imageUtils.stitchImages([{ dataUrl: VALID_PNG, y: 0 }], 1200, 600);
    expect(canvas.width).toBe(900);
  });

  it.each(['stable', 'left-anchored resize', 'right-anchored resize', 'position'])(
    'validates full-page container geometry after restoration (%s)',
    async (geometryChange) => {
      const originalScrollY = 80;
      let scrollY = originalScrollY;
      let geometryShift = 0;
      const probeScrolls: number[] = [];
      const restoredScrolls: number[] = [];
      const executionProbe = vi.fn(async () => {
        probeScrolls.push(scrollY);
        return [
          {
            frameId: 0,
            result: {
              documentId: 'full-page-document',
              width: 900,
              height: 600,
              scrollX: 0,
              scrollY,
              dpr: 1,
              domRevision: 0,
              observerInitializedNow: false,
              scrollContainers: [
                {
                  key: 'BODY:1/DIV:0',
                  scrollTop: 10,
                  scrollLeft: 0,
                  rect: {
                    x: 30 + (geometryChange === 'right-anchored resize' ? geometryShift : 0),
                    y: 200 - scrollY + (geometryChange === 'position' ? geometryShift : 0),
                    width: 250 - (geometryChange.endsWith('resize') ? geometryShift : 0),
                    height: 400,
                  },
                },
              ],
            },
          },
        ];
      });
      vi.stubGlobal('chrome', { ...chrome, scripting: { executeScript: executionProbe } });
      vi.spyOn(screenshotTool as any, 'resolveAffinityTab').mockResolvedValue({
        id: 5151,
        windowId: 1,
        url: 'https://example.com/',
      });
      vi.spyOn(screenshotTool as any, 'injectScreenshotHelper').mockResolvedValue(undefined);
      vi.spyOn(screenshotTool as any, 'captureTabPngWithRetry').mockResolvedValue(VALID_PNG);
      const dimensions = {
        totalWidth: 900,
        totalHeight: 1200,
        viewportWidth: 900,
        viewportHeight: 600,
        devicePixelRatio: 1,
        currentScrollX: 0,
      };
      vi.spyOn(screenshotTool as any, 'sendMessageToTab').mockImplementation(
        async (_tabId: unknown, message: any) => {
          if (message.action === TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_PAGE_FOR_CAPTURE) {
            scrollY = 100;
          } else if (message.action === TOOL_MESSAGE_TYPES.SCREENSHOT_GET_PAGE_DETAILS) {
            return { ...dimensions, currentScrollY: scrollY };
          } else if (message.action === TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE) {
            scrollY = message.y;
            if (scrollY > 0) geometryShift = 24;
            return { ...dimensions, success: true, newScrollY: scrollY };
          } else if (message.action === TOOL_MESSAGE_TYPES.SCREENSHOT_RESET_PAGE_AFTER_CAPTURE) {
            restoredScrolls.push(message.scrollY);
            scrollY = message.scrollY;
          }
          return { success: true };
        },
      );

      const result = await screenshotTool.execute({ tabId: 5151, fullPage: true });

      expect(probeScrolls).toEqual([originalScrollY, originalScrollY]);
      expect(restoredScrolls).toEqual([originalScrollY]);
      expect(result.isError).toBe(geometryChange === 'position');
      if (geometryChange === 'position') {
        expect(result.content[0].text).toMatch(/inner scroll container.*moved or resized/i);
        expect(result.content.some((part) => part.type === 'image')).toBe(false);
      } else {
        expect(JSON.parse(result.content[0].text as string)).toMatchObject({
          success: true,
          capturedHeight: 1200,
          totalHeight: 1200,
          truncated: false,
          coordinateValidation: { supported: false },
        });
      }
    },
  );

  it('invalidates stale coordinates when an inner scroll container moved', () => {
    const before: ScreenshotPageState = {
      documentId: 'doc-inner',
      width: 1000,
      height: 800,
      dpr: 1,
      scrollX: 0,
      scrollY: 0,
      scrollContainers: [{ key: 'DIV:2', scrollTop: 10, scrollLeft: 0 }],
    };
    const after: ScreenshotPageState = {
      ...before,
      scrollContainers: [{ key: 'DIV:2', scrollTop: 90, scrollLeft: 0 }],
    };

    expect(() => assertScreenshotCaptureStable(before, after, { allowScrollChange: true })).toThrow(
      /inner scroll container/i,
    );

    const capture = createScreenshotCapture({
      tabId: 5152,
      state: before,
      contextTimestamp: 10,
      domRevision: 1,
      coordinateValidationSupported: true,
    });
    expect(validateScreenshotCapture(capture.captureId, 5152, after, 10, 1)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/inner scroll container/i),
    });
  });

  it('invalidates coordinates when a container moves without scrolling (CSS transform)', () => {
    const before: ScreenshotPageState = {
      documentId: 'doc-transform',
      width: 1000,
      height: 800,
      dpr: 1,
      scrollX: 0,
      scrollY: 0,
      scrollContainers: [
        {
          key: 'DIV:3',
          scrollTop: 0,
          scrollLeft: 0,
          rect: { x: 10, y: 20, width: 300, height: 400 },
        },
      ],
    };
    const after: ScreenshotPageState = {
      ...before,
      scrollContainers: [
        {
          key: 'DIV:3',
          scrollTop: 0,
          scrollLeft: 0,
          rect: { x: 10, y: 95, width: 300, height: 400 },
        },
      ],
    };

    expect(() => assertScreenshotCaptureStable(before, after)).toThrow(
      /css transform or layout shift/i,
    );

    const capture = createScreenshotCapture({
      tabId: 5153,
      state: before,
      contextTimestamp: 11,
      domRevision: 1,
      coordinateValidationSupported: true,
    });
    expect(validateScreenshotCapture(capture.captureId, 5153, after, 11, 1)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/css transform or layout shift/i),
    });
  });

  it('snapshots scrollable inner containers at capture time', () => {
    const container = document.createElement('div');
    container.style.overflowY = 'auto';
    Object.defineProperty(container, 'scrollHeight', { value: 500, configurable: true });
    Object.defineProperty(container, 'clientHeight', { value: 100, configurable: true });
    Object.defineProperty(container, 'scrollWidth', { value: 100, configurable: true });
    Object.defineProperty(container, 'clientWidth', { value: 100, configurable: true });
    Object.defineProperty(container, 'scrollTop', { value: 42, configurable: true });
    Object.defineProperty(container, 'scrollLeft', { value: 7, configurable: true });
    document.body.appendChild(container);
    delete (globalThis as any).__browserpaw_dom_revision_v1__;

    const state = inPageReadScreenshotState();
    expect(state.scrollContainers?.some((entry) => entry.scrollTop === 42)).toBe(true);
    expect(state.scrollContainers?.every((entry) => entry.rect !== undefined)).toBe(true);
  });
});
