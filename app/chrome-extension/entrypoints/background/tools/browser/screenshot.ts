import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { projectFramePoint } from '@/utils/frame-coordinates';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES, formatErrorForAgent } from 'chrome-mcp-shared';
import { TOOL_MESSAGE_TYPES } from '@/common/message-types';
import {
  canvasToDataURL,
  createImageBitmapFromUrl,
  compressImage,
  overlayCoordinateGrid,
  smartCompressForTransport,
} from '../../../../utils/image-utils';
import { screenshotContextManager } from '@/utils/screenshot-context';
import {
  assertScreenshotCaptureStable,
  createScreenshotCapture,
  readScreenshotPageState,
  SCREENSHOT_CAPTURE_VALIDATION_BOUNDARY,
  type ScreenshotPageStateProbe,
} from '@/utils/screenshot-validity';
import { executeInPage } from './in-page-engine';
import { isRestrictedChromeUrl, logUnexpectedToolError } from '@/utils/restricted-url';
import { scrubUrl } from '@/utils/url-sanitizer';
import { DialogOpenedError, createDialogInterruptResponse } from '@/utils/race-cdp';
import { snapshotCacheManager } from '@/utils/snapshot-cache-manager';
import {
  SCREENSHOT_CONSTANTS,
  assertValidPageDetails,
  captureElementScreenshot,
  captureFullPageScreenshot,
  resolveRoiCropRect,
  type ScreenshotCaptureClip,
  type ScreenshotCaptureTransport,
  type ScreenshotPageDetails,
  type ScreenshotToolParams,
} from './screenshot-capture-modes';
import {
  clampBitmapCropRect,
  clampCanvasDimensions,
  convertImageToPng,
  fitScreenshotToBudget,
  hasBlackBars,
  normalizeImageToCssDimensions,
} from './screenshot-image';
import type {
  CdpPageCaptureScreenshotResult,
  CdpPageLayoutMetricsResult,
} from '@/utils/cdp-protocol-types';

export {
  DEFAULT_SCREENSHOT_MAX_DIMENSION,
  DEFAULT_SCREENSHOT_MAX_PIXELS,
  MAX_CANVAS_AREA,
  MAX_CANVAS_DIM,
  clampCanvasDimensions,
  fitScreenshotToBudget,
  normalizeImageToCssDimensions,
  type ScreenshotSizeBudget,
} from './screenshot-image';

const BACKGROUND_CAPTURE_WARMUP_TIMEOUT_MS = 1500;
const BACKGROUND_CAPTURE_RETRY_TIMEOUT_MS = 5000;
const BACKGROUND_BEYOND_CAPTURE_TIMEOUT_MS = 8000;
const ACTIVE_BEYOND_CAPTURE_TIMEOUT_MS = 10_000;
const BACKGROUND_SCREENCAST_CONTROL_TIMEOUT_MS = 1000;
const BACKGROUND_SCREENCAST_WAKEUP_PARAMS = {
  format: 'jpeg',
  quality: 10,
  maxWidth: 16,
  maxHeight: 16,
  everyNthFrame: 1,
} as const;

interface NativeFileOperationPayload {
  success?: boolean;
  filePath?: string;
  error?: string;
}

interface NativeFileOperationMessage {
  payload?: NativeFileOperationPayload;
}

interface ScreenshotCaptureResults {
  base64?: string | null;
  fileSaved: boolean;
  assetKind?: string;
  assetSrc?: string;
  assetSource?: string;
  assetFallbackReason?: string;
  roi?: { x0: number; y0: number; x1: number; y1: number; width: number; height: number };
  cdpCaptureWarmupRetry?: boolean;
  cdpCaptureWarning?: string;
  pageRestoreError?: string;
  filename?: string;
  fullPath?: string;
  savedTo?: string;
  savedMimeType?: string;
  downloadId?: number;
  saveError?: string;
}

interface ScreenshotHelperMessage {
  action: string;
  [key: string]: unknown;
}

interface ScreenshotHelperResponse {
  success?: boolean;
  error?: string;
  [key: string]: unknown;
}

class ScreenshotDomChangedError extends Error {
  constructor(
    message: string,
    readonly tabId: number,
    readonly state: ScreenshotPageStateProbe,
  ) {
    super(message);
  }
}
// Do not register global chrome.downloads.onDeterminingFilename listener to prevent conflicts with download managers (e.g. IDM)

/**
 * Saves screenshot base64 data to the system temporary directory via Native Messaging Host.
 * Strictly avoids polluting the user's personal Downloads folder.
 */
async function saveScreenshotToNativeTemp(
  base64Data: string,
  filename: string,
): Promise<{ filename?: string; fullPath?: string } | undefined> {
  try {
    const { sendFileOperationToNative, cancelFileOperation, ensureNativeConnected } =
      await import('../../native-host');
    if (typeof ensureNativeConnected === 'function') {
      await ensureNativeConnected('save_screenshot').catch(() => false);
    }
    const cleanBase64 = base64Data.replace(/^data:[^;]+;base64,/, '');

    const requestId = `screenshot-temp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // Full-page PNGs can be tens of megabytes; Native messaging is chunked.
    const timeoutMs = 60000;
    const resp = await new Promise<NativeFileOperationPayload | undefined>((resolve, reject) => {
      const timer = setTimeout(() => {
        cancelFileOperation(requestId);
        reject(new Error('Native temp save timed out'));
      }, timeoutMs);

      const ok = sendFileOperationToNative(
        {
          type: 'file_operation',
          requestId,
          payload: {
            action: 'prepareFile',
            base64Data: cleanBase64,
            fileName: filename,
          },
        },
        (message: NativeFileOperationMessage) => {
          clearTimeout(timer);
          resolve(message?.payload);
        },
      );

      if (!ok) {
        clearTimeout(timer);
        reject(new Error('Native host not connected'));
      }
    });

    if (resp && resp.success && resp.filePath) {
      return { filename, fullPath: resp.filePath };
    }
  } catch (err) {
    console.warn('saveScreenshotToNativeTemp failed, falling back:', err);
  }
  return undefined;
}
/**
 * Tool for capturing screenshots of web pages
 */
class ScreenshotTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.SCREENSHOT;

  /**
   * Execute screenshot operation
   */
  async execute(rawArgs: ScreenshotToolParams): Promise<ToolResult> {
    let retryState: ScreenshotPageStateProbe | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.capture(rawArgs, retryState);
      } catch (error) {
        if (!(error instanceof ScreenshotDomChangedError)) throw error;
        if (attempt === 2) {
          return createErrorResponse(
            JSON.stringify({
              status: 'blocked',
              code: 'screenshot_page_unstable',
              error: error.message,
            }),
          );
        }
        rawArgs = { ...rawArgs, tabId: error.tabId };
        retryState = error.state;
        // Only read-only capture is retried, after its cleanup has completed.
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
  }

  private async capture(
    rawArgs: ScreenshotToolParams,
    retryState?: ScreenshotPageStateProbe,
  ): Promise<ToolResult> {
    const targetIndex =
      typeof rawArgs.targetIndex === 'number'
        ? rawArgs.targetIndex
        : typeof rawArgs.index === 'number'
          ? rawArgs.index
          : undefined;
    const grid = rawArgs.grid ?? rawArgs.enableGrid;
    const som = rawArgs.som === true || rawArgs.highlight === true || rawArgs.setOfMark === true;
    const args: ScreenshotToolParams = {
      ...rawArgs,
      targetIndex,
      grid,
      som,
    };

    const {
      name = 'screenshot',
      selector,
      storeBase64 = false,
      fullPage = false,
      savePng = false,
      saveToDisk = false,
    } = args;
    // Legacy clients may still send "webp"; screenshots now only emit PNG/JPEG.
    const format: 'png' | 'jpeg' = args.format === 'png' ? 'png' : 'jpeg';
    args.format = format;
    const saveRequested =
      (savePng === true || saveToDisk === true || args.saveToDisk === true) &&
      args.savePng !== false &&
      args.saveToDisk !== false;

    console.log(`Starting screenshot with options:`, args);

    // Resolve target tab with Session Tab Affinity support
    const tab = await this.resolveAffinityTab({
      tabId: args.tabId,
      windowId: args.windowId,
      sessionId: args.sessionId || args.sessionContext,
    });

    // Check URL restrictions (shared with every content-script tool)
    if (isRestrictedChromeUrl(tab.url)) {
      return createErrorResponse(
        'Cannot capture special browser pages or web store pages due to security restrictions.',
      );
    }

    if (typeof tab.id === 'number') {
      const { cdpSessionManager } = await import('@/utils/cdp-session-manager');
      const existingDialog = cdpSessionManager.getPendingDialog(tab.id);
      if (existingDialog) {
        return createDialogInterruptResponse(new DialogOpenedError(existingDialog, 'before'));
      }
    }

    let finalImageDataUrl: string | undefined;
    let fullResolutionPngDataUrl: string | undefined;
    let finalImageWidthCss: number | undefined;
    let finalImageHeightCss: number | undefined;
    const results: ScreenshotCaptureResults = { base64: null, fileSaved: false };
    let originalScroll: { x: number; y: number } | null = null;
    let didPreparePage = false;
    const restorePreparedPage = async () => {
      const response = await this.sendToHelperWithRetry(tab.id!, {
        action: TOOL_MESSAGE_TYPES.SCREENSHOT_RESET_PAGE_AFTER_CAPTURE,
        ...(originalScroll ? { scrollX: originalScroll.x, scrollY: originalScroll.y } : {}),
      });
      if (response?.success !== true) {
        throw new Error(
          response?.error
            ? `Screenshot helper failed to restore page: ${response.error}`
            : 'Screenshot helper did not acknowledge page restoration',
        );
      }
      didPreparePage = false;
    };
    let didInjectSoM = false;
    let pageDetails: ScreenshotPageDetails | undefined;
    let captureViewport: { viewportWidth: number; viewportHeight: number } | undefined;
    let capturedDocWidth: number | undefined;
    let capturedDocHeight: number | undefined;
    let captureState: ScreenshotPageStateProbe | undefined;
    let captureDomRevision: number | undefined;
    let coordinateValidationSupported = false;
    let coordinateValidationUnsupportedReason: string | undefined;
    let pageStateProbeAvailable = true;
    let viewportScale = 1;
    let fullPagePreviewFitted = false;
    let captureMetadata:
      | {
          captureId: string;
          capturedAt: number;
          documentId: string;
          viewport: {
            width: number;
            height: number;
            dpr: number;
            scrollX: number;
            scrollY: number;
          };
          coordinateValidation:
            { supported: true; boundary: string } | { supported: false; reason: string };
        }
      | undefined;

    let elementCropOrigin: { x: number; y: number } | undefined;
    let elementOriginalCrop: { width?: number; height?: number } | undefined;
    const qualityFraction =
      typeof args.quality === 'number' ? Math.max(0, Math.min(1, args.quality / 100)) : 0.85;

    try {
      let preCaptureState: ScreenshotPageStateProbe | undefined;
      try {
        preCaptureState = await readScreenshotPageState(tab.id!);
      } catch {
        pageStateProbeAvailable = false;
      }

      if (retryState) {
        if (!preCaptureState)
          throw new Error('Failed to verify page identity before screenshot retry');
        assertScreenshotCaptureStable(retryState, preCaptureState);
      }

      const enableSoM = args.som === true || args.highlight === true || args.setOfMark === true;
      const unsupportedCaptureReason = fullPage
        ? 'Coordinate validation is unavailable for full-page screenshots'
        : selector || typeof args.targetIndex === 'number'
          ? 'Coordinate validation is unavailable for element screenshots'
          : typeof args.assetIndex === 'number'
            ? 'Coordinate validation is unavailable for asset screenshots'
            : args.region || args.crop
              ? 'Coordinate validation is unavailable for cropped screenshots'
              : enableSoM
                ? 'Coordinate validation is unavailable when Set-of-Mark overlays are enabled'
                : undefined;
      coordinateValidationSupported = !unsupportedCaptureReason && pageStateProbeAvailable;
      coordinateValidationUnsupportedReason =
        unsupportedCaptureReason ||
        (!pageStateProbeAvailable
          ? 'DOM mutation revision is unavailable for this page'
          : undefined);
      const preDomRevision = pageStateProbeAvailable ? preCaptureState?.domRevision : undefined;
      if (coordinateValidationSupported) {
        if (preDomRevision === undefined) {
          coordinateValidationSupported = false;
          coordinateValidationUnsupportedReason =
            'DOM mutation revision is unavailable for this page';
        }
      }
      if (enableSoM) {
        try {
          const somResults = await executeInPage(
            { tabId: tab.id!, allFrames: true },
            'inPageDOMPruner',
            [{ highlight: true }],
          );
          didInjectSoM = true;
        } catch (somErr) {
          console.warn('Failed to render Set-of-Mark badges for screenshot:', somErr);
        }
      }

      const background = args.background === true;
      const targetMimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';

      // === Path 0: named asset (from chrome_read_dom assets[]) ===
      // Primary: fetch real bytes in page (canvas toDataURL / img+bg fetch).
      // Fallback: crop the viewport capture by the asset rect.
      let assetHandled = false;
      if (typeof args.assetIndex === 'number') {
        const cachedSnap = tab.id ? snapshotCacheManager.getSnapshot(tab.id) : undefined;
        const route = cachedSnap?.valid ? cachedSnap.assetRoutes?.get(args.assetIndex) : undefined;
        if (!route) {
          return createErrorResponse(
            `Asset ${args.assetIndex} route not found in snapshot cache. Run browserpaw observe to refresh assets.`,
          );
        }
        const assetResults = await executeInPage(
          { tabId: tab.id!, frameIds: [route.frameId] },
          'inPageGetAssetImage',
          [route.localIndex + 1],
        );
        const asset = assetResults?.find((r) => r.frameId === route.frameId)?.result;
        if (!asset?.rect) {
          return createErrorResponse(
            asset?.reason ||
              `Asset ${args.assetIndex} not found. Run browserpaw observe to list assets.`,
          );
        }
        if (asset.dataUrl && asset.dataUrl.startsWith('data:')) {
          const img = await createImageBitmapFromUrl(asset.dataUrl);
          try {
            finalImageWidthCss = img.width;
            finalImageHeightCss = img.height;
            if (saveRequested) {
              fullResolutionPngDataUrl = await convertImageToPng(
                asset.dataUrl,
                img.width,
                img.height,
              );
            }
            finalImageDataUrl = await normalizeImageToCssDimensions(
              asset.dataUrl,
              img.width,
              img.height,
              targetMimeType,
              qualityFraction,
            );
          } finally {
            if (typeof img.close === 'function') img.close();
          }
          assetHandled = true;
          results.assetKind = asset.kind;
          results.assetSrc = scrubUrl(asset.src || '');
          results.assetSource = 'bytes';
        } else {
          // Match the bitmap's actual scale; capture providers can differ at the same DPR.
          const viewport = (
            await executeInPage({ tabId: tab.id! }, 'inPageGetScrollState', [])
          )?.[0]?.result;
          if (
            !viewport ||
            !Number.isFinite(viewport.viewportWidth) ||
            viewport.viewportWidth <= 0 ||
            !Number.isFinite(viewport.viewportHeight) ||
            viewport.viewportHeight <= 0
          ) {
            throw new Error('Invalid viewport dimensions for asset fallback');
          }
          captureViewport = viewport;
          originalScroll = { x: viewport.scrollX, y: viewport.scrollY };
          const pad = Math.max(0, args.padding ?? 0);
          const assetRect = asset.rect as { x: number; y: number; width: number; height: number };
          const corners = [
            { x: assetRect.x, y: assetRect.y },
            { x: assetRect.x + assetRect.width, y: assetRect.y },
            { x: assetRect.x, y: assetRect.y + assetRect.height },
            { x: assetRect.x + assetRect.width, y: assetRect.y + assetRect.height },
          ];
          const projected = await Promise.all(
            corners.map((point) => projectFramePoint(tab.id!, route.frameId, point)),
          );
          const assetX = Math.round(Math.min(...projected.map((point) => point.x)));
          const assetY = Math.round(Math.min(...projected.map((point) => point.y)));
          const assetRight = Math.max(...projected.map((point) => point.x));
          const assetBottom = Math.max(...projected.map((point) => point.y));
          const crop = {
            x: Math.max(0, assetX - pad),
            y: Math.max(0, assetY - pad),
            w: 0,
            h: 0,
          };
          crop.w = Math.min(viewport.viewportWidth, assetRight + pad) - crop.x;
          crop.h = Math.min(viewport.viewportHeight, assetBottom + pad) - crop.y;
          if (crop.w <= 0 || crop.h <= 0) throw new Error('Asset crop is outside viewport');
          const visibleDataUrl = await this.captureTabPng(tab);
          if (!visibleDataUrl)
            throw new Error('captureTabPng returned empty image (asset fallback)');
          const raw = await createImageBitmapFromUrl(visibleDataUrl);
          const scaleX = raw.width / viewport.viewportWidth;
          const scaleY = raw.height / viewport.viewportHeight;
          const sourceCrop = clampBitmapCropRect(
            {
              x: crop.x * scaleX,
              y: crop.y * scaleY,
              width: crop.w * scaleX,
              height: crop.h * scaleY,
            },
            raw,
          );
          const sourceCropWidthCss = Math.max(1, Math.round(sourceCrop.width / scaleX));
          const sourceCropHeightCss = Math.max(1, Math.round(sourceCrop.height / scaleY));
          const { width: cropW, height: cropH } = clampCanvasDimensions(
            sourceCropWidthCss,
            sourceCropHeightCss,
          );
          const cropped = new OffscreenCanvas(cropW, cropH);
          const cctx = cropped.getContext('2d');
          if (!cctx) throw new Error('OffscreenCanvas 2d context failed (asset fallback)');
          cctx.drawImage(
            raw,
            sourceCrop.x,
            sourceCrop.y,
            sourceCrop.width,
            sourceCrop.height,
            0,
            0,
            cropW,
            cropH,
          );
          finalImageDataUrl = await canvasToDataURL(cropped, targetMimeType, qualityFraction);
          if (saveRequested) {
            const fullCrop = clampCanvasDimensions(sourceCrop.width, sourceCrop.height);
            const fullCanvas = new OffscreenCanvas(fullCrop.width, fullCrop.height);
            const fullCtx = fullCanvas.getContext('2d');
            if (fullCtx) {
              fullCtx.drawImage(
                raw,
                sourceCrop.x,
                sourceCrop.y,
                sourceCrop.width,
                sourceCrop.height,
                0,
                0,
                fullCrop.width,
                fullCrop.height,
              );
              fullResolutionPngDataUrl = await canvasToDataURL(fullCanvas, 'image/png');
            }
          }
          if (typeof raw.close === 'function') raw.close();
          finalImageWidthCss = cropW;
          finalImageHeightCss = cropH;
          elementCropOrigin = {
            x: Math.round(sourceCrop.x / scaleX),
            y: Math.round(sourceCrop.y / scaleY),
          };
          elementOriginalCrop = {
            width: sourceCropWidthCss,
            height: sourceCropHeightCss,
          };
          assetHandled = true;
          results.assetKind = asset.kind;
          results.assetSrc = scrubUrl(asset.src || '');
          results.assetSource = 'viewport-crop';
          results.assetFallbackReason = asset.reason;
        }
      }

      // === Path -1: Sub-region ROI crop (lossless zoom / crop) ===
      const roiInput = args.region || args.crop;
      if (!assetHandled && roiInput) {
        const tabId = tab.id!;
        const { cdpSessionManager } = await import('@/utils/cdp-session-manager');
        await cdpSessionManager.withSession(tabId, 'screenshot-roi', async () => {
          const runRoi = async () => {
            const viewport = await this.readCdpViewportClip(tabId, tab.active === false);
            const crop = resolveRoiCropRect(roiInput, viewport);
            const width = crop.x1 - crop.x0;
            const height = crop.y1 - crop.y0;
            const cdpFormat = saveRequested || format === 'png' ? 'png' : 'jpeg';
            const cdpQuality =
              cdpFormat === 'jpeg' && typeof args.quality === 'number'
                ? Math.max(0, Math.min(100, Math.round(args.quality)))
                : 85;
            const roiParams = {
              format: cdpFormat,
              quality: cdpQuality,
              captureBeyondViewport: false,
              fromSurface: true,
              clip: {
                x: viewport.x + crop.x0,
                y: viewport.y + crop.y0,
                width,
                height,
                scale: 1,
              },
            };
            const shot: CdpPageCaptureScreenshotResult =
              tab.active === false
                ? await this.sendBoundedCaptureScreenshot(tabId, roiParams)
                : await cdpSessionManager.sendCommand<CdpPageCaptureScreenshotResult>(
                    tabId,
                    'Page.captureScreenshot',
                    roiParams,
                  );
            if (!shot?.data) throw new Error('ROI capture returned empty data');
            const rawDataUrl = `data:${shot.mimeType || targetMimeType};base64,${shot.data}`;
            if (saveRequested) {
              fullResolutionPngDataUrl = await convertImageToPng(rawDataUrl);
            }
            finalImageDataUrl = await normalizeImageToCssDimensions(
              rawDataUrl,
              width,
              height,
              targetMimeType,
              qualityFraction,
            );
            finalImageWidthCss = width;
            finalImageHeightCss = height;
            elementCropOrigin = { x: crop.x0, y: crop.y0 };
            elementOriginalCrop = { width, height };
            assetHandled = true;
            results.roi = { ...crop, width, height };
          };
          if (tab.active === false) {
            await this.withBackgroundCompositorWakeup(tabId, runRoi);
          } else {
            await runRoi();
          }
        });
      }

      // CDP path: simple viewport capture (no fullPage, no selector, no targetIndex, no som)
      const canUseCdpCapture =
        !assetHandled &&
        !fullPage &&
        !selector &&
        typeof args.targetIndex !== 'number' &&
        !enableSoM;

      // === Path 1: CDP viewport capture (no content script needed) ===
      if (canUseCdpCapture) {
        try {
          const tabId = tab.id!;
          const { cdpSessionManager } = await import('@/utils/cdp-session-manager');
          await cdpSessionManager.withSession(tabId, 'screenshot', async () => {
            // Wait two compositor frames so a just-activated/just-navigated
            // tab has presented its real content; otherwise captureScreenshot
            // races the window-transition frame and returns black bars. Run
            // Page.getLayoutMetrics in parallel to avoid an extra round-trip.
            const waitForSettle = async () => {
              try {
                if (tab.active) {
                  const frames = cdpSessionManager
                    .sendCommand(tabId, 'Runtime.evaluate', {
                      expression:
                        'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))',
                      awaitPromise: true,
                    })
                    .catch(() => {});
                  await Promise.race([frames, new Promise((r) => setTimeout(r, 300))]);
                } else {
                  await new Promise((r) => setTimeout(r, 25));
                }
              } catch (rafErr) {
                console.warn('rAF settle wait failed (capturing anyway):', rafErr);
              }
            };
            const [, metrics] = await Promise.all([
              waitForSettle(),
              cdpSessionManager.sendCommand<CdpPageLayoutMetricsResult>(
                tabId,
                'Page.getLayoutMetrics',
                {},
              ),
            ]);
            const viewport = metrics?.cssVisualViewport ||
              metrics?.cssLayoutViewport ||
              metrics?.layoutViewport ||
              metrics?.visualViewport || {
                clientWidth: 800,
                clientHeight: 600,
                pageX: 0,
                pageY: 0,
              };
            const cdpFormat = saveRequested || format === 'png' ? 'png' : 'jpeg';
            const cdpQuality =
              cdpFormat === 'jpeg' && typeof args.quality === 'number'
                ? Math.max(0, Math.min(100, Math.round(args.quality)))
                : cdpFormat === 'jpeg'
                  ? 80
                  : undefined;

            const clientWidth = Math.round(viewport.clientWidth || 800);
            const clientHeight = Math.round(viewport.clientHeight || 600);
            originalScroll = { x: viewport.pageX || 0, y: viewport.pageY || 0 };
            const previewSize = fitScreenshotToBudget(clientWidth, clientHeight, {
              maxWidth: args.maxWidth,
              maxDimension: args.maxDimension,
              maxPixels: args.maxPixels,
              highClarity: args.highClarity,
              resolution: args.resolution,
            });
            const knownDpr = preCaptureState?.dpr;
            const cdpClipScale =
              !saveRequested &&
              typeof knownDpr === 'number' &&
              Number.isFinite(knownDpr) &&
              knownDpr > 0
                ? Math.max(0.1, Math.min(1, previewSize.scale / knownDpr))
                : 1;

            const captureParams = {
              format: cdpFormat,
              quality: cdpQuality,
              captureBeyondViewport: false,
              fromSurface: true,
              clip: {
                x: viewport.pageX || 0,
                y: viewport.pageY || 0,
                width: clientWidth,
                height: clientHeight,
                scale: cdpClipScale,
              },
            };
            const shot: CdpPageCaptureScreenshotResult =
              tab.active === false
                ? await this.withBackgroundCompositorWakeup(tabId, () =>
                    this.sendBoundedCaptureScreenshot(tabId, captureParams, () => {
                      results.cdpCaptureWarmupRetry = true;
                    }),
                  )
                : await cdpSessionManager.sendCommand<CdpPageCaptureScreenshotResult>(
                    tabId,
                    'Page.captureScreenshot',
                    captureParams,
                  );
            const base64Data = typeof shot?.data === 'string' ? shot.data : '';
            if (!base64Data) {
              throw new Error('CDP Page.captureScreenshot returned empty data');
            }
            const rawDataUrl = `data:${shot.mimeType || targetMimeType};base64,${base64Data}`;
            if (saveRequested) {
              fullResolutionPngDataUrl = await convertImageToPng(rawDataUrl);
            }
            // Decode once into the final vision budget instead of CSS size and then scaling again.
            finalImageDataUrl = await normalizeImageToCssDimensions(
              rawDataUrl,
              previewSize.width,
              previewSize.height,
              targetMimeType,
              qualityFraction,
            );
            finalImageWidthCss = previewSize.width;
            finalImageHeightCss = previewSize.height;
            viewportScale = previewSize.scale;
            captureViewport = { viewportWidth: clientWidth, viewportHeight: clientHeight };
            if (await hasBlackBars(finalImageDataUrl)) {
              // Window-transition frame: wait two more presented frames and
              // retry exactly once before accepting the capture.
              await new Promise((r) => setTimeout(r, 250));
              try {
                // Background/minimized tabs can suspend animation frames indefinitely.
                if (tab.active) {
                  const frames = cdpSessionManager
                    .sendCommand(tabId, 'Runtime.evaluate', {
                      expression:
                        'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))',
                      awaitPromise: true,
                    })
                    .catch(() => {});
                  await Promise.race([frames, new Promise((r) => setTimeout(r, 300))]);
                }
              } catch {}
              const retryCapture = cdpSessionManager.sendCommand<CdpPageCaptureScreenshotResult>(
                tabId,
                'Page.captureScreenshot',
                {
                  format: cdpFormat,
                  quality: cdpQuality,
                  captureBeyondViewport: false,
                  fromSurface: true,
                  clip: {
                    x: viewport.pageX || 0,
                    y: viewport.pageY || 0,
                    width: clientWidth,
                    height: clientHeight,
                    scale: cdpClipScale,
                  },
                },
              );
              // Keep the first capture if an optional compositor retry stops acknowledging.
              let retryTimer: ReturnType<typeof setTimeout> | undefined;
              let retry: CdpPageCaptureScreenshotResult | null | undefined;
              try {
                retry = await Promise.race([
                  retryCapture,
                  new Promise<null>((resolve) => {
                    retryTimer = setTimeout(() => resolve(null), 1000);
                  }),
                ]);
              } finally {
                clearTimeout(retryTimer);
              }
              if (!retry)
                results.cdpCaptureWarning =
                  'Black-bar recapture exceeded 1000ms; using initial frame';
              const retryData = typeof retry?.data === 'string' ? retry.data : '';
              if (retryData) {
                finalImageDataUrl = await normalizeImageToCssDimensions(
                  `data:${retry?.mimeType || targetMimeType};base64,${retryData}`,
                  previewSize.width,
                  previewSize.height,
                  targetMimeType,
                  qualityFraction,
                );
              }
            }
          });
        } catch (e) {
          results.cdpCaptureWarning = e instanceof Error ? e.message : String(e);
          console.warn('CDP viewport capture failed, falling back to helper path:', e);
        }
      }

      // === Path 2: Helper-assisted capture (requires content script) ===
      if (!assetHandled && !finalImageDataUrl) {
        // Always inject helper when we need pageDetails
        await this.injectScreenshotHelper(tab.id!);
        await new Promise((resolve) => setTimeout(resolve, SCREENSHOT_CONSTANTS.SCRIPT_INIT_DELAY));

        // Hiding scrollbars changes the layout that viewport coordinates must describe.
        const skipPrepareForViewport =
          !fullPage && !selector && typeof args.targetIndex !== 'number';

        // Prepare page (hide scrollbars, handle fixed elements)
        // Helper messages can die with a stale listener after extension
        // reloads or renderer swaps. One re-inject + retry recovers them;
        // a second failure surfaces as the original error.
        if (!skipPrepareForViewport) {
          if (fullPage && preCaptureState) {
            originalScroll = { x: preCaptureState.scrollX, y: preCaptureState.scrollY };
          }
          didPreparePage = true;
          const prepareResp = await this.sendToHelperWithRetry(tab.id!, {
            action: TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_PAGE_FOR_CAPTURE,
            options: { fullPage },
          });
          if (!prepareResp || prepareResp.success !== true) {
            throw new Error(
              'Screenshot helper did not acknowledge page preparation. The content script may not be injected or cannot run on this page.',
            );
          }
        }

        // Get page details with validation
        const rawPageDetails = await this.sendToHelperWithRetry(tab.id!, {
          action: TOOL_MESSAGE_TYPES.SCREENSHOT_GET_PAGE_DETAILS,
        });
        pageDetails = assertValidPageDetails(rawPageDetails);
        originalScroll ??= { x: pageDetails.currentScrollX, y: pageDetails.currentScrollY };

        if (fullPage) {
          this.logInfo('Capturing full page...');
          const fullCapture = await this._captureFullPage(tab.id!, args, pageDetails);
          try {
            await restorePreparedPage();
          } catch (restoreErr) {
            const message = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
            results.pageRestoreError = message;
            console.error('Failed to restore page after full-page screenshot:', restoreErr);
          }
          finalImageDataUrl = fullCapture.dataUrl;
          finalImageWidthCss = fullCapture.widthCss;
          finalImageHeightCss = fullCapture.heightCss;
          capturedDocWidth = fullCapture.originalCaptureWidth;
          capturedDocHeight = fullCapture.originalCaptureHeight;
          viewportScale = fullCapture.previewScale ?? 1;
          fullPagePreviewFitted = fullCapture.previewScale !== undefined;
          fullResolutionPngDataUrl = fullCapture.fullResolutionDataUrl;
          Object.assign(results, fullCapture.coverage);
        } else if (selector || typeof args.targetIndex === 'number') {
          this.logInfo(`Capturing element (selector=${selector}, targetIndex=${args.targetIndex})`);
          const elementCapture = await this._captureElement(
            tab.id!,
            args,
            pageDetails.devicePixelRatio,
            async () => {
              if (!pageStateProbeAvailable) return;
              try {
                preCaptureState = await readScreenshotPageState(tab.id!);
              } catch (refreshErr) {
                pageStateProbeAvailable = false;
                preCaptureState = undefined;
                console.warn(
                  'Failed to refresh screenshot baseline after element scroll:',
                  refreshErr,
                );
              }
            },
          );
          finalImageDataUrl = elementCapture.dataUrl;
          finalImageWidthCss = elementCapture.widthCss;
          finalImageHeightCss = elementCapture.heightCss;
          elementCropOrigin = { x: elementCapture.originX, y: elementCapture.originY };
          elementOriginalCrop = {
            width: elementCapture.originalCropWidth,
            height: elementCapture.originalCropHeight,
          };
          fullResolutionPngDataUrl = elementCapture.fullResolutionDataUrl;
        } else {
          // Visible area only
          this.logInfo('Capturing visible area...');
          const rawVisibleDataUrl = await this.captureTabPngWithRetry(tab);
          if (!rawVisibleDataUrl) throw new Error('captureVisibleTab returned empty image');
          if (saveRequested) {
            fullResolutionPngDataUrl = await convertImageToPng(rawVisibleDataUrl);
          }
          // Enforce DPR 1:1 Normalization: resample from physical pixels to exact CSS viewport dimensions
          finalImageDataUrl = await normalizeImageToCssDimensions(
            rawVisibleDataUrl,
            pageDetails.viewportWidth,
            pageDetails.viewportHeight,
            targetMimeType,
            qualityFraction,
          );
          finalImageWidthCss = pageDetails.viewportWidth;
          finalImageHeightCss = pageDetails.viewportHeight;
        }
      }

      if (!finalImageDataUrl) {
        throw new Error('Failed to capture image data');
      }

      // Fit the model-facing preview to an aspect-ratio-preserving vision budget.
      if (
        !fullPagePreviewFitted &&
        finalImageWidthCss &&
        finalImageHeightCss &&
        finalImageDataUrl
      ) {
        const fitted = fitScreenshotToBudget(finalImageWidthCss, finalImageHeightCss, {
          maxWidth: args.maxWidth,
          maxDimension: args.maxDimension,
          maxPixels: args.maxPixels,
          highClarity: args.highClarity,
          resolution: args.resolution,
        });
        if (fitted.width !== finalImageWidthCss || fitted.height !== finalImageHeightCss) {
          const targetW = fitted.width;
          const targetH = fitted.height;
          try {
            const scaledUrl = await normalizeImageToCssDimensions(
              finalImageDataUrl,
              targetW,
              targetH,
              targetMimeType,
              qualityFraction,
            );
            if (scaledUrl && scaledUrl !== finalImageDataUrl) {
              finalImageDataUrl = scaledUrl;
              viewportScale = fitted.scale;
              finalImageWidthCss = targetW;
              finalImageHeightCss = targetH;
            }
          } catch (maxWErr) {
            console.warn('Failed to fit screenshot to vision budget:', maxWErr);
          }
        }
      }

      // 1.5. Coordinate reference grid overlay
      if ((args.grid === true || typeof args.grid === 'string') && finalImageDataUrl) {
        try {
          const gridStyle = typeof args.grid === 'string' ? args.grid : 'ruler';
          // Output canvas is 1:1 normalized to CSS pixels, so effective DPR is 1
          finalImageDataUrl = await overlayCoordinateGrid(
            finalImageDataUrl,
            1,
            100,
            targetMimeType,
            qualityFraction,
            {
              style:
                gridStyle === 'classic'
                  ? 'classic'
                  : gridStyle === 'crosshair'
                    ? 'crosshair'
                    : 'ruler',
              originX: elementCropOrigin?.x,
              originY: elementCropOrigin?.y,
              viewportScale,
              normalized1000: gridStyle === '1000',
            },
          );
        } catch (gridErr) {
          console.warn('Failed to overlay coordinate reference grid on screenshot:', gridErr);
        }
      }

      // 2. Process output
      if (finalImageDataUrl && preCaptureState) {
        if (pageStateProbeAvailable) {
          captureState = await readScreenshotPageState(tab.id!);
        }
        if (!captureState) {
          throw new Error('Failed to capture post-screenshot page state');
        }
        assertScreenshotCaptureStable(preCaptureState, captureState, {
          allowInnerWidthChange: fullPage,
        });
        if (coordinateValidationSupported) {
          if (captureState.observerInitializedNow) {
            coordinateValidationSupported = false;
            coordinateValidationUnsupportedReason =
              'DOM mutation observer continuity was lost during capture';
          } else if (preDomRevision === undefined || captureState.domRevision !== preDomRevision) {
            throw new ScreenshotDomChangedError(
              `DOM changed during screenshot capture: pre=${preDomRevision ?? 'unknown'} post=${captureState.domRevision}`,
              tab.id!,
              preCaptureState,
            );
          } else {
            captureDomRevision = captureState.domRevision;
          }
        }
      }

      {
        // Update the context used by screenshot-coordinate actions.
        try {
          if (typeof finalImageWidthCss === 'number' && typeof finalImageHeightCss === 'number') {
            let hostname = '';
            let origin = '';
            try {
              if (tab.url) {
                const parsed = new URL(tab.url);
                hostname = parsed.hostname;
                origin = parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
              }
            } catch {
              // ignore
            }
            // For element captures or ROI crops, keep crop bounds and origin offset
            const isRoiOrElement = Boolean(elementCropOrigin);
            const cropW =
              elementOriginalCrop?.width ?? (isRoiOrElement ? finalImageWidthCss : undefined);
            const cropH =
              elementOriginalCrop?.height ?? (isRoiOrElement ? finalImageHeightCss : undefined);
            const viewportWidth =
              captureState?.width ??
              pageDetails?.viewportWidth ??
              captureViewport?.viewportWidth ??
              finalImageWidthCss;
            const viewportHeight =
              captureState?.height ??
              pageDetails?.viewportHeight ??
              captureViewport?.viewportHeight ??
              finalImageHeightCss;
            const captureMode: 'viewport' | 'fullpage' | 'element' = isRoiOrElement
              ? 'element'
              : fullPage
                ? 'fullpage'
                : 'viewport';
            const scrollX = originalScroll?.x ?? pageDetails?.currentScrollX ?? 0;
            const scrollY = originalScroll?.y ?? pageDetails?.currentScrollY ?? 0;
            const docWidth =
              captureMode === 'fullpage'
                ? (capturedDocWidth ?? pageDetails?.totalWidth ?? finalImageWidthCss)
                : undefined;
            const docHeight =
              captureMode === 'fullpage'
                ? (capturedDocHeight ?? pageDetails?.totalHeight ?? finalImageHeightCss)
                : undefined;
            screenshotContextManager.setContext(tab.id!, {
              screenshotWidth: finalImageWidthCss,
              screenshotHeight: finalImageHeightCss,
              viewportWidth,
              viewportHeight,
              cropWidth: cropW,
              cropHeight: cropH,
              originX: elementCropOrigin?.x,
              originY: elementCropOrigin?.y,
              devicePixelRatio: captureState?.dpr,
              hostname,
              origin: origin || undefined,
              url: tab.url,
              documentId: captureState?.documentId,
              scrollX,
              scrollY,
              captureMode,
              docWidth,
              docHeight,
            });
          }
        } catch (e) {
          console.warn('Failed to set screenshot context:', e);
        }
      }

      if (saveRequested) {
        this.logInfo('Saving full-resolution PNG to temporary storage...');
        try {
          const outputPng =
            fullResolutionPngDataUrl ??
            (finalImageDataUrl ? await convertImageToPng(finalImageDataUrl) : undefined);
          if (!outputPng) {
            throw new Error('Could not encode a full-resolution PNG for saving');
          }
          const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
          const safeName = (name || 'screenshot').replace(/[^a-z0-9_-]/gi, '_');
          const filename = `${safeName}_${timestamp}.png`;
          const rawBase64 = outputPng.replace(/^data:[^;]+;base64,/, '');

          // Primary: save to system temporary directory via native messaging host (zero Downloads pollution)
          const tempSaved = await saveScreenshotToNativeTemp(rawBase64, filename);

          if (tempSaved && tempSaved.fullPath) {
            results.filename = tempSaved.filename;
            results.fullPath = tempSaved.fullPath;
            results.fileSaved = true;
            results.savedTo = 'system_temp';
            results.savedMimeType = 'image/png';
          } else if (typeof chrome !== 'undefined' && chrome.downloads?.download) {
            // Secondary fallback: only if native host is unreachable and user explicitly requested disk save
            const downloadId = await chrome.downloads.download({
              url: outputPng,
              filename: filename,
              saveAs: false,
              conflictAction: 'uniquify',
            });
            // filename specified directly in chrome.downloads.download

            results.downloadId = downloadId;
            results.filename = filename;
            results.fileSaved = true;
            results.savedTo = 'downloads';
            results.savedMimeType = 'image/png';

            try {
              await new Promise((resolve) => setTimeout(resolve, 100));
              const [downloadItem] = await chrome.downloads.search({ id: downloadId });
              if (downloadItem && downloadItem.filename) {
                results.fullPath = downloadItem.filename;
              }
            } catch (pathError) {
              console.warn('Could not get full file path:', pathError);
            }
          }
        } catch (error) {
          console.error('Error saving screenshot file:', error);
          results.saveError = String(error instanceof Error ? error.message : error);
        }
      }
    } catch (error) {
      if (error instanceof ScreenshotDomChangedError) throw error;
      logUnexpectedToolError('Error during screenshot execution:', error);
      return createErrorResponse(formatErrorForAgent(error, { context: 'Screenshot error' }));
    } finally {
      // 3. Reset page only if we prepared it
      if (didPreparePage) {
        try {
          await restorePreparedPage();
          delete results.pageRestoreError;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          results.pageRestoreError = message;
          console.error('Failed to reset page after screenshot:', err);
        }
      }

      // 4. Remove Set-of-Mark overlay if we injected it for screenshot
      if (didInjectSoM && tab.id) {
        try {
          const { inPageRemoveHighlights } = await import('./dom-indexer/highlights');
          await this.safeExecuteScript(tab.id, {
            target: { tabId: tab.id, allFrames: true },
            func: inPageRemoveHighlights,
          });
        } catch (err) {
          console.warn('Failed to remove Set-of-Mark highlights after screenshot:', err);
        }
      }
    }

    this.logInfo('Screenshot completed!');

    let finalBase64 =
      results.base64 ||
      (finalImageDataUrl ? finalImageDataUrl.replace(/^data:[^;]+;base64,/, '') : undefined);
    let finalMime: 'image/png' | 'image/jpeg' = format === 'png' ? 'image/png' : 'image/jpeg';
    let isThumbnailFinal = false;

    if (
      finalMime === 'image/jpeg' &&
      args.quality === undefined &&
      finalBase64 &&
      finalBase64.length > 450 * 1024 &&
      finalImageDataUrl
    ) {
      try {
        const isHighClarity =
          args.highClarity === true || fullPage === true || Boolean(results.roi);
        const maxBudget = fullPage
          ? args.highClarity
            ? 2000 * 1024
            : 1500 * 1024
          : args.highClarity
            ? 800 * 1024
            : 450 * 1024;
        const compressed = await smartCompressForTransport(finalImageDataUrl, {
          maxBytes: maxBudget,
          preferredFormat: finalMime,
          quality: isHighClarity ? 0.92 : qualityFraction,
          allowDimensionScaling:
            fullPage && !results.roi ? Boolean(args.allowDimensionScaling) : !isHighClarity,
        });
        finalBase64 = compressed.dataUrl.replace(/^data:[^;]+;base64,/, '');
        finalMime =
          compressed.mimeType === 'image/png'
            ? 'image/png'
            : compressed.mimeType === 'image/jpeg'
              ? 'image/jpeg'
              : finalMime;
        if (compressed.wasDownscaled) {
          isThumbnailFinal = true;
          finalImageWidthCss = compressed.width;
          finalImageHeightCss = compressed.height;
          if (tab.id) {
            const curCtx = screenshotContextManager.getContext(tab.id);
            if (curCtx) {
              screenshotContextManager.setContext(tab.id, {
                ...curCtx,
                screenshotWidth: compressed.width,
                screenshotHeight: compressed.height,
              });
            }
          }
        }
      } catch (smartErr) {
        // Fallback to legacy compressImage if smart transport compression encountered error
        try {
          const scaleRatio = Math.min(
            0.75,
            Math.max(0.2, Math.sqrt((350 * 1024) / finalBase64.length)),
          );
          const thumb = await compressImage(finalImageDataUrl, {
            scale: scaleRatio,
            quality: 0.75,
            format: finalMime,
          });
          const thumbBase64 = thumb.dataUrl.replace(/^data:image\/[^;]+;base64,/, '');
          if (thumbBase64.length < 800 * 1024) {
            finalBase64 = thumbBase64;
            finalMime = thumb.mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
            isThumbnailFinal = true;
          }
        } catch (thumbErr) {
          console.warn('Failed to generate preview thumbnail in final return:', thumbErr);
        }
      }
    }

    const finalContext = screenshotContextManager.getContext(tab.id!);
    if (captureState && finalContext) {
      const record = createScreenshotCapture({
        tabId: tab.id!,
        contextTimestamp: finalContext.timestamp,
        domRevision: captureDomRevision,
        coordinateValidationSupported,
        unsupportedReason: coordinateValidationUnsupportedReason,
        state: {
          ...captureState,
          dpr: captureState.dpr,
          scrollX: coordinateValidationSupported
            ? captureState.scrollX
            : (originalScroll?.x ?? captureState.scrollX),
          scrollY: coordinateValidationSupported
            ? captureState.scrollY
            : (originalScroll?.y ?? captureState.scrollY),
        },
      });
      captureMetadata = {
        captureId: record.captureId,
        capturedAt: record.capturedAt,
        documentId: record.documentId,
        viewport: {
          width: record.width,
          height: record.height,
          dpr: record.dpr,
          scrollX: record.scrollX,
          scrollY: record.scrollY,
        },
        coordinateValidation: coordinateValidationSupported
          ? {
              supported: true,
              boundary: SCREENSHOT_CAPTURE_VALIDATION_BOUNDARY,
            }
          : {
              supported: false,
              reason:
                coordinateValidationUnsupportedReason ||
                'Screenshot coordinate validation is unavailable',
            },
      };
    }

    delete results.base64;
    const base64Data = finalBase64;

    const returnContent: ToolResult['content'] = [
      {
        type: 'text',
        text: JSON.stringify({
          success: true,
          message: `Screenshot [${name}] captured successfully`,
          ...captureMetadata,
          tabId: tab.id,
          url: scrubUrl(tab.url || ''),
          name: name,
          format: finalMime === 'image/png' ? 'png' : 'jpeg',
          requestedFormat: format,
          quality: args.quality ?? (finalMime === 'image/jpeg' ? 85 : undefined),
          imageWidth: finalImageWidthCss,
          imageHeight: finalImageHeightCss,
          viewportWidth:
            pageDetails?.viewportWidth ?? captureViewport?.viewportWidth ?? finalImageWidthCss,
          viewportHeight:
            pageDetails?.viewportHeight ?? captureViewport?.viewportHeight ?? finalImageHeightCss,
          originX: elementCropOrigin?.x ?? 0,
          originY: elementCropOrigin?.y ?? 0,
          scaleFactor: (() => {
            const baseWidth =
              elementCropOrigin?.x !== undefined
                ? (elementOriginalCrop?.width ?? finalImageWidthCss ?? 1)
                : (pageDetails?.viewportWidth ??
                  captureViewport?.viewportWidth ??
                  captureState?.width ??
                  finalImageWidthCss ??
                  1);
            return Number.isFinite(baseWidth) && baseWidth > 0
              ? (finalImageWidthCss ?? baseWidth) / baseWidth
              : 1;
          })(),
          targetIndex: args.targetIndex,
          padding: args.padding,
          selector: args.selector,
          assetIndex: args.assetIndex,
          grid: Boolean(args.grid),
          somApplied: didInjectSoM,
          ...(storeBase64 === true ? { base64Data } : {}),
          ...results,
          ...(isThumbnailFinal
            ? {
                isThumbnail: true,
                warning:
                  'Payload exceeded 450KB safety budget. High-quality preview thumbnail returned inline; nothing written to disk (pass savePng to save explicitly).',
              }
            : {}),
        }),
      },
    ];

    if (finalBase64) {
      returnContent.push({
        type: 'image',
        data: finalBase64,
        mimeType: finalMime,
      });
    }

    return {
      content: returnContent,
      isError: false,
    };
  }

  /**
   * Log information
   */
  private logInfo(message: string) {
    console.log(`[Screenshot Tool] ${message}`);
  }

  /**
   * Capture specific element by selector or compact 1-based index
   */
  /**
   * Send a screenshot-helper message; on timeout/no-answer, re-inject the
   * helper once and retry (stale isolated-world listener after extension
   * reload is the common case).
   */
  private async sendToHelperWithRetry(
    tabId: number,
    message: object,
  ): Promise<ScreenshotHelperResponse> {
    const helperMessage = message as ScreenshotHelperMessage;
    const allFrames =
      helperMessage.action === TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_PAGE_FOR_CAPTURE ||
      helperMessage.action === TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_SLICE ||
      helperMessage.action === TOOL_MESSAGE_TYPES.SCREENSHOT_RESET_PAGE_AFTER_CAPTURE;
    const frames = allFrames ? await this.getScreenshotFrames(tabId) : [{ frameId: 0 }];
    const send = async () => {
      const settled = await Promise.allSettled(
        frames.map((frame) =>
          this.sendMessageToTab(
            tabId,
            helperMessage.action === TOOL_MESSAGE_TYPES.SCREENSHOT_RESET_PAGE_AFTER_CAPTURE &&
              frame.frameId !== 0
              ? { action: helperMessage.action }
              : message,
            frame.frameId,
          ),
        ),
      );
      // Let every frame settle before surfacing a failure: an early reject would
      // let the caller start the reset while other frames are still preparing,
      // and those late DOM mutations would survive into the next capture.
      const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (failed) throw failed.reason;
      return (
        settled[frames.findIndex((frame) => frame.frameId === 0)] as
          PromiseFulfilledResult<ScreenshotHelperResponse> | undefined
      )?.value;
    };
    try {
      const firstResult = await send();
      if (firstResult === undefined) {
        throw new Error(`screenshot helper returned no response for ${helperMessage.action}`);
      }
      return firstResult;
    } catch (firstErr) {
      console.warn(
        `screenshot helper no answer for ${helperMessage.action}; re-injecting once`,
        firstErr instanceof Error ? firstErr.message : firstErr,
      );
      await this.injectScreenshotHelper(tabId, true);
      await new Promise((resolve) => setTimeout(resolve, SCREENSHOT_CONSTANTS.SCRIPT_INIT_DELAY));
      const retriedResult = await send();
      if (retriedResult === undefined) {
        throw new Error(`screenshot helper returned no response for ${helperMessage.action}`);
      }
      return retriedResult;
    }
  }

  private async getScreenshotFrames(tabId: number) {
    const frames = await chrome.webNavigation?.getAllFrames?.({ tabId });
    return frames?.length
      ? frames.filter(
          (frame) =>
            (!frame.documentLifecycle || frame.documentLifecycle === 'active') &&
            !isRestrictedChromeUrl(frame.url),
        )
      : [{ frameId: 0 }];
  }

  private async injectScreenshotHelper(tabId: number, force = false): Promise<void> {
    const frames = await this.getScreenshotFrames(tabId);
    await Promise.all(
      frames.map((frame) =>
        // A main-frame pong cannot prove the helper is present in child frames.
        this.injectContentScript(
          tabId,
          ['inject-scripts/screenshot-helper.js'],
          force,
          'ISOLATED',
          true,
          [frame.frameId],
        ),
      ),
    );
  }

  private activeBackgroundCaptureCounts = new Map<
    number,
    { count: number; screencastStarted: boolean }
  >();

  private async withBackgroundCompositorWakeup<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
    const existing = this.activeBackgroundCaptureCounts.get(tabId);
    if (existing && existing.count > 0) {
      existing.count += 1;
      try {
        return await fn();
      } finally {
        existing.count -= 1;
        if (existing.count <= 0) this.activeBackgroundCaptureCounts.delete(tabId);
      }
    }

    const { cdpSessionManager } = await import('@/utils/cdp-session-manager');
    let screencastStarted = false;
    const state = { count: 1, screencastStarted: false };
    this.activeBackgroundCaptureCounts.set(tabId, state);
    try {
      try {
        await cdpSessionManager.sendDebuggerCommand(
          tabId,
          'Page.startScreencast',
          BACKGROUND_SCREENCAST_WAKEUP_PARAMS,
          BACKGROUND_SCREENCAST_CONTROL_TIMEOUT_MS,
        );
        screencastStarted = true;
        state.screencastStarted = true;
      } catch {
        // Best-effort compositor wake-up; continue with bounded capture if unavailable.
      }
      return await fn();
    } finally {
      state.count -= 1;
      if (state.count <= 0) this.activeBackgroundCaptureCounts.delete(tabId);
      if (screencastStarted) {
        await cdpSessionManager
          .sendDebuggerCommand(
            tabId,
            'Page.stopScreencast',
            {},
            BACKGROUND_SCREENCAST_CONTROL_TIMEOUT_MS,
          )
          .catch(() => {});
      }
    }
  }

  private async withFullPageCaptureSession<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (tab?.active !== false) {
      return fn();
    }
    const { cdpSessionManager } = await import('@/utils/cdp-session-manager');
    return cdpSessionManager.withSession(tabId, 'screenshot-fullpage', () =>
      this.withBackgroundCompositorWakeup(tabId, fn),
    );
  }

  private activeBeyondViewportSessionTabs = new Set<number>();

  private async withBeyondViewportCaptureSession<T>(
    tabId: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.activeBeyondViewportSessionTabs.has(tabId)) {
      return fn();
    }
    const { cdpSessionManager } = await import('@/utils/cdp-session-manager');
    this.activeBeyondViewportSessionTabs.add(tabId);
    try {
      return await cdpSessionManager.withSession(tabId, 'screenshot-fullpage-cdp', fn);
    } finally {
      this.activeBeyondViewportSessionTabs.delete(tabId);
    }
  }

  private async captureBeyondViewportPng(
    tab: chrome.tabs.Tab,
    clip: ScreenshotCaptureClip,
  ): Promise<string> {
    if (typeof tab.id !== 'number') {
      throw new Error('Cannot capture beyond viewport without a valid tab ID');
    }
    const tabId = tab.id;
    const isBackground = tab.active === false;
    const params = {
      format: 'png',
      captureBeyondViewport: true,
      fromSurface: true,
      clip,
    };
    const { cdpSessionManager } = await import('@/utils/cdp-session-manager');
    const runCapture = async () => {
      if (!isBackground) {
        return cdpSessionManager.sendDebuggerCommand(
          tabId,
          'Page.captureScreenshot',
          params,
          ACTIVE_BEYOND_CAPTURE_TIMEOUT_MS,
        );
      }
      if (this.activeBackgroundCaptureCounts.get(tabId)?.screencastStarted) {
        return cdpSessionManager.sendDebuggerCommand(
          tabId,
          'Page.captureScreenshot',
          params,
          BACKGROUND_BEYOND_CAPTURE_TIMEOUT_MS,
        );
      }
      return this.sendBoundedCaptureScreenshot(tabId, params);
    };

    const shot: CdpPageCaptureScreenshotResult =
      this.activeBackgroundCaptureCounts.has(tabId) ||
      this.activeBeyondViewportSessionTabs.has(tabId)
        ? await runCapture()
        : await cdpSessionManager.withSession(tabId, 'screenshot-fullpage-cdp', () =>
            isBackground ? this.withBackgroundCompositorWakeup(tabId, runCapture) : runCapture(),
          );
    if (!shot?.data) {
      throw new Error('CDP beyond-viewport captureScreenshot returned empty data');
    }
    await this.assertCaptureTargetStable(tab, false);
    return `data:image/png;base64,${shot.data}`;
  }

  private async sendBoundedCaptureScreenshot(
    tabId: number,
    params: Record<string, unknown>,
    onWarmupTimeout?: () => void,
  ): Promise<CdpPageCaptureScreenshotResult> {
    const { cdpSessionManager } = await import('@/utils/cdp-session-manager');
    try {
      return await cdpSessionManager.sendDebuggerCommand<CdpPageCaptureScreenshotResult>(
        tabId,
        'Page.captureScreenshot',
        params,
        BACKGROUND_CAPTURE_WARMUP_TIMEOUT_MS,
      );
    } catch (warmupError) {
      const message = warmupError instanceof Error ? warmupError.message : String(warmupError);
      if (!message.includes('CDP_SEND_TIMEOUT')) throw warmupError;
      onWarmupTimeout?.();
      return await cdpSessionManager.sendDebuggerCommand<CdpPageCaptureScreenshotResult>(
        tabId,
        'Page.captureScreenshot',
        params,
        BACKGROUND_CAPTURE_RETRY_TIMEOUT_MS,
      );
    }
  }

  private async readCdpViewportClip(tabId: number, bounded = true) {
    const { cdpSessionManager } = await import('@/utils/cdp-session-manager');
    const metrics = bounded
      ? await cdpSessionManager.sendDebuggerCommand<CdpPageLayoutMetricsResult>(
          tabId,
          'Page.getLayoutMetrics',
          {},
          1000,
        )
      : await cdpSessionManager.sendCommand<CdpPageLayoutMetricsResult>(
          tabId,
          'Page.getLayoutMetrics',
          {},
        );
    const viewport = metrics?.cssVisualViewport ?? metrics?.cssLayoutViewport;
    const width = Math.round(viewport?.clientWidth ?? 0);
    const height = Math.round(viewport?.clientHeight ?? 0);
    const x = Number(viewport?.pageX);
    const y = Number(viewport?.pageY);
    if (![width, height, x, y].every(Number.isFinite) || width <= 0 || height <= 0) {
      throw new Error(`Screenshot could not resolve CSS viewport metrics for tab ${tabId}`);
    }
    return { x, y, width, height, scale: 1 };
  }

  private async captureTabPng(tab: chrome.tabs.Tab): Promise<string> {
    let targetIsActive = tab.active === true;
    if (targetIsActive && tab.id && tab.windowId !== undefined) {
      if (typeof chrome.tabs.query === 'function') {
        const activeTab = await chrome.tabs
          .query({ active: true, windowId: tab.windowId })
          .then((tabs) => tabs[0])
          .catch(() => undefined);
        targetIsActive = activeTab?.id === tab.id;
      }
    }
    if (!targetIsActive && tab.id) {
      // For background tabs, captureVisibleTab would capture whatever tab is currently active
      // in the window, causing an active window data leak. Use CDP Page.captureScreenshot instead.
      const tabId = tab.id;
      const { cdpSessionManager } = await import('@/utils/cdp-session-manager');
      const captureSlice = async () => {
        const clip = await this.readCdpViewportClip(tabId);
        return await this.sendBoundedCaptureScreenshot(tabId, {
          format: 'png',
          captureBeyondViewport: false,
          fromSurface: true,
          clip,
        });
      };
      const shot: CdpPageCaptureScreenshotResult = this.activeBackgroundCaptureCounts.has(tabId)
        ? await captureSlice()
        : await cdpSessionManager.withSession(tabId, 'screenshot-bg', () =>
            this.withBackgroundCompositorWakeup(tabId, captureSlice),
          );
      if (!shot?.data)
        throw new Error('CDP captureScreenshot returned empty data for background tab');
      await this.assertCaptureTargetStable(tab, false);
      return `data:image/png;base64,${shot.data}`;
    }

    const dataUrl =
      typeof tab.windowId === 'number'
        ? await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' })
        : await chrome.tabs.captureVisibleTab({ format: 'png' });
    if (!dataUrl) throw new Error('captureVisibleTab returned empty image');
    await this.assertCaptureTargetStable(tab, true);
    return dataUrl;
  }

  /**
   * captureVisibleTab has no tab id argument. If the active tab or the target
   * document changes between the pre-check and the capture, the returned image
   * belongs to another page. Never return that image as the target's screenshot.
   */
  private async assertCaptureTargetStable(tab: chrome.tabs.Tab, requireActive: boolean) {
    const tabId = tab.id;
    if (typeof tabId !== 'number') return;
    if (typeof chrome === 'undefined' || typeof chrome.tabs?.get !== 'function') return;

    let current: chrome.tabs.Tab | undefined;
    try {
      current = await chrome.tabs.get(tabId);
    } catch {
      return;
    }
    if (!current) return;
    if (current.id !== tabId) {
      throw new Error(`Screenshot target tab ${tabId} changed during capture`);
    }
    if (tab.url && current.url && current.url !== tab.url) {
      throw new Error(
        `Screenshot target tab ${tabId} navigated during capture (${scrubUrl(tab.url)} -> ${scrubUrl(current.url)})`,
      );
    }

    if (
      requireActive &&
      typeof tab.windowId === 'number' &&
      typeof chrome.tabs.query === 'function'
    ) {
      let activeTab: chrome.tabs.Tab | undefined;
      try {
        activeTab = (await chrome.tabs.query({ active: true, windowId: tab.windowId }))[0];
      } catch {
        return;
      }
      if (activeTab && activeTab.id !== tabId) {
        throw new Error(
          `Screenshot target tab ${tabId} is no longer active (active tab is ${activeTab.id})`,
        );
      }
    }
  }

  /**
   * Quota error retry with exponential backoff for captureVisibleTab
   * Protects against Chrome's MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND rate limit.
   */
  private async captureTabPngWithRetry(tab: chrome.tabs.Tab, maxRetries = 5): Promise<string> {
    let delay = 60;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await this.captureTabPng(tab);
      } catch (err) {
        const errorMessage =
          err instanceof Error
            ? err.message
            : err &&
                typeof err === 'object' &&
                typeof (err as { message?: unknown }).message === 'string'
              ? String((err as { message?: string }).message)
              : '';
        const isQuota =
          errorMessage.length > 0 &&
          (errorMessage.includes('MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND') ||
            errorMessage.includes('quota') ||
            errorMessage.includes('Quota'));
        if (isQuota && attempt < maxRetries) {
          this.logInfo(
            `captureVisibleTab quota limit hit (attempt ${attempt + 1}/${maxRetries}), backing off ${delay}ms`,
          );
          await new Promise((resolve) => setTimeout(resolve, delay));
          delay = Math.min(1000, delay * 2);
          continue;
        }
        throw err;
      }
    }
    throw new Error('captureVisibleTab quota exceeded after retries');
  }

  private readonly captureTransport: ScreenshotCaptureTransport = {
    sendHelperMessage: (tabId, message) => this.sendToHelperWithRetry(tabId, message),
    sendMessage: (tabId, message) => this.sendMessageToTab(tabId, message),
    captureTabPng: (tab) => this.captureTabPngWithRetry(tab),
    captureBeyondViewportPng: (tab, clip) => this.captureBeyondViewportPng(tab, clip),
    withCaptureSession: (tabId, fn) => this.withFullPageCaptureSession(tabId, fn),
    withBeyondViewportSession: (tabId, fn) => this.withBeyondViewportCaptureSession(tabId, fn),
    logInfo: (message) => this.logInfo(message),
  };

  _captureElement(
    tabId: number,
    options: ScreenshotToolParams,
    pageDpr: number,
    onTargetPositioned?: () => Promise<void>,
  ) {
    return captureElementScreenshot(
      this.captureTransport,
      tabId,
      options,
      pageDpr,
      onTargetPositioned,
    );
  }

  _captureFullPage(
    tabId: number,
    options: ScreenshotToolParams,
    initialPageDetails: ScreenshotPageDetails,
  ) {
    return captureFullPageScreenshot(this.captureTransport, tabId, options, initialPageDetails);
  }
}

export const screenshotTool = new ScreenshotTool();
