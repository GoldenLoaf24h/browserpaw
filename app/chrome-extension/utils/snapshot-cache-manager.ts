import {
  summarizeRefShiftPairs,
  type IndexedElement,
  type PrunedDOMTreeResult,
} from 'chrome-mcp-shared';
import { computeScopeHash } from '@/utils/scope-hash';

export interface ElementIdentity {
  id?: string;
  name?: string;
  href?: string;
  placeholder?: string;
  ariaLabel?: string;
}

export interface ElementFingerprint {
  tagName: string;
  text?: string;
  role?: string;
  isInteractive: boolean;
  value?: string;
  scopeHash?: string;
  attributes?: Record<string, string>;
  scrollToReveal?: IndexedElement['scrollToReveal'];
  identity?: ElementIdentity;
}

export interface RemovedElementDetail {
  index: number;
  tagName: string;
  role?: string;
  text?: string;
  value?: string;
  id?: string;
  isInteractive?: boolean;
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
  blockingOverlays?: PrunedDOMTreeResult['blockingOverlays'];
  unchanged: boolean;
  revision: number;
  added: any[];
  modified: any[];
  removed: number[];
  removedDetails?: RemovedElementDetail[];
  reindexedCount?: number;
  reindexedRanges?: string;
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
const MAX_TEXT_BASELINES_PER_TAB = 4;
const HIGH_SIGNAL_ROLES = new Set([
  'alert',
  'alertdialog',
  'dialog',
  'status',
  'log',
  'progressbar',
]);
const ALERT_TEXT_REGEX =
  /\b(error|failed|invalid|required|warning|success|saved|confirm|expired|denied)\b|错误|失败|必填|无效|成功|确认|过期/i;
const REF_INDEX_ATTRIBUTE_KEYS = new Set<string>(['parentTable', 'parentRow', 'headerRefs']);

function normalizeRefAttrForKey(value: string): string {
  const tokens = value
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
  if (tokens.length === 0) return value;
  return tokens.map((token) => (/^\d+$/.test(token) ? '#' : token)).join(' ');
}

function areRefAttrValuesConsistent(
  oldVal: string,
  newVal: string,
  delta: number,
  oldToNewIndex?: ReadonlyMap<number, number>,
): boolean {
  const oldTokens = oldVal
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
  const newTokens = newVal
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
  if (oldTokens.length !== newTokens.length || oldTokens.length === 0) {
    return oldVal === newVal;
  }
  for (let idx = 0; idx < oldTokens.length; idx++) {
    const oldTok = oldTokens[idx];
    const newTok = newTokens[idx];
    if (/^\d+$/.test(oldTok) && /^\d+$/.test(newTok)) {
      const oldNum = Number(oldTok);
      const newNum = Number(newTok);
      if (oldToNewIndex && oldToNewIndex.has(oldNum)) {
        if (oldToNewIndex.get(oldNum) !== newNum) return false;
      } else if (delta === 0) {
        if (newNum !== oldNum) return false;
      } else if (newNum !== oldNum && newNum - oldNum !== delta) {
        return false;
      }
    } else if (oldTok !== newTok) {
      return false;
    }
  }
  return true;
}

function areAllRefAttrsConsistent(
  previous: Record<string, string> | undefined,
  current: Record<string, string> | undefined,
  delta: number,
  oldToNewIndex?: ReadonlyMap<number, number>,
): boolean {
  for (const key of REF_INDEX_ATTRIBUTE_KEYS) {
    const prevVal = previous?.[key];
    const currVal = current?.[key];
    if (prevVal === undefined && currVal === undefined) continue;
    if (prevVal === undefined || currVal === undefined) return false;
    if (!areRefAttrValuesConsistent(prevVal, currVal, delta, oldToNewIndex)) return false;
  }
  return true;
}

function extractElementIdentity(
  attributes: Record<string, any> | undefined,
): ElementIdentity | undefined {
  if (!attributes || typeof attributes !== 'object') return undefined;
  const identity: ElementIdentity = {};
  if (typeof attributes.id === 'string' && attributes.id.trim()) identity.id = attributes.id.trim();
  if (typeof attributes.name === 'string' && attributes.name.trim())
    identity.name = attributes.name.trim();
  if (typeof attributes.href === 'string' && attributes.href.trim())
    identity.href = attributes.href.trim().slice(0, 160);
  if (typeof attributes.placeholder === 'string' && attributes.placeholder.trim()) {
    identity.placeholder = attributes.placeholder.trim().slice(0, 80);
  }
  if (typeof attributes['aria-label'] === 'string' && attributes['aria-label'].trim()) {
    identity.ariaLabel = attributes['aria-label'].trim().slice(0, 80);
  }
  return Object.keys(identity).length > 0 ? identity : undefined;
}

function stableStateSignature(
  attributes: Record<string, string> | undefined,
  normalizeRefAttrs = false,
): string {
  if (!attributes) return '';
  const keys = Object.keys(attributes).sort();
  if (keys.length === 0) return '';
  return keys
    .map((key) => {
      const val =
        normalizeRefAttrs && REF_INDEX_ATTRIBUTE_KEYS.has(key)
          ? normalizeRefAttrForKey(attributes[key])
          : attributes[key];
      return `${key}=${val}`;
    })
    .join('|');
}

function elementExactContentKey(
  tagName: string,
  role: string | undefined,
  text: string | undefined,
  value: string | undefined,
  isInteractive: boolean,
  scopeHash: string | undefined,
  attributes: Record<string, string> | undefined,
  scrollToReveal: unknown,
  identity: ElementIdentity | undefined,
): string {
  return JSON.stringify([
    (tagName || '').toLowerCase(),
    (role || '').toLowerCase(),
    normalizeDisplayTextWhitespace(text),
    value || '',
    isInteractive ? 1 : 0,
    scopeHash || '',
    stableStateSignature(attributes, true),
    scrollToReveal ?? '',
    identity?.id || '',
    identity?.name || '',
    identity?.href || '',
    identity?.placeholder || '',
    identity?.ariaLabel || '',
  ]);
}

function elementStrongIdentityKey(
  tagName: string,
  role: string | undefined,
  scopeHash: string | undefined,
  identity: ElementIdentity | undefined,
): string | undefined {
  const tag = (tagName || '').toLowerCase();
  if (identity?.id) return `id:${tag}:${identity.id}`;
  if (
    scopeHash &&
    (identity?.name || identity?.ariaLabel || identity?.placeholder || identity?.href)
  ) {
    return `scope:${scopeHash}:${tag}:${(role || '').toLowerCase()}:${identity.name || ''}:${identity.ariaLabel || ''}:${identity.placeholder || ''}:${identity.href || ''}`;
  }
  return undefined;
}

function changedAttributeKeys(
  previous: Record<string, string> | undefined,
  current: Record<string, string> | undefined,
  delta = 0,
  oldToNewIndex?: ReadonlyMap<number, number>,
): string[] {
  const keys = new Set<string>([...Object.keys(previous || {}), ...Object.keys(current || {})]);
  const changed: string[] = [];
  for (const key of keys) {
    const prevVal = previous?.[key];
    const currVal = current?.[key];
    if (
      REF_INDEX_ATTRIBUTE_KEYS.has(key) &&
      prevVal !== undefined &&
      currVal !== undefined &&
      areRefAttrValuesConsistent(prevVal, currVal, delta, oldToNewIndex)
    ) {
      continue;
    }
    if (prevVal !== currVal) {
      changed.push(key);
    }
  }
  return changed;
}

export function deltaElementPriority(el: any): number {
  if (!el || typeof el !== 'object') return 0;
  const role = String(el.role || el.attributes?.role || '').toLowerCase();
  const attrs = el.attributes || {};
  const text = String(el.text || '');
  const changes: string[] = Array.isArray(el.diffHints?.changes) ? el.diffHints.changes : [];
  let score = 0;
  if (HIGH_SIGNAL_ROLES.has(role)) score += 100;
  if (
    attrs['aria-invalid'] === 'true' ||
    attrs.invalid === 'true' ||
    attrs.validationMessage ||
    attrs.errormessage
  ) {
    score += 95;
  }
  if (attrs['aria-live'] && attrs['aria-live'] !== 'off') score += 70;
  if (attrs.open === 'true' || attrs['aria-expanded'] === 'true' || attrs.focused === 'true') {
    score += 65;
  }
  if (ALERT_TEXT_REGEX.test(text)) score += 50;
  if (
    changes.some((change) =>
      [
        'value',
        'checked',
        'selected',
        'disabled',
        'aria-expanded',
        'aria-invalid',
        'validationMessage',
        'open',
        'focused',
      ].includes(change),
    )
  ) {
    score += 45;
  }
  if (el.isInteractive) score += 30;
  return score;
}

function toRemovedDetail(index: number, fp: ElementFingerprint): RemovedElementDetail {
  const text = fp.text ? (fp.text.length > 80 ? fp.text.slice(0, 80) + '…' : fp.text) : undefined;
  return {
    index,
    tagName: fp.tagName || 'unknown',
    ...(fp.role ? { role: fp.role } : {}),
    ...(text ? { text } : {}),
    ...(fp.value ? { value: fp.value.slice(0, 60) } : {}),
    ...(fp.identity?.id ? { id: fp.identity.id } : {}),
    ...(fp.isInteractive ? { isInteractive: true } : {}),
  };
}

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
  delta = 0,
  oldToNewIndex?: ReadonlyMap<number, number>,
): boolean {
  const previousEntries = Object.entries(previous || {});
  const currentEntries = Object.entries(current || {});
  if (previousEntries.length !== currentEntries.length) return true;
  for (const [key, value] of previousEntries) {
    const currVal = current?.[key];
    if (currVal === undefined) return true;
    if (REF_INDEX_ATTRIBUTE_KEYS.has(key)) {
      if (!areRefAttrValuesConsistent(value, currVal, delta, oldToNewIndex)) return true;
    } else if (currVal !== value) {
      return true;
    }
  }
  return false;
}

export function isNoiseElement(el: any): boolean {
  if (!el) return false;
  const tag = (el.tagName || '').toLowerCase();
  if (
    el.isInteractive ||
    tag === 'button' ||
    tag === 'input' ||
    tag === 'textarea' ||
    tag === 'select'
  )
    return false;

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
    Map<string, { text: string; url: string; valid: boolean }>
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
          const identity = extractElementIdentity(el.attributes);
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
            ...(identity ? { identity } : {}),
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
    const matchedOldIndices = new Set<number>();
    const matchedNewPositions = new Set<number>();
    const oldToNewIndex = new Map<number, number>();
    const added: any[] = [];
    const modified: any[] = [];
    let reindexedCount = 0;
    const reindexedPairs: Array<[number, number]> = [];

    const preparedCurrent = currentElements.map((el) => {
      const isNoise = filterNoise && isNoiseElement(el);
      const currentAttributes = isNoise ? undefined : fingerprintAttributes(el.attributes);
      const identity = isNoise ? undefined : extractElementIdentity(el.attributes);
      const scopeHash = isNoise
        ? undefined
        : el.scopeHash ||
          el.attributes?.['data-scope-hash'] ||
          (el.scopeText ? computeScopeHash(el.scopeText) : undefined);
      return { el, isNoise, currentAttributes, identity, scopeHash };
    });

    const evaluatePair = (
      oldIdx: number,
      old: ElementFingerprint,
      entry: (typeof preparedCurrent)[number],
    ): { changed: boolean; isTimerNoise: boolean; diffHints?: Record<string, unknown> } => {
      const { el, currentAttributes } = entry;
      const delta = typeof el.index === 'number' ? el.index - oldIdx : 0;
      const textChanged =
        normalizeDisplayTextWhitespace(el.text) !== normalizeDisplayTextWhitespace(old.text);
      const roleChanged = (el.role || '') !== (old.role || '');
      const interactiveChanged = Boolean(el.isInteractive) !== old.isInteractive;
      const valChanged = (el.value || '') !== (old.value || '');
      const stateChanged = attributesChanged(
        old.attributes,
        currentAttributes,
        delta,
        oldToNewIndex,
      );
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

      const changed =
        !isTimerNoise &&
        (textChanged ||
          roleChanged ||
          interactiveChanged ||
          valChanged ||
          stateChanged ||
          scrollRevealChanged);
      if (!changed) return { changed: false, isTimerNoise };

      const changes: string[] = [];
      if (textChanged) changes.push('text');
      if (roleChanged) changes.push('role');
      if (interactiveChanged) changes.push('interactive');
      if (valChanged) changes.push('value');
      if (scrollRevealChanged) changes.push('scrollToReveal');
      if (stateChanged) {
        changes.push(
          ...changedAttributeKeys(old.attributes, currentAttributes, delta, oldToNewIndex),
        );
      }

      return {
        changed: true,
        isTimerNoise: false,
        diffHints: {
          ...(textChanged ? { oldText: old.text } : {}),
          ...(valChanged ? { oldValue: old.value } : {}),
          ...(stateChanged && old.attributes ? { oldAttributes: { ...old.attributes } } : {}),
          ...(oldIdx !== el.index ? { previousIndex: oldIdx } : {}),
          changes,
        },
      };
    };

    // Pass 1: Fast-path exact same-index unchanged matches (and ignore noise elements at their index)
    for (let pos = 0; pos < preparedCurrent.length; pos++) {
      const entry = preparedCurrent[pos];
      const idx = entry.el.index;
      if (entry.isNoise) {
        matchedNewPositions.add(pos);
        if (oldMap.has(idx)) matchedOldIndices.add(idx);
        continue;
      }
      const old = oldMap.get(idx);
      if (!old) continue;
      if ((old.tagName || '').toLowerCase() !== (entry.el.tagName || '').toLowerCase()) continue;
      if (old.identity?.id && entry.identity?.id && old.identity.id !== entry.identity.id) continue;
      const comparison = evaluatePair(idx, old, entry);
      if (!comparison.changed) {
        matchedOldIndices.add(idx);
        matchedNewPositions.add(pos);
        oldToNewIndex.set(idx, idx);
      }
    }

    // Pass 2: Structural-shift matching for remaining unmatched elements
    const remainingOldByExactKey = new Map<string, number[]>();
    const remainingOldByStrongKey = new Map<string, number[]>();
    for (const [oldIdx, old] of oldMap.entries()) {
      if (matchedOldIndices.has(oldIdx)) continue;
      const exactKey = elementExactContentKey(
        old.tagName,
        old.role,
        old.text,
        old.value,
        old.isInteractive,
        old.scopeHash,
        old.attributes,
        old.scrollToReveal,
        old.identity,
      );
      const exactBucket = remainingOldByExactKey.get(exactKey);
      if (exactBucket) exactBucket.push(oldIdx);
      else remainingOldByExactKey.set(exactKey, [oldIdx]);

      const strongKey = elementStrongIdentityKey(
        old.tagName,
        old.role,
        old.scopeHash,
        old.identity,
      );
      if (strongKey) {
        const strongBucket = remainingOldByStrongKey.get(strongKey);
        if (strongBucket) strongBucket.push(oldIdx);
        else remainingOldByStrongKey.set(strongKey, [oldIdx]);
      }
    }

    // Pass 2a: Match unchanged elements that merely shifted index
    if (remainingOldByExactKey.size > 0) {
      for (let pos = 0; pos < preparedCurrent.length; pos++) {
        if (matchedNewPositions.has(pos)) continue;
        const entry = preparedCurrent[pos];
        const exactKey = elementExactContentKey(
          entry.el.tagName || '',
          entry.el.role,
          entry.el.text,
          entry.el.value,
          Boolean(entry.el.isInteractive),
          entry.scopeHash,
          entry.currentAttributes,
          entry.el.scrollToReveal,
          entry.identity,
        );
        const bucket = remainingOldByExactKey.get(exactKey);
        while (bucket && bucket.length > 0 && matchedOldIndices.has(bucket[0])) {
          bucket.shift();
        }
        if (bucket && bucket.length > 0) {
          let matchedBucketIdx = -1;
          for (let bIdx = 0; bIdx < bucket.length; bIdx++) {
            const candidateOldIdx = bucket[bIdx];
            if (matchedOldIndices.has(candidateOldIdx)) continue;
            const candidateOld = oldMap.get(candidateOldIdx);
            if (
              candidateOld &&
              areAllRefAttrsConsistent(
                candidateOld.attributes,
                entry.currentAttributes,
                entry.el.index - candidateOldIdx,
                oldToNewIndex,
              )
            ) {
              matchedBucketIdx = bIdx;
              break;
            }
          }
          if (matchedBucketIdx >= 0) {
            const oldIdx = bucket.splice(matchedBucketIdx, 1)[0];
            matchedOldIndices.add(oldIdx);
            matchedNewPositions.add(pos);
            oldToNewIndex.set(oldIdx, entry.el.index);
            if (oldIdx !== entry.el.index) {
              reindexedCount++;
              reindexedPairs.push([oldIdx, entry.el.index]);
            }
          }
        }
      }
    }

    // Pass 2b: Match modified elements across index shifts via unique strong identity
    if (remainingOldByStrongKey.size > 0) {
      const remainingNewStrongCounts = new Map<string, number>();
      const newStrongKeys = new Map<number, string>();
      for (let pos = 0; pos < preparedCurrent.length; pos++) {
        if (matchedNewPositions.has(pos)) continue;
        const entry = preparedCurrent[pos];
        const strongKey = elementStrongIdentityKey(
          entry.el.tagName || '',
          entry.el.role,
          entry.scopeHash,
          entry.identity,
        );
        if (!strongKey) continue;
        newStrongKeys.set(pos, strongKey);
        remainingNewStrongCounts.set(strongKey, (remainingNewStrongCounts.get(strongKey) || 0) + 1);
      }
      for (const [pos, strongKey] of newStrongKeys.entries()) {
        if (matchedNewPositions.has(pos)) continue;
        if (remainingNewStrongCounts.get(strongKey) !== 1) continue;
        const oldBucket = (remainingOldByStrongKey.get(strongKey) || []).filter(
          (oldIdx) => !matchedOldIndices.has(oldIdx),
        );
        if (oldBucket.length !== 1) continue;
        const oldIdx = oldBucket[0];
        const old = oldMap.get(oldIdx)!;
        const entry = preparedCurrent[pos];
        matchedOldIndices.add(oldIdx);
        matchedNewPositions.add(pos);
        oldToNewIndex.set(oldIdx, entry.el.index);
        if (oldIdx !== entry.el.index) {
          reindexedCount++;
          reindexedPairs.push([oldIdx, entry.el.index]);
        }
        const comparison = evaluatePair(oldIdx, old, entry);
        if (comparison.changed) {
          modified.push({
            ...entry.el,
            diffHints: comparison.diffHints,
          });
        }
      }
    }

    // Pass 3: Remaining same-index in-place modifications or genuinely added elements
    for (let pos = 0; pos < preparedCurrent.length; pos++) {
      if (matchedNewPositions.has(pos)) continue;
      const entry = preparedCurrent[pos];
      const idx = entry.el.index;
      const old = !matchedOldIndices.has(idx) ? oldMap.get(idx) : undefined;
      const sameTag =
        old !== undefined &&
        (old.tagName || '').toLowerCase() === (entry.el.tagName || '').toLowerCase();
      const compatibleId =
        !old?.identity?.id || !entry.identity?.id || old.identity.id === entry.identity.id;
      if (old && compatibleId && (sameTag || reindexedCount === 0)) {
        matchedOldIndices.add(idx);
        matchedNewPositions.add(pos);
        oldToNewIndex.set(idx, idx);
        const comparison = evaluatePair(idx, old, entry);
        if (comparison.changed) {
          modified.push({
            ...entry.el,
            diffHints: comparison.diffHints,
          });
        }
      } else {
        added.push(entry.el);
      }
    }

    const removedDetailsAll: RemovedElementDetail[] = [];
    for (const [oldIdx, old] of oldMap.entries()) {
      if (!matchedOldIndices.has(oldIdx)) {
        removedDetailsAll.push(toRemovedDetail(oldIdx, old));
      }
    }
    const removed = removedDetailsAll.map((item) => item.index);

    const totalAdded = added.length;
    const totalModified = modified.length;
    const totalRemoved = removed.length;
    const isTruncated =
      totalAdded > maxDelta || totalModified > maxDelta || totalRemoved > maxDelta;

    const rankedAdded =
      totalAdded > maxDelta
        ? added
            .map((item, order) => ({ item, order, score: deltaElementPriority(item) }))
            .sort((a, b) => b.score - a.score || a.order - b.order)
            .slice(0, maxDelta)
            .map(({ item }) => item)
        : added;
    const rankedModified =
      totalModified > maxDelta
        ? modified
            .map((item, order) => ({ item, order, score: deltaElementPriority(item) }))
            .sort((a, b) => b.score - a.score || a.order - b.order)
            .slice(0, maxDelta)
            .map(({ item }) => item)
        : modified;
    const rankedRemovedDetails =
      totalRemoved > maxDelta
        ? removedDetailsAll
            .map((item, order) => ({ item, order, score: deltaElementPriority(item) }))
            .sort((a, b) => b.score - a.score || a.order - b.order)
            .slice(0, maxDelta)
            .map(({ item }) => item)
        : removedDetailsAll;

    const finalAdded = rankedAdded.map(compactDeltaElement);
    const finalModified = rankedModified.map(compactDeltaElement);
    const finalRemoved = rankedRemovedDetails.map((item) => item.index);

    const unchanged = totalAdded === 0 && totalModified === 0 && totalRemoved === 0;
    const reindexedRanges = reindexedCount > 0 ? summarizeRefShiftPairs(reindexedPairs) : undefined;

    return {
      isDelta: true,
      unchanged,
      revision: currentRev,
      added: finalAdded,
      modified: finalModified,
      removed: finalRemoved,
      ...(rankedRemovedDetails.length > 0 ? { removedDetails: rankedRemovedDetails } : {}),
      ...(reindexedCount > 0 ? { reindexedCount } : {}),
      ...(reindexedRanges ? { reindexedRanges } : {}),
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
    const tabTextBaselines = this.textBaselines.get(tabId);
    if (tabTextBaselines) {
      for (const entry of tabTextBaselines.values()) {
        entry.valid = false;
      }
    }
  }

  public setTextBaseline(
    tabId: number,
    entry: { text: string; textCacheKey: string; url: string },
  ): void {
    let tabEntries = this.textBaselines.get(tabId);
    if (!tabEntries) {
      tabEntries = new Map();
      this.textBaselines.set(tabId, tabEntries);
    }
    tabEntries.delete(entry.textCacheKey);
    tabEntries.set(entry.textCacheKey, {
      text: entry.text,
      url: entry.url,
      valid: true,
    });
    while (tabEntries.size > MAX_TEXT_BASELINES_PER_TAB) {
      const oldestKey = tabEntries.keys().next().value;
      if (oldestKey === undefined) break;
      tabEntries.delete(oldestKey);
    }
    const snapshot = this.cache.get(tabId);
    if (snapshot) {
      snapshot.previousText = entry.text;
      snapshot.textCacheKey = entry.textCacheKey;
    }
  }

  public getTextBaseline(tabId: number, textCacheKey: string, url: string): string | null {
    const tabEntries = this.textBaselines.get(tabId);
    const entry = tabEntries?.get(textCacheKey);
    if (!entry || !entry.valid) return null;
    if (entry.url !== url) return null;
    // Refresh LRU order on hit
    tabEntries!.delete(textCacheKey);
    tabEntries!.set(textCacheKey, entry);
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
