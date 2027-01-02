import type { BrowserInventory, TaskPage } from './browser-task-types';
import { isRecord } from './browser-task-results';

type ReadInventory = (sessionId?: string, signal?: AbortSignal) => Promise<BrowserInventory>;

const DELAYED_NAVIGATION_TIMEOUT_MS = 10_000;
const DELAYED_NAVIGATION_POLL_MS = 100;

export type EvalNavigationEvidence =
  { status: 'committed'; documentId: string; url: string } | { status: 'pending'; url: string };

export function evalNavigationEvidence(
  payload: Record<string, unknown> | null,
  tabId: number,
  frameId: unknown,
): EvalNavigationEvidence | undefined {
  if (payload?.tabId !== tabId || (frameId !== undefined && frameId !== 0)) return;
  const { navigation } = payload;
  if (!isRecord(navigation) || typeof navigation.url !== 'string' || !navigation.url) return;
  if (navigation.status === 'pending' && !/[?&#][^=&#]+=REDACTED(?:[&#]|$)/.test(navigation.url)) {
    return { status: 'pending', url: navigation.url };
  }
  if (
    navigation.status === 'committed' &&
    typeof navigation.documentId === 'string' &&
    navigation.documentId
  ) {
    return { status: 'committed', url: navigation.url, documentId: navigation.documentId };
  }
}

export function sameHttpOrigin(previousUrl: string, currentUrl: string): string | undefined {
  try {
    const previous = new URL(previousUrl);
    const current = new URL(currentUrl);
    if (
      /^https?:$/.test(previous.protocol) &&
      previous.protocol === current.protocol &&
      previous.origin === current.origin
    ) {
      return previous.origin;
    }
  } catch {
    return undefined;
  }
}

export function isInitialOpenNavigationPending(
  observed: BrowserInventory['tabs'][number] | undefined,
): boolean {
  if (!observed || observed.isAgentManaged !== true) return false;
  const pendingUrl =
    typeof observed.pendingUrl === 'string' && observed.pendingUrl.length > 0
      ? observed.pendingUrl
      : undefined;
  const blank = !observed.url || observed.url === 'about:blank';
  return Boolean(pendingUrl || blank);
}

export async function waitForInitialOpenNavigation(
  readInventory: ReadInventory,
  tabId: number,
  initial: BrowserInventory,
  sessionId: string | undefined,
  isCancelled: () => boolean,
  signal?: AbortSignal,
): Promise<BrowserInventory> {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  signal?.addEventListener('abort', forwardAbort, { once: true });
  if (signal?.aborted) controller.abort();
  const deadline = Date.now() + DELAYED_NAVIGATION_TIMEOUT_MS;
  let inventory = initial;
  let pollDelay = 50;
  try {
    while (!isCancelled() && !controller.signal.aborted) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return inventory;
      await waitForDelayedNavigationPoll(Math.min(pollDelay, remaining), controller.signal);
      pollDelay = Math.min(pollDelay * 2, 400);
      if (isCancelled() || controller.signal.aborted) return inventory;
      const read = await readInventoryBeforeDeadline(
        readInventory,
        sessionId,
        controller.signal,
        deadline,
      );
      if (read.kind === 'stopped') return inventory;
      if (read.kind === 'error') throw read.error;
      const previous = inventory.tabs.find((candidate) => candidate.tabId === tabId);
      inventory = read.inventory;
      const observed = inventory.tabs.find((candidate) => candidate.tabId === tabId);
      if (
        !observed ||
        inventory.browserInstanceId !== initial.browserInstanceId ||
        observed.browserInstanceId !== initial.browserInstanceId ||
        !observed.isAgentManaged
      ) {
        return inventory;
      }
      if (isInitialOpenNavigationPending(observed)) continue;
      // Tab and main-frame snapshots can straddle a commit. Confirm an error
      // against the same settled document before reporting it to the caller.
      if (
        !observed.navigationError ||
        (observed.status !== 'loading' &&
          previous?.navigationError &&
          previous.documentId === observed.documentId)
      ) {
        return inventory;
      }
    }
    return inventory;
  } finally {
    signal?.removeEventListener('abort', forwardAbort);
  }
}

export function isDelayedNavigationLoading(inventory: BrowserInventory, page: TaskPage): boolean {
  const observed = inventory.tabs.find((candidate) => candidate.tabId === page.tabId);
  return Boolean(
    observed &&
    inventory.browserInstanceId === page.browserInstanceId &&
    observed.browserInstanceId === page.browserInstanceId &&
    observed.documentId === page.documentId &&
    observed.status?.toLowerCase() === 'loading' &&
    // null means no uncommitted navigation; older inventories omit this field.
    observed.pendingUrl !== null,
  );
}

export async function waitForDelayedNavigation(
  readInventory: ReadInventory,
  page: TaskPage,
  initial: BrowserInventory,
  sessionId: string | undefined,
  isCancelled: () => boolean,
  signal: AbortSignal,
  evidence?: EvalNavigationEvidence,
): Promise<{
  inventory: BrowserInventory;
  stopReason?: 'timeout' | 'identityLost';
}> {
  const deadline = Date.now() + DELAYED_NAVIGATION_TIMEOUT_MS;
  let inventory = initial;
  while (!isCancelled()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { inventory, stopReason: 'timeout' };
    await waitForDelayedNavigationPoll(Math.min(DELAYED_NAVIGATION_POLL_MS, remaining), signal);
    if (isCancelled()) return { inventory };
    const read = await readInventoryBeforeDeadline(readInventory, sessionId, signal, deadline);
    if (read.kind === 'stopped') {
      return { inventory, ...(read.reason === 'timeout' ? { stopReason: 'timeout' } : {}) };
    }
    if (read.kind === 'error') throw read.error;
    inventory = read.inventory;
    const observed = inventory.tabs.find((candidate) => candidate.tabId === page.tabId);
    if (
      !observed ||
      inventory.browserInstanceId !== page.browserInstanceId ||
      observed.browserInstanceId !== page.browserInstanceId
    ) {
      return { inventory, stopReason: 'identityLost' };
    }
    if (evidence) {
      if (observed.documentId !== page.documentId) return { inventory };
      if (observed.pendingUrl && observed.pendingUrl !== evidence.url) {
        return { inventory, stopReason: 'identityLost' };
      }
    } else if (!isDelayedNavigationLoading(inventory, page)) {
      return { inventory };
    }
  }
  return { inventory };
}

async function readInventoryBeforeDeadline(
  readInventory: ReadInventory,
  sessionId: string | undefined,
  signal: AbortSignal,
  deadline: number,
): Promise<
  | { kind: 'inventory'; inventory: BrowserInventory }
  | { kind: 'stopped'; reason: 'timeout' | 'cancelled' }
  | { kind: 'error'; error: unknown }
> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { kind: 'stopped', reason: 'timeout' };
  if (signal.aborted) return { kind: 'stopped', reason: 'cancelled' };

  // Native abort waits for the dispatched result, so the deadline must race the read itself.
  const readController = new AbortController();
  const read = readInventory(sessionId, readController.signal).then(
    (inventory): { kind: 'inventory'; inventory: BrowserInventory } => ({
      kind: 'inventory',
      inventory,
    }),
    (error): { kind: 'error'; error: unknown } => ({ kind: 'error', error }),
  );
  let cleanup = () => {};
  const stopped = new Promise<{ kind: 'stopped'; reason: 'timeout' | 'cancelled' }>((resolve) => {
    const timer = setTimeout(() => {
      readController.abort();
      resolve({ kind: 'stopped', reason: 'timeout' });
    }, remaining);
    const onAbort = () => {
      readController.abort();
      resolve({ kind: 'stopped', reason: 'cancelled' });
    };
    cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([read, stopped]);
  } finally {
    cleanup();
  }
}

function waitForDelayedNavigationPoll(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}
