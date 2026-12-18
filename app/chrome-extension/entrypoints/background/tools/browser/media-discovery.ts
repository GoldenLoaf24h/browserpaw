import type { MediaResourceKind } from 'chrome-mcp-shared';

export type RecommendedMediaAction =
  | 'direct_download'
  | 'capture_canvas'
  | 'stream_tool_yt_dlp'
  | 'stream_tool_ffmpeg'
  | 'gallery_dl'
  | 'enable_network_capture'
  | 'drm_protected';

export interface RawMediaCandidate {
  kind: MediaResourceKind;
  url: string;
  title?: string;
  mimeType?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  durationSec?: number;
  language?: string;
  source: 'dom' | 'performance' | 'network';
  frameId?: number;
  selector?: string;
  isBlob?: boolean;
  drmProtected?: boolean;
  isSegment?: boolean;
}

export interface DiscoveredMediaResource {
  id: string;
  kind: MediaResourceKind;
  url: string;
  title?: string;
  mimeType?: string;
  ext?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  durationSec?: number;
  language?: string;
  source: 'dom' | 'performance' | 'network';
  frameId?: number;
  selector?: string;
  isBlob?: boolean;
  drmProtected?: boolean;
  downloadableDirectly: boolean;
  recommendedAction: RecommendedMediaAction;
  suggestedFilename: string;
  cliHint?: string;
}

export interface NetworkRequestRecordLike {
  url?: string;
  type?: string;
  mimeType?: string;
  status?: number | string;
  statusCode?: number;
  encodedDataLength?: number;
  responseSize?: number;
}

export interface MergeMediaDiscoveryInput {
  pageUrl: string;
  pageTitle?: string;
  frameResults: Array<{ frameId?: number; result?: { candidates?: RawMediaCandidate[] } | null }>;
  networkRequests?: NetworkRequestRecordLike[];
  kinds?: MediaResourceKind[];
  limit?: number;
}

export interface MergedMediaDiscoveryResult {
  success: true;
  pageUrl: string;
  pageTitle?: string;
  totalFound: number;
  returnedCount: number;
  hasMseBlob: boolean;
  hasDrm: boolean;
  countsByKind: Partial<Record<MediaResourceKind, number>>;
  resources: DiscoveredMediaResource[];
  guidance?: string;
}

const RESERVED_WINDOWS_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

const MIME_TO_EXT: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'video/x-flv': 'flv',
  'video/mp2t': 'ts',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/webm': 'weba',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/flac': 'flac',
  'audio/wav': 'wav',
  'application/vnd.apple.mpegurl': 'm3u8',
  'application/x-mpegurl': 'm3u8',
  'audio/mpegurl': 'm3u8',
  'application/dash+xml': 'mpd',
  'text/vtt': 'vtt',
  'application/x-subrip': 'srt',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/epub+zip': 'epub',
  'text/csv': 'csv',
};

const STREAM_EXTENSIONS = new Set(['m3u8', 'mpd']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mkv', 'mov', 'm4v', 'flv', 'avi', 'ts', 'm4s']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg', 'opus', 'weba']);
const SUBTITLE_EXTENSIONS = new Set(['vtt', 'srt', 'ass', 'ssa', 'ttml']);
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'bmp']);
const DOCUMENT_EXTENSIONS = new Set(['pdf', 'zip', 'epub', 'csv', 'json', 'txt']);

const KIND_PRIORITY: Record<MediaResourceKind, number> = {
  stream: 0,
  video: 1,
  subtitle: 2,
  audio: 3,
  canvas: 4,
  image: 5,
  document: 6,
};

export function extractExtensionFromUrl(rawUrl: string): string | undefined {
  if (!rawUrl || rawUrl.startsWith('data:') || rawUrl.startsWith('canvas://')) return undefined;
  try {
    const parsed = new URL(rawUrl.replace(/^blob:/i, ''));
    const match = /\.([a-z0-9]{1,8})$/i.exec(parsed.pathname);
    if (match) return match[1].toLowerCase();
  } catch {
    // ignore invalid URL
  }
  return undefined;
}

export function inferExtension(rawUrl: string, mimeType?: string): string | undefined {
  const normalizedMime = mimeType?.split(';', 1)[0]?.trim().toLowerCase();
  if (normalizedMime && MIME_TO_EXT[normalizedMime]) {
    return MIME_TO_EXT[normalizedMime];
  }
  const fromUrl = extractExtensionFromUrl(rawUrl);
  if (fromUrl) return fromUrl;
  return undefined;
}

export function sanitizeDownloadFilename(rawName: string, fallbackExt?: string): string {
  let withoutControls = '';
  for (const character of String(rawName || '')) {
    const code = character.codePointAt(0) ?? 0;
    withoutControls += code < 0x20 || code === 0x7f ? ' ' : character;
  }
  let cleaned = withoutControls
    .replace(/[<>:"/\\|?*]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (!cleaned) cleaned = 'resource';
  const dotIndex = cleaned.lastIndexOf('.');
  let stem = dotIndex > 0 ? cleaned.slice(0, dotIndex) : cleaned;
  let ext =
    dotIndex > 0
      ? cleaned
          .slice(dotIndex + 1)
          .replace(/[^a-z0-9]/gi, '')
          .toLowerCase()
      : '';

  if (!ext && fallbackExt) {
    ext = fallbackExt.replace(/[^a-z0-9]/gi, '').toLowerCase();
  }
  if (RESERVED_WINDOWS_NAMES.has(stem.toLowerCase())) {
    stem = `${stem}_file`;
  }
  const maxStemLen = ext ? Math.max(16, 110 - ext.length - 1) : 110;
  if (stem.length > maxStemLen) {
    stem = stem.slice(0, maxStemLen).replace(/[.\s_-]+$/g, '') || 'resource';
  }
  return ext ? `${stem}.${ext}` : stem;
}

function filenameCandidateFromUrl(rawUrl: string, fallbackTitle?: string): string {
  try {
    const parsed = new URL(rawUrl);
    for (const key of ['filename', 'file', 'attname', 'download']) {
      const q = parsed.searchParams.get(key);
      if (q && q.trim()) return q.trim();
    }
    const disposition = parsed.searchParams.get('response-content-disposition');
    if (disposition) {
      const match = /filename\*?=(?:UTF-8'')?["']?([^;"'\r\n]+)/i.exec(disposition);
      if (match?.[1]) {
        try {
          return decodeURIComponent(match[1]);
        } catch {
          return match[1];
        }
      }
    }
    const lastSegment = parsed.pathname.split('/').filter(Boolean).pop();
    if (lastSegment && lastSegment.length >= 3 && !/^[a-f0-9]{32,}$/i.test(lastSegment)) {
      try {
        return decodeURIComponent(lastSegment);
      } catch {
        return lastSegment;
      }
    }
  } catch {
    // fall through to title fallback
  }
  return fallbackTitle || 'resource';
}

function classifyUrlAndMime(
  url: string,
  mimeType?: string,
): { kind: MediaResourceKind; ext?: string; isSegment: boolean } | null {
  const ext = inferExtension(url, mimeType);
  const normMime = mimeType?.split(';', 1)[0]?.trim().toLowerCase() || '';
  if (
    (ext && STREAM_EXTENSIONS.has(ext)) ||
    normMime === 'application/vnd.apple.mpegurl' ||
    normMime === 'application/x-mpegurl' ||
    normMime === 'application/dash+xml'
  ) {
    return {
      kind: 'stream',
      ext: ext || (normMime.includes('dash') ? 'mpd' : 'm3u8'),
      isSegment: false,
    };
  }
  if (ext === 'ts' || ext === 'm4s') {
    return { kind: 'video', ext, isSegment: true };
  }
  if ((ext && VIDEO_EXTENSIONS.has(ext)) || normMime.startsWith('video/')) {
    return { kind: 'video', ext, isSegment: false };
  }
  if (
    (ext && SUBTITLE_EXTENSIONS.has(ext)) ||
    normMime === 'text/vtt' ||
    normMime === 'application/x-subrip'
  ) {
    return { kind: 'subtitle', ext, isSegment: false };
  }
  if ((ext && AUDIO_EXTENSIONS.has(ext)) || normMime.startsWith('audio/')) {
    return { kind: 'audio', ext, isSegment: false };
  }
  if ((ext && IMAGE_EXTENSIONS.has(ext)) || normMime.startsWith('image/')) {
    return { kind: 'image', ext, isSegment: false };
  }
  if ((ext && DOCUMENT_EXTENSIONS.has(ext)) || normMime === 'application/pdf') {
    return { kind: 'document', ext, isSegment: false };
  }
  return null;
}

function shellQuote(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

function isDirectHttpUrl(rawUrl: string): boolean {
  return /^https?:\/\//i.test(rawUrl);
}

/**
 * Self-contained page-side media collector executed via chrome.scripting.executeScript.
 * Must not reference any external imports because Chrome serializes the function body.
 */
export function inPageCollectMediaCandidates(maxPerFrame = 150): {
  candidates: RawMediaCandidate[];
} {
  const candidates: RawMediaCandidate[] = [];
  const seen = new Set<string>();
  const chromeDom = (globalThis as any).chrome?.dom;

  const getShadow = (el: Element): ShadowRoot | null => {
    try {
      if (el.shadowRoot) return el.shadowRoot;
      if (chromeDom && typeof chromeDom.openOrClosedShadowRoot === 'function') {
        return chromeDom.openOrClosedShadowRoot(el) || null;
      }
    } catch {}
    return null;
  };

  const resolveUrl = (raw: string | null | undefined): string => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) return '';
    if (
      trimmed.startsWith('chrome-extension://') ||
      trimmed.startsWith('moz-extension://') ||
      trimmed.startsWith('about:') ||
      trimmed.startsWith('javascript:')
    ) {
      return '';
    }
    if (trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return trimmed;
    try {
      const resolved = new URL(trimmed, document.baseURI || window.location.href).href;
      if (!/^https?:/i.test(resolved)) return '';
      return resolved;
    } catch {
      return '';
    }
  };

  const buildSelector = (el: Element): string | undefined => {
    if (el.id && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(el.id)) {
      return `#${el.id}`;
    }
    const parts: string[] = [];
    let cur: Element | null = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 5) {
      const tag = cur.tagName.toLowerCase();
      if (cur.id && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(cur.id)) {
        parts.unshift(`#${cur.id}`);
        break;
      }
      const parent: Element | null = cur.parentElement;
      if (!parent) {
        parts.unshift(tag);
        break;
      }
      const siblings = Array.from(parent.children).filter(
        (child: Element) => child.tagName === cur!.tagName,
      );
      const index = siblings.indexOf(cur);
      parts.unshift(siblings.length > 1 && index >= 0 ? `${tag}:nth-of-type(${index + 1})` : tag);
      cur = parent;
      depth += 1;
    }
    return parts.length ? parts.join(' > ') : undefined;
  };

  const push = (entry: RawMediaCandidate) => {
    if (candidates.length >= maxPerFrame) return;
    if (!entry.url) return;
    const key = `${entry.kind}|${entry.url}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(entry);
  };

  const extMatch = (url: string): string => {
    try {
      const pathname = new URL(url).pathname.toLowerCase();
      const match = /\.([a-z0-9]{1,8})$/.exec(pathname);
      return match ? match[1] : '';
    } catch {
      return '';
    }
  };

  const pickLargestSrcset = (srcset: string | null): string => {
    if (!srcset) return '';
    let bestUrl = '';
    let bestScore = -1;
    for (const part of srcset.split(',')) {
      const tokens = part.trim().split(/\s+/);
      if (!tokens[0]) continue;
      const descriptor = tokens[1] || '';
      const num = parseFloat(descriptor) || 1;
      const score = descriptor.endsWith('x') ? num * 1000 : num;
      if (score >= bestScore) {
        bestScore = score;
        bestUrl = tokens[0];
      }
    }
    return bestUrl;
  };

  const visitedRoots = new Set<Node>();
  const stack: Node[] = [];
  if (document.documentElement) stack.push(document.documentElement);
  let walked = 0;
  const MAX_NODES = 12000;

  while (stack.length > 0 && walked < MAX_NODES && candidates.length < maxPerFrame) {
    const node = stack.pop()!;
    if (node.nodeType !== 1) continue;
    const el = node as Element;
    walked += 1;
    if (el.id === 'codex-agent-overlay-root' || el.id === '__mcp_som_overlay_container__') continue;
    const tag = el.tagName.toLowerCase();

    if (tag === 'video') {
      const v = el as HTMLVideoElement;
      const drmProtected = Boolean((v as any).mediaKeys);
      const urls = new Set<string>();
      const cur = resolveUrl(v.currentSrc || v.src || v.getAttribute('src'));
      if (cur) urls.add(cur);
      for (const srcEl of Array.from(el.querySelectorAll('source'))) {
        const u = resolveUrl(srcEl.getAttribute('src'));
        if (u) urls.add(u);
      }
      for (const url of urls) {
        const ext = extMatch(url);
        push({
          kind: ext === 'm3u8' || ext === 'mpd' ? 'stream' : 'video',
          url,
          title:
            v.getAttribute('aria-label') || v.getAttribute('title') || document.title || undefined,
          width: v.videoWidth || undefined,
          height: v.videoHeight || undefined,
          durationSec:
            Number.isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration) : undefined,
          source: 'dom',
          selector: buildSelector(v),
          isBlob: url.startsWith('blob:'),
          drmProtected,
        });
      }
      const poster = resolveUrl(v.poster);
      if (poster) {
        push({
          kind: 'image',
          url: poster,
          title: 'Video poster',
          source: 'dom',
        });
      }
    } else if (tag === 'audio') {
      const a = el as HTMLAudioElement;
      const drmProtected = Boolean((a as any).mediaKeys);
      const urls = new Set<string>();
      const cur = resolveUrl(a.currentSrc || a.src || a.getAttribute('src'));
      if (cur) urls.add(cur);
      for (const srcEl of Array.from(el.querySelectorAll('source'))) {
        const u = resolveUrl(srcEl.getAttribute('src'));
        if (u) urls.add(u);
      }
      for (const url of urls) {
        push({
          kind: 'audio',
          url,
          title:
            a.getAttribute('aria-label') || a.getAttribute('title') || document.title || undefined,
          durationSec:
            Number.isFinite(a.duration) && a.duration > 0 ? Math.round(a.duration) : undefined,
          source: 'dom',
          selector: buildSelector(a),
          isBlob: url.startsWith('blob:'),
          drmProtected,
        });
      }
    } else if (tag === 'track') {
      const t = el as HTMLTrackElement;
      const url = resolveUrl(t.src || t.getAttribute('src'));
      if (url) {
        push({
          kind: 'subtitle',
          url,
          title: t.label || t.srclang || 'Subtitle track',
          language: t.srclang || undefined,
          source: 'dom',
        });
      }
    } else if (tag === 'img') {
      const img = el as HTMLImageElement;
      const url = resolveUrl(img.currentSrc || img.src || img.getAttribute('src'));
      const w = img.naturalWidth || 0;
      const h = img.naturalHeight || 0;
      const looksLikePixel = (w > 0 && w <= 4) || (h > 0 && h <= 4);
      if (url && !looksLikePixel && !url.startsWith('data:image/svg+xml')) {
        push({
          kind: 'image',
          url,
          title: img.alt?.trim() || img.title?.trim() || undefined,
          width: w || undefined,
          height: h || undefined,
          source: 'dom',
          selector: buildSelector(img),
        });
      }
    } else if (tag === 'picture') {
      for (const srcEl of Array.from(el.querySelectorAll('source'))) {
        const url = resolveUrl(pickLargestSrcset(srcEl.getAttribute('srcset')));
        if (url) {
          push({
            kind: 'image',
            url,
            mimeType: srcEl.getAttribute('type') || undefined,
            source: 'dom',
          });
        }
      }
    } else if (tag === 'canvas') {
      const c = el as HTMLCanvasElement;
      const rect = c.getBoundingClientRect();
      const w = c.width || Math.round(rect.width);
      const h = c.height || Math.round(rect.height);
      if (w >= 32 && h >= 32) {
        const selector = buildSelector(c);
        if (selector) {
          push({
            kind: 'canvas',
            url: `canvas://${encodeURIComponent(selector)}`,
            title: c.getAttribute('aria-label') || c.getAttribute('title') || 'Canvas graphic',
            width: w,
            height: h,
            source: 'dom',
            selector,
          });
        }
      }
    } else if (tag === 'a' || tag === 'area') {
      const a = el as HTMLAnchorElement;
      const url = resolveUrl(a.href || a.getAttribute('href'));
      if (url && !url.startsWith('blob:') && !url.startsWith('data:')) {
        const ext = extMatch(url);
        const hasDownloadAttr = a.hasAttribute('download');
        if (
          hasDownloadAttr ||
          [
            'mp4',
            'webm',
            'mkv',
            'mov',
            'm4v',
            'm3u8',
            'mpd',
            'mp3',
            'm4a',
            'flac',
            'wav',
            'ogg',
            'opus',
            'vtt',
            'srt',
            'ass',
            'pdf',
            'zip',
            'epub',
            'csv',
          ].includes(ext)
        ) {
          const kind: MediaResourceKind =
            ext === 'm3u8' || ext === 'mpd'
              ? 'stream'
              : ['mp4', 'webm', 'mkv', 'mov', 'm4v'].includes(ext)
                ? 'video'
                : ['mp3', 'm4a', 'flac', 'wav', 'ogg', 'opus'].includes(ext)
                  ? 'audio'
                  : ['vtt', 'srt', 'ass'].includes(ext)
                    ? 'subtitle'
                    : 'document';
          push({
            kind,
            url,
            title: a.textContent?.trim()?.slice(0, 120) || a.getAttribute('download') || undefined,
            source: 'dom',
          });
        }
      }
    }

    const sr = getShadow(el);
    if (sr && !visitedRoots.has(sr)) {
      visitedRoots.add(sr);
      const srChildren = Array.from(sr.children);
      for (let i = srChildren.length - 1; i >= 0; i -= 1) stack.push(srChildren[i]);
    }
    const children = el.children;
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
  }

  // Resource timing catches streams/media loaded before network capture was armed
  try {
    const imageUrls = new Set(
      candidates
        .filter((candidate) => candidate.kind === 'image')
        .map((candidate) => candidate.url),
    );
    const perfEntries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
    for (const entry of perfEntries) {
      if (candidates.length >= maxPerFrame) break;
      const url = resolveUrl(entry.name);
      if (!url || !/^https?:/i.test(url) || imageUrls.has(url)) continue;
      const ext = extMatch(url);
      const isStream = ext === 'm3u8' || ext === 'mpd';
      const isVideo = ['mp4', 'webm', 'mkv', 'mov', 'm4v'].includes(ext);
      const isSegment = ext === 'ts' || ext === 'm4s';
      const isAudio = ['mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg', 'opus'].includes(ext);
      const isSub = ['vtt', 'srt', 'ass', 'ssa'].includes(ext);
      const isMediaInit = entry.initiatorType === 'video' || entry.initiatorType === 'audio';
      if (!isStream && !isVideo && !isSegment && !isAudio && !isSub && !isMediaInit) continue;
      const kind: MediaResourceKind = isStream
        ? 'stream'
        : isSub
          ? 'subtitle'
          : isAudio || entry.initiatorType === 'audio'
            ? 'audio'
            : 'video';
      const sizeBytes = entry.encodedBodySize || entry.transferSize || undefined;
      push({
        kind,
        url,
        sizeBytes: sizeBytes && sizeBytes > 0 ? sizeBytes : undefined,
        source: 'performance',
        isSegment,
      });
    }
  } catch {}

  return { candidates };
}

export function mergeAndRankDiscoveredMedia(
  input: MergeMediaDiscoveryInput,
): MergedMediaDiscoveryResult {
  const limit =
    typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.max(1, Math.min(200, Math.floor(input.limit)))
      : 40;

  const rawCandidates: RawMediaCandidate[] = [];

  for (const frame of input.frameResults) {
    const items = frame.result?.candidates;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      rawCandidates.push({
        ...item,
        ...(typeof frame.frameId === 'number' ? { frameId: frame.frameId } : {}),
      });
    }
  }

  for (const req of input.networkRequests || []) {
    if (!req?.url || !isDirectHttpUrl(req.url)) continue;
    const classified = classifyUrlAndMime(req.url, req.mimeType);
    if (!classified) continue;
    const size = Number(req.encodedDataLength ?? req.responseSize ?? 0);
    rawCandidates.push({
      kind: classified.kind,
      url: req.url,
      mimeType: req.mimeType,
      sizeBytes: Number.isFinite(size) && size > 0 ? size : undefined,
      source: 'network',
      isSegment: classified.isSegment,
    });
  }

  const hasNonSegmentStream = rawCandidates.some(
    (c) => c.kind === 'stream' || (c.kind === 'video' && !c.isSegment && !c.isBlob),
  );

  const byKey = new Map<string, RawMediaCandidate>();
  let segmentCount = 0;
  for (const item of rawCandidates) {
    if (!item.url) continue;
    if (item.isSegment) {
      // Avoid Cat-Catch style .ts/.m4s segment flooding when a manifest or direct video already exists.
      if (hasNonSegmentStream) continue;
      segmentCount += 1;
      if (segmentCount > 5) continue;
    }
    const key = `${item.kind}|${item.url}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...item });
      continue;
    }
    if (!existing.title && item.title) existing.title = item.title;
    if (!existing.mimeType && item.mimeType) existing.mimeType = item.mimeType;
    if (!existing.sizeBytes && item.sizeBytes) existing.sizeBytes = item.sizeBytes;
    if (!existing.width && item.width) existing.width = item.width;
    if (!existing.height && item.height) existing.height = item.height;
    if (!existing.durationSec && item.durationSec) existing.durationSec = item.durationSec;
    if (!existing.language && item.language) existing.language = item.language;
    if (!existing.selector && item.selector) existing.selector = item.selector;
    if (item.drmProtected) existing.drmProtected = true;
    if (existing.source !== 'dom' && item.source === 'dom') existing.source = 'dom';
  }

  const hasStreamManifest = Array.from(byKey.values()).some((c) => c.kind === 'stream');
  const kindFilter = input.kinds?.length ? new Set(input.kinds) : null;

  const resources: DiscoveredMediaResource[] = [];
  let hasMseBlob = false;
  let hasDrm = false;

  let idx = 1;
  for (const item of byKey.values()) {
    if (item.isBlob) hasMseBlob = true;
    if (item.drmProtected) hasDrm = true;
    if (kindFilter && !kindFilter.has(item.kind)) continue;

    const ext = inferExtension(item.url, item.mimeType);
    const baseName =
      item.kind === 'canvas'
        ? `${input.pageTitle || 'canvas'}-${idx}`
        : filenameCandidateFromUrl(item.url, item.title || input.pageTitle);
    const suggestedFilename = sanitizeDownloadFilename(
      baseName,
      ext || (item.kind === 'canvas' ? 'png' : undefined),
    );

    let recommendedAction: RecommendedMediaAction;
    let downloadableDirectly = false;
    let cliHint: string | undefined;

    if (item.drmProtected) {
      recommendedAction = 'drm_protected';
    } else if (item.kind === 'canvas') {
      recommendedAction = 'capture_canvas';
    } else if (item.kind === 'stream') {
      recommendedAction = ext === 'mpd' ? 'stream_tool_yt_dlp' : 'stream_tool_ffmpeg';
      cliHint =
        ext === 'mpd'
          ? `python -m yt_dlp ${shellQuote(item.url)}`
          : `ffmpeg -i ${shellQuote(item.url)} -c copy ${shellQuote(suggestedFilename.replace(/\.m3u8$/i, '.mp4'))}`;
    } else if (item.isBlob) {
      recommendedAction = hasStreamManifest ? 'stream_tool_yt_dlp' : 'enable_network_capture';
      cliHint = `python -m yt_dlp ${shellQuote(input.pageUrl)}`;
    } else if (isDirectHttpUrl(item.url)) {
      downloadableDirectly = true;
      recommendedAction = 'direct_download';
    } else {
      recommendedAction = 'enable_network_capture';
    }

    resources.push({
      id: `media-${idx}`,
      kind: item.kind,
      url: item.url,
      ...(item.title ? { title: item.title } : {}),
      ...(item.mimeType ? { mimeType: item.mimeType } : {}),
      ...(ext ? { ext } : {}),
      ...(item.sizeBytes ? { sizeBytes: item.sizeBytes } : {}),
      ...(item.width ? { width: item.width } : {}),
      ...(item.height ? { height: item.height } : {}),
      ...(item.durationSec ? { durationSec: item.durationSec } : {}),
      ...(item.language ? { language: item.language } : {}),
      source: item.source,
      ...(item.frameId !== undefined ? { frameId: item.frameId } : {}),
      ...(item.selector ? { selector: item.selector } : {}),
      ...(item.isBlob ? { isBlob: true } : {}),
      ...(item.drmProtected ? { drmProtected: true } : {}),
      downloadableDirectly,
      recommendedAction,
      suggestedFilename,
      ...(cliHint ? { cliHint } : {}),
    });
    idx += 1;
  }

  resources.sort((a, b) => {
    const pDiff = KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind];
    if (pDiff !== 0) return pDiff;
    if (a.isBlob !== b.isBlob) return a.isBlob ? 1 : -1;
    const aPixels = (a.width || 0) * (a.height || 0);
    const bPixels = (b.width || 0) * (b.height || 0);
    if (aPixels !== bPixels) return bPixels - aPixels;
    return (b.sizeBytes || 0) - (a.sizeBytes || 0);
  });

  const countsByKind: Partial<Record<MediaResourceKind, number>> = {};
  for (const r of resources) {
    countsByKind[r.kind] = (countsByKind[r.kind] || 0) + 1;
  }

  const sliced = resources.slice(0, limit).map((item, i) => ({
    ...item,
    id: `media-${i + 1}`,
  }));

  let guidance: string | undefined;
  if (hasDrm) {
    guidance = 'Protected EME/DRM media detected; BrowserPaw does not bypass DRM.';
  } else if (hasMseBlob && !hasStreamManifest) {
    guidance =
      'Blob/MSE media detected without a visible manifest. Start network capture and reload/play, or use yt-dlp on the page URL.';
  } else if (sliced.length === 0) {
    guidance =
      'No downloadable media found yet; start network capture before playing dynamic streams.';
  }

  return {
    success: true,
    pageUrl: input.pageUrl,
    ...(input.pageTitle ? { pageTitle: input.pageTitle } : {}),
    totalFound: resources.length,
    returnedCount: sliced.length,
    hasMseBlob,
    hasDrm,
    countsByKind,
    resources: sliced,
    ...(guidance ? { guidance } : {}),
  };
}
