import { createThrottle, type DualGateThrottle, type ThrottleStats } from 'chrome-mcp-shared';

const GLOBAL_THROTTLE = {
  concurrency: 6,
  limit: 20,
  windowMs: 10_000,
} as const;

const HOST_THROTTLE = {
  concurrency: 2,
  limit: 6,
  windowMs: 10_000,
} as const;

export const MAX_TRACKED_HOSTS = 256;

interface HostEntry {
  throttle: DualGateThrottle;
  lastUsed: number;
}

let globalThrottle = createThrottle(GLOBAL_THROTTLE);
let overflowThrottle = createThrottle(HOST_THROTTLE);
const hostThrottles = new Map<string, HostEntry>();
let clock = 0;

export function normalizeThrottleHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function evictIdleHost(): void {
  let oldest: { host: string; entry: HostEntry } | undefined;
  for (const [host, entry] of hostThrottles) {
    const stats = entry.throttle.stats();
    if (stats.inFlight !== 0 || stats.queued !== 0) continue;
    if (!oldest || entry.lastUsed < oldest.entry.lastUsed) oldest = { host, entry };
  }
  if (oldest) hostThrottles.delete(oldest.host);
}

function hostThrottle(host: string): DualGateThrottle {
  const normalized = normalizeThrottleHost(host);
  const existing = hostThrottles.get(normalized);
  if (existing) {
    existing.lastUsed = ++clock;
    return existing.throttle;
  }
  if (hostThrottles.size >= MAX_TRACKED_HOSTS) evictIdleHost();
  if (hostThrottles.size >= MAX_TRACKED_HOSTS) return overflowThrottle;
  const throttle = createThrottle(HOST_THROTTLE);
  hostThrottles.set(normalized, { throttle, lastUsed: ++clock });
  return throttle;
}

export async function runThrottledForHost<T>(
  host: string,
  fn: () => Promise<T>,
  options: { signal?: AbortSignal; disabled?: boolean } = {},
): Promise<T> {
  if (options.disabled) return fn();
  const throttle = hostThrottle(host);
  return throttle.run(() => globalThrottle.run(fn, options.signal), options.signal);
}

export function notifyHostBackoff(host: string, retryAfterMs: number): void {
  if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return;
  hostThrottle(host).notifyBackoff(retryAfterMs);
}

export function getThrottleRegistryStats(): {
  global: ThrottleStats;
  hostCount: number;
} {
  return {
    global: globalThrottle.stats(),
    hostCount: hostThrottles.size,
  };
}

export function resetThrottleRegistry(): void {
  globalThrottle = createThrottle(GLOBAL_THROTTLE);
  overflowThrottle = createThrottle(HOST_THROTTLE);
  hostThrottles.clear();
  clock = 0;
}
