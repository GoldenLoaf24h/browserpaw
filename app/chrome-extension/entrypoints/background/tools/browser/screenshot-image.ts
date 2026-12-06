import {
  MAX_CANVAS_AREA,
  MAX_CANVAS_DIM,
  canvasToDataURL,
  createImageBitmapFromUrl,
} from '@/utils/image-utils';

export { MAX_CANVAS_AREA, MAX_CANVAS_DIM } from '@/utils/image-utils';

export const DEFAULT_SCREENSHOT_MAX_DIMENSION = 1568;
export const DEFAULT_SCREENSHOT_MAX_PIXELS = 1_150_000;

export interface BitmapCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Clamp a physical-pixel crop rectangle to the decoded bitmap bounds.
 * drawImage silently paints transparent pixels for out-of-bounds source
 * rectangles, so callers must validate before cropping.
 */
export function clampBitmapCropRect(
  rect: BitmapCropRect,
  bitmap: { width: number; height: number },
): BitmapCropRect {
  const bitmapWidth = Number(bitmap?.width);
  const bitmapHeight = Number(bitmap?.height);
  if (
    !Number.isFinite(bitmapWidth) ||
    !Number.isFinite(bitmapHeight) ||
    bitmapWidth <= 0 ||
    bitmapHeight <= 0
  ) {
    throw new Error('Cannot crop screenshot: captured bitmap has invalid dimensions');
  }
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height)
  ) {
    throw new Error('Cannot crop screenshot: crop rectangle contains non-finite values');
  }
  if (rect.width <= 0 || rect.height <= 0) {
    throw new Error('Cannot crop screenshot: crop rectangle has zero or negative size');
  }

  const left = Math.max(0, Math.min(bitmapWidth, Math.round(rect.x)));
  const top = Math.max(0, Math.min(bitmapHeight, Math.round(rect.y)));
  const right = Math.max(0, Math.min(bitmapWidth, Math.round(rect.x + rect.width)));
  const bottom = Math.max(0, Math.min(bitmapHeight, Math.round(rect.y + rect.height)));
  if (right <= left || bottom <= top) {
    throw new Error(
      `Cannot crop screenshot: crop rectangle (${rect.x},${rect.y},${rect.width}x${rect.height}) does not intersect the captured image (${bitmapWidth}x${bitmapHeight})`,
    );
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function clampCanvasDimensions(
  width: number,
  height: number,
): { width: number; height: number } {
  const safeW = typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : 1;
  const safeH = typeof height === 'number' && Number.isFinite(height) && height > 0 ? height : 1;
  let w = Math.max(1, Math.round(safeW));
  let h = Math.max(1, Math.round(safeH));
  if (w > MAX_CANVAS_DIM || h > MAX_CANVAS_DIM || w * h > MAX_CANVAS_AREA) {
    const dimScale = Math.min(MAX_CANVAS_DIM / w, MAX_CANVAS_DIM / h);
    const areaScale = Math.sqrt(MAX_CANVAS_AREA / (w * h));
    const scale = Math.min(dimScale, areaScale);
    w = Math.max(1, Math.floor(w * scale));
    h = Math.max(1, Math.floor(h * scale));
  }
  return { width: w, height: h };
}

export interface ScreenshotSizeBudget {
  maxWidth?: number;
  maxDimension?: number;
  maxPixels?: number;
  highClarity?: boolean;
}

/**
 * Fit screenshots to a vision-model budget while preserving aspect ratio.
 * The defaults track the conservative long-edge and total-pixel limits used by
 * current computer-use models; callers can request a larger or smaller budget.
 */
export function fitScreenshotToBudget(
  width: number,
  height: number,
  options: ScreenshotSizeBudget = {},
): { width: number; height: number; scale: number } {
  const sourceWidth = Number.isFinite(width) && width > 0 ? width : 1;
  const sourceHeight = Number.isFinite(height) && height > 0 ? height : 1;
  const positive = (value: number | undefined): number | undefined =>
    Number.isFinite(value) && (value as number) > 0 ? value : undefined;
  const maxWidth = positive(options.maxWidth);
  const maxDimension =
    positive(options.maxDimension) ??
    (options.highClarity === true ? undefined : DEFAULT_SCREENSHOT_MAX_DIMENSION);
  const maxPixels =
    positive(options.maxPixels) ??
    (options.highClarity === true ? undefined : DEFAULT_SCREENSHOT_MAX_PIXELS);

  let scale = 1;
  if (maxWidth !== undefined) scale = Math.min(scale, maxWidth / sourceWidth);
  if (maxDimension !== undefined) {
    scale = Math.min(scale, maxDimension / Math.max(sourceWidth, sourceHeight));
  }
  if (maxPixels !== undefined) {
    scale = Math.min(scale, Math.sqrt(maxPixels / (sourceWidth * sourceHeight)));
  }
  scale = Math.max(0.0001, Math.min(1, scale));

  // Floor rounding keeps every result at or below the requested pixel budget.
  const targetWidth = Math.max(1, Math.floor(sourceWidth * scale));
  const targetHeight = Math.max(1, Math.floor(sourceHeight * scale));
  return {
    width: targetWidth,
    height: targetHeight,
    scale: Math.min(1, targetWidth / sourceWidth, targetHeight / sourceHeight),
  };
}

/**
 * Normalizes an image data URL to exact CSS dimensions by scaling onto an OffscreenCanvas.
 * Eliminates physical coordinate drift across arbitrary display scaling (125%, 150%, 200%).
 */
export async function normalizeImageToCssDimensions(
  dataUrl: string,
  targetWidthCss: number,
  targetHeightCss: number,
  mimeType: string = 'image/jpeg',
  quality: number = 0.85,
): Promise<string> {
  if (typeof createImageBitmap === 'undefined' || typeof OffscreenCanvas === 'undefined') {
    return dataUrl;
  }
  try {
    const img = await createImageBitmapFromUrl(dataUrl);
    if (
      img.width === targetWidthCss &&
      img.height === targetHeightCss &&
      dataUrl.startsWith(`data:${mimeType}`)
    ) {
      return dataUrl;
    }
    const { width: boundedW, height: boundedH } = clampCanvasDimensions(
      targetWidthCss,
      targetHeightCss,
    );
    const canvas = new OffscreenCanvas(boundedW, boundedH);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Failed to get 2D context from OffscreenCanvas');
    ctx.drawImage(img, 0, 0, boundedW, boundedH);
    return await canvasToDataURL(canvas, mimeType, quality);
  } catch {
    return dataUrl;
  }
}

/**
 * Detect window-transition black bars (right/bottom edges fully near-black).
 * Samples 1px lines at the right and bottom edges; >92% black on EITHER edge
 * after activation means the compositor had not presented the real frame.
 */
export async function hasBlackBars(dataUrl: string): Promise<boolean> {
  let img: ImageBitmap | undefined;
  try {
    img = await createImageBitmapFromUrl(dataUrl);
    if (img.width < 64 || img.height < 64) return false;
    const samples = 48;
    const canvas = new OffscreenCanvas(samples, samples);
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    ctx.drawImage(img, 0, 0, samples, samples);
    const data = ctx.getImageData(0, 0, samples, samples).data;
    if (data.length < samples * samples * 4) return false;
    const isBlack = (x: number, y: number): boolean => {
      const offset = (y * samples + x) * 4;
      return data[offset] + data[offset + 1] + data[offset + 2] < 18;
    };
    let right = 0;
    let bottom = 0;
    for (let i = 0; i < samples; i++) {
      if (isBlack(samples - 1, i)) right++;
      if (isBlack(i, samples - 1)) bottom++;
    }
    return right / samples > 0.92 || bottom / samples > 0.92;
  } catch {
    return false;
  } finally {
    if (typeof (img as any)?.close === 'function') (img as any).close();
  }
}

export async function convertImageToPng(
  dataUrl: string,
  targetWidth?: number,
  targetHeight?: number,
): Promise<string | undefined> {
  const sourceMime = dataUrl.match(/^data:(image\/[^;]+);base64,/)?.[1];
  // Preserve captured PNG bytes exactly instead of needlessly re-encoding them.
  if (sourceMime === 'image/png') {
    return dataUrl;
  }
  if (typeof createImageBitmap === 'undefined' || typeof OffscreenCanvas === 'undefined') {
    return sourceMime === 'image/png' ? dataUrl : undefined;
  }
  try {
    const bitmap = await createImageBitmapFromUrl(dataUrl);
    try {
      const width = targetWidth ?? bitmap.width;
      const height = targetHeight ?? bitmap.height;
      const bounded = clampCanvasDimensions(width, height);
      const canvas = new OffscreenCanvas(bounded.width, bounded.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) return undefined;
      ctx.drawImage(bitmap, 0, 0, bounded.width, bounded.height);
      return await canvasToDataURL(canvas, 'image/png');
    } finally {
      if (typeof (bitmap as any).close === 'function') (bitmap as any).close();
    }
  } catch {
    return sourceMime === 'image/png' ? dataUrl : undefined;
  }
}
