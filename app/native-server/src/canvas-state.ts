import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { getDomain } from 'tldts';
import {
  assertTaskDomainUrl,
  normalizeTaskDomains,
  type OverviewCanvasSlotView,
} from 'chrome-mcp-shared';
import { atomicWrite, ensureDirectory, readJson } from './cli-files';
import { emitOverviewInvalidation } from './overview-events';

export interface CanvasIdentity {
  profileScope: string;
  browserInstanceId: string;
}

export interface CanvasRequest {
  requestId: string;
  command: string;
  startedAt: number;
  profileScope?: string;
  taskId?: string;
  workflowId?: string;
  workflowRunId?: string;
  resultCount?: number;
}

type RequestOutcome = 'completed' | 'failed' | 'cancelled';
interface LocalResult {
  requestId: string;
  command: 'websearch' | 'webfetch';
  finishedAt: number;
  status: RequestOutcome;
  resultCount?: number;
}

interface ClosedSite {
  key: string;
  host: string;
  finishedAt: number;
}

interface SlotState {
  version: 2;
  positions: (string | null)[];
  lastSyncedAt?: string;
  results: LocalResult[];
  revoked?: string[];
  closedSites?: ClosedSite[];
}

export const CANVAS_HISTORY_MS = 24 * 60 * 60 * 1000;
const recentDisplay = new Map<string, { at: number; visible: LocalResult[] }>();
const settledLocalRequests = new Map<string, Map<string, number>>();
const SITE_HISTORY_LIMIT = 24;
const DISTINCT_SITE_LIMIT = 12;
const LOCAL_HISTORY_PER_CAPABILITY = 12;

export function canvasSiteKey(host: string) {
  const normalized = host.toLowerCase().replace(/\.$/, '');
  return getDomain(normalized, { allowPrivateDomains: true }) ?? normalized;
}

function retainRecentSites(state: SlotState, entries: ClosedSite[]) {
  const revoked = new Set(state.revoked);
  const counts = new Map<string, number>();
  state.closedSites = entries.filter(({ key: revision, host }) => {
    const key = canvasSiteKey(host);
    const count = counts.get(key) ?? 0;
    if (revoked.has(revision)) return false;
    if ((!count && counts.size >= DISTINCT_SITE_LIMIT) || count >= SITE_HISTORY_LIMIT) {
      return false;
    }
    counts.set(key, count + 1);
    return true;
  });
  state.revoked = [...revoked];
}

export function canvasKey(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

export function profileHome(homeDir: string, profileScope: string): string {
  if (!profileScope.trim()) throw new Error('A connected browser profile is required.');
  return path.join(homeDir, 'profiles', canvasKey(profileScope));
}

export function canvasSiteCheck(value: unknown): (url: string) => boolean {
  const policy = value as { mode?: unknown; hosts?: unknown } | undefined;
  if (
    policy !== undefined &&
    (!policy ||
      (policy.mode !== 'allowlist' && policy.mode !== 'blocklist') ||
      !Array.isArray(policy.hosts))
  )
    return () => false;
  const hosts = normalizeTaskDomains(policy?.hosts, 'BrowserPaw site policy');
  const allow = policy?.mode === 'allowlist';
  if (allow && hosts.length === 0) return () => false;
  const domainPolicy = { allowDomains: allow ? hosts : [], denyDomains: allow ? [] : hosts };
  return (url) => {
    try {
      assertTaskDomainUrl(domainPolicy, url);
      return true;
    } catch {
      return false;
    }
  };
}

function slotPath(dir: string): string {
  return path.join(dir, 'canvas-slots.json');
}

function readState(dir: string): SlotState {
  const empty: SlotState = { version: 2, positions: [], results: [] };
  try {
    const state = readJson<SlotState>(slotPath(dir));
    if (state?.version !== 2 || !Array.isArray(state.positions) || !Array.isArray(state.results))
      return empty;
    return {
      version: 2,
      positions: state.positions
        .slice(0, 3)
        .map((id) => (typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) ? id : null)),
      lastSyncedAt: state.lastSyncedAt,
      revoked: Array.isArray(state.revoked)
        ? state.revoked.filter((key) => typeof key === 'string' && /^[a-f0-9]{32}$/.test(key))
        : [],
      closedSites: Array.isArray(state.closedSites)
        ? state.closedSites
            .filter(
              (entry) =>
                entry &&
                /^[a-f0-9]{32}$/.test(entry.key) &&
                Number.isSafeInteger(entry.finishedAt) &&
                typeof entry.host === 'string' &&
                entry.host.length <= 253 &&
                /^[a-z0-9.-]+$/.test(entry.host),
            )
            .slice(0, DISTINCT_SITE_LIMIT * SITE_HISTORY_LIMIT)
        : [],
      results: state.results
        .filter(
          (item) =>
            item &&
            /^[a-f0-9]{32}$/.test(item.requestId) &&
            ['websearch', 'webfetch'].includes(item.command) &&
            ['completed', 'failed', 'cancelled'].includes(item.status) &&
            Number.isSafeInteger(item.finishedAt),
        )
        .slice(0, 2 * LOCAL_HISTORY_PER_CAPABILITY)
        .map(({ requestId, command, finishedAt, status, resultCount }) => ({
          requestId,
          command,
          finishedAt,
          status,
          ...resultMetadata(status, resultCount),
        })),
    };
  } catch {
    return empty;
  }
}

function persist(dir: string, state: SlotState, revoked = false) {
  ensureDirectory(dir);
  atomicWrite(slotPath(dir), JSON.stringify(state));
  emitOverviewInvalidation({ reason: 'canvas', ...(revoked ? { revoked: true } : {}) });
}

export function clearCanvasSlots(homeDir: string, profileScope: string): void {
  const dir = profileHome(homeDir, profileScope);
  recentDisplay.delete(dir);
  settledLocalRequests.delete(dir);
  const previous = readState(dir);
  persist(
    dir,
    {
      version: 2,
      positions: [],
      results: [],
      revoked: [
        ...(previous.revoked ?? []),
        ...(previous.closedSites ?? []).map((site) => site.key),
      ],
    },
    true,
  );
}

export function localCommand(request: CanvasRequest) {
  if (request.taskId || request.workflowId || request.workflowRunId || !request.requestId)
    return undefined;
  switch (request.command) {
    case 'websearch':
    case 'search':
      return 'websearch';
    case 'webfetch':
    case 'fetch':
      return 'webfetch';
    default:
      return undefined;
  }
}

export function canvasResultCount(command: string, data: unknown) {
  if (!data || typeof data !== 'object') return;
  const result = data as Record<string, unknown>;
  if (result.ok === false) return;
  if (
    result.requiresAuth === true ||
    result.status === 'requires_auth' ||
    result.status === 'empty'
  ) {
    return 0;
  }
  if (command === 'websearch' || command === 'search')
    return Array.isArray(result.results) ? result.results.length : undefined;
  if (command === 'webfetch' || command === 'fetch') {
    if (Array.isArray(result.pages)) {
      return result.pages.filter(
        (page) =>
          page?.ok === true && (typeof page.content !== 'string' || page.content.trim().length > 0),
      ).length;
    }
    if (result.selectedPath === 'native_http' && result.ok === true) {
      if (typeof result.content === 'string') return result.content.trim().length > 0 ? 1 : 0;
      return 1;
    }
    if (result.ok === true) {
      const containers = [
        result,
        ...(result.data && typeof result.data === 'object'
          ? [result.data as Record<string, unknown>]
          : []),
      ];
      for (const container of containers) {
        for (const listField of [
          'items',
          'results',
          'notes',
          'posts',
          'videos',
          'repos',
          'papers',
          'places',
          'reviews',
          'stories',
          'topics',
          'releases',
          'jobs',
          'sourceCards',
        ] as const) {
          if (Array.isArray(container[listField])) {
            return (container[listField] as unknown[]).length;
          }
        }
      }
      for (const container of containers) {
        for (const field of [
          'content',
          'markdown',
          'text',
          'body',
          'answer',
          'summary',
          'readme',
        ] as const) {
          const value = container[field];
          if (typeof value === 'string') return value.trim().length > 0 ? 1 : 0;
        }
      }
    }
  }
}

function resultMetadata(status: RequestOutcome, resultCount: unknown) {
  return status === 'completed' &&
    typeof resultCount === 'number' &&
    Number.isSafeInteger(resultCount) &&
    resultCount >= 0
    ? { resultCount }
    : {};
}

function hasMeaningfulLocalOutcome(status: RequestOutcome, resultCount: unknown): boolean {
  if (status !== 'completed') return false;
  if (resultCount === undefined) return true;
  return typeof resultCount === 'number' && Number.isSafeInteger(resultCount) && resultCount > 0;
}

export function isSettledLocalRequest(dir: string, requestId: string, now = Date.now()): boolean {
  const settled = settledLocalRequests.get(dir);
  if (!settled) return false;
  const finishedAt = settled.get(requestId);
  if (finishedAt === undefined) return false;
  if (now - finishedAt > CANVAS_HISTORY_MS) {
    settled.delete(requestId);
    return false;
  }
  return true;
}

function retainLocalResults(results: LocalResult[], cutoff: number): LocalResult[] {
  const sorted = results
    .filter(
      (entry) =>
        entry.finishedAt >= cutoff && hasMeaningfulLocalOutcome(entry.status, entry.resultCount),
    )
    .sort(
      (left, right) =>
        right.finishedAt - left.finishedAt || left.requestId.localeCompare(right.requestId),
    );
  const counts = new Map<'websearch' | 'webfetch', number>();
  return sorted.filter((entry) => {
    const seen = counts.get(entry.command) ?? 0;
    if (seen >= LOCAL_HISTORY_PER_CAPABILITY) return false;
    counts.set(entry.command, seen + 1);
    return true;
  });
}

export function recordCanvasResult(
  homeDir: string,
  request: CanvasRequest,
  status: RequestOutcome,
  finishedAt = Date.now(),
): void {
  const command = localCommand(request);
  if (!command || !request.profileScope) return;
  const dir = profileHome(homeDir, request.profileScope);
  const requestId = canvasKey(request.requestId);
  let settled = settledLocalRequests.get(dir);
  if (!settled) {
    settled = new Map<string, number>();
    settledLocalRequests.set(dir, settled);
  }
  settled.set(requestId, finishedAt);
  if (settled.size > 128) {
    const cutoff = finishedAt - CANVAS_HISTORY_MS;
    for (const [id, at] of settled.entries()) {
      if (at < cutoff || settled.size > 128) settled.delete(id);
    }
  }
  if (!hasMeaningfulLocalOutcome(status, request.resultCount)) return;
  const state = readState(dir);
  const item: LocalResult = {
    requestId,
    command,
    finishedAt,
    status,
    ...resultMetadata(status, request.resultCount),
  };
  state.results = retainLocalResults(
    [item, ...state.results.filter((result) => result.requestId !== requestId)],
    finishedAt - CANVAS_HISTORY_MS,
  );
  persist(dir, state);
}

export function recordClosedSite(
  homeDir: string,
  profileScope: string,
  taskId: string,
  finishedAt: number,
  url: string,
) {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) return;
  const dir = profileHome(homeDir, profileScope);
  const key = canvasKey(`task:${taskId}:${finishedAt}`);
  const state = readState(dir);
  retainRecentSites(
    state,
    [
      { key, host: parsed.hostname, finishedAt },
      ...(state.closedSites ?? []).filter(
        (entry) => entry.key !== key && entry.finishedAt >= finishedAt - CANVAS_HISTORY_MS,
      ),
    ].sort((left, right) => right.finishedAt - left.finishedAt),
  );
  persist(dir, state);
}

export function openCanvasState(
  dir: string,
  now: number,
  protectedTaskIds: readonly string[] = [],
  liveLedgerRevisionKeys?: ReadonlySet<string>,
) {
  const state = readState(dir);
  const previouslyRevoked = new Set(state.revoked);
  const fresh = (item: LocalResult) =>
    item.finishedAt >= now - CANVAS_HISTORY_MS &&
    item.finishedAt <= now &&
    hasMeaningfulLocalOutcome(item.status, item.resultCount);
  const results = state.results.filter(fresh);
  const retainedClosedSites = (state.closedSites ?? []).filter(
    (entry) =>
      entry.finishedAt >= now - CANVAS_HISTORY_MS &&
      entry.finishedAt <= now &&
      !previouslyRevoked.has(entry.key) &&
      (!liveLedgerRevisionKeys || liveLedgerRevisionKeys.has(entry.key)),
  );
  for (const [key, snapshot] of recentDisplay) {
    if (now - snapshot.at > 7500) recentDisplay.delete(key);
  }
  const held =
    recentDisplay
      .get(dir)
      ?.visible.filter(
        (item) =>
          fresh(item) &&
          protectedTaskIds.includes(`local:${item.requestId}`) &&
          !results.some((next) => next.requestId === item.requestId),
      ) ?? [];
  const candidates = [...results, ...held];
  return {
    results: candidates,
    closedSite(id: string, updated: number) {
      const key = canvasKey(`${id}:${updated}`);
      const site = retainedClosedSites.find(
        (entry) => entry.key === key && entry.finishedAt === updated,
      );
      if (!site) return;
      return `https://${site.host}/`;
    },
    visibleRevision(id: string, updated: number, allowed: boolean) {
      if (!allowed) return false;
      if (previouslyRevoked.size === 0) return true;
      const key = canvasKey(`${id}:${updated}`);
      return !previouslyRevoked.has(key);
    },
    lastSyncedAt: state.lastSyncedAt,
    positions(taskIds: string[]) {
      const known = new Map(taskIds.map((id) => [canvasKey(id), id]));
      return state.positions.flatMap((key, index) => {
        const taskId = key && known.get(key);
        return taskId ? [{ slotIndex: index as 0 | 1 | 2, kind: 'task' as const, taskId }] : [];
      });
    },
    save(slots: OverviewCanvasSlotView[]) {
      const positions = slots.map((slot) => (slot.taskId ? canvasKey(slot.taskId) : null));
      const visible = candidates.filter((item) =>
        slots.some(
          (slot) =>
            slot.taskId === `local:${item.requestId}` ||
            slot.stackedResults?.some((member) => member.taskId === `local:${item.requestId}`),
        ),
      );
      if (visible.length) recentDisplay.set(dir, { at: now, visible });
      else recentDisplay.delete(dir);
      const retained = retainedClosedSites
        .slice()
        .sort((left, right) => right.finishedAt - left.finishedAt);
      const activeRevoked = liveLedgerRevisionKeys
        ? [...previouslyRevoked].filter((key) => liveLedgerRevisionKeys.has(key))
        : [...previouslyRevoked];
      const sameRevocations = activeRevoked.length === previouslyRevoked.size;
      if (
        sameRevocations &&
        retained.length === (state.closedSites?.length ?? 0) &&
        state.results.length === results.length &&
        positions.every((key, index) => key === (state.positions[index] ?? null))
      )
        return;
      persist(dir, {
        version: 2,
        positions,
        results,
        closedSites: retained,
        revoked: activeRevoked,
        lastSyncedAt: new Date(now).toISOString(),
      });
    },
  };
}
