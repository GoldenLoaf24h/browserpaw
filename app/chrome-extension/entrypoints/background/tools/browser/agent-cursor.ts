/**
 * BrowserPaw Agent Cursor Controller (Background)
 *
 * Coordinates cursor movement animation in the target tab before physical
 * CDP input dispatch. Supports synchronization (waiting for arrival signal
 * within a safe timeout) and graceful fallback when tab is background/throttled.
 */

import {
  isAgentPhase,
  isSwarmCursorColor,
  resolveSwarmCursorColor,
  SWARM_CURSOR_COLORS,
  type AgentCursorRole,
  type AgentHandoffReason,
  type AgentIdentity,
  type AgentPhase,
  type SwarmCursorColor,
} from 'chrome-mcp-shared';

let globalMoveSequence = 0;
interface PendingArrival {
  tabId: number;
  resolver: (value?: any) => void;
  timer: any;
}
const pendingArrivals = new Map<number, PendingArrival>();

// Listen for arrival notifications from content scripts
if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, _sender) => {
    if (message?.type === 'AGENT_CURSOR_ARRIVED' && typeof message.moveSequence === 'number') {
      const item = pendingArrivals.get(message.moveSequence);
      if (item && _sender?.id === chrome.runtime.id && _sender?.tab?.id === item.tabId) {
        clearTimeout(item.timer);
        pendingArrivals.delete(message.moveSequence);
        item.resolver();
      }
    }
  });
}

// Global physical cursor position across all tabs/windows
let lastGlobalCursorPosition: { x: number; y: number; timestamp: number } | null = null;
const lastTabCursorPositions = new Map<number, { x: number; y: number; timestamp: number }>();
const lastTabMoveTimes = new Map<string, number>();
const activeTabOperationCounts = new Map<number, number>();
const recentControl = new Map<
  number,
  { until: number; lastEvent?: string; sentAt: number; sequence: number }
>();

export interface TabSwarmAgent {
  agentId: string;
  label: string;
  color: SwarmCursorColor;
  role: AgentCursorRole;
  phase: AgentPhase | 'idle';
  x?: number;
  y?: number;
  updatedAt: number;
  handoffReason?: AgentHandoffReason;
  retryKey?: string;
}

export interface LiveSwarmTabSnapshot {
  tabId: number;
  primaryAgentId: string;
  updatedAt: number;
  agents: TabSwarmAgent[];
}

const SWARM_PEER_TTL_MS = 60_000;
const RAPID_BURST_MS = 185;
const agentRegistry = new Map<string, AgentIdentity>();
const tabSwarmAgents = new Map<number, Map<string, TabSwarmAgent>>();
const tabPrimaryAgents = new Map<number, string>();

const VALID_HANDOFF_REASONS = new Set<AgentHandoffReason>(['login', 'verify', 'choose', 'confirm']);

function sanitizeAgentId(value: unknown): string {
  if (typeof value !== 'string') return 'primary';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return 'primary';
  return /^[a-zA-Z0-9._:@-]+$/.test(trimmed) ? trimmed : 'primary';
}

function deriveAgentLabel(agentId: string, explicitLabel?: unknown): string {
  if (typeof explicitLabel === 'string') {
    const clean = explicitLabel
      .replace(/[\p{Cc}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (clean) return clean.slice(0, 24);
  }
  const lower = agentId.toLowerCase();
  if (lower === 'primary' || lower === 'default') return 'BrowserPaw';
  if (lower.startsWith('codex')) return 'Codex';
  if (lower.startsWith('claude')) return 'Claude';
  if (lower.startsWith('hermes')) return 'Hermes';
  if (lower.startsWith('deepseek') || lower.startsWith('dsh')) return 'DeepSeek';
  if (lower.startsWith('task-') || lower.startsWith('task:')) {
    return `Task ${agentId.slice(5, 11)}`;
  }
  const head = agentId.split(/[:/@]/)[0] || agentId;
  return head.length > 18 ? head.slice(0, 18) : head;
}

export function resolveAgentIdentity(input?: {
  agentId?: unknown;
  agentLabel?: unknown;
  agentColor?: unknown;
  tabId?: number;
}): AgentIdentity {
  const agentId = sanitizeAgentId(input?.agentId);
  const active = new Map<string, TabSwarmAgent>();
  const now = Date.now();
  for (const agents of tabSwarmAgents.values()) {
    for (const agent of agents.values()) {
      if (now - agent.updatedAt <= SWARM_PEER_TTL_MS) active.set(agent.agentId, agent);
    }
  }
  const existing = agentRegistry.get(agentId) ?? active.get(agentId);
  if (existing && active.has(agentId)) return existing;
  const occupied = new Set(Array.from(active.values(), (item) => item.color));
  const preferred =
    existing?.color ??
    (isSwarmCursorColor(input?.agentColor)
      ? (input.agentColor.toUpperCase() as SwarmCursorColor)
      : undefined);
  const localColors = new Set(
    input?.tabId
      ? Array.from(tabSwarmAgents.get(input.tabId)?.values() ?? [], (item) => item.color)
      : [],
  );
  const color =
    preferred && !occupied.has(preferred)
      ? preferred
      : (SWARM_CURSOR_COLORS.find((candidate) => !occupied.has(candidate)) ??
        SWARM_CURSOR_COLORS.find((candidate) => !localColors.has(candidate)) ??
        resolveSwarmCursorColor(agentId));
  const base = deriveAgentLabel(agentId, input?.agentLabel);
  const labels = new Set(Array.from(active.values(), (item) => item.label));
  let label = existing?.label ?? base;
  for (let number = 2; labels.has(label); number++) {
    const suffix = ' ' + number;
    label = base.slice(0, 24 - suffix.length) + suffix;
  }
  const identity = { agentId, color, label };
  agentRegistry.delete(agentId);
  agentRegistry.set(agentId, identity);
  if (agentRegistry.size > 128) {
    const unused = Array.from(agentRegistry.keys()).find(
      (key) => !active.has(key) && key !== agentId,
    );
    if (unused) agentRegistry.delete(unused);
  }
  return identity;
}

function pruneStaleTabAgents(tabId: number, now = Date.now()): Map<string, TabSwarmAgent> {
  let map = tabSwarmAgents.get(tabId);
  if (!map) {
    map = new Map();
    tabSwarmAgents.set(tabId, map);
  }
  for (const [id, entry] of map) {
    if (now - entry.updatedAt > SWARM_PEER_TTL_MS) {
      map.delete(id);
    }
  }
  if (map.size && !map.has(tabPrimaryAgents.get(tabId) ?? '')) {
    const newest = [...map.values()].sort((left, right) => right.updatedAt - left.updatedAt)[0];
    newest.role = 'primary';
    tabPrimaryAgents.set(tabId, newest.agentId);
  }
  return map;
}

function recordTabSwarmAgent(
  tabId: number,
  identity: AgentIdentity,
  requestedRole?: AgentCursorRole,
  updates: Partial<Pick<TabSwarmAgent, 'phase' | 'x' | 'y' | 'handoffReason' | 'retryKey'>> = {},
  commit = true,
): { entry: TabSwarmAgent; peers: TabSwarmAgent[] } {
  const now = Date.now();
  const map = pruneStaleTabAgents(tabId, now);
  const currentPrimaryId = tabPrimaryAgents.get(tabId);
  const hasLivePrimary = Boolean(currentPrimaryId && map.has(currentPrimaryId));
  const role: AgentCursorRole =
    (requestedRole === 'secondary' ||
      (!requestedRole && map.get(identity.agentId)?.role === 'secondary')) &&
    hasLivePrimary &&
    currentPrimaryId !== identity.agentId
      ? 'secondary'
      : 'primary';

  if (commit && role === 'primary') {
    for (const [otherId, other] of map) {
      if (otherId !== identity.agentId && other.role === 'primary') {
        other.role = 'secondary';
      }
    }
    tabPrimaryAgents.set(tabId, identity.agentId);
  }

  const existing = map.get(identity.agentId);
  const entry: TabSwarmAgent = {
    agentId: identity.agentId,
    label: identity.label || deriveAgentLabel(identity.agentId),
    color: identity.color,
    role,
    phase: updates.phase ?? existing?.phase ?? 'acting',
    x: updates.x ?? existing?.x,
    y: updates.y ?? existing?.y,
    updatedAt: now,
    handoffReason: updates.phase ? updates.handoffReason : existing?.handoffReason,
    retryKey: updates.phase ? updates.retryKey : existing?.retryKey,
  };
  if (commit) map.set(identity.agentId, entry);
  const peers = Array.from(map.values())
    .filter((item) => item.agentId !== identity.agentId)
    .map((item) =>
      role === 'primary' && item.role === 'primary'
        ? { ...item, role: 'secondary' as const }
        : item,
    );
  return { entry, peers };
}

export function getLiveSwarmSnapshot(): LiveSwarmTabSnapshot[] {
  const now = Date.now();
  const result: LiveSwarmTabSnapshot[] = [];
  for (const [tabId] of tabSwarmAgents) {
    const map = pruneStaleTabAgents(tabId, now);
    if (map.size === 0) {
      tabSwarmAgents.delete(tabId);
      tabPrimaryAgents.delete(tabId);
      continue;
    }
    const agents = Array.from(map.values()).sort((left, right) => {
      if (left.role !== right.role) return left.role === 'primary' ? -1 : 1;
      return right.updatedAt - left.updatedAt;
    });
    const primaryAgentId =
      tabPrimaryAgents.get(tabId) && map.has(tabPrimaryAgents.get(tabId)!)
        ? tabPrimaryAgents.get(tabId)!
        : agents[0].agentId;
    result.push({
      tabId,
      primaryAgentId,
      updatedAt: Math.max(...agents.map((item) => item.updatedAt)),
      agents,
    });
  }
  return result.sort((left, right) => right.updatedAt - left.updatedAt);
}

type SavedSwarm = { tabId: number; documentId: string; until: number; agents: TabSwarmAgent[] };
const swarmKey = 'liveCursorSessions';
const savedSwarm = new Map<number, SavedSwarm>();
let swarmRestore: Promise<void> | undefined;

async function currentSwarmTab(tabId: number) {
  const [tab, frame] = await Promise.all([
    chrome.tabs.get(tabId),
    chrome.webNavigation.getFrame({ tabId, frameId: 0 }),
  ]);
  if (
    tab.incognito ||
    tab.pendingUrl ||
    !frame?.documentId ||
    tab.url !== frame.url ||
    !/^https?:\/\//i.test(frame.url) ||
    (frame.documentLifecycle && frame.documentLifecycle !== 'active')
  )
    return;
  tabWindowIds.set(tabId, tab.windowId);
  if (tab.active) activeTabByWindow.set(tab.windowId, tabId);
  return { tab, frame };
}

async function currentSwarmFrame(tabId: number) {
  const current = await currentSwarmTab(tabId);
  if (!current) return;
  if (tabSwarmAgents.has(tabId) || recentControl.has(tabId)) {
    setTabCursorFocus(tabId, Boolean(current.tab.active));
  }
  return current.frame;
}

function writeSavedSwarm() {
  const now = Date.now();
  for (const [tabId, snapshot] of savedSwarm) if (snapshot.until <= now) savedSwarm.delete(tabId);
  while (savedSwarm.size > 32) savedSwarm.delete(savedSwarm.keys().next().value!);
  void chrome.storage.session.set({ [swarmKey]: Array.from(savedSwarm.values()) }).catch(() => {});
}

function clearSavedSwarm(tabId: number) {
  if (savedSwarm.delete(tabId)) writeSavedSwarm();
}

function saveSwarmSession(tabId: number) {
  const lease = recentControl.get(tabId);
  if (!lease || !chrome.storage?.session?.set || !chrome.webNavigation?.getFrame) return;
  void currentSwarmFrame(tabId)
    .then((frame) => {
      if (recentControl.get(tabId) !== lease) return;
      const agents = Array.from(tabSwarmAgents.get(tabId)?.values() ?? []).slice(-32);
      if (!frame || agents.length === 0) return clearSavedSwarm(tabId);
      savedSwarm.delete(tabId);
      savedSwarm.set(tabId, { tabId, documentId: frame.documentId, until: lease.until, agents });
      writeSavedSwarm();
    })
    .catch(() => {});
}

export function restoreSwarmSession(allowUrl: (url: string) => Promise<boolean>): Promise<void> {
  return (swarmRestore ??= (async () => {
    if (!chrome.storage?.session?.get || !chrome.webNavigation?.getFrame) return;
    const sessions = (await chrome.storage.session.get(swarmKey))?.[swarmKey];
    if (!Array.isArray(sessions)) return;
    await Promise.allSettled(
      sessions.slice(-32).map(async (item: SavedSwarm) => {
        const { tabId, documentId, until, agents } = item;
        if (
          !Number.isSafeInteger(tabId) ||
          tabId <= 0 ||
          !Number.isFinite(until) ||
          until <= Date.now() ||
          until > Date.now() + 30_000 ||
          !Array.isArray(agents)
        )
          return;
        const current = await currentSwarmTab(tabId);
        const frame = current?.frame;
        if (
          !frame ||
          frame.documentId !== documentId ||
          !(await allowUrl(frame.url)) ||
          recentControl.has(tabId)
        )
          return;
        const fresh = agents.filter(
          (agent) =>
            agent &&
            sanitizeAgentId(agent.agentId) === agent.agentId &&
            isSwarmCursorColor(agent.color) &&
            isAgentPhase(agent.phase) &&
            agent.updatedAt > Date.now() - SWARM_PEER_TTL_MS,
        );
        const lead = fresh.find((agent) => agent.role === 'primary');
        if (!lead) return;
        tabSwarmAgents.set(tabId, new Map(fresh.map((agent) => [agent.agentId, agent])));
        tabPrimaryAgents.set(tabId, lead.agentId);
        recentControl.set(tabId, { until, sequence: 0, sentAt: 0 });
        savedSwarm.set(tabId, { tabId, documentId, until, agents: fresh });
        setTabCursorFocus(tabId, Boolean(current.tab.active), true);
      }),
    );
    writeSavedSwarm();
  })().catch(() => {}));
}

export function restrictSwarmSessions(allowUrl: (url: string) => boolean) {
  for (const [tabId, lease] of recentControl) {
    void currentSwarmFrame(tabId)
      .then((frame) => Boolean(frame && allowUrl(frame.url)))
      .catch(() => false)
      .then((allowed) => {
        if (allowed || lease !== recentControl.get(tabId)) return;
        cleanupTabCursorState(tabId);
        void hideAgentCursor(tabId, true);
      });
  }
}

function touchControl(tabId: number) {
  recentControl.delete(tabId);
  recentControl.set(tabId, { until: Date.now() + 30_000, sentAt: 0, sequence: 0 });
  if (recentControl.size > 128) recentControl.delete(recentControl.keys().next().value!);
}

export async function relayAgentPhase(
  payload: unknown,
  canShow: () => Promise<boolean>,
): Promise<boolean> {
  if (!payload || typeof payload !== 'object') return false;
  const {
    tabId,
    phase,
    documentId,
    agentId,
    agentLabel,
    agentColor,
    role,
    retryKey,
    handoffReason,
  } = payload as Record<string, unknown>;
  if (
    typeof tabId !== 'number' ||
    !Number.isSafeInteger(tabId) ||
    tabId <= 0 ||
    !isAgentPhase(phase) ||
    (documentId !== undefined &&
      (typeof documentId !== 'string' || !documentId || documentId.length > 128)) ||
    (role !== undefined && role !== 'primary' && role !== 'secondary') ||
    (handoffReason !== undefined &&
      (typeof handoffReason !== 'string' ||
        !VALID_HANDOFF_REASONS.has(handoffReason as AgentHandoffReason))) ||
    (retryKey !== undefined &&
      (typeof retryKey !== 'string' || !/^[a-zA-Z0-9._:-]{1,64}$/.test(retryKey)))
  )
    return false;
  const lease = recentControl.get(tabId);
  if (!lease || lease.until < Date.now() || activeTabOperationCounts.has(tabId)) return false;
  const eventKey = JSON.stringify([phase, agentId, role, documentId, retryKey, handoffReason]);
  if (eventKey === lease.lastEvent && Date.now() - lease.sentAt < 350) return false;
  const sequence = ++lease.sequence;
  try {
    if (
      !(await canShow()) ||
      sequence !== lease.sequence ||
      lease !== recentControl.get(tabId) ||
      lease.until < Date.now() ||
      activeTabOperationCounts.has(tabId)
    )
      return false;
    const identity = resolveAgentIdentity({ tabId, agentId, agentLabel, agentColor });
    const previous = pruneStaleTabAgents(tabId, Date.now());
    const leaving = phase === 'done';
    if (leaving && !previous.has(identity.agentId)) return false;
    const requestedRole =
      role === 'primary' || role === 'secondary'
        ? role
        : (previous.get(identity.agentId)?.role ??
          (previous.has('primary') ? 'primary' : 'secondary'));
    const validHandoff =
      typeof handoffReason === 'string' &&
      VALID_HANDOFF_REASONS.has(handoffReason as AgentHandoffReason)
        ? (handoffReason as AgentHandoffReason)
        : undefined;
    const updates = {
      phase,
      handoffReason: validHandoff,
      retryKey: typeof retryKey === 'string' ? retryKey : undefined,
    };
    const { entry, peers } = recordTabSwarmAgent(tabId, identity, requestedRole, updates, false);
    const remaining = leaving
      ? peers.filter((peer) => peer.phase !== 'done' && peer.phase !== 'error')
      : peers;
    const replacement = leaving && entry.role === 'primary' ? remaining[0] : undefined;
    await chrome.tabs.sendMessage(
      tabId,
      {
        type: 'AGENT_PHASE',
        phase,
        agentId: entry.agentId,
        agentLabel: entry.label,
        agentColor: entry.color,
        role: entry.role,
        ...(validHandoff ? { handoffReason: validHandoff } : {}),
        ...(typeof retryKey === 'string' ? { retryKey } : {}),
        ...(remaining.length || leaving ? { peers: remaining } : {}),
        ...(replacement ? { replacement } : {}),
      },
      documentId ? { documentId } : { frameId: 0 },
    );
    if (
      sequence !== lease.sequence ||
      lease !== recentControl.get(tabId) ||
      lease.until < Date.now() ||
      activeTabOperationCounts.has(tabId)
    )
      return false;
    lease.lastEvent = eventKey;
    lease.sentAt = Date.now();
    if (leaving) {
      previous.delete(identity.agentId);
      if (replacement) {
        const restored = previous.get(replacement.agentId);
        if (restored) {
          restored.role = 'primary';
          tabPrimaryAgents.set(tabId, restored.agentId);
        }
      }
      pruneStaleTabAgents(tabId);
    } else recordTabSwarmAgent(tabId, identity, requestedRole, updates);
    saveSwarmSession(tabId);
    return true;
  } catch {
    return false;
  }
}

type AgentCursorMode = 'off' | 'auto' | 'always';
let cachedCursorMode: AgentCursorMode | null = null;
let cursorModeLoadPromise: Promise<void> | null = null;
const tabActiveState = new Map<number, boolean>();
const activeTabByWindow = new Map<number, number>();
const tabWindowIds = new Map<number, number>();
let tabStateListenersFor: typeof chrome.tabs | null = null;

function normalizeCursorMode(value: unknown): AgentCursorMode {
  return value === 'off' || value === 'auto' || value === 'always' ? value : 'always';
}

async function loadCursorMode(): Promise<void> {
  if (cachedCursorMode !== null || cursorModeLoadPromise) {
    await cursorModeLoadPromise;
    return;
  }
  const storage = typeof chrome !== 'undefined' ? chrome.storage?.local : undefined;
  if (!storage?.get) return;
  cursorModeLoadPromise = (async () => {
    try {
      const data = await storage.get('agentCursorMode');
      cachedCursorMode = normalizeCursorMode(data?.agentCursorMode);
    } catch {
      cachedCursorMode = 'always';
    }
  })();
  await cursorModeLoadPromise;
}

function setTabCursorFocus(tabId: number, active: boolean, force = false) {
  if (!force && tabActiveState.get(tabId) === active) return;
  tabActiveState.set(tabId, active);
  if (tabSwarmAgents.has(tabId) || recentControl.has(tabId)) {
    void chrome.tabs
      .sendMessage(tabId, { type: 'AGENT_CURSOR_FOCUS', active }, { frameId: 0 })
      .catch(() => {});
  }
}

function ensureTabStateListeners(): void {
  if (typeof chrome === 'undefined' || !chrome.tabs || tabStateListenersFor === chrome.tabs) {
    return;
  }
  tabStateListenersFor = chrome.tabs;
  chrome.tabs.onActivated?.addListener?.((activeInfo: { tabId: number; windowId: number }) => {
    const previousActive = activeTabByWindow.get(activeInfo.windowId);
    if (previousActive !== undefined && previousActive !== activeInfo.tabId) {
      setTabCursorFocus(previousActive, false);
    }
    for (const [knownTabId, windowId] of tabWindowIds) {
      if (windowId === activeInfo.windowId && knownTabId !== activeInfo.tabId) {
        setTabCursorFocus(knownTabId, false);
      }
    }
    tabWindowIds.set(activeInfo.tabId, activeInfo.windowId);
    activeTabByWindow.set(activeInfo.windowId, activeInfo.tabId);
    setTabCursorFocus(activeInfo.tabId, true);
  });
  chrome.tabs.onRemoved?.addListener?.((tabId: number) => {
    tabActiveState.delete(tabId);
    tabWindowIds.delete(tabId);
    for (const [windowId, activeTab] of activeTabByWindow) {
      if (activeTab === tabId) activeTabByWindow.delete(windowId);
    }
  });
}

ensureTabStateListeners();

if (typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.agentCursorMode) {
      cachedCursorMode = normalizeCursorMode(changes.agentCursorMode.newValue);
    }
  });
}

export function cleanupPendingArrivals(tabId: number): void {
  for (const [seq, item] of pendingArrivals.entries()) {
    if (item.tabId === tabId) {
      clearTimeout(item.timer);
      pendingArrivals.delete(seq);
      item.resolver();
    }
  }
}

export function cleanupTabCursorState(tabId: number, preservePosition = false): void {
  recentControl.delete(tabId);
  clearSavedSwarm(tabId);
  for (const key of lastTabMoveTimes.keys())
    if (key.startsWith(tabId + ':')) lastTabMoveTimes.delete(key);
  tabSwarmAgents.delete(tabId);
  tabPrimaryAgents.delete(tabId);
  if (!preservePosition) {
    lastTabCursorPositions.delete(tabId);
    activeTabOperationCounts.delete(tabId);
  }
  cleanupPendingArrivals(tabId);
}

// Clean up pending arrival timers and cached positions if target tab closes or navigates
if (typeof chrome !== 'undefined' && chrome.tabs) {
  chrome.tabs.onRemoved?.addListener?.((closedTabId: number) => {
    cleanupTabCursorState(closedTabId);
  });
  chrome.tabs.onUpdated?.addListener?.((updatedTabId: number, changeInfo) => {
    if (changeInfo.status === 'loading') {
      // Strictly forbid deleting physical cursor positions on reload/navigation!
      // In real human browsing, navigating/refreshing preserves physical cursor position.
      cleanupTabCursorState(updatedTabId, true);
    } else if (
      changeInfo.status === 'complete' &&
      (activeTabOperationCounts.get(updatedTabId) ?? 0) > 0
    ) {
      try {
        void chrome.tabs
          .sendMessage(updatedTabId, { type: 'AGENT_ACTIVITY_START' })
          .catch(() => {});
      } catch {}
    }
  });
}

export function beginTabAgentActivity(
  tabId: number,
  phase: AgentPhase = 'acting',
  agent?: Partial<AgentIdentity>,
): void {
  if (typeof tabId !== 'number' || tabId <= 0) return;
  touchControl(tabId);
  const prev = activeTabOperationCounts.get(tabId) ?? 0;
  activeTabOperationCounts.set(tabId, prev + 1);
  const identity = resolveAgentIdentity({
    tabId,
    agentId: agent?.agentId,
    agentLabel: agent?.label,
    agentColor: agent?.color,
  });
  const { entry, peers } = recordTabSwarmAgent(tabId, identity, 'primary', { phase });
  try {
    void chrome.tabs
      ?.sendMessage?.(tabId, {
        type: 'AGENT_ACTIVITY_START',
        phase,
        agentId: entry.agentId,
        agentLabel: entry.label,
        agentColor: entry.color,
        role: entry.role,
        ...(peers.length > 0 ? { peers } : {}),
      })
      ?.catch?.(() => {});
  } catch {}
}

export function endTabAgentActivity(
  tabId: number,
  tailMs = 650,
  failed = false,
  agent?: Partial<AgentIdentity>,
  persistSession = true,
): void {
  if (typeof tabId !== 'number' || tabId <= 0) return;
  const prev = activeTabOperationCounts.get(tabId) ?? 0;
  if (prev <= 1) {
    activeTabOperationCounts.delete(tabId);
    if (recentControl.has(tabId)) touchControl(tabId);
  } else {
    activeTabOperationCounts.set(tabId, prev - 1);
  }
  const identity = resolveAgentIdentity({
    tabId,
    agentId: agent?.agentId ?? tabPrimaryAgents.get(tabId),
    agentLabel: agent?.label,
    agentColor: agent?.color,
  });
  const { entry, peers } = recordTabSwarmAgent(tabId, identity, undefined, {
    phase: failed ? 'error' : 'done',
  });
  if (persistSession && prev <= 1 && recentControl.has(tabId)) saveSwarmSession(tabId);
  try {
    void chrome.tabs
      ?.sendMessage?.(tabId, {
        type: 'AGENT_ACTIVITY_END',
        tailMs,
        failed,
        agentId: entry.agentId,
        agentLabel: entry.label,
        agentColor: entry.color,
        role: entry.role,
        ...(peers.length > 0 ? { peers } : {}),
      })
      ?.catch?.(() => {});
  } catch {}
}

export function pulseTabAgentActivity(
  tabId: number,
  durationMs = 2000,
  phase?: AgentPhase,
  agent?: Partial<AgentIdentity>,
): void {
  if (typeof tabId !== 'number' || tabId <= 0) return;
  touchControl(tabId);
  const identity = resolveAgentIdentity({
    tabId,
    agentId: agent?.agentId ?? tabPrimaryAgents.get(tabId),
    agentLabel: agent?.label,
    agentColor: agent?.color,
  });
  const { entry, peers } = recordTabSwarmAgent(tabId, identity, 'primary', {
    phase: phase ?? 'acting',
  });
  saveSwarmSession(tabId);
  try {
    void chrome.tabs
      ?.sendMessage?.(tabId, {
        type: 'AGENT_ACTIVITY_PULSE',
        durationMs,
        phase,
        agentId: entry.agentId,
        agentLabel: entry.label,
        agentColor: entry.color,
        role: entry.role,
        ...(peers.length > 0 ? { peers } : {}),
      })
      ?.catch?.(() => {});
  } catch {}
}

export interface AnimateCursorOptions {
  wheel?: boolean;
  waitForArrival?: boolean;
  timeoutMs?: number;
  immediate?: boolean;
  actionNote?: string;
  agentId?: string;
  agentLabel?: string;
  agentColor?: SwarmCursorColor;
}

export interface CursorActionTarget {
  text?: string;
  tagName?: string;
  role?: string;
  inputType?: string;
  attributes?: Record<string, string>;
}

const CURSOR_ACTION_LABELS: Record<string, string> = {
  click: 'Clicking',
  double_click: 'Double-clicking',
  right_click: 'Right-clicking',
  hover: 'Hovering over',
  focus: 'Focusing',
  drag: 'Dragging',
  fill: 'Filling',
};

const CURSOR_GENERIC_KINDS = new Set(['generic', 'none', 'presentation', 'div', 'span']);
const CURSOR_KIND_LABELS: Record<string, string> = {
  a: 'link',
  img: 'image',
  textarea: 'text box',
  select: 'dropdown',
  combobox: 'dropdown',
  textbox: 'text box',
  searchbox: 'search box',
  button: 'button',
  submit: 'button',
  reset: 'button',
  search: 'search box',
  email: 'email field',
  password: 'password field',
  checkbox: 'checkbox',
  radio: 'radio button',
  input: 'input',
};
const CURSOR_TECHNICAL_LABEL = /^(?:\[\d+\]|ref_\d+|e\d+)$/i;

function normalizeCursorLabel(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const normalized = Array.from(value)
    .map((char) => (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? ' ' : char))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(normalized);
  return chars.length > maxLength ? `${chars.slice(0, maxLength - 3).join('')}...` : normalized;
}

function resolveCursorTargetKind(target?: CursorActionTarget): string {
  const role = normalizeCursorLabel(target?.role, 24).toLowerCase();
  const tagName = normalizeCursorLabel(target?.tagName, 18).toLowerCase();
  const kind = [role, tagName].find((value) => value && !CURSOR_GENERIC_KINDS.has(value)) || '';

  // Coordinate-only paths use synthetic tags, which are not user-facing object types.
  if (kind.startsWith('visual_')) return '';
  const inputType = normalizeCursorLabel(target?.inputType, 18).toLowerCase();
  const inputKey =
    tagName === 'input' &&
    inputType &&
    inputType !== 'text' &&
    ['', 'input', 'textbox', 'searchbox'].includes(kind)
      ? inputType
      : kind;
  return CURSOR_KIND_LABELS[inputKey] ?? inputKey;
}

/**
 * Describe an existing action target without another page read or model call.
 * ARIA names win over visible text; technical element indexes are suppressed.
 */
export function formatAgentCursorAction(action: string, target?: CursorActionTarget): string {
  const normalizedAction = normalizeCursorLabel(action, 32).toLowerCase().replace(/\s+/g, '_');
  const fallbackVerb = normalizeCursorLabel(action.replace(/_/g, ' '), 32);
  const verb =
    CURSOR_ACTION_LABELS[normalizedAction] ||
    (fallbackVerb ? fallbackVerb[0].toUpperCase() + fallbackVerb.slice(1) : 'Interacting with');

  const attributes = target?.attributes;
  const privateField =
    (target?.inputType ?? attributes?.type)?.toLowerCase() === 'password' ||
    /(?:^|\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc)(?:\s|$)/i.test(
      attributes?.autocomplete ?? '',
    );
  const label = privateField
    ? ''
    : [
        attributes?.['aria-label'],
        target?.text,
        attributes?.title,
        attributes?.placeholder,
        attributes?.alt,
        attributes?.name,
      ]
        .map((value) => normalizeCursorLabel(value, 44))
        .find((value) => value && !CURSOR_TECHNICAL_LABEL.test(value)) || '';

  const kind = resolveCursorTargetKind(target);
  const targetLabel = label && label.toLowerCase() !== kind ? ` "${label}"` : '';
  return `${verb}${kind ? ` ${kind}` : ''}${targetLabel}`;
}

export function getLastKnownCursorPosition(tabId: number): { x: number; y: number } | null {
  const pos = lastTabCursorPositions.get(tabId);
  if (!pos) return null;
  if (Date.now() - pos.timestamp > 120_000) {
    lastTabCursorPositions.delete(tabId);
    return null;
  }
  return { x: pos.x, y: pos.y };
}

export async function setAgentCursorNote(
  tabId: number,
  note: string,
  durationMs = 2500,
): Promise<void> {
  if (typeof tabId !== 'number' || tabId <= 0) return;
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'AGENT_CURSOR_SET_NOTE',
      note,
      durationMs,
    });
  } catch {}
}

export async function animateAgentCursor(
  tabId: number,
  x: number,
  y: number,
  options: AnimateCursorOptions = {},
): Promise<void> {
  if (typeof tabId !== 'number' || typeof x !== 'number' || typeof y !== 'number') {
    return;
  }

  await loadCursorMode();
  if (cachedCursorMode === 'off') return;
  ensureTabStateListeners();

  const roundedX = Math.round(x);
  const roundedY = Math.round(y);
  const prevPos = lastTabCursorPositions.get(tabId) || lastGlobalCursorPosition;
  const now = Date.now();
  const currentPos = { x: roundedX, y: roundedY, timestamp: now };
  lastTabCursorPositions.set(tabId, currentPos);
  lastGlobalCursorPosition = currentPos;
  const identity = resolveAgentIdentity({
    tabId,
    agentId: options.agentId ?? tabPrimaryAgents.get(tabId),
    agentLabel: options.agentLabel,
    agentColor: options.agentColor,
  });
  const { entry, peers } = recordTabSwarmAgent(tabId, identity, 'primary', {
    phase: 'acting',
    x: roundedX,
    y: roundedY,
  });
  const burstKey = `${tabId}:${entry.agentId}`;
  const prevMoveAt = lastTabMoveTimes.get(burstKey) ?? 0;
  const rapid = now - prevMoveAt < RAPID_BURST_MS;
  lastTabMoveTimes.set(burstKey, now);

  const seq = ++globalMoveSequence;
  const timeoutMs = options.timeoutMs ?? 350;
  const shouldWait = options.waitForArrival !== false;
  const sendImmediate = options.immediate === true;

  let isBackground = tabActiveState.get(tabId) === false;
  if (shouldWait && !sendImmediate && !isBackground) {
    try {
      if (typeof chrome !== 'undefined' && chrome.tabs?.get) {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab) {
          isBackground = tab.active === false;
          tabActiveState.set(tabId, Boolean(tab.active));
          if (typeof tab.windowId === 'number') {
            if (tab.active) {
              const previousActive = activeTabByWindow.get(tab.windowId);
              if (previousActive !== undefined && previousActive !== tabId) {
                tabActiveState.set(previousActive, false);
              }
              activeTabByWindow.set(tab.windowId, tabId);
            }
            if (!isBackground && typeof chrome.windows?.get === 'function') {
              const win = await chrome.windows.get(tab.windowId).catch(() => null);
              if (win && (win.focused === false || win.state === 'minimized')) {
                isBackground = true;
              }
            }
          }
        }
      }
    } catch {}
  }

  const movePayload = {
    type: 'AGENT_CURSOR_MOVE',
    x: roundedX,
    y: roundedY,
    fromX: prevPos?.x,
    fromY: prevPos?.y,
    moveSequence: seq,
    immediate: sendImmediate,
    ...(rapid ? { rapid: true } : {}),
    ...(options.wheel ? { wheel: true } : {}),
    actionNote: options.actionNote,
    agentId: entry.agentId,
    agentLabel: entry.label,
    agentColor: entry.color,
    role: entry.role,
    ...(peers.length > 0 ? { peers } : {}),
  };

  if (!shouldWait || sendImmediate || isBackground) {
    try {
      void chrome.tabs.sendMessage(tabId, movePayload).catch(() => {});
    } catch {}
    return;
  }

  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      pendingArrivals.delete(seq);
      resolve();
    }, timeoutMs);

    pendingArrivals.set(seq, {
      tabId,
      resolver: resolve,
      timer,
    });

    try {
      void chrome.tabs.sendMessage(tabId, movePayload).catch(() => {
        clearTimeout(timer);
        pendingArrivals.delete(seq);
        resolve();
      });
    } catch {
      clearTimeout(timer);
      pendingArrivals.delete(seq);
      resolve();
    }
  });
}

export async function hideAgentCursor(tabId: number, force = false): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'AGENT_CURSOR_HIDE', force });
  } catch {}
}

export async function animateAgentCursorClick(
  tabId: number,
  x?: number,
  y?: number,
  actionNote?: string,
  agent?: Partial<AgentIdentity>,
): Promise<void> {
  if (typeof tabId !== 'number' || tabId <= 0) return;
  await loadCursorMode();
  if (cachedCursorMode === 'off') return;
  const identity = resolveAgentIdentity({
    tabId,
    agentId: agent?.agentId ?? tabPrimaryAgents.get(tabId),
    agentLabel: agent?.label,
    agentColor: agent?.color,
  });
  const { entry, peers } = recordTabSwarmAgent(tabId, identity, 'primary', {
    phase: 'acting',
    ...(typeof x === 'number' && typeof y === 'number'
      ? { x: Math.round(x), y: Math.round(y) }
      : {}),
  });
  if (typeof x === 'number' && typeof y === 'number') {
    const currentPos = { x: Math.round(x), y: Math.round(y), timestamp: Date.now() };
    lastTabCursorPositions.set(tabId, currentPos);
    lastGlobalCursorPosition = currentPos;
  }
  try {
    void chrome.tabs
      .sendMessage(tabId, {
        type: 'AGENT_CURSOR_CLICK',
        x: typeof x === 'number' ? Math.round(x) : undefined,
        y: typeof y === 'number' ? Math.round(y) : undefined,
        actionNote,
        agentId: entry.agentId,
        agentLabel: entry.label,
        agentColor: entry.color,
        role: entry.role,
        ...(peers.length > 0 ? { peers } : {}),
      })
      .catch(() => {});
  } catch {}
}
