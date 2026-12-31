import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TaskLedger, TaskLedgerLoad } from './browser-task-types';
import { acquireLock, assertNoLinks, ensureDirectory } from './cli-files';
import { emitOverviewInvalidation } from './overview-events';
import { publicReaderUrl } from './xiaohongshu/urls';

export const LEDGER_VERSION = 1 as const;
export const MAX_LEDGER_BYTES = 4 * 1024 * 1024;
export const MAX_ACTIVE_TASKS = 200;

const FORBIDDEN_TASK_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const TASK_STATUSES = new Set(['active', 'finished', 'cancelled']);
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
let activeTaskLedgerWriterUnlock: (() => void) | undefined;

export function taskLedgerFile(storageDir?: string): string {
  return path.join(
    storageDir || process.env.BROWSERPAW_HOME || path.join(os.homedir(), '.browserpaw'),
    'tasks.json',
  );
}

export function emptyTaskLedger(): TaskLedger {
  return { version: LEDGER_VERSION, tasks: Object.create(null) as TaskLedger['tasks'] };
}

/**
 * Task ids are used as object keys. Reject keys that resolve through the
 * prototype chain so a crafted ledger cannot reach Object.prototype.
 */
export function isForbiddenTaskId(taskId: string): boolean {
  return FORBIDDEN_TASK_IDS.has(taskId);
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

export function hasTask(ledger: TaskLedger, taskId: string): boolean {
  return hasOwn(ledger.tasks, taskId) && !isForbiddenTaskId(taskId);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isValidTaskEntry(taskId: string, value: unknown): boolean {
  if (isForbiddenTaskId(taskId) || !isPlainRecord(value)) return false;
  const task = value as Record<string, unknown>;
  return (
    typeof task.id === 'string' &&
    task.id === taskId &&
    typeof task.name === 'string' &&
    typeof task.status === 'string' &&
    TASK_STATUSES.has(task.status) &&
    typeof task.maxPages === 'number' &&
    Number.isFinite(task.maxPages) &&
    typeof task.createdAt === 'number' &&
    Number.isFinite(task.createdAt) &&
    typeof task.updatedAt === 'number' &&
    Number.isFinite(task.updatedAt) &&
    Array.isArray(task.pages) &&
    task.pages.every(isPlainRecord) &&
    Array.isArray(task.pendingCreations) &&
    task.pendingCreations.every(isPlainRecord)
  );
}

/**
 * Normalize a stored task entry produced by an older release before validating
 * it, so a v4 ledger upgrade never quarantines otherwise-recoverable tasks.
 */
function normalizeLegacyTaskEntry(value: unknown): { value: unknown; changed: boolean } {
  if (!isPlainRecord(value)) return { value, changed: false };
  let entry: Record<string, unknown> = value;
  let changed = false;
  const ensureMutable = () => {
    if (entry === (value as Record<string, unknown>)) entry = { ...value };
  };
  // v4 task entries predate pendingCreations; default it instead of failing.
  if (entry.pendingCreations === undefined) {
    ensureMutable();
    entry.pendingCreations = [];
    changed = true;
  }
  // `paused` was a legacy status; the current model only tracks active tasks.
  if (entry.status === 'paused') {
    ensureMutable();
    entry.status = 'active';
    changed = true;
  }
  return { value: entry, changed };
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }
}

function quarantinePath(ledgerFile: string): string {
  const timestamp = new Date().toISOString().replace(/\D/g, '');
  return `${ledgerFile}.corrupt.${timestamp}`;
}

export function claimTaskLedgerWriter(ledgerFile = taskLedgerFile()): () => void {
  ensureDirectory(path.dirname(ledgerFile));
  const unlock = acquireLock(`${ledgerFile}.lock`, { verifyProcessIdentity: true });
  activeTaskLedgerWriterUnlock = unlock;
  return () => {
    if (activeTaskLedgerWriterUnlock === unlock) activeTaskLedgerWriterUnlock = undefined;
    unlock();
  };
}

export function releaseTaskLedgerWriter(): void {
  const unlock = activeTaskLedgerWriterUnlock;
  activeTaskLedgerWriterUnlock = undefined;
  try {
    unlock?.();
  } catch {
    // Best-effort lock cleanup on graceful shutdown.
  }
}

export function pruneTerminalTasks(ledger: TaskLedger, maxTerminalTasks = 30): boolean {
  const terminal = Object.values(ledger.tasks)
    .filter((task) => task.status === 'finished' || task.status === 'cancelled')
    .sort(
      (left, right) =>
        (right.finishedAt ?? right.updatedAt ?? right.createdAt) -
        (left.finishedAt ?? left.updatedAt ?? left.createdAt),
    );
  const stale = terminal
    .slice(maxTerminalTasks)
    .filter(
      (task) =>
        !task.pages.some((page) => page.ownership === 'owned' && page.state === 'active') &&
        !task.pages.some((page) => page.ownership === 'owned' && Boolean(page.recovery)) &&
        task.pendingCreations.length === 0,
    );
  for (const item of stale) {
    if (hasTask(ledger, item.id)) delete ledger.tasks[item.id];
  }
  return stale.length > 0;
}

export async function readTaskLedger(
  ledgerFile: string,
  { quarantineCorrupt = false }: { quarantineCorrupt?: boolean } = {},
): Promise<TaskLedgerLoad> {
  assertNoLinks(ledgerFile);
  const quarantine = async (): Promise<TaskLedgerLoad> => {
    const destination = quarantinePath(ledgerFile);
    await renameWithRetry(ledgerFile, destination);
    console.error(
      `BrowserPaw task ledger was corrupt; quarantined it at ${destination} and started with an empty ledger.`,
    );
    return { ledger: emptyTaskLedger(), changed: true };
  };

  let raw: string;
  try {
    const stat = await fs.promises.stat(ledgerFile);
    if (stat.size > MAX_LEDGER_BYTES) {
      if (!quarantineCorrupt)
        throw new Error(`Task ledger exceeds the ${MAX_LEDGER_BYTES}-byte limit: ${ledgerFile}`);
      return await quarantine();
    }
    raw = await fs.promises.readFile(ledgerFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { ledger: emptyTaskLedger(), changed: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    if (!quarantineCorrupt) throw new Error(`Corrupt task ledger: ${ledgerFile}`);
    return await quarantine();
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    (parsed as { version?: unknown }).version !== LEDGER_VERSION ||
    !(parsed as { tasks?: unknown }).tasks ||
    typeof (parsed as { tasks?: unknown }).tasks !== 'object' ||
    Array.isArray((parsed as { tasks?: unknown }).tasks)
  ) {
    if (!quarantineCorrupt) throw new Error(`Unsupported or corrupt task ledger: ${ledgerFile}`);
    return await quarantine();
  }

  const stored = (parsed as { tasks: Record<string, unknown> }).tasks;
  const tasks = Object.create(null) as TaskLedger['tasks'];
  let changed = false;
  for (const [taskId, rawTask] of Object.entries(stored)) {
    const normalized = normalizeLegacyTaskEntry(rawTask);
    if (!isValidTaskEntry(taskId, normalized.value)) {
      if (!quarantineCorrupt)
        throw new Error(`Corrupt task entry '${taskId}' in ledger: ${ledgerFile}`);
      return await quarantine();
    }
    if (normalized.changed) changed = true;
    tasks[taskId] = normalized.value as TaskLedger['tasks'][string];
  }
  const ledger: TaskLedger = { version: LEDGER_VERSION, tasks };
  changed = pruneTerminalTasks(ledger) || changed;
  return { ledger, changed };
}

function ledgerValue(_key: string, value: unknown): unknown {
  return typeof value === 'string' ? publicReaderUrl(value) : value;
}

export async function writeTaskLedger(ledgerFile: string, ledger: TaskLedger): Promise<void> {
  assertNoLinks(ledgerFile);
  pruneTerminalTasks(ledger);
  await fs.promises.mkdir(path.dirname(ledgerFile), { recursive: true, mode: 0o700 });
  const tempFile = `${ledgerFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const body = `${JSON.stringify(ledger, ledgerValue, 2)}\n`;
  if (Buffer.byteLength(body, 'utf8') > MAX_LEDGER_BYTES) {
    // Refuse to persist a ledger that the next startup would quarantine.
    throw new Error(`Task ledger exceeds the ${MAX_LEDGER_BYTES}-byte limit: ${ledgerFile}`);
  }
  try {
    await fs.promises.writeFile(tempFile, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await renameWithRetry(tempFile, ledgerFile);
    emitOverviewInvalidation({ reason: 'ledger' });
  } catch (error) {
    await fs.promises.rm(tempFile, { force: true }).catch(() => {});
    throw error;
  }
}

export class BrowserTaskLedger {
  private readonly ledgerFile: string;
  private loaded = false;
  private loading: Promise<void> | undefined;
  private snapshot: TaskLedger = emptyTaskLedger();
  private ledgerQueue: Promise<unknown> = Promise.resolve();

  constructor(storageDir?: string) {
    this.ledgerFile = taskLedgerFile(storageDir);
  }

  get storageDir(): string {
    return path.dirname(this.ledgerFile);
  }

  get current(): TaskLedger {
    return this.snapshot;
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loading) {
      this.loading = this.loadLedger().finally(() => {
        this.loading = undefined;
      });
    }
    await this.loading;
  }

  private async loadLedger(): Promise<void> {
    const loaded = await readTaskLedger(this.ledgerFile, { quarantineCorrupt: true });
    this.snapshot = loaded.ledger;
    if (loaded.changed) await writeTaskLedger(this.ledgerFile, this.snapshot);
    this.loaded = true;
  }

  async persist(): Promise<void> {
    await writeTaskLedger(this.ledgerFile, this.snapshot);
  }

  async withLock<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.ledgerQueue.then(operation, operation);
    this.ledgerQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
