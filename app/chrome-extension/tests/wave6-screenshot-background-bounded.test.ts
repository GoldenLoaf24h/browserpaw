import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TOOL_MESSAGE_TYPES } from '../common/message-types';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import * as imageUtils from '../utils/image-utils';
import {
  captureFullPageScreenshot,
  type ScreenshotCaptureTransport,
  type ScreenshotPageDetails,
} from '../entrypoints/background/tools/browser/screenshot-capture-modes';
import { screenshotTool } from '../entrypoints/background/tools/browser/screenshot';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const WARMUP_MS = 1500;
const RETRY_MS = 5000;

const VIEWPORT = { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 };

function backgroundTab() {
  return { id: 4242, active: false, url: 'https://example.com/page', windowId: 7 };
}

function timeoutError(timeoutMs: number): Error {
  return new Error(`CDP_SEND_TIMEOUT: Page.captureScreenshot no ack within ${timeoutMs}ms`);
}

function captureCalls(sendDebuggerCommand: { mock: { calls: any[][] } }) {
  return sendDebuggerCommand.mock.calls.filter((call) => call[1] === 'Page.captureScreenshot');
}

describe('Background-tab screenshot capture is bounded with a viewport clip', () => {
  beforeEach(() => {
    (chrome.tabs as any).get = vi
      .fn()
      .mockResolvedValue({ id: 4242, url: 'https://example.com/page' });
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(
      async (_tabId: number, _caller: string, fn: any) => fn({}),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends a CSS-viewport clip at scale 1 with captureBeyondViewport:false + fromSurface:true and retries once', async () => {
    let captureAttempt = 0;
    const sendDebuggerCommand = vi
      .spyOn(cdpSessionManager, 'sendDebuggerCommand')
      .mockImplementation(async (_tabId: number, method: string) => {
        if (method === 'Page.startScreencast' || method === 'Page.stopScreencast') {
          return {} as any;
        }
        if (method === 'Page.getLayoutMetrics') {
          return { cssVisualViewport: { ...VIEWPORT, pageY: 1000 } } as any;
        }
        captureAttempt += 1;
        if (captureAttempt === 1) throw timeoutError(WARMUP_MS);
        return { data: PNG_BASE64, mimeType: 'image/png' } as any;
      });
    const sendCommand = vi.spyOn(cdpSessionManager, 'sendCommand');

    const result = await (screenshotTool as any).captureTabPng(backgroundTab());

    expect(result).toBe(`data:image/png;base64,${PNG_BASE64}`);
    const calls = captureCalls(sendDebuggerCommand);
    expect(calls).toHaveLength(2);
    const params = calls[0][2];
    expect(params).toMatchObject({
      format: 'png',
      captureBeyondViewport: false,
      fromSurface: true,
    });
    expect(params.clip).toEqual({ x: 0, y: 1000, width: 800, height: 600, scale: 1 });
    expect(calls.map((call) => call[3])).toEqual([WARMUP_MS, RETRY_MS]);
    expect(sendCommand).not.toHaveBeenCalled();
    const methods = sendDebuggerCommand.mock.calls.map((call) => call[1]);
    expect(methods[0]).toBe('Page.startScreencast');
    expect(methods[methods.length - 1]).toBe('Page.stopScreencast');
  });

  it('propagates non-timeout errors without retrying', async () => {
    const sendDebuggerCommand = vi
      .spyOn(cdpSessionManager, 'sendDebuggerCommand')
      .mockImplementation(async (_tabId: number, method: string) => {
        if (method === 'Page.startScreencast' || method === 'Page.stopScreencast') {
          return {} as any;
        }
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: VIEWPORT } as any;
        throw new Error('Target closed');
      });

    await expect((screenshotTool as any).captureTabPng(backgroundTab())).rejects.toThrow(
      'Target closed',
    );
    expect(captureCalls(sendDebuggerCommand)).toHaveLength(1);
    expect(
      sendDebuggerCommand.mock.calls.filter((call) => call[1] === 'Page.stopScreencast'),
    ).toHaveLength(1);
  });

  it('fails after both bounded attempts instead of hanging on the 20s default', async () => {
    const sendDebuggerCommand = vi
      .spyOn(cdpSessionManager, 'sendDebuggerCommand')
      .mockImplementation(async (_tabId: number, method: string) => {
        if (method === 'Page.startScreencast' || method === 'Page.stopScreencast') {
          return {} as any;
        }
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: VIEWPORT } as any;
        throw timeoutError(0);
      });

    await expect((screenshotTool as any).captureTabPng(backgroundTab())).rejects.toThrow(
      'CDP_SEND_TIMEOUT',
    );
    const calls = captureCalls(sendDebuggerCommand);
    expect(calls.map((call) => call[3])).toEqual([WARMUP_MS, RETRY_MS]);
    expect(
      sendDebuggerCommand.mock.calls.filter((call) => call[1] === 'Page.stopScreencast'),
    ).toHaveLength(1);
  });

  it('fails closed without dispatching a bare capture when CSS viewport dimensions are missing', async () => {
    const sendDebuggerCommand = vi
      .spyOn(cdpSessionManager, 'sendDebuggerCommand')
      .mockImplementation(async (_tabId: number, method: string) => {
        if (method === 'Page.startScreencast' || method === 'Page.stopScreencast') {
          return {} as any;
        }
        return { layoutViewport: VIEWPORT } as any;
      });

    await expect((screenshotTool as any).captureTabPng(backgroundTab())).rejects.toThrow(
      /viewport metrics/i,
    );
    expect(captureCalls(sendDebuggerCommand)).toHaveLength(0);
    expect(
      sendDebuggerCommand.mock.calls.filter((call) => call[1] === 'Page.stopScreencast'),
    ).toHaveLength(1);
  });
});

describe('Chunked CDP captureBeyondViewport fast path and single-session wake-up', () => {
  class MockOffscreenCanvas {
    constructor(
      public width: number,
      public height: number,
    ) {}
    getContext() {
      return { drawImage: vi.fn() };
    }
    async convertToBlob(options?: { type?: string }) {
      return new Blob(['png'], { type: options?.type || 'image/png' });
    }
  }

  beforeEach(() => {
    vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas);
    vi.spyOn(imageUtils, 'createImageBitmapFromUrl').mockResolvedValue({
      width: 1200,
      height: 12000,
      close: vi.fn(),
    } as any);
    vi.spyOn(imageUtils, 'stitchImages').mockImplementation(
      async (_parts, width, height) => new MockOffscreenCanvas(width, height) as any,
    );
    vi.spyOn(imageUtils, 'canvasToDataURL').mockResolvedValue(
      `data:image/png;base64,${PNG_BASE64}`,
    );
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(
      async (_tabId: number, _caller: string, fn: any) => fn({}),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('chunks ultra-long pages via captureBeyondViewport inside one background screencast session', async () => {
    (chrome.tabs as any).get = vi.fn().mockResolvedValue(backgroundTab());
    const sendDebuggerCommand = vi
      .spyOn(cdpSessionManager, 'sendDebuggerCommand')
      .mockImplementation(async (_tabId: number, method: string) => {
        if (method === 'Page.startScreencast' || method === 'Page.stopScreencast') return {} as any;
        if (method === 'Page.captureScreenshot') {
          return { data: PNG_BASE64, mimeType: 'image/png' } as any;
        }
        throw new Error(`Unexpected CDP call: ${method}`);
      });
    const sendHelper = vi.spyOn(screenshotTool as any, 'sendToHelperWithRetry').mockResolvedValue({
      success: true,
      totalWidth: 1200,
      totalHeight: 15000,
      hasBottomOrFloatingFixed: false,
      canScroll: true,
    });
    const sendMsg = vi.spyOn(screenshotTool as any, 'sendMessageToTab').mockResolvedValue({
      success: true,
    });

    const capture = await (screenshotTool as any)._captureFullPage(
      4242,
      { fullPage: true },
      {
        totalWidth: 1200,
        totalHeight: 15000,
        viewportWidth: 1200,
        viewportHeight: 800,
        devicePixelRatio: 1.5,
        currentScrollX: 0,
        currentScrollY: 0,
      },
    );

    expect(capture.coverage.totalHeight).toBe(15000);
    const shots = captureCalls(sendDebuggerCommand);
    // 15000 CSS px at DPR 1.5 -> 22500 physical px -> 2 chunks of 8000 and 7000 CSS px
    expect(shots).toHaveLength(2);
    expect(shots[0][2]).toMatchObject({
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: 1200, height: 8000, scale: 1 },
    });
    expect(shots[1][2]).toMatchObject({
      captureBeyondViewport: true,
      clip: { x: 0, y: 8000, width: 1200, height: 7000, scale: 1 },
    });
    // Once screencast has woken the background compositor, each large beyond-viewport
    // chunk uses a single bounded 8000ms call instead of firing a sacrificial 1500ms retry.
    expect(shots.map((call) => call[3])).toEqual([8000, 8000]);
    expect(cdpSessionManager.withSession).toHaveBeenCalledTimes(1);
    expect(
      sendDebuggerCommand.mock.calls.filter((call) => call[1] === 'Page.startScreencast'),
    ).toHaveLength(1);
    expect(
      sendDebuggerCommand.mock.calls.filter((call) => call[1] === 'Page.stopScreencast'),
    ).toHaveLength(1);
    // Fast path never scrolls slice-by-slice or mutates fixed headers per slice
    expect(sendHelper).toHaveBeenCalledTimes(1);
    expect(sendMsg).not.toHaveBeenCalled();
  });

  // Regression: an unknown warmup probe (missing or non-boolean) must NOT take
  // the chunked captureBeyondViewport fast path; fall back conservatively to
  // scroll-stitching so fixed/footer handling never regresses on helper hiccups.
  const unknownWarmupProbes: Array<[string, Record<string, unknown>]> = [
    ['a missing hasBottomOrFloatingFixed probe', {}],
    ['a non-boolean hasBottomOrFloatingFixed probe', { hasBottomOrFloatingFixed: 'unknown' }],
  ];
  it.each(unknownWarmupProbes)(
    'falls back to scroll-stitching when warmup reports %s',
    async (_label, warmupProbe) => {
      (chrome.tabs as any).get = vi.fn().mockResolvedValue(backgroundTab());
      vi.mocked(imageUtils.createImageBitmapFromUrl).mockResolvedValue({
        width: 800,
        height: 600,
        close: vi.fn(),
      } as any);
      const sendDebuggerCommand = vi
        .spyOn(cdpSessionManager, 'sendDebuggerCommand')
        .mockImplementation(async (_tabId: number, method: string) => {
          if (method === 'Page.startScreencast' || method === 'Page.stopScreencast')
            return {} as any;
          if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: VIEWPORT } as any;
          if (method === 'Page.captureScreenshot') {
            return { data: PNG_BASE64, mimeType: 'image/png' } as any;
          }
          throw new Error(`Unexpected CDP call: ${method}`);
        });
      const sendHelper = vi
        .spyOn(screenshotTool as any, 'sendToHelperWithRetry')
        .mockImplementation(async (_tabId: number, msg: any) => {
          if (msg.action === TOOL_MESSAGE_TYPES.SCREENSHOT_WARMUP_PAGE) {
            return {
              success: true,
              totalWidth: 800,
              totalHeight: 1200,
              canScroll: true,
              ...warmupProbe,
            };
          }
          return { success: true };
        });
      vi.spyOn(screenshotTool as any, 'sendMessageToTab').mockImplementation(
        async (_tabId: number, msg: any) => {
          if (msg.action === TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE) {
            return { success: true, newScrollY: msg.y, totalHeight: 1200, totalWidth: 800 };
          }
          return { success: true };
        },
      );

      await (screenshotTool as any)._captureFullPage(
        4242,
        { fullPage: true },
        {
          totalWidth: 800,
          totalHeight: 1200,
          viewportWidth: 800,
          viewportHeight: 600,
          devicePixelRatio: 1,
          currentScrollX: 0,
          currentScrollY: 0,
        },
      );

      const shots = captureCalls(sendDebuggerCommand);
      // 1200 CSS px at viewport 600 -> two plain viewport slices, never a chunk.
      expect(shots).toHaveLength(2);
      expect(shots.every((call) => call[2].captureBeyondViewport === false)).toBe(true);
      expect(
        sendHelper.mock.calls.filter(
          (call) => (call[1] as any)?.action === TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_SLICE,
        ),
      ).toHaveLength(2);
    },
  );

  it('uses the hybrid fast path (body chunks + single bottom footer slice) when fixed footers exist', async () => {
    (chrome.tabs as any).get = vi.fn().mockResolvedValue(backgroundTab());
    vi.mocked(imageUtils.createImageBitmapFromUrl)
      .mockResolvedValueOnce({ width: 1800, height: 12000, close: vi.fn() } as any)
      .mockResolvedValueOnce({ width: 1800, height: 10500, close: vi.fn() } as any)
      .mockResolvedValueOnce({ width: 1800, height: 1200, close: vi.fn() } as any);
    const callOrder: string[] = [];
    const sendDebuggerCommand = vi
      .spyOn(cdpSessionManager, 'sendDebuggerCommand')
      .mockImplementation(async (_tabId: number, method: string, params?: any) => {
        if (method === 'Page.startScreencast' || method === 'Page.stopScreencast') return {} as any;
        if (method === 'Page.getLayoutMetrics') {
          return {
            cssVisualViewport: { pageX: 0, pageY: 14200, clientWidth: 1200, clientHeight: 800 },
          } as any;
        }
        if (method === 'Page.captureScreenshot') {
          callOrder.push(
            params?.captureBeyondViewport ? `chunk:${params.clip.y}` : 'footer-viewport',
          );
          return { data: PNG_BASE64, mimeType: 'image/png' } as any;
        }
        throw new Error(`Unexpected CDP call: ${method}`);
      });
    const sendHelper = vi
      .spyOn(screenshotTool as any, 'sendToHelperWithRetry')
      .mockImplementation(async (_tabId: number, msg: any) => {
        if (msg.action === TOOL_MESSAGE_TYPES.SCREENSHOT_WARMUP_PAGE) {
          return {
            success: true,
            totalWidth: 1200,
            totalHeight: 15000,
            hasBottomOrFloatingFixed: true,
            hasFixedFooters: true,
            canScroll: true,
          };
        }
        if (msg.action === TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_SLICE) {
          callOrder.push(`prepareSlice:${msg.stepIndex}:${msg.isLastStep}`);
          return { success: true };
        }
        return { success: true };
      });
    const sendMsg = vi
      .spyOn(screenshotTool as any, 'sendMessageToTab')
      .mockImplementation(async (_tabId: number, msg: any) => {
        if (msg.action === TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE) {
          callOrder.push(`scroll:${msg.y}`);
          return { success: true, newScrollY: msg.y, totalHeight: 15000, totalWidth: 1200 };
        }
        if (msg.action === TOOL_MESSAGE_TYPES.SCREENSHOT_POP_SLICE_FIXED) {
          callOrder.push('popSliceFixed');
          return { success: true };
        }
        return { success: true };
      });
    const stitchSpy = vi.spyOn(imageUtils, 'stitchImages');

    const capture = await (screenshotTool as any)._captureFullPage(
      4242,
      { fullPage: true },
      {
        totalWidth: 1200,
        totalHeight: 15000,
        viewportWidth: 1200,
        viewportHeight: 800,
        devicePixelRatio: 1.5,
        currentScrollX: 0,
        currentScrollY: 0,
      },
    );

    expect(capture.coverage.totalHeight).toBe(15000);
    expect(capture.coverage.truncated).toBe(false);
    expect(callOrder).toEqual([
      'prepareSlice:0:false',
      'chunk:0',
      'chunk:8000',
      'scroll:14200',
      'prepareSlice:1:true',
      'footer-viewport',
      'popSliceFixed',
    ]);
    const shots = captureCalls(sendDebuggerCommand);
    expect(shots.map((call) => call[2].captureBeyondViewport)).toEqual([true, true, false]);
    expect(stitchSpy).toHaveBeenCalledTimes(1);
    expect(stitchSpy.mock.calls[0][0].map((part) => part.y)).toEqual([0, 12000, 21300]);
    expect(cdpSessionManager.withSession).toHaveBeenCalledTimes(1);
    expect(
      sendHelper.mock.calls.filter(
        (call) => (call[1] as any)?.action === TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_SLICE,
      ),
    ).toHaveLength(2);
    expect(
      sendMsg.mock.calls.filter(
        (call) => (call[1] as any)?.action === TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE,
      ),
    ).toHaveLength(1);
  });

  it('falls back cleanly to scroll-stitching and restores DOM styles if the hybrid footer scroll fails', async () => {
    (chrome.tabs as any).get = vi.fn().mockResolvedValue(backgroundTab());
    vi.mocked(imageUtils.createImageBitmapFromUrl).mockResolvedValue({
      width: 800,
      height: 600,
      close: vi.fn(),
    } as any);
    const sendDebuggerCommand = vi
      .spyOn(cdpSessionManager, 'sendDebuggerCommand')
      .mockImplementation(async (_tabId: number, method: string) => {
        if (method === 'Page.startScreencast' || method === 'Page.stopScreencast') return {} as any;
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: VIEWPORT } as any;
        if (method === 'Page.captureScreenshot') {
          return { data: PNG_BASE64, mimeType: 'image/png' } as any;
        }
        throw new Error(`Unexpected CDP call: ${method}`);
      });
    vi.spyOn(screenshotTool as any, 'sendToHelperWithRetry').mockImplementation(
      async (_tabId: number, msg: any) => {
        if (msg.action === TOOL_MESSAGE_TYPES.SCREENSHOT_WARMUP_PAGE) {
          return {
            success: true,
            totalWidth: 800,
            totalHeight: 1200,
            hasBottomOrFloatingFixed: true,
            hasFixedFooters: true,
            canScroll: true,
          };
        }
        return { success: true };
      },
    );
    let scrollAttempt = 0;
    const sendMsg = vi
      .spyOn(screenshotTool as any, 'sendMessageToTab')
      .mockImplementation(async (_tabId: number, msg: any) => {
        if (msg.action === TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE) {
          scrollAttempt += 1;
          // First scroll is the hybrid footer pass: report unexpected height expansion to trigger fallback.
          if (scrollAttempt === 1) {
            return { success: true, newScrollY: msg.y, totalHeight: 1600, totalWidth: 800 };
          }
          return { success: true, newScrollY: msg.y, totalHeight: 1200, totalWidth: 800 };
        }
        return { success: true };
      });

    await (screenshotTool as any)._captureFullPage(
      4242,
      { fullPage: true },
      {
        totalWidth: 800,
        totalHeight: 1200,
        viewportWidth: 800,
        viewportHeight: 600,
        devicePixelRatio: 1,
        currentScrollX: 0,
        currentScrollY: 0,
      },
    );

    const shots = captureCalls(sendDebuggerCommand);
    // 1 hybrid body chunk (aborted) + 2 fallback scroll-stitch viewport slices.
    expect(shots.map((call) => call[2].captureBeyondViewport)).toEqual([true, false, false]);
    expect(
      sendMsg.mock.calls.filter(
        (call) => (call[1] as any)?.action === TOOL_MESSAGE_TYPES.SCREENSHOT_POP_SLICE_FIXED,
      ).length,
    ).toBeGreaterThanOrEqual(3);
  });

  it('falls back to scroll-stitching inside one background wake-up session when the page cannot scroll (canScroll: false)', async () => {
    (chrome.tabs as any).get = vi.fn().mockResolvedValue(backgroundTab());
    vi.mocked(imageUtils.createImageBitmapFromUrl).mockResolvedValue({
      width: 800,
      height: 600,
      close: vi.fn(),
    } as any);
    const sendDebuggerCommand = vi
      .spyOn(cdpSessionManager, 'sendDebuggerCommand')
      .mockImplementation(async (_tabId: number, method: string) => {
        if (method === 'Page.startScreencast' || method === 'Page.stopScreencast') return {} as any;
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: VIEWPORT } as any;
        if (method === 'Page.captureScreenshot') {
          return { data: PNG_BASE64, mimeType: 'image/png' } as any;
        }
        throw new Error(`Unexpected CDP call: ${method}`);
      });
    const sendHelper = vi
      .spyOn(screenshotTool as any, 'sendToHelperWithRetry')
      .mockImplementation(async (_tabId: number, msg: any) => {
        if (msg.action === TOOL_MESSAGE_TYPES.SCREENSHOT_WARMUP_PAGE) {
          return {
            success: true,
            totalWidth: 800,
            totalHeight: 1200,
            hasBottomOrFloatingFixed: true,
            canScroll: false,
          };
        }
        return { success: true };
      });
    vi.spyOn(screenshotTool as any, 'sendMessageToTab').mockImplementation(
      async (_tabId: number, msg: any) => {
        if (msg.action === TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE) {
          return { success: true, newScrollY: msg.y, totalHeight: 1200, totalWidth: 800 };
        }
        return { success: true };
      },
    );

    await (screenshotTool as any)._captureFullPage(
      4242,
      { fullPage: true },
      {
        totalWidth: 800,
        totalHeight: 1200,
        viewportWidth: 800,
        viewportHeight: 600,
        devicePixelRatio: 1,
        currentScrollX: 0,
        currentScrollY: 0,
      },
    );

    const shots = captureCalls(sendDebuggerCommand);
    expect(shots).toHaveLength(2);
    expect(shots.every((call) => call[2].captureBeyondViewport === false)).toBe(true);
    expect(cdpSessionManager.withSession).toHaveBeenCalledTimes(1);
    expect(
      sendDebuggerCommand.mock.calls.filter((call) => call[1] === 'Page.startScreencast'),
    ).toHaveLength(1);
    expect(
      sendDebuggerCommand.mock.calls.filter((call) => call[1] === 'Page.stopScreencast'),
    ).toHaveLength(1);
    expect(
      sendHelper.mock.calls.filter(
        (call) => (call[1] as any)?.action === TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_SLICE,
      ),
    ).toHaveLength(2);
  });

  it('falls back to bounded warmup/retry for background beyond-viewport capture only when screencast wake-up fails', async () => {
    (chrome.tabs as any).get = vi.fn().mockResolvedValue(backgroundTab());
    let captureAttempt = 0;
    const sendDebuggerCommand = vi
      .spyOn(cdpSessionManager, 'sendDebuggerCommand')
      .mockImplementation(async (_tabId: number, method: string) => {
        if (method === 'Page.startScreencast') throw new Error('screencast unavailable');
        if (method === 'Page.captureScreenshot') {
          captureAttempt += 1;
          if (captureAttempt === 1) throw timeoutError(WARMUP_MS);
          return { data: PNG_BASE64, mimeType: 'image/png' } as any;
        }
        throw new Error(`Unexpected CDP call: ${method}`);
      });

    const result = await (screenshotTool as any).captureBeyondViewportPng(backgroundTab(), {
      x: 0,
      y: 0,
      width: 1200,
      height: 8000,
      scale: 1,
    });

    expect(result).toBe(`data:image/png;base64,${PNG_BASE64}`);
    expect(captureCalls(sendDebuggerCommand).map((call) => call[3])).toEqual([WARMUP_MS, RETRY_MS]);
  });

  it('reuses pre-decoded bitmaps in stitchImages without re-decoding tile data URLs', async () => {
    vi.restoreAllMocks();
    class LocalCanvas {
      public drawCalls = 0;
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return {
          fillStyle: '',
          fillRect: vi.fn(),
          drawImage: () => {
            this.drawCalls += 1;
          },
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', LocalCanvas);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const close1 = vi.fn();
    const close2 = vi.fn();

    const canvas = (await imageUtils.stitchImages(
      [
        {
          dataUrl: `data:image/png;base64,${PNG_BASE64}`,
          y: 0,
          bitmap: { width: 1200, height: 8000, close: close1 } as any,
        },
        {
          dataUrl: `data:image/png;base64,${PNG_BASE64}`,
          y: 8000,
          bitmap: { width: 1200, height: 7000, close: close2 } as any,
        },
      ],
      1200,
      15000,
    )) as unknown as LocalCanvas;

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(canvas.drawCalls).toBe(2);
    expect(close1).toHaveBeenCalledTimes(1);
    expect(close2).toHaveBeenCalledTimes(1);
  });

  it('forces helper re-injection when sendToHelperWithRetry receives an undefined main-frame response', async () => {
    const injectSpy = vi
      .spyOn(screenshotTool as any, 'injectScreenshotHelper')
      .mockResolvedValue(undefined);
    const sendSpy = vi
      .spyOn(screenshotTool as any, 'sendMessageToTab')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ success: true });
    vi.spyOn(screenshotTool as any, 'getScreenshotFrames').mockResolvedValue([{ frameId: 0 }]);

    const resp = await (screenshotTool as any).sendToHelperWithRetry(4242, {
      action: TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_PAGE_FOR_CAPTURE,
      options: { fullPage: false },
    });

    expect(resp).toEqual({ success: true });
    expect(injectSpy).toHaveBeenCalledWith(4242, true);
    expect(sendSpy).toHaveBeenCalledTimes(2);
  });
});

describe('Full-page capture refuses to fall back to another tab', () => {
  function pageDetails(): ScreenshotPageDetails {
    return {
      totalWidth: 1280,
      totalHeight: 3000,
      viewportWidth: 1280,
      viewportHeight: 600,
      devicePixelRatio: 1,
      currentScrollX: 0,
      currentScrollY: 0,
    };
  }

  function transport(): ScreenshotCaptureTransport {
    return {
      sendHelperMessage: vi.fn(async () => ({
        success: true,
        totalWidth: 1280,
        totalHeight: 3000,
      })),
      sendMessage: vi.fn(async () => ({ success: true })),
      captureTabPng: vi.fn(async () => `data:image/png;base64,${PNG_BASE64}`),
      logInfo: vi.fn(),
    };
  }

  it('throws when chrome.tabs.get cannot resolve the target tab', async () => {
    vi.stubGlobal('chrome', { tabs: { get: vi.fn(async () => null) } });
    const t = transport();

    await expect(captureFullPageScreenshot(t, 1, {}, pageDetails())).rejects.toThrow(
      /no longer available/i,
    );
    expect(t.captureTabPng).not.toHaveBeenCalled();
  });
});
