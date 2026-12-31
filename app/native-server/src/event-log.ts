import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isCloudMetadataUrl, isPrivateOrLoopbackIp } from 'chrome-mcp-shared';
import type {
  AchievementBadgeView,
  CategoryInsightShare,
  DailyInsightPoint,
  DiagnosticEventEntry,
  HeatmapCell,
  InsightsPayload,
} from 'chrome-mcp-shared';
import { redactDiagnosticText } from './diagnostic-redaction';
import { atomicWrite } from './cli-files';

const MAX_EVENT_LOG_BYTES = 5 * 1024 * 1024;
const MAX_DAILY_DAYS = 90;
const MAX_TRACKED_ENTRIES = 50;
const TELEMETRY_SUMMARY_MAX_BYTES = 1024 * 1024;
const SECONDS_SAVED = {
  recipe: 45,
  task: 60,
  command: 12,
} as const;

export type TelemetryCategory = 'observe' | 'interact' | 'recipes' | 'tasks';

const OBSERVE_COMMANDS = new Set([
  'find',
  'observe',
  'text',
  'html',
  'screenshot',
  'console',
  'network',
  'cookies',
  'tabs',
  'history',
  'bookmarks',
  'downloads',
  'debug',
  'page',
  'status',
  'doctor',
  'webfetch',
  'websearch',
  'context',
  'context memory',
  'context clear',
]);

const INTERACT_COMMANDS = new Set([
  'open',
  'nav',
  'click',
  'fill',
  'select',
  'press',
  'hover',
  'scroll',
  'upload',
  'eval',
  'batch',
  'wait',
]);

interface DailyBucket {
  commands: number;
  tasks: number;
  successes: number;
  secondsSaved: number;
}

interface WorkflowCount {
  id: string;
  name: string;
  count: number;
}

interface DomainCount {
  domain: string;
  count: number;
}

interface TelemetrySummaryState {
  version: 1;
  firstSeenAt: string;
  updatedAt: string;
  daily: Record<string, DailyBucket>;
  categories: Record<TelemetryCategory, number>;
  workflowCounts: WorkflowCount[];
  domainCounts: DomainCount[];
  totalCommands: number;
  successfulCommands: number;
  totalTasks: number;
  estimatedSecondsSaved: number;
  reducedTextBytes: number;
  usageDays: number;
}

function browserPawHome(): string {
  return process.env.BROWSERPAW_HOME || join(homedir(), '.browserpaw');
}

export function eventsLogPath(): string {
  const root = browserPawHome();
  return join(root, 'logs', 'events.jsonl');
}

const EVENT_EXCLUDED_QR_KEYS = new Set([
  'qrImageDataUrl',
  'qrImage',
  'qrBase64',
  'qrPayload',
  'qrBounds',
]);

function stripTransientQrFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripTransientQrFields);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (EVENT_EXCLUDED_QR_KEYS.has(key)) continue;
    out[key] = stripTransientQrFields(item);
  }
  return out;
}

export function appendEventLog(event: Record<string, unknown>): void {
  const file = eventsLogPath();
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (existsSync(file) && statSync(file).size > MAX_EVENT_LOG_BYTES) {
      const rotated = `${file}.1`;
      try {
        unlinkSync(rotated);
      } catch {}
      renameSync(file, rotated);
    }
    const sanitizedEvent = stripTransientQrFields(event) as Record<string, unknown>;
    const payload = redactDiagnosticText(
      JSON.stringify({ ts: new Date().toISOString(), ...sanitizedEvent }),
    );
    appendFileSync(file, `${payload}\n`, { encoding: 'utf8', mode: 0o600 });
    chmodSync(file, 0o600);
    try {
      recordTelemetry(JSON.parse(payload) as Record<string, unknown>);
    } catch {
      // Telemetry aggregation is best-effort, like event logging itself.
    }
  } catch {
    // Event logging is best-effort and must never alter command outcomes.
  }
}

export function telemetrySummaryPath(homeDir = browserPawHome()): string {
  return join(homeDir, 'logs', 'telemetry-summary.json');
}

function emptySummary(): TelemetrySummaryState {
  return {
    version: 1,
    firstSeenAt: '',
    updatedAt: '',
    daily: {},
    categories: { observe: 0, interact: 0, recipes: 0, tasks: 0 },
    workflowCounts: [],
    domainCounts: [],
    totalCommands: 0,
    successfulCommands: 0,
    totalTasks: 0,
    estimatedSecondsSaved: 0,
    reducedTextBytes: 0,
    usageDays: 0,
  };
}

function nonNegativeInteger(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function readSummary(homeDir = browserPawHome()): TelemetrySummaryState {
  const file = telemetrySummaryPath(homeDir);
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > TELEMETRY_SUMMARY_MAX_BYTES)
      return emptySummary();
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptySummary();
    const summary = emptySummary();
    summary.firstSeenAt = typeof raw.firstSeenAt === 'string' ? raw.firstSeenAt.slice(0, 10) : '';
    summary.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : '';
    const daily = raw.daily;
    if (daily && typeof daily === 'object' && !Array.isArray(daily)) {
      for (const [date, bucket] of Object.entries(daily as Record<string, unknown>)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
        if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
        const entry = bucket as Record<string, unknown>;
        summary.daily[date] = {
          commands: nonNegativeInteger(entry.commands),
          tasks: nonNegativeInteger(entry.tasks),
          successes: nonNegativeInteger(entry.successes),
          secondsSaved: nonNegativeInteger(entry.secondsSaved),
        };
      }
    }
    const categories = raw.categories;
    if (categories && typeof categories === 'object' && !Array.isArray(categories)) {
      const entry = categories as Record<string, unknown>;
      for (const key of ['observe', 'interact', 'recipes', 'tasks'] as const) {
        summary.categories[key] = nonNegativeInteger(entry[key]);
      }
    }
    if (Array.isArray(raw.workflowCounts)) {
      summary.workflowCounts = raw.workflowCounts
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === 'object' && !Array.isArray(item),
        )
        .map((item) => ({
          id: typeof item.id === 'string' ? item.id.slice(0, 120) : '',
          name: typeof item.name === 'string' ? item.name.slice(0, 160) : '',
          count: nonNegativeInteger(item.count),
        }))
        .filter((item) => item.name && item.count > 0)
        .slice(0, MAX_TRACKED_ENTRIES);
    }
    if (Array.isArray(raw.domainCounts)) {
      summary.domainCounts = raw.domainCounts
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === 'object' && !Array.isArray(item),
        )
        .map((item) => ({
          domain: normalizeDomain(item.domain) ?? '',
          count: nonNegativeInteger(item.count),
        }))
        .filter((item) => item.domain && item.count > 0)
        .slice(0, MAX_TRACKED_ENTRIES);
    }
    summary.totalCommands = nonNegativeInteger(raw.totalCommands);
    summary.successfulCommands = nonNegativeInteger(raw.successfulCommands);
    summary.totalTasks = nonNegativeInteger(raw.totalTasks);
    summary.estimatedSecondsSaved = nonNegativeInteger(raw.estimatedSecondsSaved);
    summary.reducedTextBytes = nonNegativeInteger(raw.reducedTextBytes);
    summary.usageDays = Math.max(
      nonNegativeInteger(raw.usageDays),
      Object.values(summary.daily).filter((day) => day.commands > 0 || day.tasks > 0).length,
    );
    return summary;
  } catch {
    return emptySummary();
  }
}

function categoryForCommand(command: string): TelemetryCategory {
  if (command.startsWith('recipe')) return 'recipes';
  if (command.startsWith('task')) return 'tasks';
  if (OBSERVE_COMMANDS.has(command)) return 'observe';
  if (INTERACT_COMMANDS.has(command)) return 'interact';
  return 'observe';
}

function normalizeDomain(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const domain = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.$/, '');
  if (!domain || domain.length > 253) return undefined;
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(domain)) return undefined;
  try {
    const url = new URL(`https://${domain}`);
    if (
      url.hostname === 'localhost' ||
      url.hostname.endsWith('.localhost') ||
      isCloudMetadataUrl(url.href) ||
      isPrivateOrLoopbackIp(url.hostname)
    )
      return undefined;
    return url.hostname;
  } catch {
    return undefined;
  }
}

function bumpWorkflow(summary: TelemetrySummaryState, id: string, name: string): void {
  const key = id || name;
  if (!key) return;
  const existing = summary.workflowCounts.find((item) => (item.id || item.name) === key);
  if (existing) {
    existing.count += 1;
    if (!existing.name && name) existing.name = name;
  } else {
    summary.workflowCounts.push({ id, name: name || id, count: 1 });
  }
  summary.workflowCounts = summary.workflowCounts
    .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name))
    .slice(0, MAX_TRACKED_ENTRIES);
}

function bumpDomain(summary: TelemetrySummaryState, domain: string): void {
  const existing = summary.domainCounts.find((item) => item.domain === domain);
  if (existing) existing.count += 1;
  else summary.domainCounts.push({ domain, count: 1 });
  summary.domainCounts = summary.domainCounts
    .sort((left, right) => right.count - left.count || left.domain.localeCompare(right.domain))
    .slice(0, MAX_TRACKED_ENTRIES);
}

function pruneDaily(summary: TelemetrySummaryState): void {
  const dates = Object.keys(summary.daily).sort();
  for (const date of dates.slice(0, Math.max(0, dates.length - MAX_DAILY_DAYS))) {
    delete summary.daily[date];
  }
}

function recordTelemetry(event: Record<string, unknown>): void {
  const homeDir = browserPawHome();
  const summary = readSummary(homeDir);
  const ts = typeof event.ts === 'string' ? event.ts : new Date().toISOString();
  const date = ts.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const type = typeof event.type === 'string' ? event.type : '';
  const isTaskAction = type === 'task_action';
  const isCommandCompleted = type === 'command_completed';
  if (!isTaskAction && !isCommandCompleted) return;

  if (!summary.firstSeenAt) summary.firstSeenAt = date;
  summary.updatedAt = ts;
  const bucket = (summary.daily[date] ??= {
    commands: 0,
    tasks: 0,
    successes: 0,
    secondsSaved: 0,
  });

  const firstActivityToday = bucket.commands === 0 && bucket.tasks === 0;
  let saved = 0;
  if (isTaskAction) {
    const category = 'tasks';
    summary.categories[category] += 1;
    summary.totalTasks += 1;
    bucket.tasks += 1;
    saved = SECONDS_SAVED.task;
    if (event.outcome === 'ok' || event.ok === true) {
      summary.successfulCommands += 1;
      bucket.successes += 1;
    }
  } else {
    const command = typeof event.command === 'string' ? event.command : '';
    if (!command) return;
    const category = categoryForCommand(command);
    summary.categories[category] += 1;
    summary.totalCommands += 1;
    bucket.commands += 1;
    const ok = event.ok === true;
    if (ok) {
      summary.successfulCommands += 1;
      bucket.successes += 1;
      if (command === 'webfetch' || command === 'observe') {
        summary.reducedTextBytes += nonNegativeInteger(event.reducedTextBytes);
      }
    }
    saved = command === 'recipe run' ? SECONDS_SAVED.recipe : SECONDS_SAVED.command;
    const workflowId = typeof event.workflowId === 'string' ? event.workflowId : '';
    const workflowName =
      typeof event.workflowName === 'string'
        ? event.workflowName
        : typeof event.recipeId === 'string'
          ? event.recipeId
          : '';
    if (workflowId || workflowName) bumpWorkflow(summary, workflowId, workflowName);
  }

  if (firstActivityToday) summary.usageDays += 1;
  const domain = normalizeDomain(event.domain);
  if (domain) bumpDomain(summary, domain);
  bucket.secondsSaved += saved;
  summary.estimatedSecondsSaved += saved;
  pruneDaily(summary);

  try {
    mkdirSync(dirname(telemetrySummaryPath(homeDir)), { recursive: true, mode: 0o700 });
    atomicWrite(telemetrySummaryPath(homeDir), `${JSON.stringify(summary, null, 2)}\n`);
  } catch {
    // Diagnostics must never fail because telemetry could not be persisted.
  }
}

function safeEventEntry(value: unknown): DiagnosticEventEntry | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.ts !== 'string' || typeof raw.type !== 'string') return undefined;
  const entry: DiagnosticEventEntry = { ts: raw.ts, type: raw.type };
  if (typeof raw.command === 'string') entry.command = raw.command;
  if (typeof raw.ok === 'boolean') entry.ok = raw.ok;
  if (typeof raw.status === 'string') entry.status = raw.status;
  if (typeof raw.code === 'string') entry.code = raw.code;
  if (typeof raw.taskId === 'string') entry.taskId = raw.taskId;
  if (typeof raw.workflowId === 'string') entry.workflowId = raw.workflowId;
  if (typeof raw.domain === 'string') entry.domain = raw.domain;
  return entry;
}

export function readRecentEvents(homeDir = browserPawHome(), limit = 60): DiagnosticEventEntry[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const max = Math.min(Math.floor(limit), 500);
  const file = join(homeDir, 'logs', 'events.jsonl');
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return [];
    const text = readFileSync(file, 'utf8');
    const events: DiagnosticEventEntry[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = safeEventEntry(JSON.parse(redactDiagnosticText(line)));
        if (entry) events.push(entry);
      } catch {
        continue;
      }
    }
    return events.slice(-max);
  } catch {
    return [];
  }
}

function dateKey(offsetDays: number): string {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() - offsetDays);
  return date.toISOString().slice(0, 10);
}

function dayCount(summary: TelemetrySummaryState, date: string): number {
  const bucket = summary.daily[date];
  return bucket ? bucket.commands + bucket.tasks : 0;
}

function heatLevel(count: number): HeatmapCell['level'] {
  if (count <= 0) return 0;
  if (count <= 2) return 1;
  if (count <= 5) return 2;
  if (count <= 10) return 3;
  return 4;
}

function streakDays(summary: TelemetrySummaryState): number {
  let offset = 0;
  if (dayCount(summary, dateKey(0)) === 0) offset = 1;
  let streak = 0;
  while (dayCount(summary, dateKey(offset)) > 0) {
    streak += 1;
    offset += 1;
  }
  return streak;
}

function companionDays(summary: TelemetrySummaryState): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(summary.firstSeenAt)) return 0;
  const first = Date.parse(`${summary.firstSeenAt}T00:00:00Z`);
  const today = Date.parse(`${dateKey(0)}T00:00:00Z`);
  if (!Number.isFinite(first) || !Number.isFinite(today) || today < first) return 0;
  return Math.floor((today - first) / 86_400_000) + 1;
}

function badge(
  id: AchievementBadgeView['id'],
  progress: number,
  target: number,
): AchievementBadgeView {
  const bounded = Math.max(0, Math.min(progress, target));
  return { id, unlocked: progress >= target, progress: bounded, target };
}

export function computeInsights(homeDir: string, activePluginsCount: number): InsightsPayload {
  const summary = readSummary(homeDir);
  const daily14: DailyInsightPoint[] = [];
  for (let offset = 13; offset >= 0; offset -= 1) {
    const date = dateKey(offset);
    const bucket = summary.daily[date];
    daily14.push({
      date,
      commands: bucket?.commands ?? 0,
      tasks: bucket?.tasks ?? 0,
      successes: bucket?.successes ?? 0,
      secondsSaved: bucket?.secondsSaved ?? 0,
    });
  }
  const heatmap56: HeatmapCell[] = [];
  for (let offset = 55; offset >= 0; offset -= 1) {
    const date = dateKey(offset);
    const count = dayCount(summary, date);
    heatmap56.push({ date, count, level: heatLevel(count) });
  }
  const categoryKeys: TelemetryCategory[] = ['observe', 'interact', 'recipes', 'tasks'];
  const categoryTotal = categoryKeys.reduce((sum, key) => sum + summary.categories[key], 0);
  const categories: CategoryInsightShare[] = categoryKeys.map((key) => ({
    key,
    count: summary.categories[key],
    share: categoryTotal > 0 ? summary.categories[key] / categoryTotal : 0,
  }));
  return {
    firstSeenAt: summary.firstSeenAt,
    companionDays: companionDays(summary),
    usageDays: summary.usageDays,
    estimatedTokensSaved: Math.floor(summary.reducedTextBytes / 4),
    totalCommands: summary.totalCommands,
    successfulCommands: summary.successfulCommands,
    totalTasks: summary.totalTasks,
    activePluginsCount: nonNegativeInteger(activePluginsCount),
    estimatedSecondsSaved: summary.estimatedSecondsSaved,
    streakDays: streakDays(summary),
    daily14,
    heatmap56,
    categories,
    topWorkflows: summary.workflowCounts.slice(0, 6).map((item) => ({
      id: item.id || item.name,
      name: item.name,
      count: item.count,
    })),
    topDomains: summary.domainCounts.slice(0, 6).map((item) => ({ ...item })),
    badges: [
      badge('first-link', summary.totalCommands, 1),
      badge('centurion', summary.totalCommands, 100),
      badge('curator', nonNegativeInteger(activePluginsCount), 3),
    ],
  };
}
