import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCREENSHOT_MAX_DIMENSION,
  DEFAULT_SCREENSHOT_MAX_PIXELS,
  fitScreenshotToBudget,
} from '../entrypoints/background/tools/browser/screenshot';
import {
  hasBlackBars,
  normalizeImageToCssDimensions,
  readImageDataUrlDimensions,
} from '../entrypoints/background/tools/browser/screenshot-image';

describe('screenshot vision sizing', () => {
  it.each([
    ['landscape', 1920, 1080, 1429, 804],
    ['portrait', 1000, 1600, 847, 1356],
    ['ultrawide', 3440, 1440, 1568, 656],
  ])(
    'preserves aspect ratio for %s viewports',
    (_label, width, height, expectedWidth, expectedHeight) => {
      const fitted = fitScreenshotToBudget(width, height);

      expect(fitted).toMatchObject({ width: expectedWidth, height: expectedHeight });
      expect(fitted.width).toBeLessThanOrEqual(DEFAULT_SCREENSHOT_MAX_DIMENSION);
      expect(fitted.height).toBeLessThanOrEqual(DEFAULT_SCREENSHOT_MAX_DIMENSION);
      expect(fitted.width * fitted.height).toBeLessThanOrEqual(DEFAULT_SCREENSHOT_MAX_PIXELS);
      expect(fitted.width / fitted.height).toBeCloseTo(width / height, 2);
    },
  );

  it('never upscales a small viewport', () => {
    expect(fitScreenshotToBudget(800, 600)).toEqual({ width: 800, height: 600, scale: 1 });
  });

  it('stays within the pixel budget when a viewport is only slightly over it', () => {
    const fitted = fitScreenshotToBudget(743, 1548);

    expect(fitted).toMatchObject({ width: 742, height: 1547 });
    expect(fitted.width * fitted.height).toBeLessThanOrEqual(DEFAULT_SCREENSHOT_MAX_PIXELS);
  });

  it('honors high clarity and explicit budgets', () => {
    expect(fitScreenshotToBudget(1920, 1080, { highClarity: true })).toMatchObject({
      width: 1920,
      height: 1080,
    });
    expect(fitScreenshotToBudget(1920, 1080, { maxDimension: 768 })).toMatchObject({
      width: 768,
      height: 432,
    });
    expect(fitScreenshotToBudget(1000, 1000, { maxPixels: 400_000 })).toMatchObject({
      width: 632,
      height: 632,
    });
    expect(fitScreenshotToBudget(1600, 900, { maxWidth: 640 })).toMatchObject({
      width: 640,
      height: 360,
    });
  });

  it('applies --resolution presets and dimension strings while keeping explicit overrides', () => {
    expect(fitScreenshotToBudget(1920, 1080, { resolution: 'low' })).toMatchObject({
      width: 1024,
      height: 576,
    });
    expect(fitScreenshotToBudget(3840, 2160, { resolution: 'high' })).toMatchObject({
      width: 2560,
      height: 1440,
    });
    expect(fitScreenshotToBudget(1920, 1080, { resolution: 'original' })).toMatchObject({
      width: 1920,
      height: 1080,
    });
    expect(fitScreenshotToBudget(1920, 1080, { resolution: '1280x720' })).toMatchObject({
      width: 1280,
      height: 720,
    });
    expect(fitScreenshotToBudget(1920, 1080, { resolution: 'low', maxWidth: 1600 })).toMatchObject({
      width: 1024,
      height: 576,
    });
    expect(
      fitScreenshotToBudget(1920, 1080, {
        resolution: 'low',
        maxDimension: 1920,
        maxPixels: 3_000_000,
      }),
    ).toMatchObject({
      width: 1920,
      height: 1080,
    });
  });

  it('reads PNG dimensions from header and skips decoding when size and MIME already match', async () => {
    // Minimal 1x1 valid PNG
    const png1x1 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    expect(readImageDataUrlDimensions(png1x1)).toEqual({
      mimeType: 'image/png',
      width: 1,
      height: 1,
    });
    const normalized = await normalizeImageToCssDimensions(png1x1, 1, 1, 'image/png');
    expect(normalized).toBe(png1x1);
  });

  it('does not flag uniformly dark pages as black-bar compositor glitches', async () => {
    const origCreateBitmap = globalThis.createImageBitmap;
    const origOffscreen = globalThis.OffscreenCanvas;
    const darkPixels = new Uint8ClampedArray(32 * 32 * 4);
    for (let i = 0; i < darkPixels.length; i += 4) {
      darkPixels[i] = 4;
      darkPixels[i + 1] = 4;
      darkPixels[i + 2] = 6;
      darkPixels[i + 3] = 255;
    }
    globalThis.createImageBitmap = (async () => ({ width: 800, height: 600, close() {} })) as any;
    globalThis.OffscreenCanvas = class {
      getContext() {
        return {
          drawImage() {},
          getImageData() {
            return { data: darkPixels };
          },
        };
      }
    } as any;
    try {
      const png1x1 =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      await expect(hasBlackBars(png1x1)).resolves.toBe(false);
    } finally {
      globalThis.createImageBitmap = origCreateBitmap;
      globalThis.OffscreenCanvas = origOffscreen;
    }
  });
});
