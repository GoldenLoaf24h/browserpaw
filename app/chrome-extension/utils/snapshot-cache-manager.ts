import type { IndexedElement } from 'chrome-mcp-shared';
import { computeScopeHash } from '@/utils/scope-hash';

export interface ElementFingerprint {
  tagName: string;
  text?: string;
  role?: string;
  isInteractive: boolean;
  value?: string;
  scopeHash?: string;
  attributes?: Record<string, string>;
  scrollToReveal?: IndexedElement['scrollToReveal'];
}

export type SnapshotRepresentation = 'standard' | 'fast';

export function snapshotObservationKey(options: Record<string, unknown> = {}): string {
  const selector = options.scope || options.selector || null;
  return JSON.stringify([
    selector,
    options.exclude ?? null,
    options.viewportThreshold ?? 1000,
    options.viewportOnly ?? false,
    options.activeViewportOnly ?? false,
    options.mainOnly ?? false,
    typeof options.maxTextLength === 'number' && options.maxTextLength > 0
      ? options.maxTextLength
      : 120,
    options.isolateModal !== false,
    options.virtualizeViewport ?? !selector,
    options.flattenCards !== false,
  ]);
}

export interface AssetRoute {
  frameId: number;
  localIndex: number;
}

export interface CachedSnapshot {
  snapshotId: string;
  tabId: number;
  url: string;
  timestamp: number;
  elementCount: number;
  revision: number;
  valid: boolean;
  invalidationReason?: string;
  fingerprints?: Map<number, ElementFingerprint>;
  representation?: SnapshotRepresentation;
  observationKey?: string;
  assetRoutes?: Map<number, AssetRoute>;
  coverage?: DomDiffResult['coverage'];
  previousText?: string;
  textCacheKey?: string;
}

export interface DomDiffResult {
  isDelta: boolean;
  unchanged: boolean;
  revision: number;
  added: any[];
  modified: any[];
  removed: number[];
  totalCurrent: number;
  truncated?: boolean;
  totalAdded?: number;
  totalModified?: number;
  totalRemoved?: number;
  summary?: string;
  message?: string;
  error?: string;
  coverage?: {
    status: 'complete' | 'failed' | 'incomplete';
    attemptedFrames: 'all';
    reportedFrames?: number;
    successfulFrames?: number;
    failedFrameCount?: number;
    expectedFrames?: number;
    missingFrameIds?: number[];
    changedFrameIds?: number[];
    failedFrames?: Array<{ frameId: number; documentId?: string; reason: string }>;
    verificationError?: string;
  };
}

export const DEFAULT_MAX_DELTA_CHANGES = 25;

export interface DiffOptions {
  maxDelta?: number;
  filterNoise?: boolean;
  representation?: SnapshotRepresentation;
  observationKey?: string;
}

const COUNTDOWN_PREFIX_REGEX =
  /^(倒计时|距结束|剩余|秒杀|限时|抢购|ends?\s*in|expires?\s*in)\s*[:：]?\s*(.+)$/i;
const COLON_DURATION_REGEX = /^(?:(\d+)\s*天\s*)?(?:(\d{1,3}):)?(\d{1,2}):(\d{2})(?:\.(\d+))?$/;
const UNIT_DURATION_REGEX =
  /^(?:(\d+)\s*天\s*)?(?:(\d+)\s*(?:小时|h)\s*)?(?:(\d+)\s*(?:分|min)\s*)?(?:(\d+)\s*(?:秒|s|sec)\s*)?(?:(\d+)\s*(?:ms|毫秒)\s*)?$/i;

function parseDurationSeconds(raw: string): number | undefined {
  const text = raw.trim();
  if (!text) return undefined;

  const colon = COLON_DURATION_REGEX.exec(text);
  if (colon) {
    const days = colon[1] ? Number(colon[1]) : 0;
    const hours = colon[2] ? Number(colon[2]) : 0;
    const minutes = Number(colon[3]);
    const seconds = Number(colon[4]);
    const fraction = colon[5] ? Number(`0.${colon[5]}`) : 0;
    if (minutes >= 60 || seconds >= 60) return undefined;
    return days * 86400 + hours * 3600 + minutes * 60 + seconds + fraction;
  }

  const units = UNIT_DURATION_REGEX.exec(text);
  if (!units) return undefined;
  const days = units[1] ? Number(units[1]) : 0;
  const hours = units[2] ? Number(units[2]) : 0;
  const minutes = units[3] ? Number(units[3]) : 0;
  const seconds = units[4] ? Number(units[4]) : 0;
  const milliseconds = units[5] ? Number(units[5]) : 0;
  if (minutes >= 60 || seconds >= 60) return undefined;
  return days * 86400 + hours * 3600 + minutes * 60 + seconds + milliseconds / 1000;
}

function splitCountdownText(text: string): { prefix?: string; duration: number } | undefined {
  const trimmed = text.trim();
  const prefixed = COUNTDOWN_PREFIX_REGEX.exec(trimmed);
  const durationText = prefixed ? prefixed[2] : trimmed;
  const duration = parseDurationSeconds(durationText);
  if (duration === undefined) return undefined;
  return { prefix: prefixed?.[1].toLowerCase(), duration };
}

export function isClockOrTimerNoise(oldText?: string, newText?: string): boolean {
  if (!oldText || !newText || oldText === newText) return false;
  const previous = splitCountdownText(oldText);
  const current = splitCountdownText(newText);
  if (!previous || !current) return false;
  if (previous.prefix !== current.prefix) return false;

  return Math.abs(previous.duration - current.duration - 1) < 1e-9;
}

const NOISE_ATTR_REGEX =
  /(adsbygoogle|google[-_]?ads?|ad[-_]?banner|taboola|outbrain|sponsored|recommend|guess[-_]?you[-_]?like|feed[-_]?item|elevator)/i;

export function normalizeDisplayTextWhitespace(text?: string): string {
  return (text || '').replace(/[ \t\r\n]+/g, ' ').trim();
}

const DELTA_STATE_ATTRIBUTE_KEYS = [
  'focused',
  'label',
  'description',
  'errormessage',
  'parentTable',
  'parentRow',
  'row',
  'column',
  'rowspan',
  'colspan',
  'rowHeader',
  'columnHeader',
  'headerRefs',
  'aria-sort',
  'checked',
  'selected',
  'disabled',
  'aria-checked',
  'aria-selected',
  'aria-expanded',
  'aria-disabled',
  'aria-pressed',
  'aria-current',
  'aria-invalid',
  'aria-required',
  'required',
  'invalid',
  'valid',
  'invalidReason',
  'validationMessage',
] as const;

function fingerprintAttributes(
  attributes: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  if (!attributes) return undefined;

  const state: Record<string, string> = {};
  for (const key of DELTA_STATE_ATTRIBUTE_KEYS) {
    if (attributes[key] !== undefined) {
      state[key] = String(attributes[key]);
    }
  }
  return Object.keys(state).length > 0 ? state : undefined;
}

function attributesChanged(
  previous: Record<string, string> | undefined,
  current: Record<string, string> | undefined,
): boolean {
  const previousEntries = Object.entries(previous || {});
  const currentEntries = Object.entries(current || {});
  return (
    previousEntries.length !== currentEntries.length ||
    previousEntries.some(([key, value]) => current?.[key] !== value)
  );
}

export function isNoiseElement(el: any): boolean {
  if (!el) return false;
  const tag = (el.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return false;

  const idAndClass = `${el.attributes?.id || ''} ${el.attributes?.class || ''}`;
  return NOISE_ATTR_REGEX.test(idAndClass);
}

export function compactDeltaElement(el: any): any {
  if (!el || typeof el !== 'object') return el;
  const cleanAttr: Record<string, string> = {};
  if (el.attributes) {
    const keepKeys = [
      'id',
      'name',
      'type',
      'role',
      'placeholder',
      'href',
      'title',
      'class',
      'value',
      ...DELTA_STATE_ATTRIBUTE_KEYS,
    ];
    for (const k of keepKeys) {
      if (el.attributes[k] !== undefined) {
        cleanAttr[k] = String(el.attributes[k]).slice(0, 100);
      }
    }
  }

  const text = el.text ? (el.text.length > 120 ? el.text.slice(0, 120) + '…' : el.text) : undefined;

  return {
    index: el.index,
    tagName: el.tagName,
    ...(el.role ? { role: el.role } : {}),
    ...(text ? { text } : {}),
    ...(el.value !== undefined ? { value: String(el.value).slice(0, 100) } : {}),
    ...(Object.keys(cleanAttr).length > 0
      ? { attributes: cleanAttr }
      : el.attributes
        ? { attributes: el.attributes }
        : {}),
    isInteractive: Boolean(el.isInteractive),
    ...(el.scrollToReveal
      ? { scrollToReveal: el.scrollToReveal, isOccluded: true, occludedBy: el.occludedBy }
      : {}),
    ...(el.diffHints ? { diffHints: el.diffHints } : {}),
  };
}

export class SnapshotCacheManager {
  private cache = new Map<number, CachedSnapshot>();
  private baselines = new Map<number, CachedSnapshot>();
  private textBaselines = new Map<
    number,
    { text: string; textCacheKey: string; url: string; valid: boolean }
  >();
  private tabRevisions = new Map<number, number>();

  constructor(observeNavigation = true) {
    if (observeNavigation) this.setupListeners();
  }

  private setupListeners(): void {
    if (typeof chrome === 'undefined') return;

    try {
      if (chrome.tabs?.onRemoved?.addListener) {
        chrome.tabs.onRemoved.addListener((tabId: number) => {
          this.cache.delete(tabId);
          this.baselines.delete(tabId);
          this.textBaselines.delete(tabId);
          this.tabRevisions.delete(tabId);
        });
      }

      if (chrome.tabs?.onUpdated?.addListener) {
        chrome.tabs.onUpdated.addListener(
          (tabId: number, changeInfo: { url?: string; status?: string }) => {
            if (changeInfo.url || changeInfo.status === 'loading') {
              this.invalidate(
                tabId,
                `Tab navigation or reload detected (${changeInfo.url || 'loading'})`,
              );
            }
          },
        );
      }

      if (chrome.webNavigation?.onBeforeNavigate?.addListener) {
        chrome.webNavigation.onBeforeNavigate.addListener(
          (details: { tabId: number; frameId: number }) => {
            if (details.frameId === 0) {
              this.invalidate(details.tabId, 'Main frame navigation initiated');
            }
          },
        );
      }
    } catch {
      // Ignore in non-extension environments (e.g. unit tests)
    }
  }

  public setSnapshot(
    tabId: number,
    data: {
      url: string;
      elementCount: number;
      elements?: any[];
      representation?: SnapshotRepresentation;
      observationKey?: string;
      assetRoutes?: Map<number, AssetRoute>;
      coverage?: DomDiffResult['coverage'];
    },
  ): CachedSnapshot {
    const currentRev = (this.tabRevisions.get(tabId) ?? 0) + 1;
    this.tabRevisions.set(tabId, currentRev);

    const fingerprints = new Map<number, ElementFingerprint>();
    if (Array.isArray(data.elements)) {
      for (const el of data.elements) {
        if (typeof el.index === 'number') {
          fingerprints.set(el.index, {
            tagName: el.tagName || '',
            text: el.text || '',
            role: el.role || '',
            isInteractive: Boolean(el.isInteractive),
            value: el.value || '',
            scopeHash:
              el.scopeHash ||
              el.attributes?.['data-scope-hash'] ||
              (el.scopeText ? computeScopeHash(el.scopeText) : undefined),
            attributes: fingerprintAttributes(el.attributes),
            scrollToReveal: el.scrollToReveal,
          });
        }
      }
    }

    const snapshot: CachedSnapshot = {
      snapshotId: `snap-${tabId}-${Date.now()}`,
      tabId,
      url: data.url,
      timestamp: Date.now(),
      elementCount: data.elementCount,
      revision: currentRev,
      valid: true,
      fingerprints,
      representation: data.representation || 'standard',
      observationKey: data.observationKey ?? snapshotObservationKey(),
      assetRoutes: data.assetRoutes,
      coverage: data.coverage,
    };
    this.cache.set(tabId, snapshot);
    if (!data.coverage || data.coverage.status === 'complete') {
      this.baselines.set(tabId, snapshot);
    }
    return snapshot;
  }

  public diffWithPrevious(
    tabId: number,
    currentElements: any[],
    options?: DiffOptions,
  ): DomDiffResult {
    const prev = this.baselines.get(tabId);
    const currentRev = (this.tabRevisions.get(tabId) ?? 0) + 1;
    const maxDelta = options?.maxDelta ?? DEFAULT_MAX_DELTA_CHANGES;
    const filterNoise = options?.filterNoise ?? true;
    const prevRep = prev?.representation || 'standard';
    const currentRep = options?.representation || 'standard';

    if (
      !prev ||
      !prev.valid ||
      (prev.coverage && prev.coverage.status !== 'complete') ||
      !prev.fingerprints ||
      prev.fingerprints.size === 0 ||
      prevRep !== currentRep ||
      (prev.observationKey ?? snapshotObservationKey()) !==
        (options?.observationKey ?? snapshotObservationKey())
    ) {
      // First snapshot on this page or invalidated, no prior baseline to diff
      const isTruncated = currentElements.length > maxDelta;
      const rawAdded = isTruncated ? currentElements.slice(0, maxDelta) : currentElements;
      return {
        isDelta: false,
        unchanged: false,
        revision: currentRev,
        added: rawAdded.map(compactDeltaElement),
        modified: [],
        removed: [],
        totalCurrent: currentElements.length,
        ...(isTruncated
          ? {
              truncated: true,
              totalAdded: currentElements.length,
              summary: `Initial baseline capture truncated from ${currentElements.length} to ${maxDelta} elements.`,
            }
          : {}),
      };
    }

    const oldMap = prev.fingerprints;
    const currentIndices = new Set<number>();
    const added: any[] = [];
    const modified: any[] = [];

    for (const el of currentElements) {
      const idx = el.index;
      currentIndices.add(idx);

      if (filterNoise && isNoiseElement(el)) {
        continue;
      }

      const old = oldMap.get(idx);

      if (!old) {
        added.push(el);
      } else {
        const textChanged =
          normalizeDisplayTextWhitespace(el.text) !== normalizeDisplayTextWhitespace(old.text);
        const roleChanged = (el.role || '') !== (old.role || '');
        const interactiveChanged = Boolean(el.isInteractive) !== old.isInteractive;
        const valChanged = (el.value || '') !== (old.value || '');
        const currentAttributes = fingerprintAttributes(el.attributes);
        const stateChanged = attributesChanged(old.attributes, currentAttributes);
        const scrollRevealChanged = old.scrollToReveal !== el.scrollToReveal;

        const isTimerNoise =
          filterNoise &&
          textChanged &&
          el.role === 'timer' &&
          !el.isInteractive &&
          !roleChanged &&
          !interactiveChanged &&
          !valChanged &&
          !stateChanged &&
          !scrollRevealChanged &&
          isClockOrTimerNoise(old.text, el.text);

        if (
          !isTimerNoise &&
          (textChanged ||
            roleChanged ||
            interactiveChanged ||
            valChanged ||
            stateChanged ||
            scrollRevealChanged)
        ) {
          modified.push({
            ...el,
            diffHints: {
              oldText: textChanged ? old.text : undefined,
              oldValue: valChanged ? old.value : undefined,
              oldAttributes: stateChanged && old.attributes ? { ...old.attributes } : undefined,
            },
          });
        }
      }
    }

    const removed: number[] = [];
    for (const oldIdx of Array.from(oldMap.keys())) {
      if (!currentIndices.has(oldIdx)) {
        removed.push(oldIdx);
      }
    }

    const totalAdded = added.length;
    const totalModified = modified.length;
    const totalRemoved = removed.length;
    const isTruncated =
      totalAdded > maxDelta || totalModified > maxDelta || totalRemoved > maxDelta;

    const finalAdded = (isTruncated ? added.slice(0, maxDelta) : added).map(compactDeltaElement);
    const finalModified = (isTruncated ? modified.slice(0, maxDelta) : modified).map(
      compactDeltaElement,
    );
    const finalRemoved = isTruncated ? removed.slice(0, maxDelta) : removed;

    const unchanged = totalAdded === 0 && totalModified === 0 && totalRemoved === 0;

    return {
      isDelta: true,
      unchanged,
      revision: currentRev,
      added: finalAdded,
      modified: finalModified,
      removed: finalRemoved,
      totalCurrent: currentElements.length,
      ...(isTruncated
        ? {
            truncated: true,
            totalAdded,
            totalModified,
            totalRemoved,
            summary: `Delta truncated: showing ${finalAdded.length}/${totalAdded} added, ${finalModified.length}/${totalModified} modified, ${finalRemoved.length}/${totalRemoved} removed. Call browserpaw observe for full DOM tree.`,
          }
        : {}),
    };
  }

  public getSnapshot(tabId: number): CachedSnapshot | undefined {
    return this.cache.get(tabId);
  }

  public isSnapshotValid(
    tabId: number,
    options?: Pick<DiffOptions, 'representation' | 'observationKey'>,
  ): boolean {
    const s = this.baselines.get(tabId);
    return (
      s !== undefined &&
      s.valid === true &&
      (!s.coverage || s.coverage.status === 'complete') &&
      (!options ||
        ((s.representation ?? 'standard') === (options.representation ?? 'standard') &&
          (s.observationKey ?? snapshotObservationKey()) ===
            (options.observationKey ?? snapshotObservationKey())))
    );
  }

  public isScopeValid(tabId: number, index: number, currentScopeHash?: string): boolean {
    const s = this.cache.get(tabId);
    if (!s || !s.fingerprints) return false;
    const fp = s.fingerprints.get(index);
    if (!fp) return false;
    if (currentScopeHash && fp.scopeHash) {
      return fp.scopeHash === currentScopeHash;
    }
    return Boolean(s.valid);
  }

  public invalidate(tabId: number, reason = 'DOM or URL mutated'): void {
    for (const snapshot of [this.cache.get(tabId), this.baselines.get(tabId)]) {
      if (snapshot) {
        snapshot.valid = false;
        snapshot.invalidationReason = reason;
      }
    }
    const textBaseline = this.textBaselines.get(tabId);
    if (textBaseline) {
      textBaseline.valid = false;
    }
  }

  public setTextBaseline(
    tabId: number,
    entry: { text: string; textCacheKey: string; url: string },
  ): void {
    this.textBaselines.set(tabId, {
      text: entry.text,
      textCacheKey: entry.textCacheKey,
      url: entry.url,
      valid: true,
    });
    const snapshot = this.cache.get(tabId);
    if (snapshot) {
      snapshot.previousText = entry.text;
      snapshot.textCacheKey = entry.textCacheKey;
    }
  }

  public getTextBaseline(tabId: number, textCacheKey: string, url: string): string | null {
    const entry = this.textBaselines.get(tabId);
    if (!entry || !entry.valid) return null;
    if (entry.textCacheKey !== textCacheKey || entry.url !== url) return null;
    return entry.text;
  }

  public getInvalidationMessage(tabId: number): string {
    const s = this.cache.get(tabId);
    const reason = s?.invalidationReason ? ` (${s.invalidationReason})` : '';
    return `Snapshot refs invalidated: DOM or URL changed since last browserpaw observe${reason}. ACTION REQUIRED: Please call 'browserpaw observe' to refresh the index tree before re-attempting interaction.`;
  }

  public clear(tabId?: number): void {
    if (typeof tabId === 'number') {
      this.cache.delete(tabId);
      this.baselines.delete(tabId);
      this.textBaselines.delete(tabId);
      this.tabRevisions.delete(tabId);
    } else {
      this.cache.clear();
      this.baselines.clear();
      this.textBaselines.clear();
      this.tabRevisions.clear();
    }
  }
}

export const snapshotCacheManager = new SnapshotCacheManager();
