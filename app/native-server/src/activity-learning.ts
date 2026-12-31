import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  LEARNING_CLICK_ROLES,
  MAX_LEARNING_HOSTS,
  learningHostAllowed,
  normalizeLearningHost,
  type LearningEvidence,
  type LearningHandoffMode,
  type LearningSettings,
  type LearningStatus,
} from 'chrome-mcp-shared';
import { isRecord } from './browser-task-results';
import type { RecipeRecordingStep } from './browser-task-types';
import { browserPawHome, loadLearnedWorkflows, reviewedPatterns } from './learned-recipes';
import { isLearningRecipeStep, type LearningRecipeStep } from './learning-recipe-step';
import { acquireLock, assertNoLinks, atomicWrite, ensureDirectory } from './cli-files';

export const ACTIVITY_LEARNING_VERSION = 1 as const;
export const ACTIVITY_LEARNING_FILENAME = 'activity-learning.json';
export const MAX_ACTIVITY_LEARNING_BYTES = 512 * 1024;

const MAX_SITES = 128;
const MAX_TRACES = 64;
const MAX_STEPS_PER_TRACE = 40;
const MIN_PATTERN_STEPS = 2;
const DISTINCT_TASK_THRESHOLD = 3;
const MAX_SUGGESTIONS = 24;
const MAX_CLAIMS = 32;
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
const AGENT_ID_PATTERN = /^[a-zA-Z0-9._:@-]{1,64}$/;
const BATCH_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,64}$/;
const SUGGESTION_ID_PATTERN = /^[a-z0-9-]{1,32}-[a-f0-9]{12}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const RETENTION_VALUES = ['day', 'week', 'month', 'year', 'forever'] as const;
const SCHEDULE_VALUES = ['off', 'nightly', 'custom'] as const;
const HANDOFF_MODE_VALUES = ['confirm', 'manual', 'idle_auto'] as const;
const ROLE_SET = new Set<string>(LEARNING_CLICK_ROLES);

type Retention = LearningSettings['retention'];
type LearningStep = LearningRecipeStep & { site?: string; scopeKey?: string };
const traceCommands = new Set([
  'nav',
  'open',
  'wait',
  'click',
  'press',
  'select',
  'fill',
  'observe',
  'text',
  'find',
  'scroll',
]);
interface LearningApproval {
  agentId: string;
  revision: string;
  grantedAt: number;
}
interface LearningAutoScope {
  agentId: string;
  sites: string[];
  afterSequence: number;
}

export const DEFAULT_LEARNING_SETTINGS: LearningSettings = {
  cliEnabled: false,
  clicksEnabled: false,
  hosts: [],
  schedule: 'off',
  customTime: '02:00',
  handoffMode: 'confirm',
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
  failedCommand?: string;
  reviewedFor?: string[];
  pendingAdoption?: string;
  finished?: true;
}

interface LearningSuggestion {
  id: string;
  host: string;
  count: number;
  steps: LearningStep[];
  createdAtMs: number;
}

export interface LearningBatchClaim {
  batchId: string;
  suggestionIds: string[];
  agentId: string;
  mode: LearningHandoffMode;
  claimedAtMs: number;
  revision: string;
  status: 'claimed' | 'released' | 'completed';
}

interface LearningStore {
  version: typeof ACTIVITY_LEARNING_VERSION;
  settings: LearningSettings;
  configuredAt: number;
  scheduleConfiguredAt: number;
  autoScope?: LearningAutoScope;
  approvals: Record<string, LearningApproval>;
  clearedAt: number;
  updatedAt: string;
  lastRunAt?: string;
  seq: number;
  notifiedThrough?: number;
  sites: Record<string, LearningSite>;
  traces: Record<string, LearningTrace>;
  suggestions: LearningSuggestion[];
  claims: Record<string, LearningBatchClaim>;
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
    ...(step.site ? { site: step.site } : {}),
    ...(step.scopeKey ? { scopeKey: step.scopeKey } : {}),
    inputs: step.inputs.map((input) => ({ ...input })),
    ...(step.targetKind ? { targetKind: step.targetKind } : {}),
    ...(step.targetRole ? { targetRole: step.targetRole } : {}),
    ...(step.scoped ? { scoped: true } : {}),
    ...(step.focused ? { focused: true } : {}),
    ...(step.verified ? { verified: true } : {}),
    ...(step.navigated ? { navigated: true } : {}),
  };
}

function clonePatternStep(step: LearningStep): LearningStep {
  const pattern = cloneStep(step);
  delete pattern.verified;
  return pattern;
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
    claims: {},
    approvals: {},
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
  if (HANDOFF_MODE_VALUES.includes(raw.handoffMode as LearningHandoffMode)) {
    settings.handoffMode = raw.handoffMode as LearningHandoffMode;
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

function storedStep(input: unknown): LearningStep | undefined {
  if (!isRecord(input)) return undefined;
  const { site, scopeKey, ...raw } = input;
  if (!isLearningRecipeStep(raw)) return undefined;
  const step: LearningStep = cloneStep(raw);
  if (site !== undefined) {
    const host = normalizeLearningHost(site);
    if (!host || host !== site) return undefined;
    step.site = host;
  }
  if (scopeKey !== undefined) {
    if (typeof scopeKey !== 'string' || !TASK_DIGEST_PATTERN.test(scopeKey)) return undefined;
    step.scopeKey = scopeKey;
  }
  return step;
}

function patternSites(item: Pick<LearningSuggestion, 'host' | 'steps'>): string[] {
  return [...new Set([item.host, ...item.steps.map((step) => step.site ?? item.host)])];
}

function sanitizeTrace(raw: unknown): LearningTrace | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.task !== 'string' || !TASK_DIGEST_PATTERN.test(raw.task)) return undefined;
  if (
    typeof raw.id !== 'string' ||
    !/^[a-f0-9]{12}\.\d{1,16}$/.test(raw.id) ||
    !raw.id.startsWith(raw.task.slice(0, 12) + '.')
  )
    return undefined;
  const host = normalizeLearningHost(raw.host);
  if (!host) return undefined;
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) return undefined;
  const steps: LearningStep[] = [];
  if (raw.steps.length > MAX_STEPS_PER_TRACE) return undefined;
  for (const step of raw.steps) {
    const parsed = storedStep(step);
    if (!parsed) return undefined;
    steps.push(parsed);
  }
  if (steps[0].argv[0] !== 'open' || steps[0].site) return undefined;
  for (let index = 1; index < steps.length; index++) {
    const changedSite = (steps[index].site ?? host) !== (steps[index - 1].site ?? host);
    if (changedSite && !['open', 'nav'].includes(steps[index].argv[0])) return undefined;
    if (!changedSite && steps[index].argv[0] === 'open') return undefined;
  }
  const { startedAtMs, updatedAtMs } = raw;
  if (
    typeof startedAtMs !== 'number' ||
    !Number.isSafeInteger(startedAtMs) ||
    startedAtMs < 0 ||
    typeof updatedAtMs !== 'number' ||
    !Number.isSafeInteger(updatedAtMs) ||
    updatedAtMs < startedAtMs ||
    typeof raw.broken !== 'boolean' ||
    (raw.finished !== undefined && typeof raw.finished !== 'boolean')
  ) {
    return undefined;
  }
  return {
    id: raw.id,
    task: raw.task,
    host,
    steps,
    startedAtMs,
    updatedAtMs,
    broken: raw.broken === true,
    ...(typeof raw.pendingAdoption === 'string' && FINGERPRINT_PATTERN.test(raw.pendingAdoption)
      ? { pendingAdoption: raw.pendingAdoption }
      : {}),
    ...(Array.isArray(raw.reviewedFor)
      ? {
          reviewedFor: raw.reviewedFor
            .filter((id): id is string => typeof id === 'string' && SUGGESTION_ID_PATTERN.test(id))
            .slice(0, MAX_STEPS_PER_TRACE),
        }
      : {}),
    ...(raw.broken && typeof raw.failedCommand === 'string' && traceCommands.has(raw.failedCommand)
      ? { failedCommand: raw.failedCommand }
      : {}),
    ...(raw.finished === true && raw.broken !== true ? { finished: true as const } : {}),
  };
}

function sanitizeSuggestion(raw: unknown): LearningSuggestion | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.id !== 'string' || !raw.id) return undefined;
  const host = normalizeLearningHost(raw.host);
  if (!host) return undefined;
  if (!Array.isArray(raw.steps) || raw.steps.length < MIN_PATTERN_STEPS) return undefined;
  const steps: LearningStep[] = [];
  if (raw.steps.length > MAX_STEPS_PER_TRACE) return undefined;
  for (const step of raw.steps) {
    const parsed = storedStep(step);
    if (!parsed) return undefined;
    steps.push(clonePatternStep(parsed));
  }
  const createdAtMs =
    typeof raw.createdAtMs === 'number' && Number.isFinite(raw.createdAtMs) && raw.createdAtMs >= 0
      ? raw.createdAtMs
      : 0;
  return {
    id: suggestionId(host, steps),
    host,
    count: nonNegativeInt(raw.count),
    steps,
    createdAtMs,
  };
}

function sanitizeClaim(raw: unknown): LearningBatchClaim | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.batchId !== 'string' || !BATCH_ID_PATTERN.test(raw.batchId)) return undefined;
  if (typeof raw.agentId !== 'string' || !AGENT_ID_PATTERN.test(raw.agentId)) return undefined;
  if (!HANDOFF_MODE_VALUES.includes(raw.mode as LearningHandoffMode)) return undefined;
  if (raw.status !== 'claimed' && raw.status !== 'released' && raw.status !== 'completed') {
    return undefined;
  }
  if (!Array.isArray(raw.suggestionIds) || raw.suggestionIds.length === 0) return undefined;
  const suggestionIds = [
    ...new Set(
      raw.suggestionIds.filter(
        (entry): entry is string => typeof entry === 'string' && SUGGESTION_ID_PATTERN.test(entry),
      ),
    ),
  ].sort();
  if (suggestionIds.length === 0 || suggestionIds.length > MAX_SUGGESTIONS) return undefined;
  if (
    typeof raw.revision !== 'string' ||
    !FINGERPRINT_PATTERN.test(raw.revision) ||
    suggestionIds.length !== 1
  )
    return undefined;
  const claimedAtMs = nonNegativeInt(raw.claimedAtMs);
  if (claimedAtMs <= 0) return undefined;
  return {
    batchId: raw.batchId,
    revision: raw.revision,
    suggestionIds,
    agentId: raw.agentId,
    mode: raw.mode as LearningHandoffMode,
    claimedAtMs,
    status: raw.status,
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
  if (store.settings.cliEnabled && isRecord(raw.approvals)) {
    for (const [id, approval] of Object.entries(raw.approvals)) {
      if (
        !SUGGESTION_ID_PATTERN.test(id) ||
        !isRecord(approval) ||
        typeof approval.agentId !== 'string' ||
        !AGENT_ID_PATTERN.test(approval.agentId) ||
        typeof approval.revision !== 'string' ||
        !FINGERPRINT_PATTERN.test(approval.revision)
      )
        continue;
      const grantedAt = nonNegativeInt(approval.grantedAt);
      if (grantedAt > 0 && grantedAt <= now && now - grantedAt < DAY_MS)
        store.approvals[id] = { agentId: approval.agentId, revision: approval.revision, grantedAt };
    }
  }
  const auto = raw.autoScope;
  if (
    store.settings.cliEnabled &&
    store.settings.handoffMode === 'idle_auto' &&
    isRecord(auto) &&
    typeof auto.agentId === 'string' &&
    AGENT_ID_PATTERN.test(auto.agentId) &&
    typeof auto.afterSequence === 'number' &&
    Number.isSafeInteger(auto.afterSequence) &&
    auto.afterSequence >= 0
  ) {
    const sites = sanitizeHosts(auto.sites);
    if (sites.length && sites.every((host) => learningHostAllowed(store.settings, host)))
      store.autoScope = { agentId: auto.agentId, sites, afterSequence: auto.afterSequence };
  }
  store.clearedAt = nonNegativeInt(raw.clearedAt);
  store.seq = nonNegativeInt(raw.seq);
  if (raw.notifiedThrough)
    store.notifiedThrough = Math.min(store.seq, nonNegativeInt(raw.notifiedThrough));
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
  if (isRecord(raw.claims)) {
    for (const value of Object.values(raw.claims)) {
      const claim = sanitizeClaim(value);
      if (claim) store.claims[claim.batchId] = claim;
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
    if (!patternSites(trace).every((host) => learningHostAllowed(store.settings, host))) {
      delete store.traces[id];
      changed = true;
    }
  }
  const keptSuggestions = store.suggestions.filter((suggestion) =>
    patternSites(suggestion).every((host) => learningHostAllowed(store.settings, host)),
  );
  if (keptSuggestions.length !== store.suggestions.length) {
    store.suggestions = keptSuggestions;
    changed = true;
  }
  const allowedIds = new Set(store.suggestions.map((suggestion) => suggestion.id));
  for (const [batchId, claim] of Object.entries(store.claims)) {
    if (claim.status === 'claimed' && !claim.suggestionIds.every((id) => allowedIds.has(id))) {
      delete store.claims[batchId];
      changed = true;
    }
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
  for (const [batchId, claim] of Object.entries(store.claims)) {
    if (claim.claimedAtMs < cutoff) {
      delete store.claims[batchId];
      changed = true;
    }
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
  const claims = Object.values(store.claims);
  if (claims.length > MAX_CLAIMS) {
    claims.sort(
      (left, right) =>
        Number(left.status === 'claimed') - Number(right.status === 'claimed') ||
        left.claimedAtMs - right.claimedAtMs,
    );
    for (const claim of claims.slice(0, claims.length - MAX_CLAIMS)) {
      delete store.claims[claim.batchId];
    }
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
  if (Object.prototype.hasOwnProperty.call(patch, 'handoffMode')) {
    if (!HANDOFF_MODE_VALUES.includes(patch.handoffMode as LearningHandoffMode)) {
      throw new Error('handoffMode must be confirm, manual, or idle_auto.');
    }
    next.handoffMode = patch.handoffMode as LearningHandoffMode;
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
    if (
      captureScopeChanged ||
      next.handoffMode !== current.handoffMode ||
      next.retention !== current.retention ||
      !next.cliEnabled
    ) {
      revokePermissions(store);
    }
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
    store.claims = {};
    revokePermissions(store);
    delete store.lastRunAt;
    delete store.notifiedThrough;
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
      if (patternSites(trace).some(matchesTarget)) {
        delete store.traces[id];
        clearedTraces += 1;
      }
    }
    const beforeSuggestions = store.suggestions.length;
    store.suggestions = store.suggestions.filter(
      (suggestion) => !patternSites(suggestion).some(matchesTarget),
    );
    const clearedSuggestions = beforeSuggestions - store.suggestions.length;
    if (clearedSuggestions > 0) {
      const remainingIds = new Set(store.suggestions.map((suggestion) => suggestion.id));
      for (const [batchId, claim] of Object.entries(store.claims)) {
        if (
          claim.status === 'claimed' &&
          !claim.suggestionIds.every((id) => remainingIds.has(id))
        ) {
          delete store.claims[batchId];
        }
      }
    }
    if (clearedSites > 0 || clearedTraces > 0 || clearedSuggestions > 0) {
      writeStore(home, store, now);
    }
    return { clearedSites, clearedTraces, clearedSuggestions };
  } finally {
    unlock();
  }
}

function stepKey(step: LearningStep): string {
  return JSON.stringify([
    step.argv,
    step.targetKind,
    ...(step.site ? [`site:${step.site}`] : []),
    ...(step.scopeKey ? [`scope:${step.scopeKey}`] : []),
    ...(step.targetRole ? [`role:${step.targetRole}`] : []),
    ...(step.scoped ? ['scoped'] : []),
    ...(step.focused ? ['focused'] : []),
    ...(step.navigated ? ['navigated'] : []),
  ]);
}

function learningCohort(store: LearningStore, now: number): LearningTrace[] {
  const cutoff = Math.max(retentionCutoff(store.settings.retention, now) ?? 0, store.clearedAt);
  return Object.values(store.traces).filter(
    (trace) =>
      trace.updatedAtMs >= cutoff &&
      patternSites(trace).every((site) => learningHostAllowed(store.settings, site)),
  );
}

function eligibleTrace(trace: LearningTrace): boolean {
  return !trace.broken && !trace.pendingAdoption && trace.steps.length >= MIN_PATTERN_STEPS;
}

function slugHost(host: string): string {
  const slug = host
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug || 'site';
}

function suggestionId(host: string, steps: LearningStep[]): string {
  const signature = JSON.stringify([host, steps.map(stepKey)]);
  return `${slugHost(host)}-${createHash('sha256').update(signature).digest('hex').slice(0, 12)}`;
}

interface TraceNode {
  next: Map<string, TraceNode>;
  tasks: Set<string>;
  latest: number;
  step?: LearningStep;
}

function traceNode(step?: LearningStep): TraceNode {
  const pattern = step && clonePatternStep(step);
  return { step: pattern, next: new Map(), tasks: new Set(), latest: 0 };
}

function navigationOnly(steps: LearningStep[]) {
  return steps.every(
    (step) => ['open', 'nav', 'observe', 'scroll', 'wait'].includes(step.argv[0]) && !step.focused,
  );
}

function mineSuggestions(store: LearningStore, now: number): LearningSuggestion[] {
  const hosts = new Map<string, TraceNode>();
  for (const trace of learningCohort(store, now)) {
    if (!eligibleTrace(trace)) continue;
    let parent = hosts.get(trace.host) ?? traceNode();
    hosts.set(trace.host, parent);
    for (const step of trace.steps) {
      const key = stepKey(step);
      const node: TraceNode = parent.next.get(key) ?? traceNode(step);
      parent.next.set(key, node);
      node.tasks.add(trace.task);
      node.latest = Math.max(node.latest, trace.updatedAtMs);
      parent = node;
    }
  }

  const candidates: LearningSuggestion[] = [];
  function visit(host: string, node: TraceNode, steps: LearningStep[]) {
    const branches = [...node.next.values()].filter(
      (child) => child.tasks.size >= DISTINCT_TASK_THRESHOLD,
    );
    if (
      steps.length >= MIN_PATTERN_STEPS &&
      !branches.some((child) => child.tasks.size === node.tasks.size)
    ) {
      candidates.push({
        id: suggestionId(host, steps),
        host,
        steps,
        count: node.tasks.size,
        createdAtMs: Math.min(node.latest, now),
      });
    }
    for (const child of branches) visit(host, child, [...steps, child.step!]);
  }
  for (const [host, root] of hosts) visit(host, root, []);
  candidates.sort(
    (left, right) =>
      Number(navigationOnly(left.steps)) - Number(navigationOnly(right.steps)) ||
      right.count - left.count ||
      right.steps.length - left.steps.length ||
      right.createdAtMs - left.createdAtMs ||
      left.id.localeCompare(right.id),
  );
  return candidates.slice(0, MAX_SUGGESTIONS);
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
  options: {
    homeDir?: string;
    now?: number;
    startedAt?: number;
    finished?: boolean;
    previousHost?: string;
    scopeKey?: string;
    pendingDocument?: string;
    adoptedDocument?: string;
    failedCommand?: string;
  } = {},
): void {
  if (typeof taskId !== 'string' || !taskId) return;
  const home = browserPawHome(options.homeDir ?? browserPawHome());
  if (!learningCliEnabled(home)) return;
  const now = options.now ?? Date.now();
  const startedAt = options.startedAt ?? now;
  const hostName = normalizeLearningHost(host);
  const validStep: LearningStep | undefined =
    step !== undefined && isLearningRecipeStep(step) ? cloneStep(step) : undefined;
  if (validStep && options.scopeKey && TASK_DIGEST_PATTERN.test(options.scopeKey))
    validStep.scopeKey = options.scopeKey;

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
    if (active?.finished) return;
    if (active?.pendingAdoption) {
      const pending = active.pendingAdoption;
      delete active.pendingAdoption;
      const last = active.steps.at(-1);
      const matched =
        options.adoptedDocument &&
        digestTask(options.adoptedDocument) === pending &&
        (last?.site ?? active.host) === hostName &&
        last?.scopeKey === options.scopeKey;
      if (!matched) active.broken = true;
      else if (hostName) bumpSiteCli(store, hostName, now, 1);
      active.updatedAtMs = now;
      writeStore(home, store, now);
      if (matched || validStep?.argv[0] !== 'open') return;
    }
    if (options.finished) {
      if (active && !active.broken) {
        active.finished = true;
        store.suggestions = mineSuggestions(store, now);
        store.lastRunAt = iso(now);
        writeStore(home, store, now);
      }
      return;
    }
    const hostAllowed = hostName !== undefined && learningHostAllowed(settings, hostName);

    if (validStep === undefined) {
      if (active && !active.broken) {
        active.broken = true;
        if (
          hostAllowed &&
          hostName === (active.steps.at(-1)?.site ?? active.host) &&
          options.failedCommand &&
          traceCommands.has(options.failedCommand)
        )
          active.failedCommand = options.failedCommand;
        active.updatedAtMs = now;
        writeStore(home, store, now);
      }
      return;
    }

    const previousSite = active?.steps.at(-1)?.site ?? active?.host;
    const linked =
      active &&
      !active.broken &&
      hostAllowed &&
      previousSite !== hostName &&
      previousSite === options.previousHost &&
      ['nav', 'open'].includes(validStep.argv[0]);
    if (validStep.argv[0] === 'open' && !linked) {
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
    if (!hostAllowed || hostName === undefined || (previousSite !== hostName && !linked)) {
      active.broken = true;
      active.updatedAtMs = now;
      writeStore(home, store, now);
      return;
    }
    if (hostName !== active.host) validStep.site = hostName;
    const last = active.steps.at(-1);
    if (
      !options.pendingDocument &&
      last &&
      ['observe', 'wait', 'nav'].includes(validStep.argv[0]) &&
      stepKey(last) === stepKey(validStep)
    )
      return;
    if (active.steps.length >= MAX_STEPS_PER_TRACE) {
      active.broken = true;
      active.updatedAtMs = now;
      writeStore(home, store, now);
      return;
    }
    active.steps.push(cloneStep(validStep));
    active.updatedAtMs = now;
    if (options.pendingDocument) active.pendingAdoption = digestTask(options.pendingDocument);
    else bumpSiteCli(store, hostName, now, 1);
    pruneRetention(store, now);
    writeStore(home, store, now);
  } finally {
    unlock();
  }
}

function visibleSuggestions(store: LearningStore, now: number, homeDir: string) {
  const traces = learningCohort(store, now);
  const cutoff = Math.max(retentionCutoff(store.settings.retention, now) ?? 0, store.clearedAt);
  const seen = new Set<string>();
  const visible = store.suggestions.flatMap((suggestion) => {
    if (suggestion.createdAtMs < cutoff || seen.has(suggestion.id)) return [];
    const siteTraces = traces.filter((trace) => trace.host === suggestion.host);
    const eligible = siteTraces.filter(eligibleTrace);
    const keys = suggestion.steps.map(stepKey);
    const matches = eligible.filter(
      (trace) =>
        trace.steps.length >= keys.length &&
        keys.every((key, index) => key === stepKey(trace.steps[index])),
    );
    const tasks = new Set(matches.map((trace) => trace.task));
    const count = tasks.size;
    if (count < DISTINCT_TASK_THRESHOLD) return [];
    seen.add(suggestion.id);
    const counterexamples = siteTraces.filter(
      (trace) =>
        trace.broken &&
        trace.failedCommand &&
        !tasks.has(trace.task) &&
        trace.steps.length <= keys.length &&
        trace.steps.every((step, index) => stepKey(step) === keys[index]) &&
        (trace.steps.length === keys.length ||
          trace.failedCommand === suggestion.steps[trace.steps.length].argv[0]),
    );
    const failedAt = new Map<string, Set<string>>();
    for (const trace of counterexamples) {
      const key = `${trace.steps.length + 1}:${trace.failedCommand}`;
      const failedTasks = failedAt.get(key) ?? new Set<string>();
      failedTasks.add(trace.task);
      failedAt.set(key, failedTasks);
    }
    const successful = new Set(
      matches
        .filter((trace) => {
          if (trace.steps.length !== keys.length) return false;
          const last = trace.steps[trace.steps.length - 1];
          return last.verified || ['text', 'find', 'wait'].includes(last.argv[0]);
        })
        .map((trace) => trace.task),
    ).size;
    const failed = new Set(counterexamples.map((trace) => trace.task)).size;
    const continuations = new Map<string, Set<string>>();
    for (const trace of matches) {
      const next = trace.steps[keys.length]?.argv[0] ?? 'end';
      const tasks = continuations.get(next) ?? new Set<string>();
      tasks.add(trace.task);
      continuations.set(next, tasks);
    }
    return [
      {
        ...suggestion,
        count,
        traceIds: [...matches, ...counterexamples].map((trace) => trace.id).sort(),
        evidence: {
          navigationOnly: navigationOnly(suggestion.steps),
          sites: patternSites(suggestion),
          outcomes: { successful, failed, unknown: count - successful },
          failures: [...failedAt].map(([key, distinct]) => ({
            step: Number(key.split(':')[0]),
            command: key.split(':')[1],
            tasks: distinct.size,
          })),
          eligibleTasks: new Set(eligible.map((trace) => trace.task)).size,
          interruptedTraces: siteTraces.filter((trace) => trace.broken).length,
          observedEnds: continuations.get('end')?.size ?? 0,
          finishedTasks: new Set(
            matches
              .filter((trace) => trace.finished && trace.steps.length === keys.length)
              .map((trace) => trace.task),
          ).size,
          verification: suggestion.steps.flatMap((step, index) =>
            ['click', 'fill', 'select', 'press'].includes(step.argv[0])
              ? [
                  {
                    step: index + 1,
                    verifiedTasks: new Set(
                      matches
                        .filter((trace) => trace.steps[index].verified)
                        .map((trace) => trace.task),
                    ).size,
                  },
                ]
              : [],
          ),
          continuations: [...continuations]
            .filter(([key]) => key !== 'end')
            .map(([command, tasks]) => ({ command, tasks: tasks.size }))
            .sort(
              (left, right) =>
                right.tasks - left.tasks || left.command.localeCompare(right.command),
            ),
          risk: suggestion.steps.some((step) =>
            ['click', 'fill', 'select', 'press'].includes(step.argv[0]),
          )
            ? ('interactive' as const)
            : ('read-only' as const),
        },
      },
    ];
  });
  const reviews = reviewedPatterns(homeDir, visible);
  return visible.map((pattern) => ({
    ...pattern,
    evidence: { ...pattern.evidence, reviews: reviews.get(pattern.id) ?? [] },
  }));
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

export function listLearningSuggestions(homeDir = browserPawHome(), now = Date.now()) {
  const home = browserPawHome(homeDir);
  const { store } = readStoreInternal(home, now);
  return visibleSuggestions(store, now, home).map((suggestion) => ({
    id: suggestion.id,
    host: suggestion.host,
    count: suggestion.count,
    steps: suggestion.steps.map(cloneStep),
    evidence: suggestion.evidence,
  }));
}

export function summarizeLearningSuggestion(
  suggestion: ReturnType<typeof listLearningSuggestions>[number],
) {
  const { id, host, count, steps, evidence } = suggestion;
  return {
    id,
    host,
    count,
    commands: steps.map((step) => step.argv[0]),
    sites: evidence.sites,
    outcomes: evidence.outcomes,
    ...(evidence.failures.length ? { failures: evidence.failures } : {}),
    risk: evidence.risk,
    ...(evidence.navigationOnly ? { navigationOnly: true } : {}),
    observedEnds: evidence.observedEnds,
    finishedTasks: evidence.finishedTasks,
    ...(evidence.reviews.length ? { reviews: evidence.reviews } : {}),
  };
}

function buildLearningEvidence(
  item: ReturnType<typeof visibleSuggestions>[number],
  homeDir: string,
): LearningEvidence {
  const matches = (['skill', 'recipe'] as const)
    .flatMap((kind) => [
      ...loadLearnedWorkflows(homeDir, { kind, includeBundled: false }),
      ...loadLearnedWorkflows(homeDir, {
        kind,
        includeCandidates: true,
        includeBundled: false,
      }).filter((entry) => entry.status === 'candidate'),
    ])
    .filter(
      (entry) =>
        entry.status !== 'bundled' &&
        /^[a-z][a-z0-9-]{0,63}$/.test(entry.id) &&
        Array.isArray(entry.domains) &&
        entry.domains.some((domain) => {
          const site = normalizeLearningHost(domain);
          return (
            site && item.evidence.sites.some((host) => host === site || host.endsWith(`.${site}`))
          );
        }),
    )
    .map(({ id, kind, status }) => ({ id, kind, status }))
    .sort(
      (left, right) => left.status.localeCompare(right.status) || left.id.localeCompare(right.id),
    );

  const brief = {
    source: 'agent-cli' as const,
    gaps: [
      ...(item.evidence.navigationOnly ? ['missing_outcome'] : []),
      ...(item.evidence.outcomes.unknown ? ['unconfirmed_effect'] : []),
      ...(item.evidence.outcomes.failed ? ['failure_branch'] : []),
    ],
    stage: 'evidence' as const,
    executable: false as const,
    id: item.id,
    host: item.host,
    distinctTasks: item.count + item.evidence.outcomes.failed,
    ...item.evidence,
    steps: item.steps.map(
      ({ argv, inputs, targetKind, targetRole, scoped, focused, navigated }, index) => {
        const flags = argv.filter(
          (token) => token.startsWith('--') && token !== '--' && token !== '--frame',
        );
        const slots = [
          ...(scoped ? ['scope'] : []),
          ...(focused ? ['hint'] : []),
          ...inputs.map(({ name }) => name),
        ].map((name) => `${name}_${index + 1}`);
        return {
          command: argv[0],
          site: item.steps[index].site ?? item.host,
          dependsOn: index === 0 ? [] : [index],
          ...(['click', 'press', 'select', 'fill'].includes(argv[0])
            ? { requiresConfirmation: true }
            : {}),
          ...(['text', 'find', 'wait'].includes(argv[0])
            ? {
                result:
                  argv[0] === 'text'
                    ? 'nonempty_text'
                    : argv[0] === 'find'
                      ? 'matched_elements'
                      : 'condition_met',
              }
            : {}),
          ...(flags.length ? { flags } : {}),
          ...(argv.includes('--frame') ? { frame: 'main' } : {}),
          ...(targetKind ? { targetKind } : {}),
          ...(targetRole ? { targetRole } : {}),
          ...(scoped ? { scoped: true } : {}),
          ...(focused ? { focused: true } : {}),
          ...(navigated ? { navigated: true } : {}),
          ...(slots.length ? { slots } : {}),
        };
      },
    ),
    sameSite: matches.slice(0, 8),
    ...(matches.length > 8 ? { sameSiteTotal: matches.length } : {}),
    review: [
      'Observed ends are boundaries. A finished task is a clean close, not proof of goal completion. Confirm intent and re-observe fresh targets and inputs.',
      ...(item.evidence.navigationOnly
        ? [
            'Only navigation and inspection were observed. Ask what outcome is needed; do not turn this scaffold into a capability.',
          ]
        : []),
      ...(item.evidence.reviews.length
        ? [
            'This pattern is already linked to Agent work. Inspect that version before proposing another candidate.',
          ]
        : []),
      ...(item.evidence.verification.some((step) => step.verifiedTasks < item.count)
        ? [
            'Some actions were dispatched without verified effects. Derive explicit postconditions from independent observations.',
          ]
        : []),
      ...(matches.length
        ? [
            'Compare same-site capabilities first. Reuse a match; do not replace an unrelated plugin.',
          ]
        : []),
      ...(item.evidence.risk === 'interactive'
        ? [
            'Review each effect with the user before any replay. Never auto-activate an interactive workflow.',
          ]
        : [
            'Choose a structured site reader for independent extraction tests or a workflow for multiple dependent steps.',
          ]),
      'Save only a reviewed candidate, cite this evidence ID in curation.suggestionIds, and verify independently before activation.',
    ],
  };
  return {
    ...brief,
    revision: createHash('sha256')
      .update(JSON.stringify([item.traceIds, brief]))
      .digest('hex'),
  };
}

export function takeLearningNotice(home = browserPawHome(), now = Date.now()) {
  if (!learningCliEnabled(home)) return false;
  const unlock = acquireLock(activityLearningLockPath(home), { timeoutMs: 2000, retryDelayMs: 25 });
  try {
    const { store } = readStoreInternal(home, now);
    if (
      !store.settings.cliEnabled ||
      store.settings.handoffMode !== 'confirm' ||
      store.seq <= (store.notifiedThrough ?? 0)
    )
      return false;
    let newest = store.notifiedThrough ?? 0;
    for (const item of visibleSuggestions(store, now, home)) {
      if (
        item.evidence.navigationOnly ||
        item.evidence.reviews.length ||
        !item.evidence.outcomes.successful ||
        !item.evidence.finishedTasks
      )
        continue;
      const hit = item.traceIds.reduce(
        (high, key) => (store.traces[key]?.finished ? Math.max(high, traceSeq(key)) : high),
        0,
      );
      if (hit <= newest) continue;
      const revision = buildLearningEvidence(item, home).revision;
      if (
        store.approvals[item.id]?.revision === revision ||
        Object.values(store.claims).some(
          (entry) => entry.revision === revision && entry.status !== 'released',
        )
      )
        continue;
      newest = hit;
    }
    if (newest === (store.notifiedThrough ?? 0)) return false;
    store.notifiedThrough = newest;
    writeStore(home, store, now);
    return true;
  } finally {
    unlock();
  }
}

function revokePermissions(store: LearningStore, id?: string) {
  if (!id) {
    delete store.autoScope;
    store.approvals = {};
  } else delete store.approvals[id];
  for (const claim of Object.values(store.claims)) {
    if (claim.status === 'claimed' && (!id || claim.suggestionIds.includes(id)))
      claim.status = 'released';
  }
}

function learningError(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

function currentSuggestion(
  store: LearningStore,
  id: string,
  home: string,
  now: number,
  auto: boolean,
) {
  const scope = store.autoScope;
  if (auto && scope) {
    const traces = Object.fromEntries(
      Object.entries(store.traces).filter(
        ([key, trace]) =>
          traceSeq(key) > scope.afterSequence &&
          (trace.finished || trace.failedCommand) &&
          !trace.reviewedFor?.includes(id) &&
          patternSites(trace).every((host) => scope.sites.includes(host)),
      ),
    );
    store = { ...store, traces };
    store.suggestions = mineSuggestions(store, now);
  }
  return visibleSuggestions(store, now, home).find((pattern) => pattern.id === id);
}

function currentPacket(store: LearningStore, id: string, home: string, now: number, auto = false) {
  const item = currentSuggestion(store, id, home, now, auto);
  return item ? buildLearningEvidence(item, home) : undefined;
}

function activeClaim(store: LearningStore, id: string, now: number, home: string) {
  for (const claim of Object.values(store.claims)) {
    if (!claim.suggestionIds.includes(id) || claim.status !== 'claimed') continue;
    const current = permittedPacket(store, id, claim.agentId, home, now);
    if (
      now >= claim.claimedAtMs &&
      now - claim.claimedAtMs < DAY_MS &&
      current?.mode === claim.mode &&
      current.packet.revision === claim.revision
    )
      return claim;
    claim.status = 'released';
  }
  return undefined;
}

export function previewLearningEvidence(id: string, home = browserPawHome(), now = Date.now()) {
  const { store } = readStoreInternal(home, now);
  const claimed = activeClaim(store, id, now, home);
  const auto = claimed?.mode === 'idle_auto' || (!store.approvals[id] && !!store.autoScope);
  const evidence =
    (auto && currentPacket(store, id, home, now, true)) || currentPacket(store, id, home, now);
  if (!evidence)
    return learningError(
      'learning_suggestion_not_found',
      'No matching retained pattern. Refresh the learning panel.',
    );
  return evidence;
}

export function setLearningPermission(
  input: { id?: unknown; agentId?: unknown; revision?: unknown; auto?: unknown; revoke?: boolean },
  home = browserPawHome(),
  now = Date.now(),
) {
  const unlock = acquireLock(activityLearningLockPath(home), { timeoutMs: 2000, retryDelayMs: 25 });
  try {
    const { store } = readStoreInternal(home, now);
    const id = input.id;
    if (id !== undefined && (typeof id !== 'string' || !SUGGESTION_ID_PATTERN.test(id)))
      return learningError('invalid_arguments', 'Select an existing evidence packet.');
    if (input.revoke) {
      if (id && store.autoScope && !store.approvals[id])
        return learningError(
          'revoke_scope_required',
          'Revoke the automatic authorization for this scope.',
        );
      if (!id && input.auto === true) {
        delete store.autoScope;
        for (const claim of Object.values(store.claims))
          if (claim.status === 'claimed' && claim.mode === 'idle_auto') claim.status = 'released';
      } else revokePermissions(store, id);
    } else {
      if (!store.settings.cliEnabled) return learningError('capture_paused', 'Learning is paused.');
      if (typeof input.agentId !== 'string' || !AGENT_ID_PATTERN.test(input.agentId))
        return learningError(
          'invalid_agent_id',
          'Enter the Agent identifier shown by context learn status.',
        );
      if (!id) return learningError('invalid_arguments', 'Select one evidence packet.');
      const evidence = currentPacket(store, id, home, now);
      if (!evidence || evidence.revision !== input.revision)
        return learningError(
          'evidence_changed',
          'The evidence changed. Preview it again before approval.',
        );
      if (input.auto === true) {
        if (store.settings.handoffMode !== 'idle_auto')
          return learningError(
            'idle_auto_not_authorized',
            'Choose automatic handoff before granting a future scope.',
          );
        revokePermissions(store);
        store.autoScope = {
          agentId: input.agentId,
          sites: evidence.sites,
          afterSequence: store.seq,
        };
      } else {
        if (activeClaim(store, id, now, home))
          return learningError(
            'batch_already_claimed',
            'The review is already in progress. Revoke it before reassignment.',
          );
        store.approvals[id] = {
          agentId: input.agentId,
          revision: evidence.revision,
          grantedAt: now,
        };
      }
    }
    writeStore(home, store, now);
  } finally {
    unlock();
  }
}

function permittedPacket(
  store: LearningStore,
  id: string,
  agentId: string,
  home: string,
  now: number,
) {
  if (!store.settings.cliEnabled) return undefined;
  const approval = store.approvals[id];
  if (approval) {
    if (approval.agentId !== agentId) return undefined;
    const packet = currentPacket(store, id, home, now);
    if (packet?.revision !== approval.revision) return undefined;
    return {
      packet,
      mode: store.settings.handoffMode === 'manual' ? ('manual' as const) : ('confirm' as const),
    };
  }
  if (store.settings.handoffMode !== 'idle_auto' || store.autoScope?.agentId !== agentId)
    return undefined;
  const packet = currentPacket(store, id, home, now, true);
  return packet && !packet.navigationOnly && packet.finishedTasks > 0
    ? { packet, mode: 'idle_auto' as const }
    : undefined;
}

export function readClaimedEvidence(
  id: string,
  agentId: string | undefined,
  home = browserPawHome(),
  now = Date.now(),
) {
  const { store } = readStoreInternal(home, now);
  const claim = activeClaim(store, id, now, home);
  const permitted =
    agentId && claim?.agentId === agentId
      ? permittedPacket(store, id, agentId, home, now)
      : undefined;
  if (
    !claim ||
    !permitted ||
    permitted.packet.revision !== claim.revision ||
    permitted.mode !== claim.mode
  )
    return learningError(
      'learning_claim_required',
      'Preview and approve this packet in Options, then claim it with the current Agent.',
    );
  return permitted.packet;
}

export function claimLearningBatch(options: {
  agentId: string;
  suggestionIds?: readonly string[];
  mode?: LearningHandoffMode;
  batchId?: string;
  homeDir?: string;
  now?: number;
  idle?: boolean;
}) {
  const { agentId } = options;
  if (typeof agentId !== 'string' || !AGENT_ID_PATTERN.test(agentId))
    return { claimed: false as const, reason: 'invalid_agent_id' };
  const home = browserPawHome(options.homeDir ?? browserPawHome());
  const now = options.now ?? Date.now();
  if (!fs.existsSync(activityLearningPath(home)))
    return { claimed: false as const, reason: 'no_store' };
  const unlock = acquireLock(activityLearningLockPath(home), { timeoutMs: 2000, retryDelayMs: 25 });
  try {
    const { store } = readStoreInternal(home, now);
    if (!store.settings.cliEnabled) return { claimed: false as const, reason: 'capture_paused' };
    if (options.mode === 'idle_auto' && !store.autoScope)
      return { claimed: false as const, reason: 'idle_auto_not_authorized' };
    const ids = options.suggestionIds ?? store.suggestions.map((item) => item.id);
    if (ids.length !== 1 || !SUGGESTION_ID_PATTERN.test(ids[0]))
      return { claimed: false as const, reason: 'select_one_suggestion' };
    const id = ids[0];
    const existing = activeClaim(store, id, now, home);
    if (existing)
      return {
        claimed: false as const,
        reason: 'batch_already_claimed',
        ...(existing.agentId === agentId ? { batchId: existing.batchId } : {}),
      };
    const permitted = permittedPacket(store, id, agentId, home, now);
    if (!permitted || (options.mode && options.mode !== permitted.mode))
      return { claimed: false as const, reason: 'learning_approval_required' };
    const { packet, mode } = permitted;
    if (mode === 'idle_auto' && options.idle !== true)
      return { claimed: false as const, reason: 'agent_not_idle' };
    if (
      Object.values(store.claims).some(
        (claim) => claim.status === 'completed' && claim.revision === packet.revision,
      )
    )
      return { claimed: false as const, reason: 'batch_already_completed' };
    const batchId = 'batch-' + randomUUID();
    store.claims[batchId] = {
      batchId,
      suggestionIds: [id],
      agentId,
      mode,
      claimedAtMs: now,
      status: 'claimed',
      revision: packet.revision,
    };
    writeStore(home, store, now);
    return {
      claimed: true as const,
      batchId,
      mode,
      agentId,
      suggestionIds: [id],
      evidence: packet,
    };
  } finally {
    unlock();
  }
}

export function releaseLearningBatch(options: {
  batchId: string;
  agentId?: string;
  outcome?: 'released' | 'completed';
  homeDir?: string;
  now?: number;
}): { released: boolean; reason?: string } {
  if (typeof options.batchId !== 'string' || !BATCH_ID_PATTERN.test(options.batchId)) {
    return { released: false, reason: 'invalid_batch_id' };
  }
  const home = browserPawHome(options.homeDir ?? browserPawHome());
  const now = options.now ?? Date.now();
  const file = activityLearningPath(home);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink()) {
    return { released: false, reason: 'no_store' };
  }
  const unlock = acquireLock(activityLearningLockPath(home), {
    timeoutMs: 2_000,
    retryDelayMs: 25,
  });
  try {
    const { store } = readStoreInternal(home, now);
    const claim = store.claims[options.batchId];
    if (!claim) return { released: false, reason: 'batch_not_found' };
    if (claim.status !== 'claimed') return { released: false, reason: 'batch_not_active' };
    if (!options.agentId || claim.agentId !== options.agentId) {
      return { released: false, reason: 'batch_owner_mismatch' };
    }
    if (options.outcome === 'completed') {
      const id = claim.suggestionIds[0];
      const current = permittedPacket(store, id, claim.agentId, home, now);
      if (current?.packet.revision !== claim.revision || now - claim.claimedAtMs >= DAY_MS)
        return { released: false, reason: 'evidence_changed' };
      if (claim.mode === 'idle_auto') {
        const batch = currentSuggestion(store, id, home, now, true);
        if (!batch) return { released: false, reason: 'evidence_changed' };
        for (const traceId of batch.traceIds) {
          const trace = store.traces[traceId];
          (trace.reviewedFor ??= []).push(id);
        }
      }
      delete store.approvals[id];
    }
    claim.status = options.outcome === 'completed' ? 'completed' : 'released';
    writeStore(home, store, now);
    return { released: true };
  } finally {
    unlock();
  }
}

export function getLearningStatus(homeDir = browserPawHome(), now = Date.now()): LearningStatus {
  const home = browserPawHome(homeDir);
  const { store } = readStoreInternal(home, now);
  const cutoff = retentionCutoff(store.settings.retention, now);
  const aggregatedSites = Object.values(store.sites)
    .filter((site) => learningHostAllowed(store.settings, site.host))
    .map((site) => aggregateSite(site, cutoff))
    .filter((site): site is NonNullable<typeof site> => site !== undefined);
  const suggestions = visibleSuggestions(store, now, home);
  const cohort = learningCohort(store, now);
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
  const claimedBatchIds: string[] = [];
  const summaries = suggestions.map((item) => {
    const summary = summarizeLearningSuggestion(item);
    const claim = activeClaim(store, item.id, now, home);
    if (claim) {
      claimedBatchIds.push(claim.batchId);
      return {
        ...summary,
        handoff: 'claimed' as const,
        ...(claim.mode === 'idle_auto' ? { automatic: true } : {}),
      };
    }
    const completed = Object.values(store.claims).filter(
      (entry) => entry.status === 'completed' && entry.suggestionIds.includes(item.id),
    );
    if (completed.length || store.approvals[item.id]) {
      const revision = buildLearningEvidence(item, home).revision;
      const scope = store.autoScope;
      const covered =
        scope &&
        completed.some((entry) => entry.mode === 'idle_auto') &&
        item.traceIds.some((traceId) => store.traces[traceId].reviewedFor?.includes(item.id)) &&
        item.traceIds.every(
          (traceId) =>
            traceSeq(traceId) <= scope.afterSequence ||
            store.traces[traceId].reviewedFor?.includes(item.id),
        );
      if (covered || completed.some((entry) => entry.revision === revision))
        return { ...summary, handoff: 'completed' as const };
      if (store.approvals[item.id]?.revision === revision)
        return { ...summary, handoff: 'authorized' as const };
    }
    return summary;
  });
  return {
    settings: {
      ...store.settings,
      hosts: [...store.settings.hosts],
      handoffMode: store.settings.handoffMode ?? 'confirm',
    },
    eventCount,
    suggestionCount: suggestions.length,
    coverage: {
      eligibleTasks: new Set(cohort.filter(eligibleTrace).map((trace) => trace.task)).size,
      interruptedTraces: cohort.filter((trace) => trace.broken).length,
      minimumTasks: DISTINCT_TASK_THRESHOLD,
    },
    ...((claimedBatchIds.length > 0 || Boolean(store.autoScope)) && {
      claimSummary: {
        activeCount: claimedBatchIds.length,
        idleAutoAuthorized: store.settings.handoffMode === 'idle_auto' && Boolean(store.autoScope),
        claimedBatchIds,
        ...(store.autoScope
          ? { autoScope: { agentId: store.autoScope.agentId, sites: [...store.autoScope.sites] } }
          : {}),
      },
    }),
    ...(suggestions.length && {
      suggestions: summaries,
    }),
    ...(store.lastRunAt ? { lastRunAt: store.lastRunAt } : {}),
    sites: siteRows,
  };
}
