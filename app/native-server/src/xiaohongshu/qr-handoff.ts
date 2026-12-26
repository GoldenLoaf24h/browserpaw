import { randomUUID } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import {
  stripQrPayloadForAgent,
  type XiaohongshuHandoffAgentView,
  type XiaohongshuLoginState,
  type XiaohongshuQrHandoffUserSurface,
} from 'chrome-mcp-shared';
import { classifyXiaohongshuLoginState, type XiaohongshuPageSignals } from './login-state';

export interface QrCropBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_SOURCE_PNG_BYTES = 8 * 1024 * 1024;
const MAX_CROPPED_PNG_BYTES = 256 * 1024;
const MAX_PNG_DIMENSION = 4096;
const DEFAULT_QR_PADDING_PX = 16;
const DEFAULT_HANDOFF_TTL_MS = 3 * 60 * 1000;
const MAX_ACTIVE_HANDOFFS = 8;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lengthBuf = Buffer.alloc(4);
  lengthBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lengthBuf, typeBuf, data, crcBuf]);
}

function paethPredictor(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

export interface DecodedPng {
  width: number;
  height: number;
  colorType: 2 | 6;
  bytesPerPixel: 3 | 4;
  pixels: Buffer;
}

/**
 * Decodes standard 8-bit non-interlaced RGB/RGBA PNG images with zero native
 * dependencies so QR cropping stays deterministic and self-contained.
 */
export function decodePng(buffer: Buffer): DecodedPng {
  if (buffer.length < 33 || buffer.length > MAX_SOURCE_PNG_BYTES) {
    throw new Error('PNG buffer size is out of supported bounds.');
  }
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Input is not a valid PNG image.');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatParts: Buffer[] = [];

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) {
      throw new Error('Truncated PNG chunk.');
    }
    const data = buffer.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      if (length !== 13) throw new Error('Invalid PNG IHDR chunk.');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width < 1 || height < 1 || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION) {
    throw new Error('PNG dimensions are out of bounds.');
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    throw new Error('Only 8-bit non-interlaced RGB/RGBA PNG images are supported.');
  }

  const bytesPerPixel: 3 | 4 = colorType === 6 ? 4 : 3;
  const stride = width * bytesPerPixel;
  const expectedScanlineBytes = (stride + 1) * height;
  const inflated = inflateSync(Buffer.concat(idatParts), {
    maxOutputLength: expectedScanlineBytes + 64,
  });
  if (inflated.length < expectedScanlineBytes) {
    throw new Error('PNG pixel data is truncated.');
  }

  const pixels = Buffer.alloc(stride * height);
  for (let row = 0; row < height; row += 1) {
    const filterType = inflated[row * (stride + 1)];
    const rowInStart = row * (stride + 1) + 1;
    const rowOutStart = row * stride;
    for (let i = 0; i < stride; i += 1) {
      const raw = inflated[rowInStart + i];
      const left = i >= bytesPerPixel ? pixels[rowOutStart + i - bytesPerPixel] : 0;
      const up = row > 0 ? pixels[rowOutStart - stride + i] : 0;
      const upLeft =
        row > 0 && i >= bytesPerPixel ? pixels[rowOutStart - stride + i - bytesPerPixel] : 0;
      let recon = raw;
      if (filterType === 1) recon = (raw + left) & 0xff;
      else if (filterType === 2) recon = (raw + up) & 0xff;
      else if (filterType === 3) recon = (raw + ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) recon = (raw + paethPredictor(left, up, upLeft)) & 0xff;
      else if (filterType !== 0) throw new Error(`Unsupported PNG filter type: ${filterType}`);
      pixels[rowOutStart + i] = recon;
    }
  }

  return { width, height, colorType, bytesPerPixel, pixels };
}

export function encodePng(width: number, height: number, colorType: 2 | 6, pixels: Buffer): Buffer {
  const bytesPerPixel = colorType === 6 ? 4 : 3;
  const stride = width * bytesPerPixel;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let row = 0; row < height; row += 1) {
    raw[row * (stride + 1)] = 0;
    pixels.copy(raw, row * (stride + 1) + 1, row * stride, (row + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Crops only the QR bounding box plus minimal orientation padding from a page
 * screenshot PNG so surrounding page text and unrelated screen areas are excluded.
 */
export function cropQrRegionFromPng(
  screenshotPng: Buffer,
  bounds: QrCropBounds,
  paddingPx = DEFAULT_QR_PADDING_PX,
): { croppedPng: Buffer; croppedDataUrl: string; appliedBounds: QrCropBounds } {
  if (
    !Number.isFinite(bounds.x) ||
    !Number.isFinite(bounds.y) ||
    !Number.isFinite(bounds.width) ||
    !Number.isFinite(bounds.height) ||
    bounds.width < 16 ||
    bounds.height < 16
  ) {
    throw new Error('QR crop bounds must specify a valid region at least 16x16 pixels.');
  }
  const decoded = decodePng(screenshotPng);
  const pad = Math.max(0, Math.min(48, Math.round(paddingPx)));
  const x = Math.max(0, Math.floor(bounds.x) - pad);
  const y = Math.max(0, Math.floor(bounds.y) - pad);
  const right = Math.min(decoded.width, Math.ceil(bounds.x + bounds.width) + pad);
  const bottom = Math.min(decoded.height, Math.ceil(bounds.y + bounds.height) + pad);
  const cropWidth = right - x;
  const cropHeight = bottom - y;
  if (cropWidth < 16 || cropHeight < 16) {
    throw new Error('Clamped QR crop region is outside the source screenshot.');
  }

  const bpp = decoded.bytesPerPixel;
  const srcStride = decoded.width * bpp;
  const dstStride = cropWidth * bpp;
  const croppedPixels = Buffer.alloc(dstStride * cropHeight);
  for (let row = 0; row < cropHeight; row += 1) {
    const srcOffset = (y + row) * srcStride + x * bpp;
    decoded.pixels.copy(croppedPixels, row * dstStride, srcOffset, srcOffset + dstStride);
  }

  const croppedPng = encodePng(cropWidth, cropHeight, decoded.colorType, croppedPixels);
  if (croppedPng.length > MAX_CROPPED_PNG_BYTES) {
    throw new Error('Cropped QR PNG exceeds the maximum transient byte budget.');
  }

  return {
    croppedPng,
    croppedDataUrl: `data:image/png;base64,${croppedPng.toString('base64')}`,
    appliedBounds: { x, y, width: cropWidth, height: cropHeight },
  };
}

function validateBoundedQrDataUrl(dataUrl: string): string {
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) {
    throw new Error('QR handoff image must be a base64 PNG data URL.');
  }
  const decoded = Buffer.from(dataUrl.slice(prefix.length), 'base64');
  if (decoded.length === 0 || decoded.length > MAX_CROPPED_PNG_BYTES) {
    throw new Error('QR handoff PNG is empty or exceeds the maximum byte budget.');
  }
  decodePng(decoded);
  return dataUrl;
}

interface InternalHandoffRecord {
  surface: XiaohongshuQrHandoffUserSurface;
  expiresAtMs: number;
}

export interface CreateHandoffInput {
  profileDirectory: string;
  profileName: string;
  state: XiaohongshuLoginState;
  recoveryMessage: string;
  screenshotPng?: Buffer;
  qrBounds?: QrCropBounds;
  qrImageDataUrl?: string;
  manageBaseUrl?: string;
  ttlMs?: number;
  nowMs?: number;
}

/**
 * Strictly in-memory store for transient Xiaohongshu login handoffs.
 * QR image data is NEVER persisted to disk, logs, diagnostics, backups,
 * learning storage, or Agent-facing views, and is destroyed immediately on
 * login completion, manual dismissal, or TTL expiry.
 */
export class XiaohongshuQrHandoffStore {
  private readonly records = new Map<string, InternalHandoffRecord>();

  purgeExpired(nowMs = Date.now()): number {
    let purged = 0;
    for (const [id, entry] of this.records.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        entry.surface.qrImageDataUrl = undefined;
        entry.surface.qrBounds = undefined;
        this.records.delete(id);
        purged += 1;
      }
    }
    return purged;
  }

  createHandoff(input: CreateHandoffInput): XiaohongshuHandoffAgentView {
    const nowMs = input.nowMs ?? Date.now();
    this.purgeExpired(nowMs);

    while (this.records.size >= MAX_ACTIVE_HANDOFFS) {
      const oldestKey = this.records.keys().next().value;
      if (!oldestKey) break;
      this.dismiss(oldestKey);
    }

    const handoffId = `xhs-${randomUUID().slice(0, 12)}`;
    const ttlMs = Math.max(10_000, Math.min(10 * 60 * 1000, input.ttlMs ?? DEFAULT_HANDOFF_TTL_MS));
    const expiresAtMs = nowMs + ttlMs;
    let qrImageDataUrl: string | undefined;
    let qrBounds: QrCropBounds | undefined;

    if (input.screenshotPng && input.qrBounds) {
      const cropped = cropQrRegionFromPng(input.screenshotPng, input.qrBounds);
      qrImageDataUrl = cropped.croppedDataUrl;
      qrBounds = cropped.appliedBounds;
    } else if (input.qrImageDataUrl) {
      qrImageDataUrl = validateBoundedQrDataUrl(input.qrImageDataUrl);
      qrBounds = input.qrBounds;
    }

    const handoffUrl = input.manageBaseUrl
      ? `${input.manageBaseUrl.replace(/\/$/, '')}/manage#xhs-handoff=${handoffId}`
      : undefined;

    const surface: XiaohongshuQrHandoffUserSurface = {
      handoffId,
      site: 'xiaohongshu.com',
      profileDirectory: input.profileDirectory,
      profileName: input.profileName,
      state: input.state,
      qrAvailable: Boolean(qrImageDataUrl),
      userActionRequired: input.state !== 'ready_authenticated' && input.state !== 'ready_public',
      ...(handoffUrl ? { handoffUrl } : {}),
      recoveryMessage: input.recoveryMessage,
      expiresAt: new Date(expiresAtMs).toISOString(),
      ...(qrImageDataUrl ? { qrImageDataUrl } : {}),
      ...(qrBounds ? { qrBounds } : {}),
    };

    this.records.set(handoffId, { surface, expiresAtMs });
    return stripQrPayloadForAgent(surface);
  }

  getLatestHandoffId(nowMs = Date.now()): string | null {
    this.purgeExpired(nowMs);
    let latest: string | null = null;
    for (const id of this.records.keys()) latest = id;
    return latest;
  }

  /**
   * Authenticated local user UI surface ONLY (Options page / local /manage).
   * Never call this from Agent-facing CLI or MCP tool responses.
   */
  getUserSurface(handoffId?: string, nowMs = Date.now()): XiaohongshuQrHandoffUserSurface | null {
    this.purgeExpired(nowMs);
    const targetId = handoffId || this.getLatestHandoffId(nowMs);
    if (!targetId) return null;
    const entry = this.records.get(targetId);
    if (!entry) return null;
    return { ...entry.surface };
  }

  getAgentView(handoffId?: string, nowMs = Date.now()): XiaohongshuHandoffAgentView | null {
    this.purgeExpired(nowMs);
    const targetId = handoffId || this.getLatestHandoffId(nowMs);
    if (!targetId) return null;
    const entry = this.records.get(targetId);
    if (!entry) return null;
    return stripQrPayloadForAgent(entry.surface);
  }

  /**
   * Polls only the minimal login state needed to confirm completion.
   * Automatically destroys the transient QR crop once login succeeds or expires.
   */
  pollLoginCompletion(
    handoffId: string,
    signals: XiaohongshuPageSignals,
    nowMs = Date.now(),
  ): {
    completed: boolean;
    expired: boolean;
    assessment: ReturnType<typeof classifyXiaohongshuLoginState>;
    agentView: XiaohongshuHandoffAgentView | null;
  } {
    this.purgeExpired(nowMs);
    const entry = this.records.get(handoffId);
    const assessment = classifyXiaohongshuLoginState(signals);
    if (!entry) {
      return { completed: false, expired: true, assessment, agentView: null };
    }

    entry.surface.state = assessment.state;
    entry.surface.userActionRequired = assessment.userActionRequired;
    entry.surface.recoveryMessage = assessment.recoveryMessage;

    if (assessment.ready && (assessment.authenticated || assessment.state === 'ready_public')) {
      const completedView = stripQrPayloadForAgent({
        ...entry.surface,
        qrAvailable: false,
        userActionRequired: false,
      });
      this.dismiss(handoffId);
      return { completed: true, expired: false, assessment, agentView: completedView };
    }

    if (!assessment.qrAvailable && entry.surface.qrImageDataUrl) {
      entry.surface.qrImageDataUrl = undefined;
      entry.surface.qrBounds = undefined;
      entry.surface.qrAvailable = false;
    }

    return {
      completed: false,
      expired: false,
      assessment,
      agentView: stripQrPayloadForAgent(entry.surface),
    };
  }

  dismiss(handoffId?: string): boolean {
    if (!handoffId) {
      const hadAny = this.records.size > 0;
      for (const entry of this.records.values()) {
        entry.surface.qrImageDataUrl = undefined;
        entry.surface.qrBounds = undefined;
      }
      this.records.clear();
      return hadAny;
    }
    const entry = this.records.get(handoffId);
    if (!entry) return false;
    entry.surface.qrImageDataUrl = undefined;
    entry.surface.qrBounds = undefined;
    this.records.delete(handoffId);
    return true;
  }

  size(nowMs = Date.now()): number {
    this.purgeExpired(nowMs);
    return this.records.size;
  }
}

export const defaultXiaohongshuHandoffStore = new XiaohongshuQrHandoffStore();
