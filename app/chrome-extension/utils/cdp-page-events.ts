export interface CdpPendingDialogInfo {
  dialogId: string;
  type: string;
  message: string;
  defaultPrompt: string;
  openedAtMs: number;
  sessionId?: string;
}

type DialogSource = string | undefined;

interface PendingDialogEntry extends CdpPendingDialogInfo {
  sequence: number;
}

interface DialogBucket {
  dialogs: PendingDialogEntry[];
}

export class CdpPageEvents {
  private dialogStates = new Map<number, Map<DialogSource, DialogBucket>>();
  private dialogSequence = 0;
  private inFlightRequests = new Map<number, Map<string, number>>();

  handle(
    tabId: number,
    source: chrome.debugger.Debuggee & { sessionId?: string },
    method: string,
    params: any,
  ): void {
    if (method === 'Page.javascriptDialogOpening') {
      const sessionId = source?.sessionId || undefined;
      let tabDialogs = this.dialogStates.get(tabId);
      if (!tabDialogs) {
        tabDialogs = new Map();
        this.dialogStates.set(tabId, tabDialogs);
      }
      let bucket = tabDialogs.get(sessionId);
      if (!bucket) {
        bucket = { dialogs: [] };
        tabDialogs.set(sessionId, bucket);
      }
      const sequence = ++this.dialogSequence;
      bucket.dialogs.push({
        dialogId: `dialog-${tabId}-${sequence}`,
        sequence,
        type: String(params?.type || 'alert'),
        message: String(params?.message || ''),
        defaultPrompt: String(params?.defaultPrompt || ''),
        openedAtMs: Date.now(),
        sessionId,
      });
    } else if (method === 'Page.javascriptDialogClosed') {
      const eventSessionId = source?.sessionId || undefined;
      const tabDialogs = this.dialogStates.get(tabId);
      const bucket = tabDialogs?.get(eventSessionId);
      if (bucket?.dialogs.length) {
        bucket.dialogs.shift();
      }
      if (bucket?.dialogs.length === 0) {
        tabDialogs?.delete(eventSessionId);
      }
      if (tabDialogs?.size === 0) {
        this.dialogStates.delete(tabId);
      }
    } else if (method === 'Network.requestWillBeSent' && !source?.sessionId) {
      const reqId = params?.requestId;
      if (reqId) {
        let reqMap = this.inFlightRequests.get(tabId);
        if (!reqMap) {
          reqMap = new Map<string, number>();
          this.inFlightRequests.set(tabId, reqMap);
        }
        reqMap.set(String(reqId), Date.now());
      }
    } else if (
      (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') &&
      !source?.sessionId
    ) {
      const reqId = params?.requestId;
      if (reqId) {
        this.inFlightRequests.get(tabId)?.delete(String(reqId));
      }
    } else if (method === 'Page.frameNavigated' && !source?.sessionId && !params?.frame?.parentId) {
      this.inFlightRequests.delete(tabId);
    }
  }

  clearFrameDialogs(tabId: number, sessionIds: ReadonlySet<string>): void {
    if (sessionIds.size === 0) return;
    const tabDialogs = this.dialogStates.get(tabId);
    for (const sessionId of sessionIds) {
      tabDialogs?.delete(sessionId);
    }
    if (tabDialogs?.size === 0) this.dialogStates.delete(tabId);
  }

  hasPendingDialog(tabId: number): boolean {
    return this.dialogStates.has(tabId);
  }

  getPendingDialog(tabId: number): CdpPendingDialogInfo | undefined {
    const dialogs = this.getPendingDialogs(tabId);
    return dialogs[dialogs.length - 1];
  }

  getPendingDialogs(tabId: number): CdpPendingDialogInfo[] {
    const tabDialogs = this.dialogStates.get(tabId);
    if (!tabDialogs) return [];
    return Array.from(tabDialogs.values())
      .flatMap((bucket) => bucket.dialogs)
      .sort((a, b) => a.sequence - b.sequence)
      .map(({ sequence: _sequence, ...dialog }) => dialog);
  }

  clearPendingDialog(tabId: number, dialogId?: string): void {
    const tabDialogs = this.dialogStates.get(tabId);
    if (!tabDialogs) return;
    if (!dialogId) {
      this.dialogStates.delete(tabId);
      return;
    }
    for (const [sessionId, bucket] of tabDialogs) {
      bucket.dialogs = bucket.dialogs.filter((dialog) => dialog.dialogId !== dialogId);
      if (bucket.dialogs.length === 0) tabDialogs.delete(sessionId);
    }
    if (tabDialogs.size === 0) this.dialogStates.delete(tabId);
  }

  getInFlightRequests(tabId: number): Set<string> {
    const m = this.inFlightRequests.get(tabId);
    return m ? new Set(m.keys()) : new Set();
  }

  hasInFlightRequests(tabId: number): boolean {
    const s = this.inFlightRequests.get(tabId);
    if (!s || s.size === 0) return false;
    const now = Date.now();
    for (const [id, start] of s.entries()) {
      if (now - start > 5000) {
        s.delete(id);
      }
    }
    return s.size > 0;
  }

  clearInFlightRequests(tabId: number): void {
    this.inFlightRequests.delete(tabId);
  }

  describePendingDialog(tabId: number): string {
    const d = this.getPendingDialog(tabId);
    if (!d) return '';
    return ` [dialog open: ${d.type} "${d.message}"]`;
  }
}
