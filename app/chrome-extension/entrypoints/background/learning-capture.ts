import {
  LEARNING_CLICK_ROLES,
  MAX_LEARNING_HOSTS,
  learningHostAllowed,
  normalizeLearningHost,
  type LearningClickRole,
  type LearningSettings,
  type ManagementAction,
  type ManagementResponseEnvelope,
} from 'chrome-mcp-shared';

/**
 * Opt-in local learning: forwards coarse human click candidates to the native
 * host, which owns the store, retention, schedule and recipe suggestions.
 *
 * The background never forwards full URLs, never captures from incognito tabs,
 * and only forwards for eligible hosts. The native host performs
 * the authoritative gate, so a stale extension cache can never leak data.
 */

export type LearningRequester = (
  action: ManagementAction,
  params?: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<ManagementResponseEnvelope>;

export const LEARNING_TICK_ALARM = 'browserpaw-learning-tick';
export const LEARNING_TICK_PERIOD_MIN = 15;

const LEARNING_SETTINGS_STORAGE_KEY = 'browserpawLearningSettings';
const CLICK_FRESHNESS_MS = 10_000;
const AGENT_ACTIVE_GRACE_MS = 1_500;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
const SCHEDULES = new Set(['off', 'nightly', 'custom']);
const RETENTIONS = new Set(['day', 'week', 'month', 'year', 'forever']);

let requester: LearningRequester | null = null;
let settings: LearningSettings | null = null;
let agentActiveUntil = 0;
let activeAgentCalls = 0;

/**
 * Marks the start of an agent-driven tool call. Human learning capture stays
 * suppressed for the entire lifetime of the call (not just a fixed window), so
 * a CDP click that lands after a long settle is never mistaken for a user click.
 * Pure in-memory; a no-op while learning is disabled (the default).
 */
export function beginAgentActivity(): void {
  if (settings !== null && !learningActive()) return;
  activeAgentCalls += 1;
  agentActiveUntil = Number.POSITIVE_INFINITY;
}

/**
 * Marks the end of an agent-driven tool call. Keeps a short grace on release so
 * trailing browser events dispatched just after the call still count as agent
 * activity. No-op when nothing was tracked (learning disabled).
 */
export function endAgentActivity(graceMs = AGENT_ACTIVE_GRACE_MS): void {
  if (activeAgentCalls === 0) return;
  activeAgentCalls -= 1;
  if (activeAgentCalls === 0) {
    agentActiveUntil =
      settings === null || learningActive() ? Date.now() + Math.max(0, graceMs) : 0;
  }
}

/**
 * One-shot grace bump for callers that cannot bracket a whole lifetime. No-op
 * while a tracked call is in flight or while learning is disabled.
 */
export function noteAgentActivity(graceMs = AGENT_ACTIVE_GRACE_MS): void {
  if ((settings !== null && !learningActive()) || activeAgentCalls > 0) return;
  agentActiveUntil = Math.max(agentActiveUntil, Date.now() + Math.max(0, graceMs));
}

export function sanitizeLearningSettings(raw: unknown): LearningSettings | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const schedule =
    typeof record.schedule === 'string' && SCHEDULES.has(record.schedule)
      ? (record.schedule as LearningSettings['schedule'])
      : 'off';
  const retention =
    typeof record.retention === 'string' && RETENTIONS.has(record.retention)
      ? (record.retention as LearningSettings['retention'])
      : 'week';
  const customTime =
    typeof record.customTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(record.customTime)
      ? record.customTime
      : '02:00';
  const hosts = Array.isArray(record.hosts)
    ? Array.from(
        new Set(
          record.hosts.map(normalizeLearningHost).filter((host): host is string => Boolean(host)),
        ),
      ).slice(0, MAX_LEARNING_HOSTS)
    : [];
  const excludedHosts =
    !hosts.length && Array.isArray(record.excludedHosts)
      ? record.excludedHosts.map(normalizeLearningHost).filter((host): host is string => !!host)
      : undefined;
  return {
    cliEnabled: record.cliEnabled === true,
    clicksEnabled: record.clicksEnabled === true,
    hosts,
    ...(excludedHosts && { excludedHosts }),
    schedule,
    customTime,
    retention,
  };
}

export interface CaptureDecisionInput {
  settings: LearningSettings | null;
  host: string | undefined;
  role: unknown;
  fingerprint: unknown;
  observedAt: unknown;
  now: number;
  agentActiveUntil: number;
  incognito: boolean;
  frameId: number;
  scheme: string;
}

export interface CapturePayload {
  host: string;
  role: LearningClickRole;
  fingerprint: string;
  observedAt: number;
}

/** Pure decision used by the background and unit tests. */
export function decideCapture(input: CaptureDecisionInput): CapturePayload | null {
  const current = input.settings;
  if (!current || !current.clicksEnabled) return null;
  if (input.incognito || input.frameId !== 0) return null;
  if (input.scheme !== 'http:' && input.scheme !== 'https:') return null;
  if (!input.host || !learningHostAllowed(current, input.host)) return null;
  if (
    typeof input.role !== 'string' ||
    !(LEARNING_CLICK_ROLES as readonly string[]).includes(input.role)
  )
    return null;
  if (typeof input.fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(input.fingerprint))
    return null;
  const observedAt = typeof input.observedAt === 'number' ? input.observedAt : Number.NaN;
  if (!Number.isFinite(observedAt) || Math.abs(input.now - observedAt) > CLICK_FRESHNESS_MS)
    return null;
  if (input.now < input.agentActiveUntil) return null;
  return {
    host: input.host,
    role: input.role as LearningClickRole,
    fingerprint: input.fingerprint,
    observedAt,
  };
}

export function handleClickCandidate(sender: chrome.runtime.MessageSender, message: unknown): void {
  if (!requester) return;
  if (sender?.id !== chrome.runtime.id) return;
  const tab = sender.tab;
  if (!tab || typeof tab.id !== 'number') return;
  // Use the sender frame URL captured at send time, not tab.url, to avoid the
  // navigation race where tab.url has already moved to the next document.
  const url = sender.url;
  if (!url) return;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  // Reject forged frame URLs when the browser reports a concrete origin.
  if (sender.origin && sender.origin !== 'null' && sender.origin !== parsed.origin) return;
  const data = message as { role?: unknown; fingerprint?: unknown; observedAt?: unknown };
  const payload = decideCapture({
    settings,
    host: parsed.hostname ? parsed.hostname.toLowerCase() : undefined,
    role: data?.role,
    fingerprint: data?.fingerprint,
    observedAt: data?.observedAt,
    now: Date.now(),
    agentActiveUntil,
    // Fail-closed: only capture when the browser explicitly reports a non-
    // incognito tab. An unknown/undefined flag is treated as incognito.
    incognito: tab.incognito !== false,
    frameId: typeof sender.frameId === 'number' ? sender.frameId : -1,
    scheme: parsed.protocol,
  });
  if (!payload) return;
  void requester('learning.capture', { ...payload }, 8_000).catch(() => {});
}

function learningActive(): boolean {
  return Boolean(settings && (settings.clicksEnabled || settings.cliEnabled));
}

function needsPeriodicTick(): boolean {
  if (!settings) return false;
  // Ticks are still needed with capture paused: scheduled learning can analyze
  // already-retained data, and a finite retention must prune expired records
  // even after both captures are disabled.
  return settings.schedule !== 'off' || settings.retention !== 'forever';
}

async function reconcileAlarm(): Promise<void> {
  const alarms = chrome.alarms;
  if (!alarms?.create || !alarms?.clear) return;
  try {
    if (!needsPeriodicTick()) {
      await alarms.clear(LEARNING_TICK_ALARM);
      return;
    }
    const existing = alarms.get ? await alarms.get(LEARNING_TICK_ALARM) : undefined;
    if (!existing || existing.periodInMinutes !== LEARNING_TICK_PERIOD_MIN) {
      await alarms.create(LEARNING_TICK_ALARM, {
        periodInMinutes: LEARNING_TICK_PERIOD_MIN,
        delayInMinutes: LEARNING_TICK_PERIOD_MIN,
      });
    }
  } catch {
    // Alarm reconciliation is best-effort; retried on the next settings change.
  }
}

const LEARNING_SCRIPT_ID = 'browserpaw-learning-click';
const LEARNING_SCRIPT_FILE = 'content-scripts/learning-click.js';

/**
 * Keeps runtime content-script registration in sync with the settings. The
 * script is only injected for eligible hosts and is fully unregistered when
 * capture is off. The content script reads the same settings key from
 * `chrome.storage.local`, so already-injected instances stop doing any work
 * (including hashing) the instant settings change.
 */
async function reconcileContentScript(): Promise<void> {
  const scripting = chrome.scripting;
  if (!scripting?.registerContentScripts) return;
  try {
    const existing =
      (await scripting.getRegisteredContentScripts?.({ ids: [LEARNING_SCRIPT_ID] })) ?? [];
    if (!settings?.clicksEnabled || (!settings.excludedHosts && !settings.hosts.length)) {
      if (existing.length) await scripting.unregisterContentScripts({ ids: [LEARNING_SCRIPT_ID] });
      return;
    }
    const definition = {
      id: LEARNING_SCRIPT_ID,
      matches: settings.excludedHosts ? ['*://*/*'] : settings.hosts.map((host) => `*://${host}/*`),
      excludeMatches: (settings.excludedHosts ?? []).flatMap((host) => [
        `*://${host}/*`,
        `*://*.${host}/*`,
      ]),
      js: [LEARNING_SCRIPT_FILE],
      allFrames: false,
      runAt: 'document_start' as const,
      persistAcrossSessions: true,
    };
    if (!existing.length) {
      await scripting.registerContentScripts([definition]);
    } else {
      await scripting.updateContentScripts([definition]);
    }
  } catch {
    // Registration is best-effort; a stale registration is reconciled on restart.
  }
}

async function persistSettings(next: LearningSettings): Promise<void> {
  try {
    await chrome.storage?.local?.set?.({ [LEARNING_SETTINGS_STORAGE_KEY]: next });
  } catch {
    // Settings persistence is best-effort; native host remains authoritative.
  }
}

export function applyLearningSettings(raw: unknown): LearningSettings | undefined {
  const next = sanitizeLearningSettings(raw);
  if (!next) return undefined;
  settings = next;
  if (!learningActive()) {
    activeAgentCalls = 0;
    agentActiveUntil = 0;
  }
  void persistSettings(next);
  void reconcileAlarm();
  void reconcileContentScript();
  return next;
}

export async function syncLearningStatus(): Promise<LearningSettings | undefined> {
  if (!requester) return undefined;
  try {
    const response = await requester('learning.status', {}, 15_000);
    if (response?.ok && response.data) {
      return applyLearningSettings((response.data as { settings?: unknown }).settings);
    }
  } catch {
    // Ignore transient native failures; retry on the next tick or explicit sync.
  }
  return undefined;
}

async function runTick(): Promise<void> {
  if (!requester) return;
  try {
    await requester('learning.tick', {}, 20_000);
  } catch {
    // The next periodic tick retries.
  }
  await syncLearningStatus();
}

/**
 * Called after the native host handshake is confirmed. Pulls authoritative
 * settings (which reconciles the alarm and content-script registration) and, if
 * a scheduled run or retention prune could be due, fires a catch-up tick so work
 * missed while the worker was asleep is performed. No-op while disconnected.
 */
export async function onNativeHandshake(): Promise<void> {
  if (!requester) return;
  await syncLearningStatus();
  if (needsPeriodicTick()) await runTick();
}

async function restoreCachedSettings(): Promise<void> {
  try {
    const stored = await chrome.storage?.local?.get?.(LEARNING_SETTINGS_STORAGE_KEY);
    const cached = stored?.[LEARNING_SETTINGS_STORAGE_KEY];
    if (!settings && cached) {
      const restored = sanitizeLearningSettings(cached);
      if (restored) settings = restored;
    }
  } catch {
    // A missing cache simply means no capture until the next explicit sync.
  }
  if (settings !== null && !learningActive()) {
    activeAgentCalls = 0;
    agentActiveUntil = 0;
  }
  void reconcileAlarm();
  void reconcileContentScript();
}

export function initLearningCapture(request: LearningRequester): void {
  requester = request;

  chrome.alarms?.onAlarm?.addListener?.((alarm) => {
    if (alarm.name === LEARNING_TICK_ALARM) void runTick();
  });

  // Status is pulled from the native host only after the handshake is verified
  // (onNativeHandshake) or in response to an explicit options change (SYNC).
  // On restart, cached settings still reconcile the alarm and content-script
  // registration until the authoritative sync lands.
  void restoreCachedSettings();
}

export const LEARNING_INTERNALS = {
  getSettings: (): LearningSettings | null => settings,
  setSettings: (next: LearningSettings | null): void => {
    settings = next;
  },
  setRequester: (next: LearningRequester | null): void => {
    requester = next;
  },
  resetAgentActivity: (): void => {
    agentActiveUntil = 0;
    activeAgentCalls = 0;
  },
};
