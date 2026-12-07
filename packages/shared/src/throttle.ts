export interface ThrottleEvent {
  type: 'acquired' | 'delayed' | 'rejected' | 'backoff' | 'released';
  waitMs?: number;
  retryAfterMs?: number;
  inFlight: number;
  windowCount: number;
}

export interface ThrottleOptions {
  concurrency: number;
  limit: number;
  windowMs: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  observe?: (event: ThrottleEvent) => void;
}

export interface ThrottleStats {
  inFlight: number;
  queued: number;
  windowCount: number;
  backoffRemainingMs: number;
  concurrency: number;
  limit: number;
  windowMs: number;
}

export type TryRunResult<T> =
  | { accepted: true; value: T }
  | { accepted: false; reason: 'concurrency' | 'rate_limit' | 'backoff'; retryAfterMs: number };

export interface DualGateThrottle {
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  tryRun<T>(task: () => Promise<T>): Promise<TryRunResult<T>>;
  notifyBackoff(delayOrHeader: number | string | null | undefined): number;
  stats(): ThrottleStats;
}

function createAbortError(): Error {
  const err = new Error('Operation aborted');
  err.name = 'AbortError';
  return err;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return signal?.aborted ? Promise.reject(createAbortError()) : Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function parseRetryAfterMs(
  value: number | string | null | undefined,
  nowMs: number = Date.now(),
  maxMs = 300_000,
): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return 0;
    return Math.min(maxMs, Math.ceil(value));
  }
  if (typeof value !== 'string') return 0;
  const trimmed = value.trim();
  if (!trimmed) return 0;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds <= 0) return 0;
    return Math.min(maxMs, Math.ceil(seconds * 1000));
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return 0;
  const delta = parsedDate - nowMs;
  return delta > 0 ? Math.min(maxMs, Math.ceil(delta)) : 0;
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  cleanup?: () => void;
}

export class Semaphore {
  private available: number;
  private readonly waiters: Waiter[] = [];

  constructor(private readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError(`Semaphore capacity must be a positive integer, got ${capacity}`);
    }
    this.available = capacity;
  }

  get inUse(): number {
    return this.capacity - this.available;
  }

  get queued(): number {
    return this.waiters.length;
  }

  tryAcquire(): boolean {
    if (this.available > 0) {
      this.available--;
      return true;
    }
    return false;
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }
    if (this.available > 0) {
      this.available--;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject };
      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) {
            this.waiters.splice(idx, 1);
            reject(createAbortError());
          }
        };
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      next.cleanup?.();
      next.resolve();
      return;
    }
    if (this.available < this.capacity) {
      this.available++;
    }
  }
}

export function createThrottle(options: ThrottleOptions): DualGateThrottle {
  const { concurrency, limit, windowMs } = options;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`concurrency must be a positive integer, got ${concurrency}`);
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`limit must be a positive integer, got ${limit}`);
  }
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError(`windowMs must be positive, got ${windowMs}`);
  }

  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const observe = options.observe;

  const concurrencyGate = new Semaphore(concurrency);
  const windowGate = new Semaphore(1);
  const starts: number[] = [];
  let backoffUntil = 0;

  const pruneWindow = (currentMs: number): void => {
    const cutoff = currentMs - windowMs;
    while (starts.length > 0 && starts[0] <= cutoff) {
      starts.shift();
    }
  };

  const emit = (
    type: ThrottleEvent['type'],
    extra?: { waitMs?: number; retryAfterMs?: number },
  ): void => {
    if (!observe) return;
    observe({
      type,
      ...extra,
      inFlight: concurrencyGate.inUse,
      windowCount: starts.length,
    });
  };

  const waitForWindowSlot = async (signal?: AbortSignal): Promise<void> => {
    await windowGate.acquire(signal);
    try {
      for (;;) {
        if (signal?.aborted) {
          throw createAbortError();
        }
        const currentMs = now();
        pruneWindow(currentMs);
        const backoffWait = Math.max(0, backoffUntil - currentMs);
        const windowWait =
          starts.length >= limit ? Math.max(0, starts[0] + windowMs - currentMs) : 0;
        const delayMs = Math.max(backoffWait, windowWait);
        if (delayMs <= 0) {
          starts.push(currentMs);
          return;
        }
        emit('delayed', { waitMs: delayMs });
        await sleep(delayMs, signal);
      }
    } finally {
      windowGate.release();
    }
  };

  const run = async <T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    await concurrencyGate.acquire(signal);
    try {
      await waitForWindowSlot(signal);
      emit('acquired');
      return await task();
    } finally {
      concurrencyGate.release();
      emit('released');
    }
  };

  const tryRun = async <T>(task: () => Promise<T>): Promise<TryRunResult<T>> => {
    const currentMs = now();
    pruneWindow(currentMs);
    if (backoffUntil > currentMs) {
      const retryAfterMs = backoffUntil - currentMs;
      emit('rejected', { retryAfterMs });
      return { accepted: false, reason: 'backoff', retryAfterMs };
    }
    if (!concurrencyGate.tryAcquire()) {
      const retryAfterMs = starts.length > 0 ? Math.max(1, starts[0] + windowMs - currentMs) : 50;
      emit('rejected', { retryAfterMs });
      return { accepted: false, reason: 'concurrency', retryAfterMs };
    }
    if (!windowGate.tryAcquire()) {
      concurrencyGate.release();
      const retryAfterMs = starts.length > 0 ? Math.max(1, starts[0] + windowMs - currentMs) : 50;
      emit('rejected', { retryAfterMs });
      return { accepted: false, reason: 'rate_limit', retryAfterMs };
    }
    try {
      const slotMs = now();
      pruneWindow(slotMs);
      if (backoffUntil > slotMs) {
        const retryAfterMs = backoffUntil - slotMs;
        concurrencyGate.release();
        emit('rejected', { retryAfterMs });
        return { accepted: false, reason: 'backoff', retryAfterMs };
      }
      if (starts.length >= limit) {
        const retryAfterMs = Math.max(1, starts[0] + windowMs - slotMs);
        concurrencyGate.release();
        emit('rejected', { retryAfterMs });
        return { accepted: false, reason: 'rate_limit', retryAfterMs };
      }
      starts.push(slotMs);
      emit('acquired');
    } finally {
      windowGate.release();
    }

    try {
      const value = await task();
      return { accepted: true, value };
    } finally {
      concurrencyGate.release();
      emit('released');
    }
  };

  const notifyBackoff = (delayOrHeader: number | string | null | undefined): number => {
    const currentMs = now();
    const delayMs = parseRetryAfterMs(delayOrHeader, currentMs);
    if (delayMs > 0) {
      backoffUntil = Math.max(backoffUntil, currentMs + delayMs);
      emit('backoff', { retryAfterMs: delayMs });
    }
    return delayMs;
  };

  const stats = (): ThrottleStats => {
    const currentMs = now();
    pruneWindow(currentMs);
    return {
      inFlight: concurrencyGate.inUse,
      queued: concurrencyGate.queued,
      windowCount: starts.length,
      backoffRemainingMs: Math.max(0, backoffUntil - currentMs),
      concurrency,
      limit,
      windowMs,
    };
  };

  return { run, tryRun, notifyBackoff, stats };
}
