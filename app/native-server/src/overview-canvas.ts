import {
  assertTaskDomainUrl,
  isAgentPhase,
  isSwarmCursorColor,
  resolveSwarmCursorColor,
  type CanvasSlotStatus,
  type CanvasTaskCategory,
  type CrossSiteWorkflowView,
  type OverviewCanvasActorView,
  type OverviewCanvasSlotView,
  type OverviewCanvasSnapshot,
} from 'chrome-mcp-shared';
import { readTaskLedger, taskLedgerFile } from './browser-task-ledger';
import type { BrowserTask } from './browser-task-types';
import { visibleWorkflowState } from './workflow-store';
import {
  canvasKey,
  canvasSiteKey,
  canvasSiteCheck,
  CANVAS_HISTORY_MS,
  isSettledLocalRequest,
  localCommand,
  openCanvasState,
  profileHome,
  type CanvasRequest,
} from './canvas-state';

const SLOT_COUNT = 3;

export interface CanvasCandidateTask {
  taskId: string;
  rootKind: 'workflow' | 'task' | 'local';
  title: string;
  domain?: string;
  category: CanvasTaskCategory;
  status: Exclude<CanvasSlotStatus, 'empty'>;
  isLive: boolean;
  actionLabel?: string;
  summary?: string;
  endReason?: string;
  relativeTimeAt?: string;
  finishedAt?: string;
  resultCount?: number;
  updatedAt: string;
  tabId?: number;
  windowId?: number;
  documentId?: string;
  workflowId?: string;
  pinned?: boolean;
  actorId?: string;
  actorLabel?: string;
  actorColor?: string;
  actorPhase?: OverviewCanvasActorView['phase'];
  collaboratorCount?: number;
  actors?: OverviewCanvasActorView[];
  handoffReason?: string;
}

function safeDomainFromUrl(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.hostname.replace(/^www\./i, '');
  } catch {
    return undefined;
  }
}

export function inferCanvasCategory(
  domain?: string,
  title?: string,
  rootKind?: 'workflow' | 'task' | 'local',
): CanvasTaskCategory {
  const host = (domain ?? '').toLowerCase();
  const text = (title ?? '').toLowerCase();
  const matches = (domainName: string) => host === domainName || host.endsWith(`.${domainName}`);
  if (matches('xiaohongshu.com') || matches('xhslink.com')) return 'note';
  if (['x.com', 'twitter.com', 'reddit.com'].some(matches)) return 'social';
  if (matches('github.com') || matches('gitlab.com')) return 'code';
  if (
    matches('developer.mozilla.org') ||
    host.startsWith('docs.') ||
    matches('wikipedia.org') ||
    matches('arxiv.org')
  ) {
    return 'doc';
  }
  if (rootKind === 'local') {
    if (text.includes('fetch') || text.includes('抓取') || text.includes('提取')) return 'extract';
    return 'search';
  }
  if (text.includes('search') || text.includes('搜索') || text.includes('检索')) return 'search';
  if (text.includes('fetch') || text.includes('提取') || text.includes('教程')) return 'extract';
  if (text.includes('github') || text.includes('repo') || text.includes('仓库')) return 'code';
  if (text.includes('小红书') || text.includes('笔记')) return 'note';
  if (text.includes('x.com') || text.includes('推文') || text.includes('帖子')) return 'social';
  return 'general';
}

function isActiveStatus(status: CanvasSlotStatus): boolean {
  return status === 'needs_handoff' || status === 'blocked' || status === 'running';
}

function isHistoryStatus(status: CanvasSlotStatus): boolean {
  return (
    status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'idle'
  );
}

function candidatePriority(item: CanvasCandidateTask): number {
  if (item.pinned) return 6;
  switch (item.status) {
    case 'needs_handoff':
      return 5;
    case 'blocked':
      return 4;
    case 'running':
      return 3;
    case 'completed':
    case 'failed':
    case 'cancelled':
    case 'idle':
      return 0;
  }
}

function emptySlot(slotIndex: 0 | 1 | 2, emptyHint: boolean): OverviewCanvasSlotView {
  return {
    slotIndex,
    kind: 'empty',
    status: 'empty',
    isLive: false,
    ...(emptyHint ? { emptyHint: true } : {}),
  };
}

function toSlotView(
  slotIndex: 0 | 1 | 2,
  candidate: CanvasCandidateTask,
  connected: boolean,
): OverviewCanvasSlotView {
  const live = connected && candidate.isLive && isActiveStatus(candidate.status);
  const safeActors = live
    ? candidate.actors?.slice(0, 4).map((actor) => ({ ...actor }))
    : undefined;
  const actorPhase: OverviewCanvasActorView['phase'] | undefined = live
    ? candidate.actorPhase
    : candidate.status === 'completed'
      ? 'done'
      : candidate.status === 'failed'
        ? 'error'
        : candidate.status === 'needs_handoff' || candidate.status === 'blocked'
          ? 'waiting'
          : undefined;
  return {
    slotIndex,
    kind: 'task',
    taskId: candidate.taskId,
    rootKind: candidate.rootKind,
    title: candidate.title,
    ...(candidate.domain ? { domain: candidate.domain } : {}),
    category: candidate.category,
    status: candidate.status,
    ...(candidate.resultCount !== undefined ? { resultCount: candidate.resultCount } : {}),
    isLive: live,
    ...(candidate.actionLabel ? { actionLabel: candidate.actionLabel } : {}),
    ...(candidate.summary ? { summary: candidate.summary } : {}),
    ...(candidate.endReason ? { endReason: candidate.endReason } : {}),
    relativeTimeAt: candidate.relativeTimeAt ?? candidate.finishedAt ?? candidate.updatedAt,
    ...(candidate.finishedAt ? { finishedAt: candidate.finishedAt } : {}),
    updatedAt: candidate.updatedAt,
    ...(live && candidate.tabId !== undefined ? { tabId: candidate.tabId } : {}),
    ...(live && candidate.windowId !== undefined ? { windowId: candidate.windowId } : {}),
    ...(live && candidate.documentId ? { documentId: candidate.documentId } : {}),
    ...(candidate.workflowId ? { workflowId: candidate.workflowId } : {}),
    ...(candidate.actorId ? { actorId: candidate.actorId } : {}),
    ...(candidate.actorLabel ? { actorLabel: candidate.actorLabel } : {}),
    ...(candidate.actorColor ? { actorColor: candidate.actorColor } : {}),
    ...(actorPhase ? { actorPhase } : {}),
    ...(candidate.collaboratorCount !== undefined
      ? { collaboratorCount: candidate.collaboratorCount }
      : {}),
    ...(safeActors && safeActors.length ? { actors: safeActors } : {}),
    ...(candidate.handoffReason ? { handoffReason: candidate.handoffReason } : {}),
  };
}

function rankCandidate(left: CanvasCandidateTask, right: CanvasCandidateTask): number {
  const order = candidatePriority(right) - candidatePriority(left);
  if (order) return order;
  const leftStamp = Date.parse(left.finishedAt ?? left.updatedAt) || 0;
  const rightStamp = Date.parse(right.finishedAt ?? right.updatedAt) || 0;
  return rightStamp - leftStamp || left.taskId.localeCompare(right.taskId);
}

function collectSiteStacks(byId: Map<string, CanvasCandidateTask>, protectedIds: Set<string>) {
  const bySite = new Map<string, CanvasCandidateTask[]>();
  const owners = new Map<string, string>();
  const stacks = new Map<string, CanvasCandidateTask[]>();
  for (const item of byId.values()) {
    if (item.rootKind !== 'task' || !item.domain) continue;
    const key = canvasSiteKey(item.domain);
    const members = bySite.get(key) ?? [];
    members.push(item);
    bySite.set(key, members);
  }
  for (const members of bySite.values()) {
    if (members.length < 2) continue;
    const [head, ...rest] = members.sort(rankCandidate);
    stacks.set(head.taskId, rest);
    for (const item of rest) {
      if (protectedIds.has(item.taskId)) protectedIds.add(head.taskId);
      owners.set(item.taskId, head.taskId);
      byId.delete(item.taskId);
    }
  }
  return { owners, stacks };
}

/**
 * Assigns 3 persistent task-vignette slots following the T1-T4 rules:
 * - Existing visible tasks update strictly in place (never reorder by timestamp).
 * - New tasks fill empty slots first (never duplicating a single task).
 * - When all 3 slots are occupied, replace only the oldest finished, unfocused history slot.
 * - Active or protected slots are never evicted; overflow stays in extraTasks.
 */
export function assignCanvasSlots(
  previousSlots: (
    OverviewCanvasSlotView | Pick<OverviewCanvasSlotView, 'slotIndex' | 'kind' | 'taskId'>
  )[],
  candidateTasks: CanvasCandidateTask[],
  options: {
    connected: boolean;
    protectedTaskIds?: Iterable<string>;
    groupLocalHistory?: boolean;
    groupSiteTasks?: boolean;
  },
): {
  slots: OverviewCanvasSlotView[];
  extraTasks: OverviewCanvasSlotView[];
  extraTaskCount: number;
  extraHandoffCount: number;
} {
  const protectedIds = new Set(options.protectedTaskIds ?? []);
  const candidateById = new Map<string, CanvasCandidateTask>();
  for (const item of candidateTasks) {
    if (!item.taskId) continue;
    const existing = candidateById.get(item.taskId);
    if (!existing || Date.parse(item.updatedAt) >= Date.parse(existing.updatedAt)) {
      candidateById.set(item.taskId, item);
    }
  }

  const sites = options.groupSiteTasks ? collectSiteStacks(candidateById, protectedIds) : undefined;
  function preferredSlot(item: CanvasCandidateTask) {
    if (!options.groupLocalHistory) return;
    if (item.rootKind === 'workflow') return 1;
    if (item.rootKind === 'local') return item.category === 'search' ? 0 : 2;
  }

  // Keep valid previous tasks locked at their original slot index.
  const fixed: Array<OverviewCanvasSlotView | null> = [null, null, null];
  const assignedIds = new Set<string>();
  for (const prev of previousSlots) {
    if (prev.kind !== 'task' || !prev.taskId) continue;
    if (prev.slotIndex < 0 || prev.slotIndex >= SLOT_COUNT) continue;
    const owner = sites?.owners.get(prev.taskId) ?? prev.taskId;
    if (fixed[prev.slotIndex] !== null || assignedIds.has(owner)) continue;
    const fresh = candidateById.get(owner);
    if (!fresh) continue;
    if (
      fresh.rootKind === 'local' &&
      fresh.status === 'completed' &&
      options.groupLocalHistory &&
      prev.slotIndex !== preferredSlot(fresh) &&
      !protectedIds.has(fresh.taskId)
    )
      continue;
    fixed[prev.slotIndex] = toSlotView(prev.slotIndex, fresh, options.connected);
    assignedIds.add(fresh.taskId);
  }

  const incoming = [...candidateById.values()]
    .filter((item) => !assignedIds.has(item.taskId))
    .sort(rankCandidate);
  const overflow: CanvasCandidateTask[] = [];

  for (const candidate of incoming) {
    const preferred = preferredSlot(candidate);
    const emptyIndex =
      preferred !== undefined && fixed[preferred] === null
        ? preferred
        : fixed.findIndex((entry) => entry === null);
    if (emptyIndex >= 0) {
      fixed[emptyIndex] = toSlotView(emptyIndex as 0 | 1 | 2, candidate, options.connected);
      assignedIds.add(candidate.taskId);
      continue;
    }
    // Replace only the oldest finished, unfocused history slot.
    let victimIndex = -1;
    let victim: CanvasCandidateTask | undefined;
    for (let index = 0; index < SLOT_COUNT; index++) {
      const slot = fixed[index];
      if (!slot || slot.kind !== 'task' || !slot.taskId) continue;
      if (!isHistoryStatus(slot.status)) continue;
      if (protectedIds.has(slot.taskId)) continue;
      const existing = candidateById.get(slot.taskId);
      if (!existing || existing.pinned) continue;
      if (!victim || rankCandidate(existing, victim) > 0) {
        victim = existing;
        victimIndex = index;
      }
    }
    if (victim && rankCandidate(candidate, victim) < 0) {
      fixed[victimIndex] = toSlotView(victimIndex as 0 | 1 | 2, candidate, options.connected);
    } else if (isActiveStatus(candidate.status) || candidate.pinned) {
      overflow.push(candidate);
    }
  }

  const allEmpty = fixed.every((entry) => entry === null);
  const slots: OverviewCanvasSlotView[] = [0, 1, 2].map((index) => {
    const slotIndex = index as 0 | 1 | 2;
    return fixed[slotIndex] ?? emptySlot(slotIndex, allEmpty && slotIndex === 0);
  });
  const extraTasks = overflow.map((item) => toSlotView(0, item, options.connected));
  let extraHandoffCount = 0;
  let extraTaskCount = 0;
  for (const item of [...slots, ...extraTasks]) {
    const stack = item.taskId ? sites?.stacks.get(item.taskId) : undefined;
    if (stack)
      item.stackedTasks = stack.map((member) =>
        toSlotView(item.slotIndex, member, options.connected),
      );
  }
  for (const item of extraTasks) {
    for (const entry of [item, ...(item.stackedTasks ?? [])]) {
      extraTaskCount++;
      if (entry.status === 'needs_handoff') extraHandoffCount++;
    }
  }

  return {
    slots,
    extraTasks,
    extraTaskCount,
    extraHandoffCount,
  };
}

interface CanvasOptions {
  connected: boolean;
  profileScope?: string;
  browserInstanceId?: string;
  protectedTaskIds?: string[];
  groupLocalHistory?: boolean;
  groupSiteTasks?: boolean;
  liveDocuments?: unknown;
  sitePolicy?: unknown;
  restrictions?: unknown;
  liveRequests?: CanvasRequest[];
}

interface CanvasDocument {
  documentId: string;
  actors: OverviewCanvasActorView[];
  handoffReason?: string;
}

const HANDOFFS = new Set(['login', 'verify', 'choose', 'confirm']);
const SAFE_ACTIONS = new Set([
  'open',
  'nav',
  'observe',
  'read',
  'text',
  'find',
  'click',
  'fill',
  'type',
  'scroll',
  'screenshot',
  'websearch',
  'webfetch',
  'search',
  'fetch',
  'extract',
  'download',
  'wait',
  'back',
  'forward',
  'select',
  'press',
]);

function verifiedDocuments(input: unknown, now: number) {
  const docs = new Map<number, CanvasDocument>();
  if (!Array.isArray(input)) return docs;
  for (const item of input.slice(0, 32)) {
    if (
      !Number.isSafeInteger(item?.tabId) ||
      !item.documentId ||
      typeof item.documentId !== 'string' ||
      !Array.isArray(item.agents)
    )
      continue;
    const view: CanvasDocument = { documentId: item.documentId, actors: [] };
    const seen = new Set<string>();
    for (const agent of item.agents.slice(0, 4)) {
      if (
        !isAgentPhase(agent?.phase) ||
        typeof agent.agentId !== 'string' ||
        !agent.agentId ||
        seen.has(agent.agentId) ||
        !Number.isSafeInteger(agent.updatedAt) ||
        now - agent.updatedAt > 60000 ||
        agent.updatedAt > now + 1000
      )
        continue;
      seen.add(agent.agentId);
      const primary =
        agent.role === 'primary' && !view.actors.some((actor) => actor.role === 'primary');
      if (
        primary &&
        HANDOFFS.has(agent.handoffReason) &&
        (agent.phase === 'waiting' || agent.phase === 'question')
      )
        view.handoffReason = agent.handoffReason;
      const label =
        typeof agent.label === 'string' &&
        agent.label !== agent.agentId &&
        /^[\p{L}\p{N} ._-]{1,32}$/u.test(agent.label)
          ? agent.label
          : 'Agent';
      view.actors.push({
        agentId: canvasKey(agent.agentId),
        label,
        color: isSwarmCursorColor(agent.color)
          ? agent.color
          : resolveSwarmCursorColor(agent.agentId),
        role: primary ? 'primary' : 'secondary',
        phase: agent.phase,
        tabId: item.tabId,
        updatedAt: new Date(agent.updatedAt).toISOString(),
      });
    }
    docs.set(item.tabId, view);
  }
  return docs;
}

function candidateFromLedgerTask(
  task: BrowserTask,
  options: CanvasOptions,
  documents: Map<number, CanvasDocument>,
  canShow: (url: string, updated: number) => boolean,
  now: number,
  state: ReturnType<typeof openCanvasState>,
  request?: CanvasRequest,
): CanvasCandidateTask | undefined {
  if (task.workflowId || task.workflowRunId) return;
  const page =
    task.pages.find((entry) => entry.tabId === task.currentTabId) ??
    task.pages.find((entry) => entry.state === 'active') ??
    task.pages[task.pages.length - 1];
  const sameInstance = Boolean(
    options.browserInstanceId &&
    (task.browserInstanceId ?? page?.browserInstanceId) === options.browserInstanceId &&
    (!page || page.browserInstanceId === options.browserInstanceId),
  );
  if (task.profileScope ? task.profileScope !== options.profileScope : !sameInstance) return;
  const terminal = task.status !== 'active';
  const updated = task.finishedAt ?? task.cancelledAt ?? task.updatedAt;
  if (!Number.isFinite(updated) || updated < now - CANVAS_HISTORY_MS) return;
  const pageUrl =
    page?.url ?? (terminal ? state.closedSite(`task:${task.id}`, updated) : undefined);
  if (!state.visibleRevision(`task:${task.id}`, updated, !pageUrl || canShow(pageUrl, updated)))
    return;
  if (
    page &&
    (page.incognito || page.navigationPending || page.pendingUrl || page.pendingDocumentId)
  )
    return;
  if (pageUrl && task.policy) {
    try {
      assertTaskDomainUrl(task.policy, pageUrl);
    } catch {
      return;
    }
  }
  const doc =
    page && !terminal && sameInstance && page.state !== 'closed' && options.connected
      ? documents.get(page.tabId)
      : undefined;
  const live = doc && doc.documentId === page?.documentId ? doc : undefined;
  const actors = live?.actors ?? [];
  const primary = actors.find((item) => item.role === 'primary');
  const last = task.timeline?.at(-1);
  const active =
    !terminal && options.connected && request && SAFE_ACTIONS.has(request.command)
      ? request
      : undefined;
  const action =
    active?.command ?? (last && SAFE_ACTIONS.has(last.action) ? last.action : undefined);
  const domain = safeDomainFromUrl(pageUrl);
  const status =
    task.status === 'cancelled'
      ? 'cancelled'
      : terminal
        ? last?.outcome === 'failed' || last?.outcome === 'blocked'
          ? 'failed'
          : last?.outcome === 'cancelled'
            ? 'cancelled'
            : last?.outcome === 'unknown' || !task.finishedAt
              ? 'idle'
              : 'completed'
        : live?.handoffReason
          ? 'needs_handoff'
          : active || (primary && !['done', 'error'].includes(primary.phase))
            ? 'running'
            : 'idle';
  if (terminal && (!domain || status !== 'completed')) return;
  if (!terminal && !domain && !isActiveStatus(status)) return;
  const stamp = new Date(Math.max(updated, active?.startedAt ?? 0)).toISOString();
  const owner = task.ownerSessionId;
  const title = domain || action || task.name.trim() || 'Task';
  return {
    taskId: `task:${task.id}`,
    rootKind: 'task',
    title,
    domain,
    category: inferCanvasCategory(domain, action, 'task'),
    status,
    isLive: isActiveStatus(status),
    actionLabel: action,
    updatedAt: stamp,
    finishedAt: terminal ? stamp : undefined,
    endReason:
      status === 'failed' ? last?.outcome : status === 'cancelled' ? 'cancelled' : undefined,
    ...(live && page
      ? { tabId: page.tabId, windowId: page.windowId, documentId: live.documentId }
      : {}),
    actorId: primary?.agentId ?? (owner ? canvasKey(owner) : undefined),
    actorLabel: primary?.label ?? (owner ? 'Agent' : undefined),
    actorColor: primary?.color ?? (owner ? resolveSwarmCursorColor(owner) : undefined),
    actorPhase: primary?.phase,
    collaboratorCount: actors.length > 1 ? actors.length : undefined,
    actors,
    handoffReason: live?.handoffReason,
  };
}

function candidateFromWorkflow(
  workflow: CrossSiteWorkflowView,
  connected: boolean,
): CanvasCandidateTask {
  const visibleSteps = workflow.steps.filter((step) => !step.siteRestricted);
  const visibleSiteSteps = visibleSteps.filter((step) => Boolean(step.site));
  const statusStep =
    workflow.steps.find((step) => step.status === 'blocked' || step.handoffRequired) ??
    workflow.steps.find((step) => step.status === 'running') ??
    workflow.steps.find((step) => step.status === 'failed') ??
    [...workflow.steps].reverse().find((step) => step.status === 'completed') ??
    workflow.steps[0];
  const coverStep =
    visibleSteps.find((step) => step.status === 'running') ??
    visibleSteps.find((step) => step.status === 'blocked' || step.handoffRequired) ??
    [...visibleSteps].reverse().find((step) => step.status === 'completed') ??
    visibleSteps[0];
  const domainStep =
    (coverStep?.site ? coverStep : undefined) ??
    visibleSiteSteps.find((step) => step.status === 'running') ??
    visibleSiteSteps.find((step) => step.status === 'blocked' || step.handoffRequired) ??
    [...visibleSiteSteps].reverse().find((step) => step.status === 'completed') ??
    visibleSiteSteps[0];
  const domain = domainStep?.site;
  const status: Exclude<CanvasSlotStatus, 'empty'> =
    workflow.status === 'needs_handoff'
      ? 'needs_handoff'
      : workflow.status === 'blocked'
        ? 'blocked'
        : workflow.status === 'running'
          ? 'running'
          : workflow.status === 'completed'
            ? 'completed'
            : 'idle';
  const actorId = workflow.actorIds[0];
  const actorColor = actorId ? resolveSwarmCursorColor(actorId) : undefined;
  const isLive =
    connected && (status === 'running' || status === 'needs_handoff' || status === 'blocked');
  const safeActionLabel =
    statusStep && !statusStep.siteRestricted ? statusStep.label : coverStep?.label;
  return {
    taskId: `workflow:${workflow.id}`,
    rootKind: 'workflow',
    title: workflow.name,
    ...(domain ? { domain } : {}),
    category: inferCanvasCategory(domain, workflow.name, 'workflow'),
    status,
    isLive,
    ...(safeActionLabel ? { actionLabel: safeActionLabel } : {}),
    ...(workflow.lastSummary || workflow.description
      ? { summary: (workflow.lastSummary || workflow.description)!.slice(0, 140) }
      : {}),
    relativeTimeAt: workflow.updatedAt,
    ...(status === 'completed' ? { finishedAt: workflow.updatedAt } : {}),
    updatedAt: workflow.updatedAt,
    workflowId: workflow.id,
    pinned: workflow.pinned,
    ...(actorId ? { actorId: canvasKey(actorId), actorLabel: 'Agent' } : {}),
    ...(actorColor ? { actorColor } : {}),
    ...(status === 'needs_handoff' && statusStep?.blockedReason
      ? { handoffReason: statusStep.blockedReason }
      : {}),
  };
}

function groupLocalResults(candidates: CanvasCandidateTask[], protectedIds: readonly string[]) {
  const representatives: CanvasCandidateTask[] = [];
  const stacks = new Map<string, NonNullable<OverviewCanvasSlotView['stackedResults']>>();
  const byCategory = new Map<CanvasTaskCategory, CanvasCandidateTask[]>();
  for (const candidate of candidates) {
    if (
      candidate.rootKind !== 'local' ||
      candidate.status !== 'completed' ||
      !candidate.finishedAt
    ) {
      representatives.push(candidate);
      continue;
    }
    const members = byCategory.get(candidate.category) ?? [];
    members.push(candidate);
    byCategory.set(candidate.category, members);
  }
  for (const members of byCategory.values()) {
    members.sort(rankCandidate);
    const held = protectedIds.map((id) => members.find((item) => item.taskId === id)).find(Boolean);
    const head = held ?? members[0];
    representatives.push(head);
    if (members.length > 1)
      stacks.set(
        head.taskId,
        members
          .filter((member) => member !== head)
          .map((member) => ({
            taskId: member.taskId,
            finishedAt: member.finishedAt!,
            ...(member.resultCount !== undefined ? { resultCount: member.resultCount } : {}),
          })),
      );
  }
  return { representatives, stacks };
}

export async function buildOverviewCanvasSnapshot(
  homeDir: string,
  options: CanvasOptions,
): Promise<OverviewCanvasSnapshot> {
  const { connected, profileScope, protectedTaskIds } = options;
  if (!profileScope || !options.browserInstanceId) {
    return {
      connected,
      updatedAt: new Date().toISOString(),
      tabs: [],
      actors: [],
      workflows: [],
      historyUnavailable: true,
      ...assignCanvasSlots([], [], { connected }),
    };
  }
  const dir = profileHome(homeDir, profileScope);
  const canShow = canvasSiteCheck(options.sitePolicy);
  const canShowRevision = (url: string) => canShow(url);
  let tasks: BrowserTask[] = [];
  let historyUnavailable = false;
  try {
    const { ledger } = await readTaskLedger(taskLedgerFile(homeDir), { quarantineCorrupt: false });
    tasks = Object.values(ledger.tasks);
  } catch {
    historyUnavailable = true;
  }
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const docs = verifiedDocuments(options.liveDocuments, now);
  const liveLedgerRevisionKeys = historyUnavailable
    ? undefined
    : new Set(
        tasks.flatMap((task) => {
          const updated = task.finishedAt ?? task.cancelledAt ?? task.updatedAt;
          return Number.isFinite(updated) ? [canvasKey(`task:${task.id}:${updated}`)] : [];
        }),
      );
  const state = openCanvasState(dir, now, protectedTaskIds, liveLedgerRevisionKeys);
  const currentRequests = new Map<string, CanvasRequest>();
  for (const request of options.liveRequests ?? []) {
    if (
      request.taskId &&
      request.profileScope === profileScope &&
      SAFE_ACTIONS.has(request.command) &&
      request.startedAt > (currentRequests.get(request.taskId)?.startedAt ?? 0)
    )
      currentRequests.set(request.taskId, request);
  }
  const workflowState = visibleWorkflowState(dir, canShow);
  const candidates: CanvasCandidateTask[] = [];
  for (const task of tasks) {
    const entry = candidateFromLedgerTask(
      task,
      options,
      docs,
      canShowRevision,
      now,
      state,
      currentRequests.get(task.id),
    );
    if (entry) candidates.push(entry);
  }
  for (const workflow of workflowState.workflows) {
    if (
      workflow.pinned ||
      (workflow.status !== 'idle' &&
        (workflow.status !== 'completed' ||
          Date.parse(workflow.updatedAt) >= now - CANVAS_HISTORY_MS))
    ) {
      candidates.push(candidateFromWorkflow(workflow, connected));
    }
  }
  for (const result of state.results) {
    const stamp = new Date(result.finishedAt).toISOString();
    const fetch = result.command === 'webfetch';
    candidates.push({
      taskId: `local:${result.requestId}`,
      rootKind: 'local',
      title: fetch ? 'WebFetch' : 'WebSearch',
      category: fetch ? 'extract' : 'search',
      status: result.status,
      resultCount: result.resultCount,
      isLive: false,
      updatedAt: stamp,
      finishedAt: stamp,
    });
  }
  for (const request of options.liveRequests ?? []) {
    const command = localCommand(request);
    if (request.profileScope !== profileScope || !command) continue;
    const requestId = canvasKey(request.requestId);
    if (
      state.results.some((entry) => entry.requestId === requestId) ||
      isSettledLocalRequest(dir, requestId, now)
    )
      continue;
    const fetch = command === 'webfetch';
    candidates.push({
      taskId: `local:${requestId}`,
      rootKind: 'local',
      title: fetch ? 'WebFetch' : 'WebSearch',
      category: fetch ? 'extract' : 'search',
      status: 'running',
      isLive: connected,
      updatedAt: new Date(request.startedAt).toISOString(),
    });
  }
  const grouped = options.groupLocalHistory
    ? groupLocalResults(candidates, protectedTaskIds ?? [])
    : null;
  const visible = grouped?.representatives ?? candidates;
  const assigned = assignCanvasSlots(state.positions(visible.map((item) => item.taskId)), visible, {
    connected,
    protectedTaskIds,
    groupLocalHistory: options.groupLocalHistory,
    groupSiteTasks: options.groupSiteTasks,
  });
  if (grouped)
    for (const slot of assigned.slots) {
      const entries = slot.taskId && grouped.stacks.get(slot.taskId);
      if (entries) slot.stackedResults = entries;
    }
  if (connected && !historyUnavailable) {
    try {
      state.save(assigned.slots);
    } catch {
      historyUnavailable = true;
    }
  }
  return {
    updatedAt: nowIso,
    connected,
    tabs: [],
    actors: candidates.flatMap((item) => (item.isLive ? (item.actors ?? []) : [])),
    workflows: workflowState.workflows,
    pinnedWorkflowId: workflowState.pinnedWorkflowId,
    ...assigned,
    lastSyncedAt: connected ? nowIso : state.lastSyncedAt,
    profileScope: canvasKey(profileScope),
    ...(historyUnavailable ? { historyUnavailable: true } : {}),
    ...(Array.isArray(options.restrictions) &&
    options.restrictions.length > 0 &&
    connected &&
    !historyUnavailable
      ? { restrictionsApplied: true }
      : {}),
  };
}
