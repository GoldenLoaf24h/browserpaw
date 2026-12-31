import {
  EXTENSION_NATIVE_CAPABILITIES,
  LEGACY_HOST_NATIVE_CAPABILITIES,
  NATIVE_CAPABILITIES,
  NATIVE_PROTOCOL_RANGE,
  formatErrorForAgent,
  hasCapability,
  negotiateProtocol,
  summarizeNegotiation,
  NativeMessageType,
  type ManagementAction,
  type ManagementResponseEnvelope,
  type ProtocolNegotiationResult,
} from 'chrome-mcp-shared';
import {
  BACKGROUND_MESSAGE_TYPES,
  LEARNING_MESSAGE_TYPES,
  NATIVE_CONNECTION_STATUS_KEY,
  type NativeConnectionIssue,
  type NativeConnectionStatus,
} from '@/common/message-types';
import {
  assertAgentSiteUrl,
  normalizeAgentSitePolicy,
  readAgentControl,
  type AgentSitePolicy,
} from '@/common/agent-policy';
import { getBrowserInstanceId, getBrowserProfileScope } from '@/utils/browser-identity';
import { NATIVE_HOST, STORAGE_KEYS, ERROR_MESSAGES, SUCCESS_MESSAGES } from '@/common/constants';
import { handleCallTool } from './tools';
import {
  getLiveSwarmSnapshot,
  restoreSwarmSession,
  restrictSwarmSessions,
  relayAgentPhase,
} from './tools/browser/agent-cursor';
import { acquireKeepalive } from './keepalive-manager';
import {
  applyLearningSettings,
  beginAgentActivity,
  endAgentActivity,
  handleClickCandidate,
  initLearningCapture,
  onNativeHandshake,
  syncLearningStatus,
} from './learning-capture';
import { sessionTabAffinity } from '@/utils/session-tab-affinity';
import {
  safePostMessage,
  MAX_NATIVE_MESSAGE_BYTES,
  ChunkReassembler,
} from '@/utils/safe-post-message';

const LOG_PREFIX = '[NativeHost]';

let nativePort: chrome.runtime.Port | null = null;
const activeToolCalls = new Map<string, AbortController>();
let canvasIdentity: { profileScope: string; browserInstanceId: string } | undefined;

interface CanvasRestriction {
  at: number;
  policy: AgentSitePolicy;
}

const canvasRestrictionsKey = 'pendingCanvasRestrictions';
let restrictionWrite = Promise.resolve();
let policyRevision = 0;

async function pendingRestrictions(): Promise<CanvasRestriction[]> {
  await restrictionWrite;
  const stored = (await chrome.storage.local.get(canvasRestrictionsKey))[canvasRestrictionsKey];
  if (!Array.isArray(stored)) return [];
  return stored.filter((item) => item?.at > Date.now() - 86_400_000);
}

function recordCanvasRestriction(
  changes: Record<string, chrome.storage.StorageChange>,
  area: string,
) {
  if (area !== 'local' || !changes.agentSitePolicy) return;
  policyRevision++;
  const at = Date.now();
  const denyAll: AgentSitePolicy = { mode: 'allowlist', hosts: [] };
  let policy: AgentSitePolicy | undefined;
  try {
    policy = normalizeAgentSitePolicy(changes.agentSitePolicy.newValue);
  } catch {
    policy = denyAll;
  }
  if (!policy || (policy.mode === 'blocklist' && !policy.hosts.length)) return;
  restrictSwarmSessions((url) => {
    assertAgentSiteUrl(policy, url);
    return true;
  });
  const restriction = { at, policy };
  restrictionWrite = pendingRestrictions().then(async (queue) => {
    if (queue.length >= 16)
      queue.splice(0, queue.length - 14, { at: queue[queue.length - 15].at, policy: denyAll });
    await chrome.storage.local.set({ [canvasRestrictionsKey]: [...queue, restriction] });
  });
  void restrictionWrite.catch(() => {});
  const revision = policyRevision;
  void restrictionWrite.then(() => syncPendingCanvasRestrictions(policy, revision)).catch(() => {});
}

async function syncPendingCanvasRestrictions(
  policyOverride?: AgentSitePolicy,
  expectedRevision = policyRevision,
): Promise<void> {
  if (
    !nativePort ||
    !currentServerStatus.isRunning ||
    handshakeTimeoutTimer ||
    !currentProtocolNegotiation?.ok ||
    !hasNativeCapability(NATIVE_CAPABILITIES.OVERVIEW_CANVAS_V1)
  ) {
    return;
  }
  const restrictions = await pendingRestrictions();
  if (!restrictions.length || expectedRevision !== policyRevision) return;
  let sitePolicy = policyOverride;
  if (sitePolicy === undefined) {
    try {
      sitePolicy = (await readAgentControl()).sitePolicy;
    } catch {
      sitePolicy = { mode: 'allowlist', hosts: [] };
    }
  }
  if (
    expectedRevision !== policyRevision ||
    !nativePort ||
    !currentServerStatus.isRunning ||
    handshakeTimeoutTimer
  ) {
    return;
  }
  const response = await requestManagementOperation(
    'overview_canvas_snapshot',
    { sitePolicy, restrictions, liveDocuments: [] },
    4500,
    false,
  );
  if (
    response.ok &&
    expectedRevision === policyRevision &&
    (response.data as { restrictionsApplied?: boolean } | undefined)?.restrictionsApplied === true
  ) {
    restrictionWrite = restrictionWrite.then(async () => {
      if (expectedRevision !== policyRevision) return;
      await chrome.storage.local.remove(canvasRestrictionsKey);
    });
    void restrictionWrite.catch(() => {});
  }
}

async function acceptSwarmUrl(url: string) {
  const control = await readAgentControl();
  if (control.persistentPaused || control.sessionPaused) return false;
  if (control.sitePolicy) assertAgentSiteUrl(control.sitePolicy, url);
  return true;
}

async function canvasRequestParams(params?: Record<string, unknown>) {
  await restoreSwarmSession(acceptSwarmUrl);
  const { sitePolicy } = await readAgentControl();
  const restrictions = await pendingRestrictions();
  const documents = await Promise.all(
    getLiveSwarmSnapshot()
      .slice(0, 32)
      .map(async (swarm) => {
        try {
          const [tab, frame] = await Promise.all([
            chrome.tabs.get(swarm.tabId),
            chrome.webNavigation.getFrame({ tabId: swarm.tabId, frameId: 0 }),
          ]);
          if (
            tab.incognito ||
            tab.pendingUrl ||
            !frame?.documentId ||
            tab.url !== frame.url ||
            !/^https?:\/\//i.test(frame.url) ||
            (frame.documentLifecycle && frame.documentLifecycle !== 'active')
          )
            return null;
          if (sitePolicy) assertAgentSiteUrl(sitePolicy, frame.url);
          return {
            tabId: swarm.tabId,
            documentId: frame.documentId,
            agents: swarm.agents.slice(0, 4).map((agent) => ({
              agentId: agent.agentId,
              label: agent.label,
              color: agent.color,
              role: agent.role,
              phase: agent.phase === 'idle' ? 'waiting' : agent.phase,
              ...(agent.handoffReason ? { handoffReason: agent.handoffReason } : {}),
              updatedAt: agent.updatedAt,
            })),
          };
        } catch {
          return null;
        }
      }),
  );
  return {
    groupLocalHistory: true,
    groupSiteTasks: true,
    protectedTaskIds: params?.protectedTaskIds,
    sitePolicy,
    ...(restrictions.length ? { restrictions } : {}),
    liveDocuments: documents.filter(Boolean),
  };
}

const managementCallbacks = new Map<string, (response: any) => void>();
export const HOST_NAME = NATIVE_HOST.NAME;

// ==================== Reconnect Configuration ====================

const RECONNECT_BASE_DELAY_MS = 500;
const RECONNECT_MAX_DELAY_MS = 60_000;
const RECONNECT_MAX_FAST_ATTEMPTS = 8;
const RECONNECT_COOLDOWN_DELAY_MS = 5 * 60_000;
const HANDSHAKE_PROBE_TIMEOUT_MS = 2_000;
const HANDSHAKE_MAX_RETRIES = 1;

// ==================== Auto-connect State ====================

let keepaliveRelease: (() => void) | null = null;
let autoConnectEnabled = true;
let autoConnectLoaded = false;
let ensurePromise: Promise<boolean> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
let manualDisconnect = false;
let handshakeTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
// True while a verified SERVER_STARTED is being persisted. During this window
// the port is healthy but `handshakeTimeoutTimer` is already cleared and
// `currentServerStatus.isRunning` is not set yet, so the wedged-port check in
// ensureNativeConnected() must treat it as connected.
let handshakePublishing = false;
// A host that is missing/forbidden or has exhausted its fast reconnect budget
// cannot be reached without user or environment intervention. Holding the MV3
// keepalive in that state prevents the service worker from ever sleeping.
let hostUnavailable = false;
// A permanently broken host (missing/forbidden/identity mismatch) must not be
// retried automatically at all. Only an explicit user/command-triggered connect
// or re-enabling auto-connect clears this latch.
let permanentHostFailure = false;
// Monotonic token that invalidates every in-flight connect/handshake when the
// user explicitly disconnects. Stale continuations must never restore state.
let connectionGeneration = 0;
let currentProtocolNegotiation: ProtocolNegotiationResult | null = null;

export function getNativeProtocolNegotiation(): ProtocolNegotiationResult | null {
  return currentProtocolNegotiation;
}

export function hasNativeCapability(capability: string): boolean {
  return hasCapability(currentProtocolNegotiation, capability);
}

function buildExtensionProtocolPayload(port?: number): Record<string, unknown> {
  const extensionId = typeof chrome !== 'undefined' ? chrome.runtime?.id : undefined;
  const extensionVersion =
    typeof chrome !== 'undefined' && typeof chrome.runtime?.getManifest === 'function'
      ? chrome.runtime.getManifest()?.version
      : undefined;
  const extensionBuildId =
    typeof __BROWSERPAW_BUILD_ID__ !== 'undefined' ? __BROWSERPAW_BUILD_ID__ : 'unbuilt';
  return {
    ...(port !== undefined ? { port } : {}),
    protocolRange: { ...NATIVE_PROTOCOL_RANGE },
    capabilities: [...EXTENSION_NATIVE_CAPABILITIES],
    ...(extensionVersion ? { extensionVersion } : {}),
    ...(extensionBuildId ? { extensionBuildId } : {}),
    ...(extensionId ? { extensionId } : {}),
    ...(canvasIdentity ? { canvasIdentity } : {}),
  };
}

function negotiateHostProtocolPayload(payload: unknown): ProtocolNegotiationResult {
  return negotiateProtocol({
    channel: 'native',
    localRange: NATIVE_PROTOCOL_RANGE,
    localCapabilities: EXTENSION_NATIVE_CAPABILITIES,
    peerPayload: payload,
    legacyPeerCapabilities: LEGACY_HOST_NATIVE_CAPABILITIES,
  });
}

function clearHandshakeTimer(): void {
  if (handshakeTimeoutTimer) {
    clearTimeout(handshakeTimeoutTimer);
    handshakeTimeoutTimer = null;
  }
}

const verifiedServerInstanceIds = new Map<number, string>();

function normalizeInstanceId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

type ServerIdentityFailure =
  | 'missing-expected-instance'
  | 'non-ok-response'
  | 'invalid-response'
  | 'identity-mismatch'
  | 'network-error';

interface ServerIdentityProbe {
  ok: boolean;
  failure?: ServerIdentityFailure;
  actualInstanceId?: string;
}

async function probeServerIdentity(
  port: number,
  expectedInstanceId: string,
): Promise<ServerIdentityProbe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/ping`, {
      signal: controller.signal,
      redirect: 'error',
    });
    if (!res.ok) return { ok: false, failure: 'non-ok-response' };
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      return { ok: false, failure: 'invalid-response' };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, failure: 'invalid-response' };
    }
    const payload = data as Record<string, unknown>;
    if (payload.status !== 'ok' || payload.service !== 'browserpaw-native-host') {
      return { ok: false, failure: 'invalid-response' };
    }
    const actualInstanceId = normalizeInstanceId(payload.instanceId);
    if (actualInstanceId !== expectedInstanceId) {
      return { ok: false, failure: 'identity-mismatch', actualInstanceId };
    }
    return { ok: true, actualInstanceId };
  } catch {
    return { ok: false, failure: 'network-error' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe /ping and require the BrowserPaw Native Host identity.
 *
 * A healthy HTTP service on the port is not enough: another local process may
 * occupy it (or a non-JSON reply may look like a 200). The handshake only
 * becomes confirmed for a JSON reply that names both the service and a matching
 * instance id provided over the Native Messaging connection.
 */
export async function verifyServerViaHttp(
  port: number,
  expectedInstanceId?: string,
): Promise<boolean> {
  const expected = expectedInstanceId ?? verifiedServerInstanceIds.get(port);
  if (!expected) return false;
  return (await probeServerIdentity(port, expected)).ok;
}

/**
 * Server status management interface
 */
interface ServerStatus {
  isRunning: boolean;
  port?: number;
  token?: string;
  lastUpdated: number;
  issue?: NativeConnectionIssue;
}

let currentServerStatus: ServerStatus = {
  isRunning: false,
  lastUpdated: Date.now(),
};

/**
 * Save server status to chrome.storage
 */
async function saveServerStatus(status: ServerStatus): Promise<void> {
  try {
    await chrome.storage.local.set({ [STORAGE_KEYS.SERVER_STATUS]: status });
  } catch (error) {
    console.error(ERROR_MESSAGES.SERVER_STATUS_SAVE_FAILED, error);
  }
}

/**
 * Load server status from chrome.storage
 */
async function loadServerStatus(): Promise<ServerStatus> {
  try {
    const result = await chrome.storage.local.get([STORAGE_KEYS.SERVER_STATUS]);
    if (result[STORAGE_KEYS.SERVER_STATUS]) {
      return result[STORAGE_KEYS.SERVER_STATUS];
    }
  } catch (error) {
    console.error(ERROR_MESSAGES.SERVER_STATUS_LOAD_FAILED, error);
  }
  return {
    isRunning: false,
    lastUpdated: Date.now(),
  };
}

/**
 * Broadcast server status change to all listeners
 */
function publicConnectionStatus(): NativeConnectionStatus {
  const { isRunning, port, lastUpdated, issue } = currentServerStatus;
  const connected = nativePort !== null;
  return {
    connected,
    serverStatus: { isRunning: connected && isRunning, port, lastUpdated, issue },
    ...(currentProtocolNegotiation
      ? { protocol: summarizeNegotiation(currentProtocolNegotiation) }
      : {}),
  };
}

async function broadcastServerStatusChange(): Promise<void> {
  const payload = publicConnectionStatus();
  try {
    await chrome.storage.session.set({ [NATIVE_CONNECTION_STATUS_KEY]: payload });
  } catch {}
  try {
    await chrome.runtime.sendMessage({
      type: BACKGROUND_MESSAGE_TYPES.SERVER_STATUS_CHANGED,
      payload,
    });
  } catch {}
}

function nativeConnectionIssue(error: unknown): NativeConnectionIssue {
  const message = error instanceof Error ? error.message : error;
  if (typeof message !== 'string') return 'native_disconnected';
  if (/specified native messaging host not found/i.test(message)) return 'host_missing';
  if (/access to the specified native messaging host is forbidden/i.test(message)) {
    return 'host_forbidden';
  }
  if (/failed to start native messaging host/i.test(message)) return 'host_start_failed';
  return 'native_disconnected';
}

// ==================== Port Normalization ====================

/**
 * Normalize a port value to a valid port number or null.
 */
function normalizePort(value: unknown): number | null {
  const n =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) return null;
  const port = Math.floor(n);
  if (port <= 0 || port > 65535) return null;
  return port;
}

// ==================== Reconnect Utilities ====================

/**
 * Add jitter to a delay value to avoid thundering herd.
 */
function withJitter(ms: number): number {
  const ratio = 0.7 + Math.random() * 0.6;
  return Math.max(0, Math.round(ms * ratio));
}

/**
 * Calculate reconnect delay based on attempt number.
 * Uses exponential backoff with jitter, then switches to cooldown interval.
 */
function getReconnectDelayMs(attempt: number): number {
  if (attempt >= RECONNECT_MAX_FAST_ATTEMPTS) {
    return withJitter(RECONNECT_COOLDOWN_DELAY_MS);
  }
  const delay = Math.min(RECONNECT_BASE_DELAY_MS * Math.pow(2, attempt), RECONNECT_MAX_DELAY_MS);
  return withJitter(delay);
}

/**
 * Clear the reconnect timer if active.
 */
function clearReconnectTimer(): void {
  if (!reconnectTimer) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

/**
 * Reset reconnect state after successful connection.
 */
function resetReconnectState(): void {
  reconnectAttempts = 0;
  clearReconnectTimer();
}

function isPermanentHostIssue(issue: NativeConnectionIssue): boolean {
  return (
    issue === 'host_missing' ||
    issue === 'host_forbidden' ||
    issue === 'host_start_failed' ||
    issue === 'native_messaging_unavailable' ||
    issue === 'handshake_identity_mismatch' ||
    issue === 'protocol_incompatible' ||
    issue === 'protocol_invalid'
  );
}

/**
 * Reconnect timers are the only automatic callers of ensureNativeConnected().
 * Startup/install hooks run on a fresh module instance, so they never observe a
 * latched permanent failure. Everything else is an explicit user or command
 * request and is allowed to clear the latch.
 */
function isAutomaticConnectTrigger(trigger: string): boolean {
  return trigger.startsWith('reconnect:');
}

// ==================== Keepalive Management ====================

/**
 * Sync keepalive hold based on autoConnectEnabled and host availability.
 * We only hold a reference while a connection is being attempted or is alive;
 * a permanently unavailable host must not keep the service worker awake.
 */
function syncKeepaliveHold(): void {
  if (autoConnectEnabled && !hostUnavailable) {
    if (!keepaliveRelease) {
      keepaliveRelease = acquireKeepalive('native-host');
      console.debug(`${LOG_PREFIX} Acquired keepalive`);
    }
    return;
  }
  if (keepaliveRelease) {
    try {
      keepaliveRelease();
      console.debug(`${LOG_PREFIX} Released keepalive`);
    } catch {
      // Ignore
    }
    keepaliveRelease = null;
  }
}

function setHostUnavailable(unavailable: boolean): void {
  if (hostUnavailable === unavailable) return;
  hostUnavailable = unavailable;
  console.debug(
    `${LOG_PREFIX} Host ${unavailable ? 'unavailable; releasing keepalive' : 'recovery attempt; holding keepalive'}`,
  );
  syncKeepaliveHold();
}

// ==================== Auto-connect Settings ====================

/**
 * Load the nativeAutoConnectEnabled setting from storage.
 */
async function loadNativeAutoConnectEnabled(): Promise<boolean> {
  try {
    const rawResult = await Promise.resolve(
      chrome?.storage?.local?.get?.([STORAGE_KEYS.NATIVE_AUTO_CONNECT_ENABLED]),
    ).catch(() => ({}));
    const result: Record<string, any> = rawResult || {};
    const raw = result[STORAGE_KEYS.NATIVE_AUTO_CONNECT_ENABLED];
    if (typeof raw === 'boolean') return raw;
  } catch (error) {
    console.warn(`${LOG_PREFIX} Failed to load nativeAutoConnectEnabled`, error);
  }
  return true; // Default to enabled
}

/**
 * Set the nativeAutoConnectEnabled setting and persist to storage.
 */
async function setNativeAutoConnectEnabled(enabled: boolean): Promise<void> {
  autoConnectEnabled = enabled;
  autoConnectLoaded = true;
  if (enabled) {
    // An explicit enable is an intentional recovery attempt.
    hostUnavailable = false;
    permanentHostFailure = false;
  }
  try {
    await chrome.storage.local.set({ [STORAGE_KEYS.NATIVE_AUTO_CONNECT_ENABLED]: enabled });
    console.debug(`${LOG_PREFIX} Set nativeAutoConnectEnabled=${enabled}`);
  } catch (error) {
    console.warn(`${LOG_PREFIX} Failed to persist nativeAutoConnectEnabled`, error);
  }
  syncKeepaliveHold();
}

// ==================== Port Preference ====================

/**
 * Get the preferred port for connecting to native server.
 * Priority: explicit override > user preference > last known port > default
 */
async function getPreferredPort(override?: unknown): Promise<number> {
  const explicit = normalizePort(override);
  if (explicit) return explicit;

  try {
    const rawResult = await Promise.resolve(
      chrome?.storage?.local?.get?.([STORAGE_KEYS.NATIVE_SERVER_PORT, STORAGE_KEYS.SERVER_STATUS]),
    ).catch(() => ({}));
    const result: Record<string, any> = rawResult || {};

    const userPort = normalizePort(result[STORAGE_KEYS.NATIVE_SERVER_PORT]);
    if (userPort) return userPort;

    const status = result[STORAGE_KEYS.SERVER_STATUS] as Partial<ServerStatus> | undefined;
    const statusPort = normalizePort(status?.port);
    if (statusPort) return statusPort;
  } catch (error) {
    console.warn(`${LOG_PREFIX} Failed to read preferred port`, error);
  }

  const inMemoryPort = normalizePort(currentServerStatus.port);
  if (inMemoryPort) return inMemoryPort;

  return NATIVE_HOST.DEFAULT_PORT;
}

// ==================== Reconnect Scheduling ====================

/**
 * Schedule a reconnect attempt with exponential backoff.
 */
function scheduleReconnect(reason: string): void {
  if (nativePort) return;
  if (manualDisconnect) return;
  if (!autoConnectEnabled) return;
  if (permanentHostFailure) return;
  if (reconnectTimer) return;

  if (reconnectAttempts >= RECONNECT_MAX_FAST_ATTEMPTS) {
    // The fast reconnect budget is exhausted; only a slow cooldown retry
    // remains, so stop pinning the service worker awake between attempts.
    setHostUnavailable(true);
  }
  const delay = getReconnectDelayMs(reconnectAttempts);
  console.debug(
    `${LOG_PREFIX} Reconnect scheduled in ${delay}ms (attempt=${reconnectAttempts}, reason=${reason})`,
  );

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (nativePort) return;
    if (manualDisconnect || !autoConnectEnabled) return;

    reconnectAttempts += 1;
    void ensureNativeConnected(`reconnect:${reason}`).catch(() => {});
  }, delay);
}

// ==================== Server Status Update ====================

/**
 * Mark server as stopped and broadcast the change.
 */
async function markServerStopped(issue: NativeConnectionIssue): Promise<void> {
  if (isPermanentHostIssue(issue)) {
    // A missing/forbidden host or a broken handshake identity cannot heal on
    // its own. Cancel any queued retry and stop holding the service worker.
    permanentHostFailure = true;
    clearReconnectTimer();
    setHostUnavailable(true);
  }
  currentServerStatus = {
    isRunning: false,
    port: currentServerStatus.port,
    lastUpdated: Date.now(),
    issue,
  };
  try {
    await saveServerStatus(currentServerStatus);
  } catch {
    // Ignore
  }
  void broadcastServerStatusChange();
  console.debug(`${LOG_PREFIX} Server marked stopped (${issue})`);
}

// ==================== Core Ensure Function ====================

/**
 * Ensure native connection is established.
 * This is the main entry point for auto-connect logic.
 *
 * @param trigger - Description of what triggered this call (for logging)
 * @param portOverride - Optional explicit port to use
 * @returns Whether the connection is now established
 */
export async function ensureNativeConnected(
  trigger: string,
  portOverride?: unknown,
): Promise<boolean> {
  // Only an explicit user/command-triggered connect may retry a host that was
  // diagnosed as permanently broken. Reconnect timers never reach this path.
  if (!isAutomaticConnectTrigger(trigger)) {
    permanentHostFailure = false;
  }
  // Concurrency protection: only one ensure flow at a time
  if (ensurePromise) return ensurePromise;

  const generation = connectionGeneration;
  const task = (async () => {
    // Load auto-connect setting if not yet loaded
    if (!autoConnectLoaded) {
      const loadedAutoConnect = await loadNativeAutoConnectEnabled();
      // A manual disconnect that lands during the storage read must win. Do not
      // clobber the disabled preference or re-acquire the keepalive, otherwise
      // a stale read would pin the service worker awake after a user disconnect.
      if (generation !== connectionGeneration) {
        console.debug(`${LOG_PREFIX} Ensure cancelled by manual disconnect (trigger=${trigger})`);
        return false;
      }
      autoConnectEnabled = loadedAutoConnect;
      autoConnectLoaded = true;
      syncKeepaliveHold();
    }

    // A manual disconnect during the storage read must win over this attempt.
    if (generation !== connectionGeneration) {
      console.debug(`${LOG_PREFIX} Ensure cancelled by manual disconnect (trigger=${trigger})`);
      return false;
    }

    // If auto-connect is disabled, do nothing
    if (!autoConnectEnabled) {
      console.debug(`${LOG_PREFIX} Auto-connect disabled, skipping ensure (trigger=${trigger})`);
      return false;
    }

    // This is an intentional connection attempt: clear the unavailable
    // suppression and hold the keepalive for the duration of the attempt.
    hostUnavailable = false;
    syncKeepaliveHold();

    if (nativePort) {
      if (currentServerStatus.isRunning || handshakeTimeoutTimer || handshakePublishing) {
        console.debug(`${LOG_PREFIX} Already connected (trigger=${trigger})`);
        return true;
      }

      // A port without SERVER_STARTED and without a live watchdog is wedged.
      const wedgedPort = nativePort;
      teardownNativePort('Native host port was replaced after a wedged handshake');
      nativePort = null;
      try {
        wedgedPort.disconnect();
      } catch {}
      await markServerStopped('handshake_timeout');
    }

    // Get the port to use
    const [port, identity] = await Promise.all([
      getPreferredPort(portOverride),
      Promise.all([getBrowserProfileScope(), getBrowserInstanceId()])
        .then(([profileScope, browserInstanceId]) => ({ profileScope, browserInstanceId }))
        .catch(() => undefined),
    ]);
    if (generation !== connectionGeneration || !autoConnectEnabled || manualDisconnect) {
      console.debug(`${LOG_PREFIX} Ensure cancelled before connect (trigger=${trigger})`);
      return false;
    }
    console.debug(`${LOG_PREFIX} Attempting connection on port ${port} (trigger=${trigger})`);

    // Attempt connection
    canvasIdentity = identity;
    const ok = connectNativeHost(port, generation);
    if (!ok) {
      console.warn(`${LOG_PREFIX} Connection failed (trigger=${trigger})`);
      scheduleReconnect(`connect_failed:${trigger}`);
      return false;
    }

    console.debug(`${LOG_PREFIX} Connection initiated successfully (trigger=${trigger})`);
    // Note: Don't reset reconnect state here. Wait for SERVER_STARTED confirmation.
    // Chrome may return a Port but disconnect immediately if native host is missing.
    return true;
  })();
  ensurePromise = task;

  return task.finally(() => {
    if (ensurePromise === task) {
      ensurePromise = null;
    }
  });
}

export { safePostMessage, MAX_NATIVE_MESSAGE_BYTES, ChunkReassembler };

/**
 * Sends a management operation to the native host over the existing port and
 * invokes `onResponse` directly on reply, timeout, or port disconnect so
 * message-channel responders receive synchronous disconnect notifications.
 */
function dispatchManagementOperation(
  action: ManagementAction,
  params?: Record<string, unknown>,
  timeoutMs = 15_000,
  onResponse: (response: ManagementResponseEnvelope) => void = () => {},
  autoConnect = true,
): void {
  (async () => {
    if (!nativePort && autoConnect) await ensureNativeConnected('management_operation');
    if (!nativePort) {
      onResponse({
        ok: false,
        code: 'native_disconnected',
        error: 'BrowserPaw Native Host is disconnected.',
      });
      return;
    }
    if (
      action === 'overview_canvas_snapshot' &&
      currentProtocolNegotiation?.ok &&
      !hasNativeCapability(NATIVE_CAPABILITIES.OVERVIEW_CANVAS_V1)
    ) {
      onResponse({
        ok: false,
        code: 'capability_unavailable',
        error: 'Update the Native Host for task history.',
      });
      return;
    }
    const requestId = `management-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    const timer = setTimeout(() => {
      if (!managementCallbacks.delete(requestId)) return;
      onResponse({
        ok: false,
        code: 'native_timeout',
        error: 'BrowserPaw Native Host did not respond in time.',
      });
    }, timeoutMs);
    managementCallbacks.set(requestId, (response: ManagementResponseEnvelope) => {
      clearTimeout(timer);
      onResponse(response);
    });
    const posted = safePostMessage(
      nativePort,
      {
        type: NativeMessageType.MANAGEMENT_OPERATION,
        requestId,
        payload: { action, params },
      },
      requestId,
    );
    if (!posted) {
      managementCallbacks.delete(requestId);
      clearTimeout(timer);
      onResponse({
        ok: false,
        code: 'native_send_failed',
        error: 'BrowserPaw Native Host could not accept the management request.',
      });
    }
  })().catch((error) => {
    onResponse({
      ok: false,
      code: 'management_failed',
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

/**
 * Promise wrapper around `dispatchManagementOperation` for internal callers
 * such as the opt-in learning capture worker.
 */
export function requestManagementOperation(
  action: ManagementAction,
  params?: Record<string, unknown>,
  timeoutMs = 15_000,
  autoConnect = true,
): Promise<ManagementResponseEnvelope> {
  return new Promise<ManagementResponseEnvelope>((resolve) => {
    dispatchManagementOperation(action, params, timeoutMs, resolve, autoConnect);
  });
}

export type FileOperationResponseCallback = (response: any) => void;
const fileOperationCallbacks = new Map<string, FileOperationResponseCallback>();

function rejectManagementCallbacks(response: Record<string, unknown>): void {
  for (const callback of [...managementCallbacks.values()]) {
    try {
      callback(response);
    } catch {}
  }
  managementCallbacks.clear();
}

/**
 * Reject/abort everything that was waiting on the native port before that port
 * is replaced or disconnected. The old port's onDisconnect listener is gated by
 * isCurrentPort(), so replacement paths must clean pending work themselves or
 * callers hang until the transport timeout.
 */
function teardownNativePort(reason: string): void {
  for (const controller of activeToolCalls.values()) {
    try {
      controller.abort();
    } catch {}
  }
  activeToolCalls.clear();

  for (const [requestId, callback] of fileOperationCallbacks.entries()) {
    try {
      callback({
        type: 'file_operation_response',
        responseToRequestId: requestId,
        payload: { success: false, error: reason },
      });
    } catch {}
  }
  fileOperationCallbacks.clear();

  rejectManagementCallbacks({
    ok: false,
    code: 'native_disconnected',
    error: reason,
  });
}

export function sendFileOperationToNative(
  message: { type: string; requestId: string; payload: any },
  callback?: FileOperationResponseCallback,
): boolean {
  if (!nativePort) return false;
  if (callback && message.requestId) {
    fileOperationCallbacks.set(message.requestId, callback);
  }
  const posted = safePostMessage(nativePort, message);
  if (!posted && callback && message.requestId) {
    fileOperationCallbacks.delete(message.requestId);
  }
  return posted;
}

export function cancelFileOperation(requestId: string): void {
  fileOperationCallbacks.delete(requestId);
}

/**
 * Connect to the native messaging host
 * @returns Whether the connection was initiated successfully
 */
export function connectNativeHost(
  port: number = NATIVE_HOST.DEFAULT_PORT,
  expectedGeneration: number = connectionGeneration,
): boolean {
  if (nativePort) {
    return true;
  }
  if (expectedGeneration !== connectionGeneration) {
    return false;
  }

  if (typeof chrome === 'undefined' || typeof chrome.runtime?.connectNative !== 'function') {
    if (typeof chrome !== 'undefined') void markServerStopped('native_messaging_unavailable');
    return false;
  }

  let createdPort: chrome.runtime.Port | null = null;
  try {
    // An intentional connect is a recovery attempt; hold keepalive until the
    // port either handshakes or reports a permanent failure.
    hostUnavailable = false;
    syncKeepaliveHold();
    const connectedPort = chrome.runtime.connectNative(HOST_NAME);
    createdPort = connectedPort;
    if (expectedGeneration !== connectionGeneration) {
      try {
        connectedPort.disconnect();
      } catch {}
      return false;
    }
    nativePort = connectedPort;
    currentProtocolNegotiation = null;
    const portGeneration = expectedGeneration;
    const chunkReassembler = new ChunkReassembler();
    let handshakeConfirmed = false;
    let handshakeProbeInFlight = false;
    let handshakeRetryCount = 0;
    let handshakeInfoRequestId: string | null = null;
    let probeRound = 0;
    const probedCandidates = new Set<string>();
    const isCurrentPort = () =>
      nativePort === connectedPort && connectionGeneration === portGeneration;

    const requestServerInfoOnce = () => {
      if (!isCurrentPort() || handshakeInfoRequestId) return;
      const requestId = `handshake-info-${Date.now()}-${probeRound}`;
      handshakeInfoRequestId = requestId;
      if (
        !safePostMessage(connectedPort, {
          type: 'get_server_info',
          requestId,
          payload: buildExtensionProtocolPayload(),
        })
      ) {
        handshakeInfoRequestId = null;
      }
    };

    const publishVerifiedServerStatus = async (targetPort: number, token?: string) => {
      if (!isCurrentPort()) return;
      const nextStatus = {
        isRunning: true,
        port: targetPort,
        token: token || currentServerStatus.token,
        lastUpdated: Date.now(),
      };
      await saveServerStatus(nextStatus);
      if (!isCurrentPort()) {
        // A manual disconnect or port replacement happened while persisting.
        // Never let a stale "running" snapshot survive in storage.
        if (!currentServerStatus.isRunning) {
          void saveServerStatus(currentServerStatus);
        }
        return;
      }
      currentServerStatus = nextStatus;
      void broadcastServerStatusChange();
      resetReconnectState();
      permanentHostFailure = false;
    };

    const confirmHandshake = async (
      targetPort: number,
      instanceId: string,
      token: string | undefined,
      source: string,
      negotiation: ProtocolNegotiationResult,
    ) => {
      if (handshakeConfirmed || !isCurrentPort()) return;
      handshakeConfirmed = true;
      handshakeInfoRequestId = null;
      clearHandshakeTimer();
      verifiedServerInstanceIds.set(targetPort, instanceId);
      currentProtocolNegotiation = negotiation;
      // Persisting status awaits chrome.storage. During that window the timer is
      // already cleared and isRunning is not set yet, so a concurrent
      // ensureNativeConnected() would otherwise replace a healthy port.
      handshakePublishing = true;
      try {
        await publishVerifiedServerStatus(targetPort, token);
      } finally {
        handshakePublishing = false;
      }
      if (!isCurrentPort()) return;
      // Sync learning settings and fire any catch-up scheduled run / prune now
      // that the native host is verified.
      void onNativeHandshake();
      void syncPendingCanvasRestrictions().catch(() => {});
      void import('./tools/browser/file-upload')
        .then(({ fileBackingLeaseManager }) => fileBackingLeaseManager.reconcile())
        .catch((error) =>
          console.warn('Upload lease reconciliation after reconnect failed:', error),
        );
      console.log(
        `${SUCCESS_MESSAGES.SERVER_STARTED} on port ${targetPort} (verified via /ping from ${source})`,
      );
    };

    const rejectHandshake = async (
      reason: string,
      permanent: boolean,
      failureOverride?: NativeConnectionIssue,
    ) => {
      if (handshakeConfirmed || !isCurrentPort()) return;
      clearHandshakeTimer();

      if (!permanent && handshakeRetryCount < HANDSHAKE_MAX_RETRIES) {
        handshakeRetryCount += 1;
        probeRound += 1;
        probedCandidates.clear();
        console.warn(
          `${LOG_PREFIX} Handshake verification failed (${reason}); retrying ${handshakeRetryCount}/${HANDSHAKE_MAX_RETRIES}...`,
        );
        // A failed probe invalidates any in-flight server_info lookup; ask
        // again with a fresh request id for this bounded retry.
        handshakeInfoRequestId = null;
        requestServerInfoOnce();
        safePostMessage(connectedPort, {
          type: NativeMessageType.START,
          payload: buildExtensionProtocolPayload(port),
        });
        scheduleHandshakeWatchdog();
        return;
      }

      const failure: NativeConnectionIssue =
        failureOverride ?? (permanent ? 'handshake_identity_mismatch' : 'handshake_timeout');
      console.error(`${LOG_PREFIX} Handshake rejected (${reason}); replacing native port`);
      teardownNativePort('Native host handshake was rejected');
      nativePort = null;
      try {
        connectedPort.disconnect();
      } catch {}
      await markServerStopped(failure);
      if (!manualDisconnect && autoConnectEnabled) {
        scheduleReconnect(failure);
      }
    };

    const rejectProtocolNegotiation = async (negotiation: ProtocolNegotiationResult) => {
      if (!isCurrentPort()) return;
      currentProtocolNegotiation = negotiation;
      handshakeConfirmed = false;
      const issue: NativeConnectionIssue =
        negotiation.errorCode === 'protocol_invalid' ? 'protocol_invalid' : 'protocol_incompatible';
      await rejectHandshake(negotiation.errorMessage || issue, true, issue);
    };

    const verifyHandshakeCandidate = async (
      targetPort: number,
      instanceId: string,
      source: string,
      token?: string,
      negotiation?: ProtocolNegotiationResult,
    ) => {
      if (handshakeConfirmed || !isCurrentPort() || handshakeProbeInFlight) return;
      const candidateKey = `${probeRound}:${targetPort}:${instanceId}`;
      if (probedCandidates.has(candidateKey)) return;
      probedCandidates.add(candidateKey);
      handshakeProbeInFlight = true;
      try {
        const result = await probeServerIdentity(targetPort, instanceId);
        if (handshakeConfirmed || !isCurrentPort()) return;
        if (result.ok) {
          await confirmHandshake(
            targetPort,
            instanceId,
            token,
            source,
            negotiation ?? negotiateHostProtocolPayload(undefined),
          );
          return;
        }
        const detail = result.actualInstanceId
          ? `${result.failure} (expected ${instanceId}, got ${result.actualInstanceId})`
          : result.failure;
        console.warn(
          `${LOG_PREFIX} /ping verification failed for ${source} on port ${targetPort}: ${detail}`,
        );
        await rejectHandshake(detail || 'probe-failed', result.failure === 'identity-mismatch');
      } finally {
        handshakeProbeInFlight = false;
      }
    };

    const handleHandshakeTimeout = async () => {
      handshakeTimeoutTimer = null;
      if (handshakeConfirmed || !isCurrentPort()) return;
      if (handshakeProbeInFlight) {
        scheduleHandshakeWatchdog();
        return;
      }
      await rejectHandshake('timeout waiting for SERVER_STARTED or server_info_response', false);
    };

    const scheduleHandshakeWatchdog = () => {
      clearHandshakeTimer();
      handshakeTimeoutTimer = setTimeout(
        () => void handleHandshakeTimeout(),
        HANDSHAKE_PROBE_TIMEOUT_MS,
      );
    };

    connectedPort.onMessage.addListener(async (rawMessage) => {
      if (!isCurrentPort()) return;
      const handleMessage = async (message: any) => {
        if (!message || !isCurrentPort()) return;
        if (message.type === NativeMessageType.PROCESS_DATA && message.requestId) {
          const requestId = message.requestId;
          const requestPayload = message.payload;

          if (!isCurrentPort()) return;
          safePostMessage(connectedPort, {
            responseToRequestId: requestId,
            payload: {
              status: 'success',
              message: SUCCESS_MESSAGES.TOOL_EXECUTED,
              data: requestPayload,
            },
          });
        } else if (message.type === NativeMessageType.CANCEL_TOOL) {
          const targetRequestId = message.payload?.requestId;
          if (typeof targetRequestId === 'string') {
            activeToolCalls.get(targetRequestId)?.abort();
          }
        } else if (message.type === NativeMessageType.CALL_TOOL && message.requestId) {
          const requestId = message.requestId;
          const controller = new AbortController();
          activeToolCalls.set(requestId, controller);
          // Suppress human-learning capture for the entire agent tool call (not
          // just a fixed window), so a CDP-dispatched click after a long settle
          // is never mistaken for user activity.
          beginAgentActivity();
          try {
            void restoreSwarmSession(acceptSwarmUrl).catch(() => {});
            const result = await handleCallTool(message.payload, {
              signal: controller.signal,
              taskNavigationTarget: message.payload?.taskNavigationTarget,
              taskExecutionGuard: message.payload?.taskExecutionGuard,
              ...(message.payload?.args?._recordLocator === true ? { recordLocator: true } : {}),
              taskId:
                typeof message.payload?.args?._taskId === 'string'
                  ? message.payload.args._taskId
                  : undefined,
            });
            if (!isCurrentPort()) return;
            safePostMessage(
              connectedPort,
              {
                responseToRequestId: requestId,
                payload: {
                  status: 'success',
                  message: SUCCESS_MESSAGES.TOOL_EXECUTED,
                  data: result,
                },
              },
              requestId,
            );
          } catch (error) {
            if (!isCurrentPort()) return;
            safePostMessage(connectedPort, {
              responseToRequestId: requestId,
              payload: {
                status: 'error',
                message: ERROR_MESSAGES.TOOL_EXECUTION_FAILED,
                error: formatErrorForAgent(error),
              },
            });
          } finally {
            if (activeToolCalls.get(requestId) === controller) {
              activeToolCalls.delete(requestId);
            }
            endAgentActivity();
          }
        } else if (message.type === NativeMessageType.TASK_PAGE_CONTROL && message.requestId) {
          try {
            const { handleTaskPageControl } = await import('@/utils/task-page-control');
            const data = await handleTaskPageControl(message.payload);
            if (!isCurrentPort()) return;
            safePostMessage(connectedPort, {
              responseToRequestId: message.requestId,
              payload:
                data.success === false
                  ? { status: 'error', error: data.error }
                  : { status: 'success', data },
            });
          } catch (error) {
            if (!isCurrentPort()) return;
            safePostMessage(connectedPort, {
              responseToRequestId: message.requestId,
              payload: { status: 'error', error: formatErrorForAgent(error) },
            });
          }
        } else if (message.type === NativeMessageType.RELEASE_SESSION_AFFINITY) {
          const sessionId = message.payload?.sessionId;
          if (typeof sessionId === 'string' && sessionId)
            sessionTabAffinity.removeAffinity(sessionId);
          if (message.requestId && isCurrentPort())
            safePostMessage(connectedPort, {
              responseToRequestId: message.requestId,
              payload: { status: 'success' },
            });
        } else if (message.type === 'set_agent_control') {
          if (message.requestId && isCurrentPort()) {
            safePostMessage(connectedPort, {
              responseToRequestId: message.requestId,
              payload: {
                status: 'error',
                code: 'native_agent_control_forbidden',
                error:
                  'The BrowserPaw Native Host cannot modify or resume agent control. Use the BrowserPaw extension settings to pause or resume agent control.',
              },
            });
          }
        } else if (message.type === 'get_agent_control') {
          try {
            const control = await readAgentControl();
            if (message.requestId && isCurrentPort()) {
              safePostMessage(connectedPort, {
                responseToRequestId: message.requestId,
                payload: {
                  status: 'success',
                  agentControlEnabled: !control.persistentPaused && !control.sessionPaused,
                  persistentPaused: control.persistentPaused,
                  sessionPaused: control.sessionPaused,
                },
              });
            }
          } catch (error) {
            if (message.requestId && isCurrentPort()) {
              safePostMessage(connectedPort, {
                responseToRequestId: message.requestId,
                payload: {
                  status: 'error',
                  code: 'agent_control_unavailable',
                  error: formatErrorForAgent(error),
                },
              });
            }
          }
        } else if (message.type === 'reload_extension') {
          if (message.requestId && isCurrentPort()) {
            safePostMessage(connectedPort, {
              responseToRequestId: message.requestId,
              payload: { status: 'success', message: 'Reloading extension' },
            });
          }
          setTimeout(() => {
            if (isCurrentPort()) chrome.runtime.reload();
          }, 100);
        } else if (message.type === NativeMessageType.AGENT_PHASE) {
          if (handshakeConfirmed) {
            const payload = message.payload;
            void restoreSwarmSession(acceptSwarmUrl)
              .then(async () => {
                const ending =
                  payload?.phase === 'done' &&
                  payload.scope === 'agent' &&
                  typeof payload.agentId === 'string';
                const targets = ending
                  ? getLiveSwarmSnapshot()
                      .filter((snapshot) =>
                        snapshot.agents.some((agent) => agent.agentId === payload.agentId),
                      )
                      .map((item) => item.tabId)
                  : [payload?.tabId];
                await Promise.all(
                  targets.map((tabId) =>
                    relayAgentPhase({ ...payload, tabId }, async () => {
                      const [tab, frame] = await Promise.all([
                        chrome.tabs.get(tabId),
                        chrome.webNavigation.getFrame({ tabId, frameId: 0 }),
                      ]);
                      return (
                        !tab.incognito &&
                        !tab.pendingUrl &&
                        !!frame?.documentId &&
                        frame.url === tab.url &&
                        (!payload.documentId || frame.documentId === payload.documentId) &&
                        /^https?:\/\//i.test(frame.url) &&
                        (await acceptSwarmUrl(frame.url)) &&
                        isCurrentPort()
                      );
                    }),
                  ),
                );
              })
              .catch(() => {});
          }
        } else if (message.type === NativeMessageType.OVERVIEW_INVALIDATED) {
          void chrome.runtime
            .sendMessage({ type: message.type, payload: message.payload })
            .catch(() => {});
        } else if (message.type === NativeMessageType.MEDIA_INSTALL_PROGRESS) {
          if (managementCallbacks.has(message.responseToRequestId)) {
            void chrome.runtime
              .sendMessage({ type: message.type, payload: message.payload })
              .catch(() => {});
          }
        } else if (message.type === NativeMessageType.MANAGEMENT_OPERATION_RESPONSE) {
          const requestId = message.responseToRequestId;
          if (typeof requestId === 'string') {
            const callback = managementCallbacks.get(requestId);
            if (callback) {
              managementCallbacks.delete(requestId);
              callback(
                message.payload ?? {
                  ok: false,
                  code: 'native_no_response',
                  error: 'BrowserPaw Native Host returned no management response.',
                },
              );
            }
          }
        } else if (message.type === NativeMessageType.SERVER_STARTED) {
          const negotiation = negotiateHostProtocolPayload(message.payload);
          if (!negotiation.ok) {
            await rejectProtocolNegotiation(negotiation);
            return;
          }
          const reportedPort = normalizePort(message.payload?.port);
          const reportedInstanceId = normalizeInstanceId(message.payload?.instanceId);
          const token = message.payload?.token;
          if (reportedPort && reportedInstanceId) {
            const confirmedInstanceId = verifiedServerInstanceIds.get(reportedPort);
            if (handshakeConfirmed && confirmedInstanceId === reportedInstanceId) {
              if (!isCurrentPort()) return;
              currentProtocolNegotiation = negotiation;
              await publishVerifiedServerStatus(reportedPort, token);
              return;
            }
            if (handshakeConfirmed) {
              handshakeConfirmed = false;
              probeRound += 1;
              probedCandidates.clear();
            }
            await verifyHandshakeCandidate(
              reportedPort,
              reportedInstanceId,
              'SERVER_STARTED',
              token,
              negotiation,
            );
          } else {
            console.warn(
              `${LOG_PREFIX} SERVER_STARTED did not include a usable instanceId; requesting server_info`,
            );
            requestServerInfoOnce();
            if (!handshakeTimeoutTimer) scheduleHandshakeWatchdog();
          }
        } else if (message.type === 'server_info_response') {
          if (message.payload) {
            const negotiation = negotiateHostProtocolPayload(message.payload);
            if (!negotiation.ok) {
              await rejectProtocolNegotiation(negotiation);
              return;
            }
            const infoPort = normalizePort(message.payload.port);
            const infoInstanceId = normalizeInstanceId(message.payload.instanceId);
            const isRunning = message.payload.isRunning === true;
            if (handshakeInfoRequestId && message.responseToRequestId === handshakeInfoRequestId) {
              handshakeInfoRequestId = null;
              if (!handshakeConfirmed && message.payload.isRunning === false) {
                scheduleHandshakeWatchdog();
                return;
              }
            }
            if (isRunning && infoPort && infoInstanceId) {
              const confirmedInstanceId = verifiedServerInstanceIds.get(infoPort);
              if (!handshakeConfirmed || confirmedInstanceId !== infoInstanceId) {
                if (handshakeConfirmed) {
                  handshakeConfirmed = false;
                  probeRound += 1;
                  probedCandidates.clear();
                }
                await verifyHandshakeCandidate(
                  infoPort,
                  infoInstanceId,
                  'server_info_response',
                  message.payload.token,
                  negotiation,
                );
                return;
              }
              if (!isCurrentPort()) return;
              currentProtocolNegotiation = negotiation;
              await publishVerifiedServerStatus(infoPort, message.payload.token);
              return;
            }
            if (!handshakeConfirmed) return;
            currentProtocolNegotiation = negotiation;
            const nextStatus = {
              isRunning: message.payload.isRunning ?? currentServerStatus.isRunning,
              port: message.payload.port ?? currentServerStatus.port,
              token: message.payload.token ?? currentServerStatus.token,
              lastUpdated: Date.now(),
            };
            await saveServerStatus(nextStatus);
            if (!isCurrentPort()) return;
            currentServerStatus = nextStatus;
            void broadcastServerStatusChange();
          }
        } else if (message.type === NativeMessageType.SERVER_STOPPED) {
          clearHandshakeTimer();
          const nextStatus: ServerStatus = {
            isRunning: false,
            port: currentServerStatus.port, // Keep last known port for reconnection
            lastUpdated: Date.now(),
            issue: 'server_stopped',
          };
          await saveServerStatus(nextStatus);
          if (!isCurrentPort()) return;
          currentServerStatus = nextStatus;
          void broadcastServerStatusChange();
          console.log(SUCCESS_MESSAGES.SERVER_STOPPED);
        } else if (
          message.type === NativeMessageType.ERROR_FROM_NATIVE_HOST ||
          message.type === NativeMessageType.ERROR
        ) {
          const errorCode = message.payload?.code;
          if (errorCode === 'protocol_incompatible' || errorCode === 'protocol_invalid') {
            const rejected = negotiateProtocol({
              channel: 'native',
              localRange: NATIVE_PROTOCOL_RANGE,
              localCapabilities: EXTENSION_NATIVE_CAPABILITIES,
              peerPayload: {
                ...(message.payload?.protocolRange
                  ? { protocolRange: message.payload.protocolRange }
                  : {}),
                negotiation: {
                  ok: false,
                  errorCode,
                  errorMessage:
                    typeof message.payload?.message === 'string'
                      ? message.payload.message
                      : 'Native host rejected protocol negotiation.',
                  hint:
                    typeof message.payload?.hint === 'string' ? message.payload.hint : undefined,
                },
              },
              legacyPeerCapabilities: LEGACY_HOST_NATIVE_CAPABILITIES,
            });
            await rejectProtocolNegotiation(rejected);
            return;
          }
          const errorMsg = message.payload?.message || message.payload || message.error || '';
          const isBenign =
            typeof errorMsg === 'string' &&
            (errorMsg.includes('already running') || errorMsg.includes('EADDRINUSE'));
          if (isBenign) {
            console.log('[NativeHost] Server notice (already running / active):', errorMsg);
          } else {
            console.error('Error from native host:', errorMsg);
          }
          // If error indicates already running or port occupied, self-heal via HTTP /ping probe immediately
          if (isBenign) {
            const targetPort = port || currentServerStatus.port || NATIVE_HOST.DEFAULT_PORT;
            if (!handshakeConfirmed) {
              requestServerInfoOnce();
              if (!handshakeTimeoutTimer) scheduleHandshakeWatchdog();
            } else {
              try {
                const isAlive = await verifyServerViaHttp(targetPort);
                if (isAlive && isCurrentPort()) {
                  await publishVerifiedServerStatus(targetPort);
                  console.log(
                    `${LOG_PREFIX} Self-healed existing running server via HTTP /ping on port ${targetPort}`,
                  );
                }
              } catch (err) {
                console.error(
                  `${LOG_PREFIX} Failed HTTP /ping self-heal probe on port ${targetPort}:`,
                  err,
                );
              }
            }
          }
        } else if (message.type === 'file_operation_response') {
          const reqId = message.responseToRequestId;
          if (reqId && fileOperationCallbacks.has(reqId)) {
            const cb = fileOperationCallbacks.get(reqId)!;
            fileOperationCallbacks.delete(reqId);
            try {
              cb(message);
            } catch (e) {
              console.error('[NativeHost] Error in file operation callback:', e);
            }
          }
          // Forward file operation response back to the requesting tool (compat fallback)
          chrome.runtime.sendMessage(message).catch(() => {
            // Ignore if no listeners
          });
        }
      };

      if (
        chunkReassembler.processMessage(rawMessage, (fullMessage) => {
          void handleMessage(fullMessage).catch((err) => {
            console.error(`${LOG_PREFIX} Error handling reassembled native message:`, err);
          });
        })
      ) {
        return;
      }
      try {
        await handleMessage(rawMessage);
      } catch (err) {
        console.error(`${LOG_PREFIX} Error handling native message:`, err);
      }
    });

    connectedPort.onDisconnect.addListener(() => {
      if (!isCurrentPort()) return;
      clearHandshakeTimer();
      const issue = nativeConnectionIssue(chrome.runtime.lastError?.message);
      console.warn(ERROR_MESSAGES.NATIVE_DISCONNECTED, issue);
      nativePort = null;
      currentProtocolNegotiation = null;
      teardownNativePort('Native host disconnected');

      // Mark server as stopped since native host disconnection means server is down
      void markServerStopped(issue);

      // Handle reconnection based on disconnect reason
      if (manualDisconnect) {
        manualDisconnect = false;
        return;
      }
      if (!autoConnectEnabled) return;
      scheduleReconnect('native_port_disconnected');
    });

    clearHandshakeTimer();
    safePostMessage(connectedPort, {
      type: NativeMessageType.START,
      payload: buildExtensionProtocolPayload(port),
    });

    // A native port that never delivers a verifiable server identity is
    // unusable. One bounded retry asks for server_info/START, then the port is
    // replaced so ensure/reconnect logic cannot remain permanently wedged.
    scheduleHandshakeWatchdog();
    // Note: Don't reset reconnect state here. Wait for SERVER_STARTED confirmation.
    // Chrome may return a Port but disconnect immediately if native host is missing.
    return true;
  } catch (error) {
    const detectedIssue = nativeConnectionIssue(error);
    const issue = detectedIssue === 'native_disconnected' ? 'host_start_failed' : detectedIssue;
    console.warn(ERROR_MESSAGES.NATIVE_CONNECTION_FAILED, issue);
    if (createdPort) {
      if (nativePort === createdPort) {
        nativePort = null;
      }
      try {
        createdPort.disconnect();
      } catch {}
    } else {
      nativePort = null;
    }
    void markServerStopped(issue);
    return false;
  }
}

/**
 * Initialize native host listeners and load initial state
 */
export const initNativeHostListener = () => {
  void restoreSwarmSession(acceptSwarmUrl);
  const initialStatus = currentServerStatus;
  // Initialize server status from storage
  loadServerStatus()
    .then((status) => {
      if (currentServerStatus !== initialStatus) return;
      currentServerStatus = { ...status, isRunning: false };
      void broadcastServerStatusChange();
    })
    .catch((error) => {
      console.error(ERROR_MESSAGES.SERVER_STATUS_LOAD_FAILED, error);
    });

  // Auto-connect on SW activation (covers SW restart after idle termination)
  void ensureNativeConnected('sw_startup').catch(() => {});

  // Opt-in local learning: restore cached settings, reconcile the tick alarm and
  // runtime content-script registration (no global script, capture is off by default).
  initLearningCapture(requestManagementOperation);
  chrome.storage.onChanged.addListener(recordCanvasRestriction);

  // Auto-connect on Chrome browser startup
  chrome.runtime.onStartup.addListener(() => {
    void ensureNativeConnected('onStartup').catch(() => {});
  });

  // Auto-connect on extension install/update
  chrome.runtime.onInstalled.addListener((details) => {
    void ensureNativeConnected('onInstalled').catch(() => {});
    if (details?.reason !== 'install') return;
    void (async () => {
      try {
        const values = await chrome.storage.local.get(['welcomeCompleted', 'welcomeAutoOpened']);
        if (values.welcomeCompleted || values.welcomeAutoOpened) return;
        await chrome.storage.local.set({ welcomeAutoOpened: true });
        await chrome.tabs?.create?.({ url: chrome.runtime.getURL('options.html?welcome=1') });
      } catch {
        // The setup page is optional; installation must still succeed.
      }
    })();
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (_sender.id !== chrome.runtime.id) return false;

    // Opt-in human learning capture. The claimed origin is ignored here: the host
    // is derived from the verified sender tab and gated again inside the native host.
    if (message?.type === LEARNING_MESSAGE_TYPES.CLICK_CANDIDATE) {
      handleClickCandidate(_sender, message);
      return false;
    }
    if (message?.type === LEARNING_MESSAGE_TYPES.SYNC) {
      const senderPage = _sender.url?.split(/[?#]/, 1)[0];
      if (_sender.frameId !== 0 || senderPage !== chrome.runtime.getURL('options.html')) {
        return false;
      }
      void syncLearningStatus();
      return false;
    }

    if (message?.type === NativeMessageType.MANAGEMENT_OPERATION) {
      const senderPage = _sender.url?.split(/[?#]/, 1)[0];
      if (_sender.frameId !== 0 || senderPage !== chrome.runtime.getURL('options.html')) {
        return false;
      }

      const action = message.payload?.action;
      if (
        typeof action === 'string' &&
        (action.startsWith('gateway_') || action.startsWith('learning.')) &&
        (_sender.tab?.incognito || chrome.extension?.inIncognitoContext)
      ) {
        sendResponse({ ok: false, code: 'forbidden' });
        return false;
      }
      if (
        action === 'overview_canvas_snapshot' ||
        action === 'site_icon_fetch' ||
        (typeof action === 'string' && action.startsWith('workflow_'))
      ) {
        if (_sender.tab?.incognito || chrome.extension?.inIncognitoContext) {
          sendResponse({ ok: false, code: 'canvas_access_denied' });
          return false;
        }
        const input = message.payload?.params;
        const revision = policyRevision;
        const request =
          action === 'overview_canvas_snapshot'
            ? canvasRequestParams(input)
            : action === 'site_icon_fetch'
              ? readAgentControl().then(({ sitePolicy }) => ({
                  domain: input?.domain,
                  sitePolicy,
                }))
              : readAgentControl().then(({ sitePolicy }) => ({ id: input?.id, sitePolicy }));
        const deny = () => sendResponse({ ok: false, code: 'canvas_access_denied' });
        void request
          .then(async (params) => {
            if (revision !== policyRevision) return deny();
            const response = await requestManagementOperation(
              action,
              params,
              action === 'workflow_resume' ? 305000 : 4500,
            );
            if (revision !== policyRevision) return deny();
            if (
              response.ok &&
              'restrictions' in params &&
              params.restrictions?.length &&
              (response.data as { restrictionsApplied?: boolean } | undefined)
                ?.restrictionsApplied === true
            ) {
              restrictionWrite = chrome.storage.local.remove(canvasRestrictionsKey);
              void restrictionWrite.catch(() => {});
            }
            sendResponse(response);
          })
          .catch(deny);
        return true;
      }
      const timeout =
        action === 'marketplace_install_media' || action === 'marketplace_uninstall_media'
          ? 300_000
          : action === 'search_execute' || action === 'webfetch_execute'
            ? 65_000
            : action === 'marketplace_install'
              ? 30_000
              : 15_000;
      dispatchManagementOperation(action, message.payload?.params, timeout, (response) => {
        if (
          response?.ok &&
          typeof action === 'string' &&
          action.startsWith('learning.') &&
          action !== 'learning.preview' &&
          !(action === 'learning.status' && message.payload?.params?.noticeOnly === true)
        ) {
          const updatedSettings = (response.data as { settings?: unknown } | undefined)?.settings;
          if (updatedSettings) {
            applyLearningSettings(updatedSettings);
          } else {
            void syncLearningStatus();
          }
        }
        sendResponse(response);
      });
      return true;
    }

    if (_sender.tab) return false;

    // Allow UI to call tools directly
    if (message && message.type === 'call_tool' && message.name) {
      beginAgentActivity();
      handleCallTool({ name: message.name, args: message.args, sessionId: message.sessionId })
        .then((res) => sendResponse({ success: true, result: res }))
        .catch((err) =>
          sendResponse({ success: false, error: err instanceof Error ? err.message : String(err) }),
        )
        .finally(() => endAgentActivity());
      return true;
    }

    const msgType = typeof message === 'string' ? message : message?.type;

    // ENSURE_NATIVE: Trigger ensure without changing autoConnectEnabled
    if (msgType === NativeMessageType.ENSURE_NATIVE) {
      const portOverride = typeof message === 'object' ? message.port : undefined;
      ensureNativeConnected('ui_ensure', portOverride)
        .then((connected) => {
          sendResponse({ success: true, connected, autoConnectEnabled });
        })
        .catch((e) => {
          sendResponse({ success: false, connected: nativePort !== null, error: String(e) });
        });
      return true;
    }

    // CONNECT_NATIVE: Explicit user connect, re-enables auto-connect
    if (msgType === NativeMessageType.CONNECT_NATIVE) {
      const portOverride = typeof message === 'object' ? message.port : undefined;
      const normalized = normalizePort(portOverride);

      (async () => {
        // Explicit user connect: re-enable auto-connect
        await setNativeAutoConnectEnabled(true);

        if (normalized) {
          // Best-effort: persist preferred port
          try {
            await chrome.storage.local.set({ [STORAGE_KEYS.NATIVE_SERVER_PORT]: normalized });
          } catch {
            // Ignore
          }
        }

        return ensureNativeConnected('ui_connect', normalized ?? undefined);
      })()
        .then((connected) => {
          sendResponse({ success: true, connected });
        })
        .catch((e) => {
          sendResponse({ success: false, connected: nativePort !== null, error: String(e) });
        });
      return true;
    }

    if (msgType === NativeMessageType.PING_NATIVE) {
      const connected = nativePort !== null;
      sendResponse({ connected, autoConnectEnabled });
      return true;
    }

    // DISCONNECT_NATIVE: Explicit user disconnect, disables auto-connect
    if (msgType === NativeMessageType.DISCONNECT_NATIVE) {
      (async () => {
        // Invalidate any in-flight ensure/handshake before awaiting storage so a
        // stale connect can never restore the port after this point.
        connectionGeneration += 1;
        ensurePromise = null;
        // Explicit user disconnect: disable auto-connect and stop reconnect loop
        await setNativeAutoConnectEnabled(false);
        clearReconnectTimer();
        clearHandshakeTimer();
        reconnectAttempts = 0;
        syncKeepaliveHold();

        if (nativePort) {
          const portToClose = nativePort;
          teardownNativePort('Native host disconnected');
          nativePort = null;
          currentProtocolNegotiation = null;
          manualDisconnect = false;
          try {
            portToClose.disconnect();
          } catch {
            // Ignore
          }
        }
        currentProtocolNegotiation = null;
        await markServerStopped('manual_disconnect');
      })()
        .then(() => {
          sendResponse({ success: true });
        })
        .catch((e) => {
          sendResponse({ success: false, error: String(e) });
        });
      return true;
    }

    if (message.type === BACKGROUND_MESSAGE_TYPES.GET_SERVER_STATUS) {
      sendResponse({
        success: true,
        ...publicConnectionStatus(),
      });
      return true;
    }

    if (message.type === BACKGROUND_MESSAGE_TYPES.REFRESH_SERVER_STATUS) {
      loadServerStatus()
        .then(async (storedStatus) => {
          currentServerStatus = storedStatus;
          if (!currentServerStatus.isRunning && nativePort) {
            const probePort = currentServerStatus.port || NATIVE_HOST.DEFAULT_PORT;
            const isAlive = await verifyServerViaHttp(probePort);
            if (isAlive) {
              currentServerStatus = {
                isRunning: true,
                port: probePort,
                lastUpdated: Date.now(),
              };
              await saveServerStatus(currentServerStatus);
              void broadcastServerStatusChange();
            }
          }
          sendResponse({
            success: true,
            ...publicConnectionStatus(),
          });
        })
        .catch((error) => {
          console.error(ERROR_MESSAGES.SERVER_STATUS_LOAD_FAILED, error);
          sendResponse({
            success: false,
            error: ERROR_MESSAGES.SERVER_STATUS_LOAD_FAILED,
            ...publicConnectionStatus(),
          });
        });
      return true;
    }

    // Forward file operation messages to native host
    if (message.type === 'forward_to_native' && message.message) {
      if (nativePort) {
        const posted = safePostMessage(nativePort, message.message);
        if (posted) {
          sendResponse({ success: true });
        } else {
          sendResponse({ success: false, error: 'Failed to post message to native host' });
        }
      } else {
        sendResponse({ success: false, error: 'Native host not connected' });
      }
      return true;
    }
  });
};
