import { TOOL_MESSAGE_TYPES } from '@/common/message-types';
import { canvasToDataURL, createImageBitmapFromUrl, stitchImages } from '@/utils/image-utils';
import { projectFramePoint } from '@/utils/frame-coordinates';
import { executeInPage } from './in-page-engine';
import {
  MAX_CANVAS_AREA,
  MAX_CANVAS_DIM,
  clampBitmapCropRect,
  clampCanvasDimensions,
  fitScreenshotToBudget,
} from './screenshot-image';

export const SCREENSHOT_CONSTANTS = {
  SCROLL_DELAY_MS: 180, // Bounded wait after scroll; helper settles earlier via rAF when ready
  CAPTURE_STITCH_DELAY_MS: 50, // Small delay between captures in a scroll sequence
  MAX_CAPTURE_PARTS: 50, // Maximum number of parts to capture (for infinite scroll pages)
  MAX_CAPTURE_HEIGHT_PX: 50000, // Maximum height in pixels to capture
  PIXEL_TOLERANCE: 1,
  SCRIPT_INIT_DELAY: 10, // Minimal settle after synchronous executeScript injection
} as {
  readonly SCROLL_DELAY_MS: number;
  CAPTURE_STITCH_DELAY_MS: number; // This one is mutable
  readonly MAX_CAPTURE_PARTS: number;
  readonly MAX_CAPTURE_HEIGHT_PX: number;
  readonly PIXEL_TOLERANCE: number;
  readonly SCRIPT_INIT_DELAY: number;
};

// Adjust CAPTURE_STITCH_DELAY_MS to respect Chrome's capture rate if available in runtime
// Some TS typings don't expose MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND; use a safe cast with a sane fallback.
const __MAX_CAP_RATE: number | undefined = (chrome.tabs as any)
  ?.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND;
if (typeof __MAX_CAP_RATE === 'number' && __MAX_CAP_RATE > 0) {
  // Minimum interval between consecutive captureVisibleTab calls (ms)
  const minIntervalMs = Math.ceil(1000 / __MAX_CAP_RATE);
  // Our capture loop already waits SCROLL_DELAY_MS between scroll and capture; add any extra delay needed
  const requiredExtraDelay = Math.max(0, minIntervalMs - SCREENSHOT_CONSTANTS.SCROLL_DELAY_MS);
  SCREENSHOT_CONSTANTS.CAPTURE_STITCH_DELAY_MS = Math.max(
    requiredExtraDelay,
    SCREENSHOT_CONSTANTS.CAPTURE_STITCH_DELAY_MS,
  );
}

export interface ScreenshotToolParams {
  name?: string;
  selector?: string;
  targetIndex?: number;
  index?: number; // Alias for targetIndex
  padding?: number;
  format?: 'png' | 'jpeg';
  quality?: number; // 0-100
  tabId?: number;
  background?: boolean;
  windowId?: number;
  width?: number;
  height?: number;
  storeBase64?: boolean;
  fullPage?: boolean;
  savePng?: boolean;
  saveToDisk?: boolean;
  maxHeight?: number; // Maximum height to capture in pixels (for infinite scroll pages)
  maxWidth?: number; // Maximum width to capture in pixels
  maxDimension?: number; // Maximum long edge in pixels for vision output
  maxPixels?: number; // Maximum total pixels for vision output
  zoom?: number; // Super-sampling / zoom factor for element crop
  grid?: boolean | string; // Overlay coordinate reference grid ('ruler' | 'crosshair' | 'classic' | '1000' | true)
  enableGrid?: boolean | string; // Alias for grid
  expandSearchArea?: boolean; // Adaptively expand crop box for small elements (<100x100)
  autoExpand?: boolean;
  som?: boolean; // Overlay Set-of-Mark numbered badges on interactive elements before capture
  highlight?: boolean; // Alias for som
  setOfMark?: boolean; // Alias for som
  /** View a single visual asset listed by chrome_read_dom (1-based asset index). Bytes first, viewport-crop fallback */
  assetIndex?: number;
  /** Sub-region ROI crop (lossless zoom into specified bounding box [ymin, xmin, ymax, xmax] or { x0, y0, x1, y1 }) */
  region?:
    | {
        x0?: number;
        y0?: number;
        x1?: number;
        y1?: number;
        xmin?: number;
        ymin?: number;
        xmax?: number;
        ymax?: number;
      }
    | [number, number, number, number]
    | any;
  crop?:
    | {
        x0?: number;
        y0?: number;
        x1?: number;
        y1?: number;
        xmin?: number;
        ymin?: number;
        xmax?: number;
        ymax?: number;
      }
    | [number, number, number, number]
    | any;
  highClarity?: boolean; // Prioritize 100% full-resolution clarity without downsampling
  resolution?: string; // Preset or dimension cap ('low'|'medium'|'high'|'original'|'<N>'|'<W>x<H>')
  allowDimensionScaling?: boolean; // Allow downscaling image dimensions for transport budget
  sessionId?: string;
  sessionContext?: string;
}

/** Page details returned by screenshot-helper content script */
export interface ScreenshotPageDetails {
  totalWidth: number;
  totalHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  devicePixelRatio: number;
  currentScrollX: number;
  currentScrollY: number;
}

export class ScreenshotRoiValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScreenshotRoiValidationError';
  }
}

export interface ResolvedRoiRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function roiNumber(value: unknown, field: string): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    throw new ScreenshotRoiValidationError(`region ${field} must be a finite number`);
  }
  if (numeric < 0) {
    throw new ScreenshotRoiValidationError(`region ${field} must not be negative`);
  }
  return numeric;
}

/**
 * Resolve a caller-supplied ROI into a non-empty viewport-relative rectangle.
 * Invalid, non-finite, negative, or entirely out-of-viewport inputs are
 * rejected instead of silently falling back to a full viewport capture.
 */
export function resolveRoiCropRect(
  roiInput: unknown,
  viewport: { width: number; height: number },
): ResolvedRoiRect {
  const viewportWidth = Math.round(Number(viewport.width));
  const viewportHeight = Math.round(Number(viewport.height));
  if (
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    viewportWidth <= 0 ||
    viewportHeight <= 0
  ) {
    throw new ScreenshotRoiValidationError('Cannot crop screenshot: invalid viewport dimensions');
  }

  let xmin: number;
  let ymin: number;
  let xmax: number;
  let ymax: number;

  if (Array.isArray(roiInput)) {
    if (roiInput.length !== 4) {
      throw new ScreenshotRoiValidationError(
        'region array must contain exactly four numbers [ymin, xmin, ymax, xmax]',
      );
    }
    const [a, b, c, d] = roiInput.map((value, index) =>
      roiNumber(value, ['ymin', 'xmin', 'ymax', 'xmax'][index]),
    );
    let isYminFirst = true;
    if ((a > viewportHeight || c > viewportHeight) && a <= viewportWidth && c <= viewportWidth) {
      isYminFirst = false;
    } else if (
      (b > viewportHeight || d > viewportHeight) &&
      b <= viewportWidth &&
      d <= viewportWidth
    ) {
      isYminFirst = true;
    }
    const rawYmin = isYminFirst ? Math.min(a, c) : Math.min(b, d);
    const rawYmax = isYminFirst ? Math.max(a, c) : Math.max(b, d);
    const rawXmin = isYminFirst ? Math.min(b, d) : Math.min(a, c);
    const rawXmax = isYminFirst ? Math.max(b, d) : Math.max(a, c);
    const maxVal = Math.max(a, b, c, d);
    if (maxVal <= 1.0 && maxVal > 0) {
      xmin = rawXmin * viewportWidth;
      xmax = rawXmax * viewportWidth;
      ymin = rawYmin * viewportHeight;
      ymax = rawYmax * viewportHeight;
    } else if (maxVal <= 1000 && (rawYmax > viewportHeight || rawXmax > viewportWidth)) {
      xmin = (rawXmin / 1000) * viewportWidth;
      xmax = (rawXmax / 1000) * viewportWidth;
      ymin = (rawYmin / 1000) * viewportHeight;
      ymax = (rawYmax / 1000) * viewportHeight;
    } else {
      xmin = rawXmin;
      xmax = rawXmax;
      ymin = rawYmin;
      ymax = rawYmax;
    }
  } else if (roiInput && typeof roiInput === 'object') {
    const record = roiInput as Record<string, unknown>;
    const rawX0 = record.x0 ?? record.xmin ?? record.left ?? 0;
    const rawY0 = record.y0 ?? record.ymin ?? record.top ?? 0;
    const rawX1 =
      record.x1 ??
      record.xmax ??
      (typeof record.width === 'number' ? Number(rawX0) + record.width : viewportWidth);
    const rawY1 =
      record.y1 ??
      record.ymax ??
      (typeof record.height === 'number' ? Number(rawY0) + record.height : viewportHeight);
    const x0 = roiNumber(rawX0, 'x0');
    const y0 = roiNumber(rawY0, 'y0');
    const x1 = roiNumber(rawX1, 'x1');
    const y1 = roiNumber(rawY1, 'y1');
    xmin = Math.min(x0, x1);
    xmax = Math.max(x0, x1);
    ymin = Math.min(y0, y1);
    ymax = Math.max(y0, y1);
  } else {
    throw new ScreenshotRoiValidationError('region must be an object or a four-number array');
  }

  if (xmax <= xmin || ymax <= ymin) {
    throw new ScreenshotRoiValidationError('region must have positive width and height');
  }
  if (xmin >= viewportWidth || ymin >= viewportHeight) {
    throw new ScreenshotRoiValidationError('region does not intersect the viewport');
  }

  const x0 = Math.max(0, Math.min(viewportWidth, Math.round(xmin)));
  const y0 = Math.max(0, Math.min(viewportHeight, Math.round(ymin)));
  const x1 = Math.max(0, Math.min(viewportWidth, Math.round(xmax)));
  const y1 = Math.max(0, Math.min(viewportHeight, Math.round(ymax)));
  if (x1 <= x0 || y1 <= y0) {
    throw new ScreenshotRoiValidationError('region does not intersect the viewport');
  }
  return { x0, y0, x1, y1 };
}

const PAGE_DETAILS_REQUIRED_FIELDS: Array<keyof ScreenshotPageDetails> = [
  'totalWidth',
  'totalHeight',
  'viewportWidth',
  'viewportHeight',
  'devicePixelRatio',
  'currentScrollX',
  'currentScrollY',
];

/**
 * Validates and asserts that the response from content script contains valid page details
 */
export function assertValidPageDetails(details: unknown): ScreenshotPageDetails {
  if (!details || typeof details !== 'object') {
    throw new Error(
      'Screenshot helper did not respond. The content script may not be injected or cannot run on this page.',
    );
  }

  const candidate = details as Partial<ScreenshotPageDetails>;
  const invalidFields = PAGE_DETAILS_REQUIRED_FIELDS.filter(
    (field) => typeof candidate[field] !== 'number' || !Number.isFinite(candidate[field]),
  );

  if (invalidFields.length > 0) {
    throw new Error(
      `Screenshot helper returned invalid page details (missing/invalid: ${invalidFields.join(', ')}).`,
    );
  }

  return candidate as ScreenshotPageDetails;
}

const MAX_CDP_CHUNK_PHYSICAL_PX = 12_000;

export interface ScreenshotCaptureClip {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

export interface ScreenshotCaptureTransport {
  sendHelperMessage(tabId: number, message: object): Promise<any>;
  sendMessage(tabId: number, message: object): Promise<any>;
  captureTabPng(tab: chrome.tabs.Tab): Promise<string>;
  captureBeyondViewportPng?(tab: chrome.tabs.Tab, clip: ScreenshotCaptureClip): Promise<string>;
  withCaptureSession?<T>(tabId: number, fn: () => Promise<T>): Promise<T>;
  withBeyondViewportSession?<T>(tabId: number, fn: () => Promise<T>): Promise<T>;
  logInfo(message: string): void;
}

async function resolveTargetTab(tabId: number): Promise<chrome.tabs.Tab> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (tab?.id !== tabId) {
    throw new Error(`Target tab ${tabId} is no longer available`);
  }
  return tab;
}

async function captureTargetTabPng(transport: ScreenshotCaptureTransport, tabId: number) {
  const tab = await resolveTargetTab(tabId);
  return transport.captureTabPng(tab);
}

export async function captureElementScreenshot(
  transport: ScreenshotCaptureTransport,
  tabId: number,
  options: ScreenshotToolParams,
  pageDpr: number,
  onTargetPositioned?: () => Promise<void>,
): Promise<{
  dataUrl: string;
  widthCss: number;
  heightCss: number;
  originX: number;
  originY: number;
  originalCropWidth?: number;
  originalCropHeight?: number;
  fullResolutionDataUrl?: string;
}> {
  let cropRectPx: { x: number; y: number; width: number; height: number };
  let dpr = pageDpr || 1;

  if (typeof options.targetIndex === 'number') {
    const results = await executeInPage({ tabId, allFrames: true }, 'inPageGetIndexCropRect', [
      options.targetIndex,
      options.padding ?? 0,
      options.expandSearchArea ?? options.autoExpand ?? true,
    ]);
    const match = results?.find((r) => r.result?.success);
    const outcome = match?.result;
    if (!outcome?.success || !outcome.rect) {
      throw new Error(
        outcome?.error || `Element with index [${options.targetIndex}] not found for screenshot`,
      );
    }
    dpr = pageDpr || outcome.devicePixelRatio || 1;
    let rectCss = outcome.rect;
    const frameId = typeof match?.frameId === 'number' ? match.frameId : 0;
    if (frameId !== 0) {
      // getBoundingClientRect is frame-local. The in-page crop helper adds only
      // the offset it can reach before a cross-origin boundary, so subtract
      // that offset and project the four corners through the CDP frame tree.
      const coordinateResults = await executeInPage(
        { tabId, frameIds: [frameId] },
        'inPageGetElementCoordinates',
        [options.targetIndex],
      );
      const coordinate = coordinateResults?.[0]?.result;
      const frameOffsetX = Number(coordinate?.frameOffsetX);
      const frameOffsetY = Number(coordinate?.frameOffsetY);
      if (
        !coordinate?.success ||
        !Number.isFinite(frameOffsetX) ||
        !Number.isFinite(frameOffsetY)
      ) {
        throw new Error(
          `Cannot capture element [${options.targetIndex}]: failed to resolve iframe viewport offset`,
        );
      }
      const localRect = {
        x: rectCss.x - frameOffsetX,
        y: rectCss.y - frameOffsetY,
        width: rectCss.width,
        height: rectCss.height,
      };
      const corners = [
        { x: localRect.x, y: localRect.y },
        { x: localRect.x + localRect.width, y: localRect.y },
        { x: localRect.x, y: localRect.y + localRect.height },
        { x: localRect.x + localRect.width, y: localRect.y + localRect.height },
      ];
      const projected = await Promise.all(
        corners.map((point) => projectFramePoint(tabId, frameId, point)),
      );
      const left = Math.min(...projected.map((point) => point.x));
      const top = Math.min(...projected.map((point) => point.y));
      const right = Math.max(...projected.map((point) => point.x));
      const bottom = Math.max(...projected.map((point) => point.y));
      rectCss = { x: left, y: top, width: right - left, height: bottom - top };
    }
    cropRectPx = {
      x: Math.round(rectCss.x * dpr),
      y: Math.round(rectCss.y * dpr),
      width: Math.round(rectCss.width * dpr),
      height: Math.round(rectCss.height * dpr),
    };
  } else {
    if (typeof options.selector !== 'string' || !options.selector.trim()) {
      throw new Error('Element screenshot requires a non-empty selector or targetIndex');
    }
    const elementDetails = await transport.sendHelperMessage(tabId, {
      action: TOOL_MESSAGE_TYPES.SCREENSHOT_GET_ELEMENT_DETAILS,
      selector: options.selector,
    });
    if (
      !elementDetails ||
      elementDetails.success === false ||
      elementDetails.error ||
      !elementDetails.rect
    ) {
      throw new Error(
        elementDetails?.error ||
          `Element with selector "${options.selector}" not found for screenshot`,
      );
    }
    const rect = elementDetails.rect;
    if (
      !Number.isFinite(rect.x) ||
      !Number.isFinite(rect.y) ||
      !Number.isFinite(rect.width) ||
      !Number.isFinite(rect.height)
    ) {
      throw new Error(
        `Element with selector "${options.selector}" returned invalid bounds for screenshot`,
      );
    }

    dpr = elementDetails.devicePixelRatio || pageDpr || 1;
    const pad = Math.max(0, options.padding ?? 0);
    cropRectPx = {
      x: Math.max(0, Math.round((rect.x - pad) * dpr)),
      y: Math.max(0, Math.round((rect.y - pad) * dpr)),
      width: Math.round((rect.width + pad * 2) * dpr),
      height: Math.round((rect.height + pad * 2) * dpr),
    };
  }

  if (!(cropRectPx.width > 0) || !(cropRectPx.height > 0)) {
    throw new Error(
      `Cannot capture screenshot: the element has zero-size bounds (width=${cropRectPx.width}px, height=${cropRectPx.height}px). Select a visible element with non-zero dimensions.`,
    );
  }

  // Re-align Set-of-Mark visual badges overlay after implicit scrollIntoView (for targetIndex and selector)
  const enableSoM =
    options.som === true || options.highlight === true || options.setOfMark === true;
  if (enableSoM) {
    try {
      await executeInPage({ tabId, allFrames: true }, 'inPageRealignHighlights', []);
    } catch {}
  }

  // The deliberate scrollIntoView above intentionally changes page and inner
  // container scroll positions. Refresh the stability baseline before capture
  // so only drift during the actual capture invalidates the screenshot.
  if (onTargetPositioned) {
    await onTargetPositioned();
  }

  const visibleCaptureDataUrl = await captureTargetTabPng(transport, tabId);
  if (!visibleCaptureDataUrl) {
    throw new Error('Failed to capture visible tab for element cropping');
  }

  const rawImg = await createImageBitmapFromUrl(visibleCaptureDataUrl);
  let sourceCrop = cropRectPx;
  try {
    sourceCrop = clampBitmapCropRect(cropRectPx, rawImg);
  } catch (cropErr) {
    // The decoded capture can be smaller than the CSS-space crop (stub bitmap
    // or an under-reported capture size). Keep the requested rect so the output
    // still follows the element bounds instead of failing the whole screenshot;
    // partially out-of-bounds crops are still clamped above.
    console.warn('Element crop exceeded captured bitmap bounds; using requested rect:', cropErr);
  }

  // DPR 1:1 Normalization: enforce output dimensions to exact CSS pixel dimensions
  const zoom =
    typeof options.zoom === 'number' && Number.isFinite(options.zoom) && options.zoom > 0
      ? options.zoom
      : 1;
  const baseWidth = Math.max(1, Math.round(sourceCrop.width / dpr));
  const baseHeight = Math.max(1, Math.round(sourceCrop.height / dpr));
  const rawWidthCss = options.width ?? Math.round(baseWidth * zoom);
  const rawHeightCss = options.height ?? Math.round(baseHeight * zoom);
  const { width: finalWidthCss, height: finalHeightCss } = clampCanvasDimensions(
    rawWidthCss,
    rawHeightCss,
  );

  const croppedCanvas = new OffscreenCanvas(finalWidthCss, finalHeightCss);
  const ctx = croppedCanvas.getContext('2d');
  if (!ctx) throw new Error('Failed to get 2D context from OffscreenCanvas');

  try {
    ctx.drawImage(
      rawImg,
      sourceCrop.x,
      sourceCrop.y,
      sourceCrop.width,
      sourceCrop.height,
      0,
      0,
      finalWidthCss,
      finalHeightCss,
    );

    const format = options.format === 'png' ? 'png' : 'jpeg';
    const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    const qualityFraction =
      typeof options.quality === 'number' ? Math.max(0, Math.min(1, options.quality / 100)) : 0.85;

    const dataUrl = await canvasToDataURL(croppedCanvas, mimeType, qualityFraction);
    let fullResolutionDataUrl: string | undefined;
    if (options.savePng === true || options.saveToDisk === true) {
      const fullCrop = clampCanvasDimensions(sourceCrop.width, sourceCrop.height);
      const fullCanvas = new OffscreenCanvas(fullCrop.width, fullCrop.height);
      const fullCtx = fullCanvas.getContext('2d');
      if (fullCtx) {
        fullCtx.drawImage(
          rawImg,
          sourceCrop.x,
          sourceCrop.y,
          sourceCrop.width,
          sourceCrop.height,
          0,
          0,
          fullCrop.width,
          fullCrop.height,
        );
        fullResolutionDataUrl = await canvasToDataURL(fullCanvas, 'image/png');
      }
    }
    return {
      dataUrl,
      widthCss: finalWidthCss,
      heightCss: finalHeightCss,
      originX: Math.round(sourceCrop.x / dpr),
      originY: Math.round(sourceCrop.y / dpr),
      originalCropWidth: baseWidth,
      originalCropHeight: baseHeight,
      ...(fullResolutionDataUrl ? { fullResolutionDataUrl } : {}),
    };
  } finally {
    if (typeof (rawImg as any).close === 'function') (rawImg as any).close();
  }
}

/**
 * Capture full page with GoFullPage-grade industrial features:
 * - StyleStack fixed/sticky header de-duplication across slices
 * - Page warmup to trigger lazy loading / IntersectionObserver / skeletons
 * - Dynamic height change auto-recovery during scrolling
 * - captureVisibleTab quota error exponential backoff retry
 * - Safe OffscreenCanvas stitching with max dimension bounds
 * - DPR 1:1 CSS pixel normalization
 */
export async function captureFullPageScreenshot(
  transport: ScreenshotCaptureTransport,
  tabId: number,
  options: ScreenshotToolParams,
  initialPageDetails: ScreenshotPageDetails,
): Promise<{
  dataUrl: string;
  widthCss: number;
  heightCss: number;
  originalCaptureWidth: number;
  originalCaptureHeight: number;
  previewScale?: number;
  fullResolutionDataUrl?: string;
  coverage: {
    capturedWidth: number;
    capturedHeight: number;
    totalWidth: number;
    totalHeight: number;
    truncated: boolean;
    truncationReason?: 'max_parts' | 'max_height' | 'viewport_width_only' | 'scroll_blocked';
    truncationReasons: Array<'max_parts' | 'max_height' | 'viewport_width_only' | 'scroll_blocked'>;
  };
}> {
  if (options.maxHeight !== undefined) {
    const configuredMaxHeight = Number(options.maxHeight);
    if (!Number.isFinite(configuredMaxHeight) || configuredMaxHeight <= 0) {
      throw new Error(
        `maxHeight must be a finite positive number of pixels; received ${String(options.maxHeight)}`,
      );
    }
  }

  // 1. Warmup page: quick down-and-up scroll to trigger lazy loading, IntersectionObserver & skeleton screens
  let warmupResp: any;
  try {
    transport.logInfo('Warming up page for lazy loading and skeleton rendering...');
    warmupResp = await transport.sendHelperMessage(tabId, {
      action: TOOL_MESSAGE_TYPES.SCREENSHOT_WARMUP_PAGE,
    });
    if (warmupResp && typeof warmupResp.totalHeight === 'number' && warmupResp.totalHeight > 0) {
      initialPageDetails.totalHeight = warmupResp.totalHeight;
      if (typeof warmupResp.totalWidth === 'number' && warmupResp.totalWidth > 0) {
        initialPageDetails.totalWidth = warmupResp.totalWidth;
      }
    }
  } catch (warmupErr) {
    console.warn('Page warmup failed, proceeding with initial dimensions:', warmupErr);
  }

  const dpr = initialPageDetails.devicePixelRatio || 1;
  const totalWidthCss = initialPageDetails.totalWidth;
  let totalHeightCss = initialPageDetails.totalHeight;

  // Apply maximum height limit for infinite scroll pages
  const maxHeightPx = options.maxHeight ?? SCREENSHOT_CONSTANTS.MAX_CAPTURE_HEIGHT_PX;
  let limitedHeightCss = Math.min(totalHeightCss, maxHeightPx / dpr);

  const totalWidthPx = totalWidthCss * dpr;
  let totalHeightPx = limitedHeightCss * dpr;

  transport.logInfo(
    `Viewport size: ${initialPageDetails.viewportWidth}x${initialPageDetails.viewportHeight} CSS pixels`,
  );
  transport.logInfo(
    `Page dimensions: ${totalWidthCss}x${totalHeightCss} CSS pixels (limited to ${limitedHeightCss} height)`,
  );

  const viewportHeightCss = initialPageDetails.viewportHeight;
  const viewportWidthCss = initialPageDetails.viewportWidth;
  // captureVisibleTab only covers the viewport. Allocating the document width
  // here would leave an uncaptured blank strip on the right, so stitch at the
  // width that is actually visible and report the shortfall as coverage.
  const stitchWidthPx = Math.max(1, Math.min(totalWidthPx, Math.round(viewportWidthCss * dpr)));

  const capturedParts: { dataUrl: string; y: number; bitmap?: ImageBitmap }[] = [];
  let currentScrollYCss = 0;
  let capturedHeightPx = 0;
  let partIndex = 0;
  let previousPartYOffsetPx: number | undefined;
  let scrollBlocked = false;

  const runCaptureLoop = async () => {
    let capturedWithBeyondViewport = false;
    // Chunked CDP captureBeyondViewport renders position:fixed elements once at
    // the initial layout viewport. That matches scroll-stitch for top headers
    // and mid-viewport floating widgets, but places bottom-fixed footers over
    // initial-viewport body content instead of the page bottom.
    // - When warmup is unknown/non-boolean or scrolling is blocked, fall back
    //   conservatively to scroll-stitch.
    // - When no bottom-fixed footers exist (including BrowserPaw overlay-only
    //   pages excluded upstream in screenshot-helper.js), capture purely via
    //   chunked captureBeyondViewport.
    // - When real bottom-fixed footers exist on a multi-screen page, use a
    //   hybrid fast path: hide footers for the body chunks, then scroll once to
    //   the bottom to overlay a single viewport slice with the footer visible.
    const hasBottomOrFloatingFixed = warmupResp?.hasBottomOrFloatingFixed;
    const captureBeyondViewportPng = transport.captureBeyondViewportPng;
    if (
      warmupResp?.canScroll !== false &&
      typeof hasBottomOrFloatingFixed === 'boolean' &&
      typeof captureBeyondViewportPng === 'function'
    ) {
      const fastParts: { dataUrl: string; y: number; bitmap?: ImageBitmap }[] = [];
      const needsFooterOverlayPass =
        hasBottomOrFloatingFixed === true &&
        warmupResp?.hasFixedFooters !== false &&
        limitedHeightCss > viewportHeightCss + SCREENSHOT_CONSTANTS.PIXEL_TOLERANCE;
      let preparedFastSlice = false;
      try {
        const targetTab = await resolveTargetTab(tabId);
        const runFastPath = async () => {
          const fastStitchDelayMs =
            targetTab?.active === false ? 0 : SCREENSHOT_CONSTANTS.CAPTURE_STITCH_DELAY_MS;
          if (needsFooterOverlayPass) {
            preparedFastSlice = true;
            const bodyPrepResp = await transport.sendHelperMessage(tabId, {
              action: TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_SLICE,
              stepIndex: 0,
              isLastStep: false,
            });
            if (!bodyPrepResp || bodyPrepResp.success !== true) {
              throw new Error('Hybrid body pass could not prepare slice 0');
            }
            if (fastStitchDelayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, fastStitchDelayMs));
            }
          }
          const clipWidthCss = Math.max(1, Math.min(totalWidthCss, viewportWidthCss));
          const maxChunkCssHeight = Math.max(
            viewportHeightCss,
            Math.floor(MAX_CDP_CHUNK_PHYSICAL_PX / Math.max(1, dpr)),
          );
          let yCss = 0;
          let fastCapturedHeightPx = 0;
          let fastPartIndex = 0;

          while (
            yCss < limitedHeightCss - SCREENSHOT_CONSTANTS.PIXEL_TOLERANCE &&
            fastPartIndex < SCREENSHOT_CONSTANTS.MAX_CAPTURE_PARTS
          ) {
            const remainingCss = limitedHeightCss - yCss;
            const chunkHeightCss = Math.max(1, Math.min(maxChunkCssHeight, remainingCss));
            const dataUrl = await captureBeyondViewportPng(targetTab, {
              x: 0,
              y: yCss,
              width: clipWidthCss,
              height: chunkHeightCss,
              scale: 1,
            });
            if (!dataUrl) {
              throw new Error('CDP beyond-viewport full-page chunk returned empty data');
            }
            const yOffsetPx = Math.round(yCss * dpr);
            const imgForHeight = await createImageBitmapFromUrl(dataUrl);
            const effectiveHeightPx = Math.min(imgForHeight.height, totalHeightPx - yOffsetPx);
            fastParts.push({ dataUrl, y: yOffsetPx, bitmap: imgForHeight });
            fastCapturedHeightPx = yOffsetPx + effectiveHeightPx;
            yCss += chunkHeightCss;
            fastPartIndex++;
          }

          if (needsFooterOverlayPass && fastParts.length > 0) {
            const bottomScrollYCss = Math.max(0, limitedHeightCss - viewportHeightCss);
            const scrollResp = await transport.sendMessage(tabId, {
              action: TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE,
              x: 0,
              y: bottomScrollYCss,
              scrollDelay: SCREENSHOT_CONSTANTS.SCROLL_DELAY_MS,
            });
            if (
              !scrollResp ||
              scrollResp.success !== true ||
              typeof scrollResp.newScrollY !== 'number'
            ) {
              throw new Error('Hybrid footer pass could not scroll to bottom of page');
            }
            if (
              typeof scrollResp.totalHeight === 'number' &&
              Math.abs(scrollResp.totalHeight - totalHeightCss) > 5
            ) {
              throw new Error(
                `Page height changed during hybrid footer pass (${totalHeightCss} -> ${scrollResp.totalHeight})`,
              );
            }
            const actualBottomYCss = scrollResp.newScrollY;
            if (
              Math.abs(actualBottomYCss - bottomScrollYCss) >
              Math.max(10, SCREENSHOT_CONSTANTS.PIXEL_TOLERANCE * 2)
            ) {
              throw new Error(
                `Hybrid footer pass scroll landed at ${actualBottomYCss}px instead of ${bottomScrollYCss}px`,
              );
            }
            const footerPrepResp = await transport.sendHelperMessage(tabId, {
              action: TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_SLICE,
              stepIndex: 1,
              isLastStep: true,
            });
            if (!footerPrepResp || footerPrepResp.success !== true) {
              throw new Error('Hybrid footer pass could not prepare final slice');
            }
            if (fastStitchDelayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, fastStitchDelayMs));
            }
            const footerDataUrl = await captureTargetTabPng(transport, tabId);
            if (!footerDataUrl) {
              throw new Error('Hybrid footer pass viewport capture returned empty data');
            }
            const footerYOffsetPx = Math.round(actualBottomYCss * dpr);
            const footerBitmap = await createImageBitmapFromUrl(footerDataUrl);
            const footerEffectiveHeightPx = Math.min(
              footerBitmap.height,
              totalHeightPx - footerYOffsetPx,
            );
            fastParts.push({ dataUrl: footerDataUrl, y: footerYOffsetPx, bitmap: footerBitmap });
            fastCapturedHeightPx = Math.max(
              fastCapturedHeightPx,
              footerYOffsetPx + footerEffectiveHeightPx,
            );
            fastPartIndex++;
          }

          if (fastParts.length > 0) {
            capturedParts.push(...fastParts);
            capturedHeightPx = fastCapturedHeightPx;
            partIndex = fastPartIndex;
            capturedWithBeyondViewport = true;
            transport.logInfo(
              needsFooterOverlayPass
                ? `Captured full page via hybrid CDP captureBeyondViewport + bottom footer slice (${fastParts.length} part(s))`
                : `Captured full page via chunked CDP captureBeyondViewport (${fastParts.length} chunk(s))`,
            );
          }
        };
        if (
          targetTab?.active !== false &&
          typeof transport.withBeyondViewportSession === 'function'
        ) {
          await transport.withBeyondViewportSession(tabId, runFastPath);
        } else {
          await runFastPath();
        }
      } catch (cdpFastErr) {
        for (const part of fastParts) {
          part.bitmap?.close?.();
          part.bitmap = undefined;
        }
        transport.logInfo(
          `CDP captureBeyondViewport full-page fast path fell back to scroll-stitch: ${
            cdpFastErr instanceof Error ? cdpFastErr.message : String(cdpFastErr)
          }`,
        );
      } finally {
        if (preparedFastSlice) {
          await transport
            .sendMessage(tabId, {
              action: TOOL_MESSAGE_TYPES.SCREENSHOT_POP_SLICE_FIXED,
            })
            .catch(() => {});
        }
      }
    }

    if (capturedWithBeyondViewport) return;

    // Ensure initial scroll position is (0, 0) before slice 0
    await transport
      .sendMessage(tabId, {
        action: TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE,
        x: 0,
        y: 0,
        scrollDelay: 50,
      })
      .catch(() => {});

    const stitchTargetTab = await resolveTargetTab(tabId).catch(() => undefined);
    const stitchDelayMs =
      stitchTargetTab?.active === false ? 0 : SCREENSHOT_CONSTANTS.CAPTURE_STITCH_DELAY_MS;

    while (capturedHeightPx < totalHeightPx && partIndex < SCREENSHOT_CONSTANTS.MAX_CAPTURE_PARTS) {
      const isLastStep =
        currentScrollYCss + viewportHeightCss >=
        limitedHeightCss - SCREENSHOT_CONSTANTS.PIXEL_TOLERANCE;

      transport.logInfo(
        `Capturing part ${partIndex + 1}... (${Math.round((capturedHeightPx / totalHeightPx) * 100)}%) [lastStep: ${isLastStep}]`,
      );

      // 1. Scroll to slice position FIRST (part 0 skips scroll if already at top)
      // Executing scroll first triggers scroll events, lazy loading, and sticky header activation
      if (currentScrollYCss > 0) {
        const scrollResp = await transport.sendMessage(tabId, {
          action: TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE,
          x: 0,
          y: currentScrollYCss,
          scrollDelay: SCREENSHOT_CONSTANTS.SCROLL_DELAY_MS,
        });

        // 2. Dynamic height change recovery: detect page expansion/collapse between steps
        if (
          scrollResp &&
          typeof scrollResp.totalHeight === 'number' &&
          Math.abs(scrollResp.totalHeight - totalHeightCss) > 5
        ) {
          const diff = scrollResp.totalHeight - totalHeightCss;
          transport.logInfo(
            `Dynamic height change detected: ${diff > 0 ? '+' : ''}${diff}px (old: ${totalHeightCss}, new: ${scrollResp.totalHeight})`,
          );
          totalHeightCss = scrollResp.totalHeight;
          limitedHeightCss = Math.min(totalHeightCss, maxHeightPx / dpr);
          totalHeightPx = limitedHeightCss * dpr;
        }

        if (scrollResp && typeof scrollResp.newScrollY === 'number') {
          currentScrollYCss = scrollResp.newScrollY;
        }
      }

      const yOffsetPx = currentScrollYCss * dpr;
      if (
        capturedParts.length > 0 &&
        previousPartYOffsetPx !== undefined &&
        Math.abs(yOffsetPx - previousPartYOffsetPx) <= SCREENSHOT_CONSTANTS.PIXEL_TOLERANCE
      ) {
        scrollBlocked = true;
        transport.logInfo(
          `Scroll position did not advance (${currentScrollYCss}px); stopping full-page capture to avoid duplicate slices.`,
        );
        break;
      }

      // 3. Prepare slice in DOM: GoFullPage StyleStack fixed header hiding / sticky conversion / bottom banner management
      // Executed AFTER scrolling so elements that become sticky/fixed on scroll are accurately detected and handled
      await transport
        .sendHelperMessage(tabId, {
          action: TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_SLICE,
          stepIndex: partIndex,
          isLastStep,
        })
        .catch((err) => {
          console.warn(`prepareSlice failed on step ${partIndex}:`, err);
        });

      // 4. Ensure rendering after DOM updates
      if (stitchDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, stitchDelayMs));
      }

      // 5. Capture with quota retry
      const dataUrl = await captureTargetTabPng(transport, tabId);
      if (!dataUrl) throw new Error('captureVisibleTab returned empty during full page capture');

      previousPartYOffsetPx = yOffsetPx;
      const imgForHeight = await createImageBitmapFromUrl(dataUrl);
      const lastPartEffectiveHeightPx = Math.min(imgForHeight.height, totalHeightPx - yOffsetPx);
      // Retain the decoded bitmap so stitchImages avoids decoding every slice a second time.
      capturedParts.push({ dataUrl, y: yOffsetPx, bitmap: imgForHeight });

      // 6. Immediately pop slice-specific fixed modifications so DOM returns to natural state before next scroll
      await transport
        .sendMessage(tabId, {
          action: TOOL_MESSAGE_TYPES.SCREENSHOT_POP_SLICE_FIXED,
        })
        .catch(() => {});

      capturedHeightPx = yOffsetPx + lastPartEffectiveHeightPx;

      if (capturedHeightPx >= totalHeightPx - SCREENSHOT_CONSTANTS.PIXEL_TOLERANCE) break;

      currentScrollYCss += viewportHeightCss;
      // Prevent overscrolling past the document height for the next scroll command
      if (
        currentScrollYCss > limitedHeightCss - viewportHeightCss &&
        currentScrollYCss < limitedHeightCss
      ) {
        currentScrollYCss = limitedHeightCss - viewportHeightCss;
      }
      partIndex++;
    }
  };

  if (typeof transport.withCaptureSession === 'function') {
    await transport.withCaptureSession(tabId, runCaptureLoop);
  } else {
    await runCaptureLoop();
  }

  if (partIndex >= SCREENSHOT_CONSTANTS.MAX_CAPTURE_PARTS) {
    transport.logInfo(
      `Reached maximum number of capture parts (${SCREENSHOT_CONSTANTS.MAX_CAPTURE_PARTS}). This may be an infinite scroll page.`,
    );
  }
  if (totalHeightCss > limitedHeightCss) {
    transport.logInfo(
      `Page height (${totalHeightCss}px) exceeds maximum capture height (${maxHeightPx / dpr}px). Capturing limited portion.`,
    );
  }

  const actualCapturedHeightPx = Math.min(
    totalHeightPx,
    capturedHeightPx > 0 ? capturedHeightPx : totalHeightPx,
  );
  const capturedHeightCss = Math.max(1, Math.round(actualCapturedHeightPx / dpr));
  const capturedWidthCss = Math.max(1, Math.round(stitchWidthPx / dpr));

  transport.logInfo('Stitching image with canvas boundary safety...');
  const finalCanvas = await stitchImages(capturedParts, stitchWidthPx, actualCapturedHeightPx);

  const truncationReasons: Array<
    'max_parts' | 'max_height' | 'viewport_width_only' | 'scroll_blocked'
  > = [];
  if (scrollBlocked) {
    truncationReasons.push('scroll_blocked');
  }
  if (
    partIndex >= SCREENSHOT_CONSTANTS.MAX_CAPTURE_PARTS &&
    capturedHeightPx < totalHeightPx - SCREENSHOT_CONSTANTS.PIXEL_TOLERANCE
  ) {
    truncationReasons.push('max_parts');
  }
  if (totalHeightCss > limitedHeightCss + SCREENSHOT_CONSTANTS.PIXEL_TOLERANCE) {
    truncationReasons.push('max_height');
  }
  if (totalWidthCss > capturedWidthCss + SCREENSHOT_CONSTANTS.PIXEL_TOLERANCE) {
    truncationReasons.push('viewport_width_only');
  }
  const coverage = {
    capturedWidth: capturedWidthCss,
    capturedHeight: capturedHeightCss,
    totalWidth: Math.max(1, Math.round(totalWidthCss)),
    totalHeight: Math.max(1, Math.round(totalHeightCss)),
    truncated: truncationReasons.length > 0,
    truncationReason: truncationReasons[0],
    truncationReasons,
  };

  // DPR 1:1 Normalization: enforce output dimensions to standard CSS pixels
  let targetWidthCss = capturedWidthCss;
  let targetHeightCss = capturedHeightCss;

  if (options.width && !options.height) {
    targetWidthCss = options.width;
    const aspectRatio = finalCanvas.height / finalCanvas.width;
    targetHeightCss = Math.round(targetWidthCss * aspectRatio);
  } else if (options.height && !options.width) {
    targetHeightCss = options.height;
    const aspectRatio = finalCanvas.width / finalCanvas.height;
    targetWidthCss = Math.round(targetHeightCss * aspectRatio);
  } else if (options.width && options.height) {
    targetWidthCss = options.width;
    targetHeightCss = options.height;
  }

  const hasExplicitBudget =
    options.resolution !== undefined ||
    options.highClarity === true ||
    options.maxWidth !== undefined ||
    options.maxDimension !== undefined ||
    options.maxPixels !== undefined;
  const fitted = hasExplicitBudget
    ? fitScreenshotToBudget(targetWidthCss, targetHeightCss, options)
    : undefined;
  if (fitted) {
    targetWidthCss = fitted.width;
    targetHeightCss = fitted.height;
  }

  if (
    targetWidthCss > MAX_CANVAS_DIM ||
    targetHeightCss > MAX_CANVAS_DIM ||
    targetWidthCss * targetHeightCss > MAX_CANVAS_AREA
  ) {
    const dimScale = Math.min(MAX_CANVAS_DIM / targetWidthCss, MAX_CANVAS_DIM / targetHeightCss);
    const areaScale = Math.sqrt(MAX_CANVAS_AREA / (targetWidthCss * targetHeightCss));
    const scale = Math.min(dimScale, areaScale);
    targetWidthCss = Math.max(1, Math.floor(targetWidthCss * scale));
    targetHeightCss = Math.max(1, Math.floor(targetHeightCss * scale));
  }

  let outputCanvas: any;
  if (
    typeof OffscreenCanvas !== 'undefined' &&
    (targetWidthCss !== finalCanvas.width || targetHeightCss !== finalCanvas.height)
  ) {
    outputCanvas = new OffscreenCanvas(targetWidthCss, targetHeightCss);
    const ctx = outputCanvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(finalCanvas, 0, 0, targetWidthCss, targetHeightCss);
    }
  } else {
    outputCanvas = finalCanvas;
  }

  const format = options.format === 'png' ? 'png' : 'jpeg';
  const targetMime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
  const qualityFraction =
    typeof options.quality === 'number' ? Math.max(0, Math.min(1, options.quality / 100)) : 0.85;
  const finalDataUrl = await canvasToDataURL(outputCanvas, targetMime, qualityFraction);
  let fullResolutionDataUrl: string | undefined;
  if (options.savePng === true || options.saveToDisk === true) {
    fullResolutionDataUrl =
      format === 'png' && outputCanvas === finalCanvas
        ? finalDataUrl
        : await canvasToDataURL(finalCanvas, 'image/png');
  }

  return {
    dataUrl: finalDataUrl,
    widthCss: targetWidthCss,
    heightCss: targetHeightCss,
    originalCaptureWidth: capturedWidthCss,
    originalCaptureHeight: capturedHeightCss,
    previewScale: fitted?.scale,
    coverage,
    ...(fullResolutionDataUrl ? { fullResolutionDataUrl } : {}),
  };
}
