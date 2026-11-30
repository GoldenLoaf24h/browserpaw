export interface CdpFrameSessionInfo {
  sessionId: string;
  targetId: string;
  parentSessionId?: string;
}

interface FrameSessionState extends CdpFrameSessionInfo {
  initialized: boolean;
  setup?: Promise<void>;
}

interface FrameSessionConnection {
  getTabEpoch(tabId: number): number;
  isAttached(tabId: number): boolean;
  sendDebuggerCommand(
    tabId: number,
    method: string,
    params: object,
    timeoutMs: number,
  ): Promise<unknown>;
  sendFrameCommandRaw(
    tabId: number,
    sessionId: string,
    method: string,
    params: object,
    timeoutMs: number,
  ): Promise<unknown>;
}

export class CdpFrameSessions {
  private frameSessions = new Map<number, Map<string, FrameSessionState>>();
  private autoAttachEnabledTabs = new Set<number>();
  private autoAttachInFlight = new Map<number, Promise<void>>();
  private pendingChildSetups = new Map<number, Set<Promise<void>>>();
  private childSetupErrors = new Map<number, Error>();

  constructor(private readonly connection: FrameSessionConnection) {}

  clear(tabId: number): void {
    this.frameSessions.delete(tabId);
    this.autoAttachEnabledTabs.delete(tabId);
    this.autoAttachInFlight.delete(tabId);
    this.pendingChildSetups.delete(tabId);
    this.childSetupErrors.delete(tabId);
  }

  private trackChildSetup(tabId: number, setupPromise: Promise<void>): void {
    let setups = this.pendingChildSetups.get(tabId);
    if (!setups) {
      setups = new Set<Promise<void>>();
      this.pendingChildSetups.set(tabId, setups);
    }
    setups.add(setupPromise);
    // Suppress unhandled rejection warning while pending child setups are being drained by ensureFrameSessions
    setupPromise.catch(() => {});
    setupPromise.finally(() => {
      setups?.delete(setupPromise);
    });
  }

  handleAttached(
    tabId: number,
    source: chrome.debugger.Debuggee & { sessionId?: string },
    params: any,
  ): void {
    const childSessionId = params?.sessionId;
    const targetInfo = params?.targetInfo;
    const parentSessionId = source?.sessionId || undefined;
    const currentEpoch = this.connection.getTabEpoch(tabId);

    const isRootDirect = !parentSessionId;
    const rootAllowed =
      isRootDirect && (this.autoAttachEnabledTabs.has(tabId) || this.autoAttachInFlight.has(tabId));
    const childAllowed =
      !isRootDirect && Boolean(this.frameSessions.get(tabId)?.has(parentSessionId));

    if (
      childSessionId &&
      targetInfo &&
      this.connection.isAttached(tabId) &&
      (rootAllowed || childAllowed)
    ) {
      this.recordFrameSession(tabId, {
        sessionId: childSessionId,
        targetId: targetInfo.targetId,
        parentSessionId,
      });

      if (targetInfo.type === 'iframe')
        this.initializeFrameSession(tabId, childSessionId, currentEpoch);
      else this.frameSessions.get(tabId)!.get(childSessionId)!.initialized = true;
    }
  }

  handleDetached(tabId: number, detachedSessionId: string | undefined): Set<string> {
    const detachedSessions = new Set<string>();
    if (detachedSessionId && this.frameSessions.get(tabId)?.has(detachedSessionId)) {
      for (const sessionId of this.removeFrameSessionRecursively(tabId, detachedSessionId)) {
        detachedSessions.add(sessionId);
      }
    }
    if (detachedSessionId) detachedSessions.add(detachedSessionId);
    return detachedSessions;
  }

  has(tabId: number, sessionId: string): boolean {
    return this.frameSessions.get(tabId)?.has(sessionId) === true;
  }

  list(tabId: number): CdpFrameSessionInfo[] {
    return Array.from(this.frameSessions.get(tabId)?.values() || []).map(
      ({ sessionId, targetId, parentSessionId }) => ({ sessionId, targetId, parentSessionId }),
    );
  }

  private recordFrameSession(tabId: number, info: CdpFrameSessionInfo): void {
    if (!this.connection.isAttached(tabId)) return;
    let tabSessions = this.frameSessions.get(tabId);
    if (!tabSessions) {
      tabSessions = new Map<string, FrameSessionState>();
      this.frameSessions.set(tabId, tabSessions);
    }
    tabSessions.set(info.sessionId, { ...info, initialized: false });
  }

  private initializeFrameSession(tabId: number, sessionId: string, epoch: number): void {
    const state = this.frameSessions.get(tabId)?.get(sessionId);
    if (!state || state.initialized || state.setup) return;
    const isCurrent = () =>
      this.connection.getTabEpoch(tabId) === epoch &&
      this.frameSessions.get(tabId)?.get(sessionId) === state;
    const setup = (async () => {
      try {
        await this.connection.sendFrameCommandRaw(tabId, sessionId, 'Page.enable', {}, 3000);
        if (!isCurrent()) return;
        await this.connection.sendFrameCommandRaw(
          tabId,
          sessionId,
          'Target.setAutoAttach',
          {
            autoAttach: true,
            waitForDebuggerOnStart: false,
            flatten: true,
            filter: [{ type: 'iframe', exclude: false }],
          },
          3000,
        );
        if (isCurrent()) state.initialized = true;
      } catch (error: any) {
        // Keep the attached child available for a later discovery attempt.
        if (isCurrent()) this.childSetupErrors.set(tabId, error);
      } finally {
        state.setup = undefined;
      }
    })();
    state.setup = setup;
    this.trackChildSetup(tabId, setup);
  }

  private removeFrameSessionRecursively(tabId: number, rootSessionId: string): Set<string> {
    const tabSessions = this.frameSessions.get(tabId);
    if (!tabSessions) return new Set();

    const toRemove = new Set<string>([rootSessionId]);
    let added = true;
    while (added) {
      added = false;
      for (const [sId, info] of tabSessions.entries()) {
        if (!toRemove.has(sId) && info.parentSessionId && toRemove.has(info.parentSessionId)) {
          toRemove.add(sId);
          added = true;
        }
      }
    }
    for (const sId of toRemove) {
      tabSessions.delete(sId);
    }
    return toRemove;
  }

  async ensure(tabId: number): Promise<CdpFrameSessionInfo[]> {
    const startEpoch = this.connection.getTabEpoch(tabId);

    if (!this.autoAttachEnabledTabs.has(tabId)) {
      let inflight = this.autoAttachInFlight.get(tabId);
      if (!inflight) {
        inflight = (async () => {
          await this.connection.sendDebuggerCommand(
            tabId,
            'Target.setAutoAttach',
            {
              autoAttach: true,
              waitForDebuggerOnStart: false,
              flatten: true,
              filter: [{ type: 'iframe', exclude: false }],
            },
            3000,
          );
          if (this.connection.getTabEpoch(tabId) === startEpoch) {
            this.autoAttachEnabledTabs.add(tabId);
          }
        })().finally(() => {
          this.autoAttachInFlight.delete(tabId);
        });
        this.autoAttachInFlight.set(tabId, inflight);
      }
      await inflight;
    }

    if (!this.childSetupErrors.has(tabId)) {
      for (const session of this.frameSessions.get(tabId)?.values() || []) {
        this.initializeFrameSession(tabId, session.sessionId, startEpoch);
      }
    }

    // Drain all pending child setups recursively within this epoch
    while (true) {
      if (this.connection.getTabEpoch(tabId) !== startEpoch) {
        throw new Error(`Tab ${tabId} detached or restarted during ensureFrameSessions`);
      }
      if (this.childSetupErrors.has(tabId)) {
        const err = this.childSetupErrors.get(tabId)!;
        this.childSetupErrors.delete(tabId);
        throw err;
      }
      const pending = Array.from(this.pendingChildSetups.get(tabId) || []);
      if (pending.length === 0) {
        await Promise.resolve();
        if (this.childSetupErrors.has(tabId)) {
          const err = this.childSetupErrors.get(tabId)!;
          this.childSetupErrors.delete(tabId);
          throw err;
        }
        const recheck = Array.from(this.pendingChildSetups.get(tabId) || []);
        if (recheck.length === 0) break;
        continue;
      }
      // Fail-fast on any partial setup failure (no incomplete success)
      await Promise.all(pending);
    }

    const tabSessions = this.frameSessions.get(tabId);
    if (!tabSessions || tabSessions.size === 0) return [];
    return Array.from(tabSessions.values()).map(({ sessionId, targetId, parentSessionId }) => ({
      sessionId,
      targetId,
      parentSessionId,
    }));
  }
}
