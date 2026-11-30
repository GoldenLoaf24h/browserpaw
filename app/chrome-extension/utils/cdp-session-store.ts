const CDP_SESSION_STORAGE_KEY = 'browserpaw_cdp_sessions_v1';
export const CDP_IDLE_ALARM_PREFIX = 'browserpaw-cdp-idle-detach:';

interface PersistedTabCdpSession {
  tabId: number;
  attachedByUs: boolean;
  idleDetachAt?: number;
  domains: string[];
}

function idleAlarmName(tabId: number): string {
  return `${CDP_IDLE_ALARM_PREFIX}${tabId}`;
}

function getCdpSessionStorage(): chrome.storage.SessionStorageArea | null {
  if (
    typeof chrome !== 'undefined' &&
    typeof chrome.storage?.session?.get === 'function' &&
    typeof chrome.storage?.session?.set === 'function'
  ) {
    return chrome.storage.session;
  }
  return null;
}

export class CdpSessionStore {
  private storageWriteQueue: Promise<void> = Promise.resolve();
  private idleDeadlines = new Map<number, number>();

  deadline(tabId: number): number | undefined {
    return this.idleDeadlines.get(tabId);
  }

  scheduleIdleDetachAlarm(tabId: number, whenMs: number): void {
    this.idleDeadlines.set(tabId, whenMs);
    if (typeof chrome !== 'undefined' && typeof chrome.alarms?.create === 'function') {
      try {
        void Promise.resolve(chrome.alarms.create(idleAlarmName(tabId), { when: whenMs })).catch(
          () => {},
        );
      } catch {}
    }
  }

  clearIdleDetachAlarm(tabId: number): void {
    this.idleDeadlines.delete(tabId);
    if (typeof chrome !== 'undefined' && typeof chrome.alarms?.clear === 'function') {
      try {
        void Promise.resolve(chrome.alarms.clear(idleAlarmName(tabId))).catch(() => {});
      } catch {}
    }
  }

  private queueStorageUpdate(
    updater: (records: Record<string, PersistedTabCdpSession>) => void,
  ): Promise<void> {
    const storage = getCdpSessionStorage();
    if (!storage) return Promise.resolve();
    const next = this.storageWriteQueue
      .catch(() => {})
      .then(async () => {
        const currentStorage = getCdpSessionStorage();
        if (!currentStorage) return;
        const stored: Record<string, unknown> = await currentStorage
          .get(CDP_SESSION_STORAGE_KEY)
          .catch(() => ({}) as Record<string, unknown>);
        const raw = stored?.[CDP_SESSION_STORAGE_KEY];
        const records: Record<string, PersistedTabCdpSession> =
          raw && typeof raw === 'object'
            ? { ...(raw as Record<string, PersistedTabCdpSession>) }
            : {};
        updater(records);
        await currentStorage.set({ [CDP_SESSION_STORAGE_KEY]: records }).catch(() => {});
      });
    this.storageWriteQueue = next.catch(() => {});
    return next;
  }

  persistTabSession(tabId: number, domains: string[], idleDetachAt?: number): void {
    void this.queueStorageUpdate((records) => {
      records[String(tabId)] = {
        tabId,
        attachedByUs: true,
        ...(typeof idleDetachAt === 'number' ? { idleDetachAt } : {}),
        domains,
      };
    });
  }

  removePersistedTabSession(tabId: number): void {
    void this.queueStorageUpdate((records) => {
      delete records[String(tabId)];
    });
  }

  async readPersistedSessions(): Promise<Record<string, PersistedTabCdpSession>> {
    const storage = getCdpSessionStorage();
    if (!storage) return {};
    try {
      const stored = await storage.get(CDP_SESSION_STORAGE_KEY);
      const raw = stored?.[CDP_SESSION_STORAGE_KEY];
      if (raw && typeof raw === 'object') {
        return raw as Record<string, PersistedTabCdpSession>;
      }
    } catch {}
    return {};
  }

  async readPersistedTabSession(tabId: number): Promise<PersistedTabCdpSession | undefined> {
    const records = await this.readPersistedSessions();
    const entry = records[String(tabId)];
    if (!entry || typeof entry !== 'object' || entry.tabId !== tabId) return undefined;
    return entry;
  }
}
