export interface OverviewInvalidationEvent {
  reason: 'ledger' | 'workflow' | 'canvas';
  revoked?: boolean;
  profileScope?: string;
  at: number;
}

type OverviewInvalidationListener = (event: OverviewInvalidationEvent) => void;

const listeners = new Set<OverviewInvalidationListener>();

export function onOverviewInvalidation(listener: OverviewInvalidationListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitOverviewInvalidation(
  event: Omit<OverviewInvalidationEvent, 'at'> & { at?: number },
): void {
  if (listeners.size === 0) return;
  const payload: OverviewInvalidationEvent = {
    reason: event.reason,
    ...(event.revoked ? { revoked: true } : {}),
    ...(event.profileScope ? { profileScope: event.profileScope } : {}),
    at: event.at ?? Date.now(),
  };
  for (const listener of listeners) {
    try {
      listener(payload);
    } catch {
      // Never fail a storage commit because a UI invalidation listener threw.
    }
  }
}
