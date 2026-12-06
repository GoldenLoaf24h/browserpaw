import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cdpSessionManager } from '../utils/cdp-session-manager';

/**
 * Wave 2 P2: a failed domain restore during session adoption must not leave
 * stale domain ref counts or a persisted tab session behind. Otherwise the
 * next attach sees domains as already enabled and never re-enables them.
 */
describe('Wave 2 CDP adopt failure cleanup', () => {
  const manager = cdpSessionManager as any;

  beforeEach(() => {
    vi.restoreAllMocks();
    manager.domainRefCounts.clear();
    manager.sessions.clear();
    manager.domainEnablesInFlight.clear();
    (chrome.runtime as any).id = 'test-extension-id';
    (chrome.debugger.detach as any).mockResolvedValue(undefined);
    (chrome.debugger.detach as any).mockClear();
  });

  afterEach(() => {
    manager.domainRefCounts.clear();
    manager.sessions.clear();
    manager.domainEnablesInFlight.clear();
    vi.restoreAllMocks();
  });

  it('drops leaked domain ref counts and the persisted tab session when adopt fails', async () => {
    manager.domainRefCounts.set(42, new Map([['DOM', 1]]));
    const store = manager.sessionStore;
    vi.spyOn(store, 'readPersistedTabSession').mockResolvedValue({
      tabId: 42,
      attachedByUs: true,
      domains: ['DOM'],
    });
    const removePersisted = vi
      .spyOn(store, 'removePersistedTabSession')
      .mockImplementation(() => {});

    (chrome.debugger.sendCommand as any).mockImplementation(
      async (_target: unknown, method: string) => {
        if (method === 'DOM.enable') throw new Error('DOM.enable failed');
        return {};
      },
    );

    await expect(
      manager.probeAndAdoptExistingSession(42, new Map([['owner', 1]]), 1),
    ).rejects.toThrow('DOM.enable failed');

    expect(manager.sessions.has(42)).toBe(false);
    expect(manager.domainRefCounts.has(42)).toBe(false);
    expect(cdpSessionManager.getDomainRefCount(42, 'DOM')).toBe(0);
    expect(removePersisted).toHaveBeenCalledWith(42);
    // The probe succeeded (this tab is attached by us), so a failed restore must
    // best-effort detach the physical debugger before dropping the ledger; leaving
    // it attached would orphan the session with no manager record to release it.
    expect(chrome.debugger.detach).toHaveBeenCalledWith({ tabId: 42 });
  });
});
