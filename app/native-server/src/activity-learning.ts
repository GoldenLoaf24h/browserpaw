import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  LEARNING_CLICK_ROLES,
  MAX_LEARNING_HOSTS,
  learningHostAllowed,
  normalizeLearningHost,
  type LearningSettings,
  type LearningStatus,
} from 'chrome-mcp-shared';
import { isRecord } from './browser-task-results';
import type { RecipeRecordingStep } from './browser-task-types';
import { browserPawHome } from './learned-recipes';
import { isLearningRecipeStep } from './learning-recipe-step';
import { acquireLock, assertNoLinks, atomicWrite, ensureDirectory } from './cli-files';

export const ACTIVITY_LEARNING_VERSION = 1 as const;
export const ACTIVITY_LEARNING_FILENAME = 'activity-learning.json';
export const MAX_ACTIVITY_LEARNING_BYTES = 512 * 1024;

const MAX_SITES = 128;
const MAX_TRACES = 64;
const MAX_STEPS_PER_TRACE = 40;
const MAX_PATTERN_STEPS = 8;
const MIN_PATTERN_STEPS = 2;
const DISTINCT_TASK_THRESHOLD = 3;
const MAX_SUGGESTIONS = 24;
const MAX_STATUS_SITES = 20;
const MAX_TOP_CLICKS = 5;
const MAX_FINGERPRINTS_PER_SITE = 32;
const MAX_BUCKETS_PER_SITE = 400;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HOURLY_ROLLUP_AGE_MS = 48 * HOUR_MS;
const CLICK_FRESHNESS_MS = 10_000;
const NIGHTLY_HOUR = 2;
const NIGHTLY_MINUTE = 0;

const FINGERPRINT_PATTERN = /^[a-f0-9]{64}$/;
const TASK_DIGEST_PATTERN = /^[a-f0-9]{16,64}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const RETENTION_VALUES = ['day', 'week', 'month', 'year', 'forever'] as const;
const SCHEDULE_VALUES = ['off', 'nightly', 'custom'] as const;
const ROLE_SET = new Set<string>(LEARNING_CLICK_ROLES);

type Retention = LearningSettings['retention'];
type LearningStep = Exclude<RecipeRecordingStep, string>;

export const DEFAULT_LEARNING_SETTINGS: LearningSettings = {
  cliEnabled: false,
  clicksEnabled: false,
  hosts: [],
  schedule: 'off',
  customTime: '02:00',
  retention: 'week',
};

interface LearningSiteBucket {
  startMs: number;
  span: 'hour' | 'day';
  lastMs: number;
  clickCount: number;
  cliCount: number;
  clickRoles: Record<string, number>;
  fingerprints: Record<string, number>;
}

interface LearningSite {
  host: string;
  firstSeenMs: number;
  lastSeenMs: number;
  firstSeenAt: string;
  lastSeenAt: string;
  buckets: LearningSiteBucket[];
}

interface LearningTrace {
  id: string;
  task: string;
  host: string;
  steps: LearningStep[];
  startedAtMs: number;
  updatedAtMs: number;
  broken: boolean;
}

interface LearningSuggestion {
  id: string;
  host: string;
  count: number;
  steps: LearningStep[];
  createdAtMs: number;
}

interface LearningStore {
  version: typeof ACTIVITY_LEARNING_VERSION;
  settings: LearningSettings;
  configuredAt: number;
  scheduleConfiguredAt: number;
  clearedAt: number;
  updatedAt: string;
  lastRunAt?: string;
  seq: number;
  sites: Record<string, LearningSite>;
  traces: Record<string, LearningTrace>;
  suggestions: LearningSuggestion[];
}

export function activityLearningPath(homeDir = browserPawHome()): string {
  return path.join(browserPawHome(homeDir), ACTIVITY_LEARNING_FILENAME);
}

function activityLearningLockPath(homeDir: string): string {
  return path.join(browserPawHome(homeDir), '.activity-learning.lock');
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function retentionCutoff(retention: Retention, now: number): number | undefined {
  const span =
    retention === 'day'
      ? DAY_MS
      : retention === 'week'
        ? 7 * DAY_MS
        : retention === 'month'
          ? 30 * DAY_MS
          : retention === 'year'
            ? 365 * DAY_MS
            : undefined;
  return span === undefined ? undefined : now - span;
}

function cloneStep(step: LearningStep): LearningStep {
  return {
    argv: [...step.argv],
    inputs: step.inputs.map((input) => ({ ...input })),
  };
}

function emptyStore(now: number): LearningStore {
  return {
    version: ACTIVITY_LEARNING_VERSION,
    settings: { ...DEFAULT_LEARNING_SETTINGS, hosts: [] },
    configuredAt: 0,
    scheduleConfiguredAt: 0,
    clearedAt: 0,
    updatedAt: iso(now),
    seq: 0,
    sites: {},
    traces: {},
    suggestions: [],
  };
}

function sanitizeHosts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const hosts: string[] = [];
  for (const value of raw) {
    const host = normalizeLearningHost(value);
    if (!host || seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
    if (hosts.length >= MAX_LEARNING_HOSTS) break;
  }
  return hosts;
}

function sanitizeSettings(raw: unknown): LearningSettings {
  const settings: LearningSettings = { ...DEFAULT_LEARNING_SETTINGS, hosts: [] };
  if (!isRecord(raw)) return settings;
  if (typeof raw.cliEnabled === 'boolean') settings.cliEnabled = raw.cliEnabled;
  if (typeof raw.clicksEnabled === 'boolean') settings.clicksEnabled = raw.clicksEnabled;
  settings.hosts = sanitizeHosts(raw.hosts);
  if (!settings.hosts.length && Array.isArray(raw.excludedHosts)) {
    settings.excludedHosts = sanitizeHosts(raw.excludedHosts);
  }
  if (SCHEDULE_VALUES.includes(raw.schedule as (typeof SCHEDULE_VALUES)[number])) {
    settings.schedule = raw.schedule as LearningSettings['schedule'];
  }
  if (typeof raw.customTime === 'string' && TIME_PATTERN.test(raw.customTime)) {
    settings.customTime = raw.customTime;
  }
  if (RETENTION_VALUES.includes(raw.retention as Retention)) {
    settings.retention = raw.retention as Retention;
  }
  return settings;
}

function sanitizeCountMap(
  raw: unknown,
  allowKey: (key: string) => boolean,
): Record<string, number> {
  const result: Record<string, number> = {};
  if (!isRecord(raw)) return result;
  for (const [key, count] of Object.entries(raw)) {
    if (allowKey(key) && typeof count === 'number' && Number.isFinite(count) && count > 0) {
      result[key] = Math.floor(count);
    }
  }
  return result;
}

function bucketStartFor(ms: number, span: 'hour' | 'day'): number {
  const unit = span === 'day' ? DAY_MS : HOUR_MS;
  return Math.floor(ms / unit) * unit;
}

function syncSiteSeenRange(site: LearningSite): void {
  if (site.buckets.length === 0) return;
  let firstSeenMs = site.buckets[0]!.lastMs;
  let lastSeenMs = site.buckets[0]!.lastMs;
  for (const bucket of site.buckets) {
    if (bucket.lastMs < firstSeenMs) firstSeenMs = bucket.lastMs;
    if (bucket.lastMs > lastSeenMs) lastSeenMs = bucket.lastMs;
  }
  site.firstSeenMs = firstSeenMs;
  site.lastSeenMs = lastSeenMs;
  site.firstSeenAt = iso(firstSeenMs);
  site.lastSeenAt = iso(lastSeenMs);
}

function boundSiteFingerprints(site: LearningSite): void {
  const totals = new Map<string, number>();
  for (const bucket of site.buckets) {
    for (const [fingerprint, count] of Object.entries(bucket.fingerprints)) {
      totals.set(fingerprint, (totals.get(fingerprint) ?? 0) + count);
    }
  }
  if (totals.size <= MAX_FINGERPRINTS_PER_SITE) return;
  const kept = new Set(
    [...totals.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, MAX_FINGERPRINTS_PER_SITE)
      .map(([fingerprint]) => fingerprint),
  );
  for (const bucket of site.buckets) {
    for (const fingerprint of Object.keys(bucket.fingerprints)) {
      if (!kept.has(fingerprint)) delete bucket.fingerprints[fingerprint];
    }
  }
}

function compactSiteBuckets(site: LearningSite, now: number): void {
  const rollupBefore = now - HOURLY_ROLLUP_AGE_MS;
  const merged = new Map<string, LearningSiteBucket>();
  for (const bucket of site.buckets) {
    if (bucket.clickCount <= 0 && bucket.cliCount <= 0) continue;
    const span: 'hour' | 'day' =
      bucket.span === 'day' || bucket.lastMs < rollupBefore ? 'day' : 'hour';
    const startMs = bucketStartFor(bucket.startMs, span);
    const key = `${span}:${startMs}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, {
        startMs,
        span,
        lastMs: bucket.lastMs,
        clickCount: bucket.clickCount,
        cliCount: bucket.cliCount,
        clickRoles: { ...bucket.clickRoles },
        fingerprints: { ...bucket.fingerprints },
      });
      continue;
    }
    existing.lastMs = Math.max(existing.lastMs, bucket.lastMs);
    existing.clickCount += bucket.clickCount;
    existing.cliCount += bucket.cliCount;
    for (const [role, count] of Object.entries(bucket.clickRoles)) {
      existing.clickRoles[role] = (existing.clickRoles[role] ?? 0) + count;
    }
    for (const [fingerprint, count] of Object.entries(bucket.fingerprints)) {
      existing.fingerprints[fingerprint] = (existing.fingerprints[fingerprint] ?? 0) + count;
    }
  }
  const next = [...merged.values()].sort(
    (left, right) =>
      left.startMs - right.startMs || (left.span === right.span ? 0 : left.span === 'day' ? -1 : 1),
  );
  site.buckets =
    next.length > MAX_BUCKETS_PER_SITE ? next.slice(next.length - MAX_BUCKETS_PER_SITE) : next;
  boundSiteFingerprints(site);
  syncSiteSeenRange(site);
}

function sanitizeBucket(raw: unknown): LearningSiteBucket | undefined {
  if (!isRecord(raw)) return undefined;
  const span = raw.span === 'day' ? 'day' : raw.span === 'hour' ? 'hour' : undefined;
  const startMs =
    typeof raw.startMs === 'number' && Number.isFinite(raw.startMs) && raw.startMs >= 0
      ? Math.floor(raw.startMs)
      : undefined;
  if (!span || startMs === undefined) return undefined;
  const lastMs =
    typeof raw.lastMs === 'number' && Number.isFinite(raw.lastMs) && raw.lastMs >= 0
      ? Math.floor(raw.lastMs)
      : startMs;
  const clickCount = nonNegativeInt(raw.clickCount);
  const cliCount = nonNegativeInt(raw.cliCount);
  if (clickCount === 0 && cliCount === 0) return undefined;
  return {
    startMs: bucketStartFor(startMs, span),
    span,
    lastMs,
    clickCount,
    cliCount,
    clickRoles: sanitizeCountMap(raw.clickRoles, (role) => ROLE_SET.has(role)),
    fingerprints: sanitizeCountMap(raw.fingerprints, (fp) => FINGERPRINT_PATTERN.test(fp)),
  };
}

function sanitizeSite(raw: unknown, now: number): LearningSite | undefined {
  if (!isRecord(raw)) return undefined;
  const host = normalizeLearningHost(raw.host);
  if (!host) return undefined;
  const buckets: LearningSiteBucket[] = [];
  if (Array.isArray(raw.buckets)) {
    for (const entry of raw.buckets) {
      const bucket = sanitizeBucket(entry);
      if (bucket) buckets.push(bucket);
    }
  } else {
    const clickCount = nonNegativeInt(raw.clickCount);
    const cliCount = nonNegativeInt(raw.cliCount);
    if (clickCount > 0 || cliCount > 0) {
      const lastSeenMs =
        typeof raw.lastSeenMs === 'number' && Number.isFinite(raw.lastSeenMs) && raw.lastSeenMs >= 0
          ? Math.floor(raw.lastSeenMs)
          : now;
      buckets.push({
        startMs: bucketStartFor(lastSeenMs, 'hour'),
        span: 'hour',
        lastMs: lastSeenMs,
        clickCount,
        cliCount,
        clickRoles: sanitizeCountMap(raw.clickRoles, (role) => ROLE_SET.has(role)),
        fingerprints: sanitizeCountMap(raw.fingerprints, (fp) => FINGERPRINT_PATTERN.test(fp)),
      });
    }
  }
  if (buckets.length === 0) return undefined;
  const site: LearningSite = {
    host,
    firstSeenMs: buckets[0]!.lastMs,
    lastSeenMs: buckets[0]!.lastMs,
    firstSeenAt: iso(buckets[0]!.lastMs),
    lastSeenAt: iso(buckets[0]!.lastMs),
    buckets,
  };
  compactSiteBuckets(site, now);
  return site.buckets.length > 0 ? site : undefined;
}

function sanitizeTrace(raw: unknown): LearningTrace | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.id !== 'string' || !raw.id) return undefined;
  if (typeof raw.task !== 'string' || !TASK_DIGEST_PATTERN.test(raw.task)) return undefined;
  const host = normalizeLearningHost(raw.host);
  if (!host) return undefined;
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) return undefined;
  const steps: LearningStep[] = [];
  for (const step of raw.steps.slice(0, MAX_STEPS_PER_TRACE)) {
    if (!isLearningRecipeStep(step)) return undefined;
    steps.push(cloneStep(step));
  }
  const startedAtMs =
    typeof raw.startedAtMs === 'number' && Number.isFinite(raw.startedAtMs) && raw.startedAtMs >= 0
      ? raw.startedAtMs
      : 0;
  const updatedAtMs =
    typeof raw.updatedAtMs === 'number' && Number.isFinite(raw.updatedAtMs) && raw.updatedAtMs >= 0
      ? raw.updatedAtMs
      : startedAtMs;
  return {
    id: raw.id.slice(0, 128),
    task: raw.task,
    host,
    steps,
    startedAtMs,
    updatedAtMs,
    broken: raw.broken === true,
  };
}

function sanitizeSuggestion(raw: unknown): LearningSuggestion | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.id !== 'string' || !raw.id) return undefined;
  const host = normalizeLearningHost(raw.host);
  if (!host) return undefined;
  if (!Array.isArray(raw.steps) || raw.steps.length < MIN_PATTERN_STEPS) return undefined;
  const steps: LearningStep[] = [];
  for (const step of raw.steps.slice(0, MAX_PATTERN_STEPS)) {
    if (!isLearningRecipeStep(step)) return undefined;
    steps.push(cloneStep(step));
  }
  const createdAtMs =
    typeof raw.createdAtMs === 'number' && Number.isFinite(raw.createdAtMs) && raw.createdAtMs >= 0
      ? raw.createdAtMs
      : 0;
  return {
    id: raw.id.slice(0, 128),
    host,
    count: Math.max(DISTINCT_TASK_THRESHOLD, nonNegativeInt(raw.count)),
    steps,
    createdAtMs,
  };
}

function sanitizeStore(raw: unknown, now: number): LearningStore {
  const store = emptyStore(now);
  if (!isRecord(raw) || raw.version !== ACTIVITY_LEARNING_VERSION) return store;
  store.settings = sanitizeSettings(raw.settings);
  store.configuredAt = nonNegativeInt(raw.configuredAt);
  store.scheduleConfiguredAt = Object.prototype.hasOwnProperty.call(raw, 'scheduleConfiguredAt')
    ? nonNegativeInt(raw.scheduleConfiguredAt)
    : store.configuredAt;
  store.clearedAt = nonNegativeInt(raw.clearedAt);
  store.seq = nonNegativeInt(raw.seq);
  if (typeof raw.updatedAt === 'string' && Number.isFinite(Date.parse(raw.updatedAt))) {
    store.updatedAt = raw.updatedAt;
  }
  if (typeof raw.lastRunAt === 'string' && Number.isFinite(Date.parse(raw.lastRunAt))) {
    store.lastRunAt = raw.lastRunAt;
  }
  if (isRecord(raw.sites)) {
    for (const value of Object.values(raw.sites)) {
      const site = sanitizeSite(value, now);
      if (site) store.sites[site.host] = site;
    }
  }
  if (isRecord(raw.traces)) {
    for (const value of Object.values(raw.traces)) {
      const trace = sanitizeTrace(value);
      if (trace) store.traces[trace.id] = trace;
    }
  }
  if (Array.isArray(raw.suggestions)) {
    for (const value of raw.suggestions) {
      const suggestion = sanitizeSuggestion(value);
      if (suggestion) store.suggestions.push(suggestion);
    }
  }
  return store;
}

function readStoreInternal(
  homeDir: string,
  now: number,
): { store: LearningStore; corrupt: boolean } {
  const file = activityLearningPath(homeDir);
  try {
    assertNoLinks(file);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { store: emptyStore(now), corrupt: false };
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_ACTIVITY_LEARNING_BYTES) {
      return { store: emptyStore(now), corrupt: true };
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!isRecord(parsed) || parsed.version !== ACTIVITY_LEARNING_VERSION) {
      return { store: emptyStore(now), corrupt: true };
    }
    return { store: sanitizeStore(parsed, now), corrupt: false };
  } catch {
    return { store: emptyStore(now), corrupt: true };
  }
}

function quarantineCorruptStore(homeDir: string, now: number): void {
  const file = activityLearningPath(homeDir);
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return;
    fs.renameSync(file, `${file}.corrupt.${now}`);
  } catch {
    // Best-effort only; the fresh store below still fails closed to defaults.
  }
}

function ensureSiteBucket(
  store: LearningStore,
  host: string,
  eventMs: number,
): { site: LearningSite; bucket: LearningSiteBucket } {
  const site =
    store.sites[host] ??
    (store.sites[host] = {
      host,
      firstSeenMs: eventMs,
      lastSeenMs: eventMs,
      firstSeenAt: iso(eventMs),
      lastSeenAt: iso(eventMs),
      buckets: [],
    });
  const startMs = bucketStartFor(eventMs, 'hour');
  let bucket = site.buckets.find(
    (candidate) => candidate.span === 'hour' && candidate.startMs === startMs,
  );
  if (!bucket) {
    bucket = {
      startMs,
      span: 'hour',
      lastMs: eventMs,
      clickCount: 0,
      cliCount: 0,
      clickRoles: {},
      fingerprints: {},
    };
    site.buckets.push(bucket);
  } else if (eventMs > bucket.lastMs) {
    bucket.lastMs = eventMs;
  }
  return { site, bucket };
}

function bumpSiteCli(store: LearningStore, host: string, now: number, delta: number): void {
  const { site, bucket } = ensureSiteBucket(store, host, now);
  bucket.cliCount += delta;
  compactSiteBuckets(site, now);
}

function pruneDisallowedHosts(store: LearningStore): boolean {
  let changed = false;
  for (const host of Object.keys(store.sites)) {
    if (!learningHostAllowed(store.settings, host)) {
      delete store.sites[host];
      changed = true;
    }
  }
  for (const [id, trace] of Object.entries(store.traces)) {
    if (!learningHostAllowed(store.settings, trace.host)) {
      delete store.traces[id];
      changed = true;
    }
  }
  const keptSuggestions = store.suggestions.filter((suggestion) =>
    learningHostAllowed(store.settings, suggestion.host),
  );
  if (keptSuggestions.length !== store.suggestions.length) {
    store.suggestions = keptSuggestions;
    changed = true;
  }
  return changed;
}

function pruneRetention(store: LearningStore, now: number): boolean {
  const cutoff = retentionCutoff(store.settings.retention, now);
  if (cutoff === undefined) return false;
  let changed = false;
  for (const [host, site] of Object.entries(store.sites)) {
    const kept = site.buckets.filter((bucket) => bucket.lastMs >= cutoff);
    if (kept.length !== site.buckets.length) changed = true;
    if (kept.length === 0) {
      delete store.sites[host];
      changed = true;
    } else if (kept.length !== site.buckets.length) {
      site.buckets = kept;
      syncSiteSeenRange(site);
    }
  }
  for (const [id, trace] of Object.entries(store.traces)) {
    if (trace.updatedAtMs < cutoff) {
      delete store.traces[id];
      changed = true;
    }
  }
  const keptSuggestions = store.suggestions.filter(
    (suggestion) => suggestion.createdAtMs >= cutoff,
  );
  if (keptSuggestions.length !== store.suggestions.length) {
    store.suggestions = keptSuggestions;
    changed = true;
  }
  return changed;
}

function enforceCaps(store: LearningStore): void {
  const sites = Object.values(store.sites);
  if (sites.length > MAX_SITES) {
    sites.sort((left, right) => left.lastSeenMs - right.lastSeenMs);
    for (const site of sites.slice(0, sites.length - MAX_SITES)) delete store.sites[site.host];
  }
  const traces = Object.values(store.traces);
  if (traces.length > MAX_TRACES) {
    traces.sort((left, right) => left.updatedAtMs - right.updatedAtMs);
    for (const trace of traces.slice(0, traces.length - MAX_TRACES)) delete store.traces[trace.id];
  }
  if (store.suggestions.length > MAX_SUGGESTIONS) {
    store.suggestions = [...store.suggestions]
      .sort((left, right) => right.createdAtMs - left.createdAtMs)
      .slice(0, MAX_SUGGESTIONS);
  }
}

function dropOneOldest(store: LearningStore): boolean {
  if (store.suggestions.length > 0) {
    let oldest = store.suggestions[0]!;
    for (const suggestion of store.suggestions) {
      if (suggestion.createdAtMs < oldest.createdAtMs) oldest = suggestion;
    }
    store.suggestions = store.suggestions.filter((suggestion) => suggestion !== oldest);
    return true;
  }
  const traces = Object.values(store.traces);
  if (traces.length > 0) {
    let oldest = traces[0]!;
    for (const trace of traces) if (trace.updatedAtMs < oldest.updatedAtMs) oldest = trace;
    delete store.traces[oldest.id];
    return true;
  }
  const sites = Object.values(store.sites);
  if (sites.length > 0) {
    let oldestSite: LearningSite | undefined;
    let oldestBucketIndex = -1;
    let oldestBucketMs = Number.POSITIVE_INFINITY;
    for (const site of sites) {
      if (site.buckets.length === 0) {
        delete store.sites[site.host];
        return true;
      }
      for (let index = 0; index < site.buckets.length; index += 1) {
        const candidate = site.buckets[index]!;
        if (candidate.lastMs < oldestBucketMs) {
          oldestBucketMs = candidate.lastMs;
          oldestSite = site;
          oldestBucketIndex = index;
        }
      }
    }
    if (oldestSite && oldestBucketIndex >= 0) {
      oldestSite.buckets.splice(oldestBucketIndex, 1);
      if (oldestSite.buckets.length === 0) delete store.sites[oldestSite.host];
      else syncSiteSeenRange(oldestSite);
      return true;
    }
    return true;
  }
  return false;
}

function writeStore(homeDir: string, store: LearningStore, now: number): void {
  ensureDirectory(browserPawHome(homeDir));
  store.updatedAt = iso(now);
  enforceCaps(store);
  let data = `${JSON.stringify(store, null, 2)}\n`;
  while (Buffer.byteLength(data, 'utf8') > MAX_ACTIVITY_LEARNING_BYTES) {
    if (!dropOneOldest(store)) break;
    data = `${JSON.stringify(store, null, 2)}\n`;
  }
  atomicWrite(activityLearningPath(homeDir), data);
  cliEnabledCache = undefined;
}

function digestTask(taskId: string): string {
  return createHash('sha256').update(taskId).digest('hex');
}

function traceSeq(id: string): number {
  const dot = id.lastIndexOf('.');
  if (dot < 0) return 0;
  const parsed = Number(id.slice(dot + 1));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function findActiveTrace(store: LearningStore, taskDigest: string): LearningTrace | undefined {
  let active: LearningTrace | undefined;
  for (const trace of Object.values(store.traces)) {
    if (trace.task !== taskDigest) continue;
    if (
      !active ||
      trace.startedAtMs > active.startedAtMs ||
      (trace.startedAtMs === active.startedAtMs && trace.updatedAtMs > active.updatedAtMs) ||
      (trace.startedAtMs === active.startedAtMs &&
        trace.updatedAtMs === active.updatedAtMs &&
        traceSeq(trace.id) > traceSeq(active.id))
    ) {
      active = trace;
    }
  }
  return active;
}

function hostsChanged(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return true;
  const leftSet = [...left].sort();
  const rightSet = [...right].sort();
  return leftSet.some((host, index) => host !== rightSet[index]);
}

function coerceSettings(patch: unknown, current: LearningSettings): LearningSettings {
  if (!isRecord(patch)) throw new Error('Learning settings must be an object.');
  const next: LearningSettings = { ...current, hosts: [...current.hosts] };
  for (const key of ['cliEnabled', 'clicksEnabled'] as const) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      if (typeof patch[key] !== 'boolean') throw new Error(`${key} must be a boolean.`);
      next[key] = patch[key];
    }
  }
  for (const key of ['hosts', 'excludedHosts'] as const) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    const list = patch[key];
    if (!Array.isArray(list)) throw new Error(`${key} must be an array of hostnames.`);
    if (list.length > MAX_LEARNING_HOSTS) {
      throw new Error(`At most ${MAX_LEARNING_HOSTS} hosts.`);
    }
    for (const value of list) {
      if (normalizeLearningHost(value) === undefined) {
        throw new Error('Each host must be a bare DNS name, IPv4, or localhost.');
      }
    }
    next[key] = sanitizeHosts(list);
    if (key === 'excludedHosts') next.hosts = [];
    else delete next.excludedHosts;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'schedule')) {
    if (!SCHEDULE_VALUES.includes(patch.schedule as (typeof SCHEDULE_VALUES)[number])) {
      throw new Error('schedule must be off, nightly, or custom.');
    }
    next.schedule = patch.schedule as LearningSettings['schedule'];
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'customTime')) {
    if (typeof patch.customTime !== 'string' || !TIME_PATTERN.test(patch.customTime)) {
      throw new Error('customTime must be HH:MM in 24-hour time.');
    }
    next.customTime = patch.customTime;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'retention')) {
    if (!RETENTION_VALUES.includes(patch.retention as Retention)) {
      throw new Error('retention must be day, week, month, year, or forever.');
    }
    next.retention = patch.retention as Retention;
  }
  if (next.schedule === 'custom' && !TIME_PATTERN.test(next.customTime)) {
    throw new Error('customTime must be HH:MM in 24-hour time.');
  }
  return next;
}

/**
 * Cheap opt-in probe used before per-command capture. It never writes: a
 * missing store means learning is off. A small mtime/size cache avoids a full
 * parse on every eligible CLI command while still seeing edits from other
 * processes (CLI start/stop, Options) on the next call.
 */
let cliEnabledCache:
  | { file: string; mtimeMs: number; ctimeMs: number; size: number; ino: number; enabled: boolean }
  | undefined;

export function learningCliEnabled(homeDir = browserPawHome()): boolean {
  const file = activityLearningPath(homeDir);
  let stat;
  try {
    stat = fs.lstatSync(file, { throwIfNoEntry: false });
  } catch {
    cliEnabledCache = undefined;
    return false;
  }
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    cliEnabledCache = undefined;
    return false;
  }
  if (
    cliEnabledCache &&
    cliEnabledCache.file === file &&
    cliEnabledCache.mtimeMs === stat.mtimeMs &&
    cliEnabledCache.ctimeMs === stat.ctimeMs &&
    cliEnabledCache.size === stat.size &&
    cliEnabledCache.ino === stat.ino
  ) {
    return cliEnabledCache.enabled;
  }
  let enabled = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    enabled = isRecord(parsed) && isRecord(parsed.settings) && parsed.settings.cliEnabled === true;
  } catch {
    enabled = false;
  }
  cliEnabledCache = {
    file,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: stat.ino,
    enabled,
  };
  return enabled;
}

export function configureLearning(
  input: unknown | ((settings: LearningSettings) => unknown),
  homeDir = browserPawHome(),
  now = Date.now(),
): LearningSettings {
  const home = browserPawHome(homeDir);
  ensureDirectory(home);
  const unlock = acquireLock(activityLearningLockPath(home), {
    timeoutMs: 2_000,
    retryDelayMs: 25,
  });
  try {
    const { store, corrupt } = readStoreInternal(home, now);
    if (corrupt) quarantineCorruptStore(home, now);
    const current = { ...store.settings, hosts: [...store.settings.hosts] };
    const raw =
      typeof input === 'function'
        ? (input as (settings: LearningSettings) => unknown)({
            ...current,
            hosts: [...current.hosts],
          })
        : input;
    const next = coerceSettings(raw, current);
    const hostsDidChange =
      hostsChanged(next.hosts, current.hosts) ||
      Boolean(next.excludedHosts) !== Boolean(current.excludedHosts) ||
      hostsChanged(next.excludedHosts ?? [], current.excludedHosts ?? []);
    const captureScopeChanged =
      next.cliEnabled !== current.cliEnabled ||
      next.clicksEnabled !== current.clicksEnabled ||
      hostsDidChange;
    const scheduleChanged =
      next.schedule !== current.schedule || next.customTime !== current.customTime;
    store.settings = next;
    if (captureScopeChanged) store.configuredAt = now;
    if (scheduleChanged) store.scheduleConfiguredAt = now;
    if (hostsDidChange) pruneDisallowedHosts(store);
    pruneRetention(store, now);
    writeStore(home, store, now);
    return { ...next, hosts: [...next.hosts] };
  } finally {
    unlock();
  }
}

export function clearLearning(
  homeDir = browserPawHome(),
  now = Date.now(),
): {
  clearedSites: number;
  clearedTraces: number;
  clearedSuggestions: number;
} {
  const home = browserPawHome(homeDir);
  const file = activityLearningPath(home);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink()) {
    return { clearedSites: 0, clearedTraces: 0, clearedSuggestions: 0 };
  }
  const unlock = acquireLock(activityLearningLockPath(home), {
    timeoutMs: 2_000,
    retryDelayMs: 25,
  });
  try {
    const { store } = readStoreInternal(home, now);
    const counts = {
      clearedSites: Object.keys(store.sites).length,
      clearedTraces: Object.keys(store.traces).length,
      clearedSuggestions: store.suggestions.length,
    };
    store.sites = {};
    store.traces = {};
    store.suggestions = [];
    delete store.lastRunAt;
    store.clearedAt = now;
    writeStore(home, store, now);
    return counts;
  } finally {
    unlock();
  }
}

export function clearLearningForHosts(
  hosts: readonly string[],
  homeDir = browserPawHome(),
  now = Date.now(),
): {
  clearedSites: number;
  clearedTraces: number;
  clearedSuggestions: number;
} {
  const normalized = [
    ...new Set(
      hosts
        .map((host) => normalizeLearningHost(host))
        .filter((host): host is string => Boolean(host)),
    ),
  ];
  if (normalized.length === 0) {
    return { clearedSites: 0, clearedTraces: 0, clearedSuggestions: 0 };
  }
  const matchesTarget = (candidateHost: string): boolean => {
    const clean = candidateHost
      .trim()
      .toLowerCase()
      .replace(/^www\./, '');
    return normalized.some((target) => {
      const targetClean = target.replace(/^www\./, '');
      return (
        clean === targetClean ||
        clean.endsWith(`.${targetClean}`) ||
        targetClean.endsWith(`.${clean}`)
      );
    });
  };
  const home = browserPawHome(homeDir);
  const file = activityLearningPath(home);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink()) {
    return { clearedSites: 0, clearedTraces: 0, clearedSuggestions: 0 };
  }
  const unlock = acquireLock(activityLearningLockPath(home), {
    timeoutMs: 2_000,
    retryDelayMs: 25,
  });
  try {
    const { store } = readStoreInternal(home, now);
    let clearedSites = 0;
    let clearedTraces = 0;
    for (const host of Object.keys(store.sites)) {
      if (matchesTarget(host)) {
        delete store.sites[host];
        clearedSites += 1;
      }
    }
    for (const [id, trace] of Object.entries(store.traces)) {
      if (matchesTarget(trace.host)) {
        delete store.traces[id];
        clearedTraces += 1;
      }
    }
    const beforeSuggestions = store.suggestions.length;
    store.suggestions = store.suggestions.filter((suggestion) => !matchesTarget(suggestion.host));
    const clearedSuggestions = beforeSuggestions - store.suggestions.length;
    if (clearedSites > 0 || clearedTraces > 0 || clearedSuggestions > 0) {
      writeStore(home, store, now);
    }
    return { clearedSites, clearedTraces, clearedSuggestions };
  } finally {
    unlock();
  }
}

function isPrefix(shorter: readonly LearningStep[], longer: readonly LearningStep[]): boolean {
  if (shorter.length > longer.length) return false;
  return shorter.every(
    (step, index) => JSON.stringify(step.argv) === JSON.stringify(longer[index]!.argv),
  );
}

function isSubset(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

function slugHost(host: string): string {
  const slug = host
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug || 'site';
}

function mineSuggestions(store: LearningStore, now: number): LearningSuggestion[] {
  const byHost = new Map<string, LearningTrace[]>();
  for (const trace of Object.values(store.traces)) {
    if (!learningHostAllowed(store.settings, trace.host)) continue;
    if (trace.broken) continue;
    if (trace.steps.length < MIN_PATTERN_STEPS) continue;
    const list = byHost.get(trace.host) ?? [];
    list.push(trace);
    byHost.set(trace.host, list);
  }

  type Candidate = {
    host: string;
    steps: LearningStep[];
    tasks: Set<string>;
    signature: string;
    latestUpdatedAtMs: number;
  };
  const candidates: Candidate[] = [];
  for (const [host, traces] of byHost) {
    const groups = new Map<
      string,
      { steps: LearningStep[]; tasks: Set<string>; latestUpdatedAtMs: number }
    >();
    for (const trace of traces) {
      const maxLength = Math.min(MAX_PATTERN_STEPS, trace.steps.length);
      for (let length = MIN_PATTERN_STEPS; length <= maxLength; length += 1) {
        const window = trace.steps.slice(0, length);
        const signature = JSON.stringify(window.map((step) => step.argv));
        const group = groups.get(signature) ?? {
          steps: window,
          tasks: new Set<string>(),
          latestUpdatedAtMs: trace.updatedAtMs,
        };
        group.tasks.add(trace.task);
        group.latestUpdatedAtMs = Math.max(group.latestUpdatedAtMs, trace.updatedAtMs);
        groups.set(signature, group);
      }
    }
    for (const [signature, group] of groups) {
      if (group.tasks.size >= DISTINCT_TASK_THRESHOLD) {
        candidates.push({
          host,
          steps: group.steps,
          tasks: group.tasks,
          signature,
          latestUpdatedAtMs: group.latestUpdatedAtMs,
        });
      }
    }
  }

  candidates.sort(
    (left, right) =>
      right.steps.length - left.steps.length ||
      right.tasks.size - left.tasks.size ||
      left.signature.localeCompare(right.signature),
  );
  const kept: Candidate[] = [];
  for (const candidate of candidates) {
    const covered = kept.some(
      (existing) =>
        existing.host === candidate.host &&
        isPrefix(candidate.steps, existing.steps) &&
        isSubset(candidate.tasks, existing.tasks),
    );
    if (!covered) kept.push(candidate);
  }

  return kept.slice(0, MAX_SUGGESTIONS).map((candidate) => ({
    id: `${slugHost(candidate.host)}-${createHash('sha256').update(candidate.signature).digest('hex').slice(0, 10)}`,
    host: candidate.host,
    count: candidate.tasks.size,
    steps: candidate.steps.map(cloneStep),
    createdAtMs: Math.min(candidate.latestUpdatedAtMs, now),
  }));
}

function latestScheduledSlotMs(
  schedule: 'nightly' | 'custom',
  customTime: string,
  now: number,
): number {
  const [hours, minutes] =
    schedule === 'nightly'
      ? [NIGHTLY_HOUR, NIGHTLY_MINUTE]
      : customTime.split(':').map((part) => Number(part));
  const current = new Date(now);
  const todaySlot = new Date(
    current.getFullYear(),
    current.getMonth(),
    current.getDate(),
    hours,
    minutes,
    0,
    0,
  ).getTime();
  if (now >= todaySlot) return todaySlot;
  return new Date(
    current.getFullYear(),
    current.getMonth(),
    current.getDate() - 1,
    hours,
    minutes,
    0,
    0,
  ).getTime();
}

function isScheduledRunDue(store: LearningStore, now: number): boolean {
  if (store.settings.schedule === 'off') return false;
  const dueSlot = latestScheduledSlotMs(store.settings.schedule, store.settings.customTime, now);
  const baseline = Math.max(store.scheduleConfiguredAt, store.clearedAt);
  if (dueSlot < baseline) return false;
  const lastRunMs = store.lastRunAt ? Date.parse(store.lastRunAt) : Number.NaN;
  if (Number.isFinite(lastRunMs) && lastRunMs >= dueSlot) return false;
  return true;
}

export function runLearning(
  options: { scheduled?: boolean; homeDir?: string; now?: number } = {},
): {
  ran: boolean;
  reason?: string;
  hosts: number;
  traces: number;
  suggestions: number;
  lastRunAt?: string;
} {
  const home = browserPawHome(options.homeDir ?? browserPawHome());
  const now = options.now ?? Date.now();
  const file = activityLearningPath(home);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink()) {
    return { ran: false, reason: 'no-store', hosts: 0, traces: 0, suggestions: 0 };
  }
  const unlock = acquireLock(activityLearningLockPath(home), {
    timeoutMs: 2_000,
    retryDelayMs: 25,
  });
  try {
    const { store, corrupt } = readStoreInternal(home, now);
    if (corrupt) quarantineCorruptStore(home, now);
    const pruned = pruneRetention(store, now);
    if (options.scheduled) {
      const skipReason =
        store.settings.schedule === 'off'
          ? 'schedule-off'
          : !isScheduledRunDue(store, now)
            ? 'not-due'
            : undefined;
      if (skipReason) {
        if (pruned) writeStore(home, store, now);
        return {
          ran: false,
          reason: skipReason,
          hosts: new Set(Object.values(store.traces).map((trace) => trace.host)).size,
          traces: Object.keys(store.traces).length,
          suggestions: store.suggestions.length,
          ...(store.lastRunAt ? { lastRunAt: store.lastRunAt } : {}),
        };
      }
    }
    const suggestions = mineSuggestions(store, now);
    store.suggestions = suggestions;
    store.lastRunAt = iso(now);
    writeStore(home, store, now);
    return {
      ran: true,
      hosts: new Set(Object.values(store.traces).map((trace) => trace.host)).size,
      traces: Object.keys(store.traces).length,
      suggestions: suggestions.length,
      lastRunAt: store.lastRunAt,
    };
  } finally {
    unlock();
  }
}

export function addLearningClick(
  input: unknown,
  homeDir = browserPawHome(),
  now = Date.now(),
): boolean {
  if (!isRecord(input)) return false;
  const host = normalizeLearningHost(input.host);
  const role = typeof input.role === 'string' && ROLE_SET.has(input.role) ? input.role : undefined;
  const fingerprint =
    typeof input.fingerprint === 'string' && FINGERPRINT_PATTERN.test(input.fingerprint)
      ? input.fingerprint
      : undefined;
  const observedAt =
    typeof input.observedAt === 'number' &&
    Number.isFinite(input.observedAt) &&
    input.observedAt > 0
      ? Math.floor(input.observedAt)
      : undefined;
  if (!host || !role || !fingerprint || observedAt === undefined) return false;
  if (Math.abs(now - observedAt) > CLICK_FRESHNESS_MS) return false;

  const home = browserPawHome(homeDir);
  const file = activityLearningPath(home);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink()) return false;
  const unlock = acquireLock(activityLearningLockPath(home), {
    timeoutMs: 2_000,
    retryDelayMs: 25,
  });
  try {
    const { store } = readStoreInternal(home, now);
    const settings = store.settings;
    if (!settings.clicksEnabled || !learningHostAllowed(settings, host)) return false;
    if (observedAt < store.configuredAt || observedAt < store.clearedAt) return false;
    const { site, bucket } = ensureSiteBucket(store, host, observedAt);
    bucket.clickCount += 1;
    bucket.clickRoles[role] = (bucket.clickRoles[role] ?? 0) + 1;
    bucket.fingerprints[fingerprint] = (bucket.fingerprints[fingerprint] ?? 0) + 1;
    compactSiteBuckets(site, now);
    pruneRetention(store, now);
    writeStore(home, store, now);
    return true;
  } finally {
    unlock();
  }
}

export function appendLearningStep(
  taskId: string,
  host: string | undefined,
  step: RecipeRecordingStep | undefined,
  options: { homeDir?: string; now?: number; startedAt?: number } = {},
): void {
  if (typeof taskId !== 'string' || !taskId) return;
  const home = browserPawHome(options.homeDir ?? browserPawHome());
  if (!learningCliEnabled(home)) return;
  const now = options.now ?? Date.now();
  const startedAt = options.startedAt ?? now;
  const hostName = normalizeLearningHost(host);
  const validStep: LearningStep | undefined =
    step !== undefined && isLearningRecipeStep(step) ? step : undefined;

  const unlock = acquireLock(activityLearningLockPath(home), {
    timeoutMs: 2_000,
    retryDelayMs: 25,
  });
  try {
    const { store } = readStoreInternal(home, now);
    const settings = store.settings;
    if (!settings.cliEnabled) return;
    if (startedAt < store.configuredAt || startedAt < store.clearedAt) return;

    const taskDigest = digestTask(taskId);
    const active = findActiveTrace(store, taskDigest);
    const hostAllowed = hostName !== undefined && learningHostAllowed(settings, hostName);

    if (validStep === undefined) {
      if (active && !active.broken) {
        active.broken = true;
        active.updatedAtMs = now;
        writeStore(home, store, now);
      }
      return;
    }

    if (validStep.argv[0] === 'open') {
      let closedPrevious = false;
      if (active && !active.broken) {
        active.broken = true;
        active.updatedAtMs = now;
        closedPrevious = true;
      }
      if (!hostAllowed || hostName === undefined) {
        if (closedPrevious) writeStore(home, store, now);
        return;
      }
      store.seq += 1;
      const id = `${taskDigest.slice(0, 12)}.${store.seq}`;
      store.traces[id] = {
        id,
        task: taskDigest,
        host: hostName,
        steps: [cloneStep(validStep)],
        startedAtMs: startedAt,
        updatedAtMs: now,
        broken: false,
      };
      bumpSiteCli(store, hostName, now, 1);
      pruneRetention(store, now);
      writeStore(home, store, now);
      return;
    }

    if (!active || active.broken) return;
    if (!hostAllowed || hostName === undefined || active.host !== hostName) {
      active.broken = true;
      active.updatedAtMs = now;
      writeStore(home, store, now);
      return;
    }
    if (active.steps.length >= MAX_STEPS_PER_TRACE) {
      active.broken = true;
      active.updatedAtMs = now;
      writeStore(home, store, now);
      return;
    }
    active.steps.push(cloneStep(validStep));
    active.updatedAtMs = now;
    bumpSiteCli(store, hostName, now, 1);
    pruneRetention(store, now);
    writeStore(home, store, now);
  } finally {
    unlock();
  }
}

function visibleSuggestions(store: LearningStore, now: number): LearningSuggestion[] {
  const cutoff = retentionCutoff(store.settings.retention, now);
  return store.suggestions.filter(
    (suggestion) =>
      learningHostAllowed(store.settings, suggestion.host) &&
      suggestion.createdAtMs >= store.clearedAt &&
      (cutoff === undefined || suggestion.createdAtMs >= cutoff),
  );
}

function aggregateSite(
  site: LearningSite,
  cutoff: number | undefined,
):
  | {
      host: string;
      clickCount: number;
      cliCount: number;
      clickRoles: Record<string, number>;
    }
  | undefined {
  let clickCount = 0;
  let cliCount = 0;
  const clickRoles: Record<string, number> = {};
  for (const bucket of site.buckets) {
    if (cutoff !== undefined && bucket.lastMs < cutoff) continue;
    clickCount += bucket.clickCount;
    cliCount += bucket.cliCount;
    for (const [role, count] of Object.entries(bucket.clickRoles)) {
      clickRoles[role] = (clickRoles[role] ?? 0) + count;
    }
  }
  if (clickCount === 0 && cliCount === 0) return undefined;
  return { host: site.host, clickCount, cliCount, clickRoles };
}

export function listLearningSuggestions(
  homeDir = browserPawHome(),
  now = Date.now(),
): Array<{ id: string; host: string; count: number; steps: LearningStep[] }> {
  const home = browserPawHome(homeDir);
  const { store } = readStoreInternal(home, now);
  return visibleSuggestions(store, now).map((suggestion) => ({
    id: suggestion.id,
    host: suggestion.host,
    count: suggestion.count,
    steps: suggestion.steps.map(cloneStep),
  }));
}

export function getLearningStatus(homeDir = browserPawHome(), now = Date.now()): LearningStatus {
  const home = browserPawHome(homeDir);
  const { store } = readStoreInternal(home, now);
  const cutoff = retentionCutoff(store.settings.retention, now);
  const aggregatedSites = Object.values(store.sites)
    .filter((site) => learningHostAllowed(store.settings, site.host))
    .map((site) => aggregateSite(site, cutoff))
    .filter((site): site is NonNullable<typeof site> => site !== undefined);
  const suggestions = visibleSuggestions(store, now);
  const eventCount = aggregatedSites.reduce(
    (total, site) => total + site.clickCount + site.cliCount,
    0,
  );
  const siteRows = aggregatedSites
    .map((site) => ({
      host: site.host,
      clickCount: site.clickCount,
      cliCount: site.cliCount,
      topClicks: Object.entries(site.clickRoles)
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .slice(0, MAX_TOP_CLICKS)
        .map(([role, count]) => ({ role, count })),
    }))
    .sort(
      (left, right) =>
        right.clickCount + right.cliCount - (left.clickCount + left.cliCount) ||
        left.host.localeCompare(right.host),
    )
    .slice(0, MAX_STATUS_SITES);
  return {
    settings: { ...store.settings, hosts: [...store.settings.hosts] },
    eventCount,
    suggestionCount: suggestions.length,
    ...(suggestions.length && {
      suggestions: suggestions.slice(0, 5).map(({ id, host, count, steps }) => ({
        id,
        host,
        count,
        commands: steps.map((step) => step.argv[0]),
      })),
    }),
    ...(store.lastRunAt ? { lastRunAt: store.lastRunAt } : {}),
    sites: siteRows,
  };
}
