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

function decodeBase64Prefix(base64: string, maxBytes: number): Uint8Array | null {
  try {
    const maxChars = Math.min(base64.length, Math.ceil(maxBytes / 3) * 4);
    const alignedChars = maxChars - (maxChars % 4);
    if (alignedChars < 4) return null;
    const slice = base64.slice(0, alignedChars);
    const atobFn = typeof globalThis.atob === 'function' ? globalThis.atob : undefined;
    if (atobFn) {
      const binary = atobFn(slice);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    }
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(slice, 'base64'));
    }
  } catch {
    return null;
  }
  return null;
}

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  // PNG signature (8 bytes) + IHDR length/type (8 bytes) + width (4) + height (4) = 24 bytes
  if (bytes.length < 24) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const width = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
  const height = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      continue;
    }
    if (offset + 2 > bytes.length) break;
    const segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
    if (segmentLength < 2) return null;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (offset + 7 > bytes.length) return null;
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += segmentLength;
  }
  return null;
}

/**
 * Reads pixel dimensions from a PNG or JPEG data URL header without decoding
 * the image onto a canvas. Returns null when the header is unrecognized or
 * truncated beyond the prefix window.
 */
export function readImageDataUrlDimensions(
  dataUrl: string,
): { mimeType: string; width: number; height: number } | null {
  const match = dataUrl.match(/^data:(image\/(?:png|jpe?g));base64,/i);
  if (!match) return null;
  const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const base64 = dataUrl.slice(match[0].length);
  if (!base64) return null;
  if (mimeType === 'image/png') {
    const bytes = decodeBase64Prefix(base64, 64);
    const dims = bytes ? parsePngDimensions(bytes) : null;
    return dims ? { mimeType, ...dims } : null;
  }
  const bytes = decodeBase64Prefix(base64, 16384);
  const dims = bytes ? parseJpegDimensions(bytes) : null;
  return dims ? { mimeType, ...dims } : null;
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
  resolution?: string;
}

/**
 * Resolve a user- or CLI-supplied `--resolution` preset (`low`, `medium`,
 * `high`, `original`/`full`, `<N>`, or `<W>x<H>`) into concrete pixel budgets.
 */
export function resolveScreenshotResolutionBudget(
  options: ScreenshotSizeBudget = {},
): ScreenshotSizeBudget {
  const raw = typeof options.resolution === 'string' ? options.resolution.trim().toLowerCase() : '';
  if (!raw) return options;

  let preset: ScreenshotSizeBudget = {};
  if (raw === 'low' || raw === 'compact') {
    preset = { maxDimension: 1024, maxPixels: 600_000 };
  } else if (raw === 'medium' || raw === 'balanced') {
    preset = {
      maxDimension: DEFAULT_SCREENSHOT_MAX_DIMENSION,
      maxPixels: DEFAULT_SCREENSHOT_MAX_PIXELS,
    };
  } else if (raw === 'high') {
    preset = { maxDimension: 2560, maxPixels: 3_686_400 };
  } else if (raw === 'original' || raw === 'full' || raw === 'native') {
    preset = { highClarity: true };
  } else {
    const rectMatch = /^(\d{2,5})\s*[x×*]\s*(\d{2,5})$/.exec(raw);
    if (rectMatch) {
      const w = Number(rectMatch[1]);
      const h = Number(rectMatch[2]);
      if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        preset = { maxWidth: w, maxDimension: Math.max(w, h), maxPixels: w * h };
      }
    } else if (/^\d{2,5}$/.test(raw)) {
      const dim = Number(raw);
      if (Number.isFinite(dim) && dim > 0) {
        preset = { maxDimension: dim, maxPixels: dim * dim };
      }
    }
  }

  return {
    ...preset,
    ...(options.maxWidth !== undefined ? { maxWidth: options.maxWidth } : {}),
    ...(options.maxDimension !== undefined ? { maxDimension: options.maxDimension } : {}),
    ...(options.maxPixels !== undefined ? { maxPixels: options.maxPixels } : {}),
    ...(options.highClarity !== undefined ? { highClarity: options.highClarity } : {}),
  };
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
  const resolved = resolveScreenshotResolutionBudget(options);
  const sourceWidth = Number.isFinite(width) && width > 0 ? width : 1;
  const sourceHeight = Number.isFinite(height) && height > 0 ? height : 1;
  const positive = (value: number | undefined): number | undefined =>
    Number.isFinite(value) && (value as number) > 0 ? value : undefined;
  const maxWidth = positive(resolved.maxWidth);
  const maxDimension =
    positive(resolved.maxDimension) ??
    (resolved.highClarity === true ? undefined : DEFAULT_SCREENSHOT_MAX_DIMENSION);
  const maxPixels =
    positive(resolved.maxPixels) ??
    (resolved.highClarity === true ? undefined : DEFAULT_SCREENSHOT_MAX_PIXELS);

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
  const normalizedMime = mimeType === 'image/jpg' ? 'image/jpeg' : mimeType;
  const header = readImageDataUrlDimensions(dataUrl);
  if (
    header &&
    header.mimeType === normalizedMime &&
    header.width === targetWidthCss &&
    header.height === targetHeightCss
  ) {
    return dataUrl;
  }
  if (typeof createImageBitmap === 'undefined' || typeof OffscreenCanvas === 'undefined') {
    return dataUrl;
  }
  let img: ImageBitmap | undefined;
  try {
    img = await createImageBitmapFromUrl(dataUrl);
    if (
      img.width === targetWidthCss &&
      img.height === targetHeightCss &&
      dataUrl.startsWith(`data:${normalizedMime}`)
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
    return await canvasToDataURL(canvas, normalizedMime, quality);
  } catch {
    return dataUrl;
  } finally {
    if (typeof (img as any)?.close === 'function') (img as any).close();
  }
}

/**
 * Detect window-transition black bars (right/bottom edges fully near-black).
 * Samples edges and interior; >92% black on EITHER edge without a matching
 * uniformly dark interior means the compositor had not presented the real frame.
 */
export async function hasBlackBars(dataUrl: string): Promise<boolean> {
  let img: ImageBitmap | undefined;
  try {
    img = await createImageBitmapFromUrl(dataUrl);
    if (img.width < 64 || img.height < 64) return false;
    const samples = 32;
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
    if (right / samples <= 0.92 && bottom / samples <= 0.92) return false;
    // Do not misclassify genuine dark/black pages as transition black bars.
    const start = Math.floor(samples * 0.25);
    const end = Math.ceil(samples * 0.75);
    let interiorOpaque = 0;
    let interiorDark = 0;
    for (let y = start; y < end; y++) {
      for (let x = start; x < end; x++) {
        const offset = (y * samples + x) * 4;
        if (data[offset + 3] >= 250) {
          interiorOpaque++;
          if (data[offset] + data[offset + 1] + data[offset + 2] < 18) interiorDark++;
        }
      }
    }
    if (interiorOpaque > 0 && interiorDark / interiorOpaque > 0.78) return false;
    return true;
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
