import { describe, expect, it } from 'vitest';
import {
  ScreenshotRoiValidationError,
  resolveRoiCropRect,
} from '../entrypoints/background/tools/browser/screenshot-capture-modes';
import { clampBitmapCropRect } from '../entrypoints/background/tools/browser/screenshot-image';

const VIEWPORT = { width: 1280, height: 800 };

describe('wave4 resolveRoiCropRect rejects malformed regions instead of falling back', () => {
  it('resolves a valid [ymin, xmin, ymax, xmax] array into a viewport rect', () => {
    expect(resolveRoiCropRect([10, 20, 110, 220], VIEWPORT)).toEqual({
      x0: 20,
      y0: 10,
      x1: 220,
      y1: 110,
    });
  });

  it('rejects NaN and non-finite coordinates', () => {
    expect(() => resolveRoiCropRect([0, Number.NaN, 100, 200], VIEWPORT)).toThrow(
      ScreenshotRoiValidationError,
    );
    expect(() => resolveRoiCropRect([0, 0, Number.POSITIVE_INFINITY, 200], VIEWPORT)).toThrow(
      /finite number/i,
    );
  });

  it('rejects negative coordinates', () => {
    expect(() => resolveRoiCropRect([-10, 0, 100, 200], VIEWPORT)).toThrow(/must not be negative/i);
    expect(() => resolveRoiCropRect({ x0: 0, y0: 0, x1: -5, y1: 20 }, VIEWPORT)).toThrow(
      ScreenshotRoiValidationError,
    );
  });

  it('rejects arrays that are not exactly four numbers', () => {
    expect(() => resolveRoiCropRect([0, 0, 100], VIEWPORT)).toThrow(/exactly four/i);
  });

  it('rejects zero-area regions', () => {
    expect(() => resolveRoiCropRect({ x0: 50, y0: 50, x1: 50, y1: 60 }, VIEWPORT)).toThrow(
      /positive width/i,
    );
  });

  it('rejects regions that are entirely outside the viewport', () => {
    expect(() => resolveRoiCropRect({ x0: 2000, y0: 2000, x1: 2100, y1: 2100 }, VIEWPORT)).toThrow(
      /does not intersect/i,
    );
  });

  it('rejects invalid viewport dimensions', () => {
    expect(() => resolveRoiCropRect([0, 0, 10, 10], { width: Number.NaN, height: 800 })).toThrow(
      /invalid viewport/i,
    );
  });
});

describe('wave4 clampBitmapCropRect bounds the crop against the decoded bitmap', () => {
  const bitmap = { width: 100, height: 100 };

  it('clamps a crop that overhangs the top-left corner', () => {
    expect(clampBitmapCropRect({ x: -10, y: -10, width: 50, height: 50 }, bitmap)).toEqual({
      x: 0,
      y: 0,
      width: 40,
      height: 40,
    });
  });

  it('clamps a crop that overhangs the bottom-right corner', () => {
    expect(clampBitmapCropRect({ x: 80, y: 80, width: 50, height: 50 }, bitmap)).toEqual({
      x: 80,
      y: 80,
      width: 20,
      height: 20,
    });
  });

  it('throws when the crop is entirely outside the bitmap', () => {
    expect(() => clampBitmapCropRect({ x: 200, y: 200, width: 50, height: 50 }, bitmap)).toThrow(
      /does not intersect/i,
    );
  });

  it('throws on non-finite crop values', () => {
    expect(() =>
      clampBitmapCropRect({ x: Number.NaN, y: 0, width: 10, height: 10 }, bitmap),
    ).toThrow(/non-finite/i);
  });

  it('throws on zero or negative crop sizes', () => {
    expect(() => clampBitmapCropRect({ x: 0, y: 0, width: 0, height: 10 }, bitmap)).toThrow(
      /zero or negative/i,
    );
  });

  it('throws when the bitmap has invalid dimensions', () => {
    expect(() =>
      clampBitmapCropRect({ x: 0, y: 0, width: 10, height: 10 }, { width: 0, height: 100 }),
    ).toThrow(/invalid dimensions/i);
  });
});
