import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { TOOL_MESSAGE_TYPES } from '../common/message-types';
import {
  captureFullPageScreenshot,
  type ScreenshotCaptureTransport,
  type ScreenshotPageDetails,
} from '../entrypoints/background/tools/browser/screenshot-capture-modes';

const ONE_PX_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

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

function transport(
  overrides: Partial<ScreenshotCaptureTransport> = {},
): ScreenshotCaptureTransport {
  return {
    sendHelperMessage: vi.fn(async (_tabId: number, message: any) => {
      if (message.action === TOOL_MESSAGE_TYPES.SCREENSHOT_WARMUP_PAGE) {
        return { success: true, totalWidth: 1280, totalHeight: 3000 };
      }
      return { success: true };
    }),
    sendMessage: vi.fn(async () => ({ success: true })),
    captureTabPng: vi.fn(async () => ONE_PX_PNG),
    logInfo: vi.fn(),
    ...overrides,
  };
}

describe('wave4 full-page capture guards', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('chrome', {
      tabs: { get: vi.fn(async () => ({ id: 1, url: 'https://example.com' })) },
    });
  });

  it.each([0, -10, Number.NaN])('rejects a non-positive/invalid maxHeight (%s)', async (value) => {
    const t = transport();
    await expect(
      captureFullPageScreenshot(t, 1, { maxHeight: value }, pageDetails()),
    ).rejects.toThrow(/maxHeight must be a finite positive/i);
    expect(t.captureTabPng).not.toHaveBeenCalled();
  });

  it('stops cleanly with scroll_blocked when the page scroll position never advances', async () => {
    const t = transport({
      sendMessage: vi.fn(async (_tabId: number, message: any) => {
        if (message.action === TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE) {
          // Simulate a page whose scroll is capped near the top: every scroll
          // request reports the same scrollY, so slices would otherwise repeat.
          return {
            success: true,
            newScrollX: 0,
            newScrollY: 0,
            totalHeight: 3000,
            totalWidth: 1280,
          };
        }
        return { success: true };
      }),
    });

    const result = await captureFullPageScreenshot(t, 1, {}, pageDetails());

    expect(t.captureTabPng).toHaveBeenCalledTimes(1);
    expect(result.coverage.truncationReasons).toContain('scroll_blocked');
    expect(result.coverage.truncated).toBe(true);
    expect(result.dataUrl).toContain('data:image');
  });
});

type HelperListener = (
  request: unknown,
  sender: { id?: string; tab?: unknown } | undefined,
  sendResponse: (response: any) => void,
) => boolean | undefined;

function loadScreenshotHelper() {
  let listener: HelperListener | null = null;
  const chromeMock = {
    runtime: {
      id: 'ext-1',
      onMessage: {
        addListener: vi.fn((fn: HelperListener) => {
          listener = fn;
        }),
        removeListener: vi.fn(),
      },
    },
  };
  const source = fs.readFileSync(
    path.resolve(__dirname, '../inject-scripts/screenshot-helper.js'),
    'utf8',
  );
  new Function('chrome', source)(chromeMock);
  expect(typeof listener).toBe('function');
  return listener as unknown as HelperListener;
}

describe('wave4 screenshot-helper sender fail-closed and restore reporting', () => {
  it('rejects messages whose sender id is missing or foreign', () => {
    const listener = loadScreenshotHelper();
    const response = vi.fn();

    expect(listener({ action: 'chrome_screenshot_ping' }, undefined, response)).toBe(false);
    expect(listener({ action: 'chrome_screenshot_ping' }, { id: 'other-ext' }, response)).toBe(
      false,
    );
    expect(listener({ action: 'chrome_screenshot_ping' }, { id: 'ext-1', tab: {} }, response)).toBe(
      false,
    );
    expect(response).not.toHaveBeenCalled();
  });

  it('accepts a trusted sender (ping responds pong)', () => {
    const listener = loadScreenshotHelper();
    const response = vi.fn();

    expect(listener({ action: 'chrome_screenshot_ping' }, { id: 'ext-1' }, response)).toBe(false);
    expect(response).toHaveBeenCalledWith({ status: 'pong' });
  });

  it('surfaces restore failures instead of swallowing them', () => {
    const listener = loadScreenshotHelper();
    window.scrollTo = vi.fn(() => {
      throw new Error('scroll boom');
    }) as any;
    const response = vi.fn();

    const ret = listener(
      { action: 'resetPageAfterCapture', scrollX: 0, scrollY: 0 },
      { id: 'ext-1' },
      response,
    );

    expect(ret).toBe(false);
    expect(response).toHaveBeenCalledTimes(1);
    expect(response.mock.calls[0][0]).toMatchObject({ success: false });
    expect(String(response.mock.calls[0][0].error)).toContain('scroll boom');
  });
});

describe('wave4 screenshot-helper reinjection state reuse', () => {
  it('reuses the persisted style stack and overflow snapshot after reinjection', () => {
    delete (window as any).__mcpStyleStack;
    delete (window as any).__mcpOriginalOverflowStyle;
    document.documentElement.style.overflow = '';
    const originalScrollTo = window.scrollTo;
    window.scrollTo = vi.fn() as any;

    const footer = document.createElement('footer');
    footer.style.visibility = 'visible';
    document.body.appendChild(footer);

    loadScreenshotHelper();
    const firstStack = (window as any).__mcpStyleStack;
    expect(firstStack).toBeTruthy();
    firstStack.addFixed(footer, { visibility: 'hidden' });
    expect(footer.style.visibility).toBe('hidden');

    // Simulate the overflow snapshot recorded by a capture before the isolated
    // world was re-injected with a fresh helper instance.
    (window as any).__mcpOriginalOverflowStyle = 'auto';

    const listener = loadScreenshotHelper();
    expect((window as any).__mcpStyleStack).toBe(firstStack);

    const response = vi.fn();
    const ret = listener(
      { action: 'resetPageAfterCapture', scrollX: 0, scrollY: 0 },
      { id: 'ext-1' },
      response,
    );

    expect(ret).toBe(false);
    expect(response).toHaveBeenCalledWith({ success: true });
    expect(footer.style.visibility).toBe('visible');
    expect(document.documentElement.style.overflow).toBe('auto');

    footer.remove();
    document.documentElement.style.overflow = '';
    window.scrollTo = originalScrollTo;
    delete (window as any).__mcpStyleStack;
    delete (window as any).__mcpOriginalOverflowStyle;
  });
});
