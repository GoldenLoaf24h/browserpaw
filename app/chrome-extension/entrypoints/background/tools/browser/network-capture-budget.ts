import { diagnosticJsonWithinBudget, utf8Bytes } from '@/utils/diagnostic-budget';

export const MAX_REQUEST_BODY_BYTES = 16 * 1024;
export const MAX_NETWORK_TEXT_BYTES = 8 * 1024;
const MAX_HEADERS_BYTES = 8 * 1024;
const MAX_TERMINAL_RESULTS = 10;
const MAX_TERMINAL_BYTES = 16 * 1024 * 1024;
const TERMINAL_RESULT_TTL_MS = 5 * 60 * 1000;

interface HeaderField {
  name: string;
  value?: string;
}

export function captureHeaders(fields: Iterable<HeaderField>): {
  headers: Record<string, string>;
  truncated: boolean;
} {
  const kept = new Map<string, string>();
  let bytes = 2;
  let truncated = false;
  for (const { name, value } of fields) {
    const remaining = MAX_HEADERS_BYTES - bytes;
    const pair = diagnosticJsonWithinBudget([name, value ?? ''], remaining);
    if (!pair) {
      truncated = true;
      break;
    }
    bytes += utf8Bytes(pair);
    kept.set(name, value ?? '');
  }
  return { headers: Object.fromEntries(kept), truncated };
}

interface TerminalCapture {
  requests: unknown[];
  requestCount?: number;
  capturedCount?: number;
  filteredOutCount?: number;
  limitDroppedCount?: number;
  requestLimitReached?: boolean;
}

export class NetworkTerminalResults {
  private readonly entries = new Map<
    number,
    { result: TerminalCapture; bytes: number; expiresAt: number }
  >();
  private bytes = 0;
  private alarmAt: number | undefined;

  constructor(private readonly alarmName: string) {
    chrome.alarms?.onAlarm?.addListener((alarm) => {
      if (alarm.name !== this.alarmName) return;
      this.alarmAt = undefined;
      this.prune();
    });
  }

  set(tabId: number, result: TerminalCapture): boolean {
    this.remove(tabId);
    const json = diagnosticJsonWithinBudget(result, MAX_TERMINAL_BYTES);
    if (!json) {
      this.prune();
      return false;
    }

    const bytes = utf8Bytes(json);
    this.entries.set(tabId, { result, bytes, expiresAt: Date.now() + TERMINAL_RESULT_TTL_MS });
    this.bytes += bytes;
    this.prune();
    return this.entries.has(tabId);
  }

  get(tabId: number): TerminalCapture | undefined {
    this.prune();
    return this.entries.get(tabId)?.result;
  }

  take(tabId: number): TerminalCapture | undefined {
    const result = this.get(tabId);
    this.delete(tabId);
    return result;
  }

  keys(): IterableIterator<number> {
    this.prune();
    return this.entries.keys();
  }

  delete(tabId: number): void {
    this.remove(tabId);
    this.prune();
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
    this.scheduleExpiry();
  }

  private remove(tabId: number): void {
    const previous = this.entries.get(tabId);
    if (!previous) return;
    this.entries.delete(tabId);
    this.bytes -= previous.bytes;
  }

  private prune(): void {
    const now = Date.now();
    for (const [tabId, { expiresAt }] of this.entries) {
      if (
        expiresAt > now &&
        this.entries.size <= MAX_TERMINAL_RESULTS &&
        this.bytes <= MAX_TERMINAL_BYTES
      ) {
        break;
      }
      this.remove(tabId);
    }
    this.scheduleExpiry();
  }

  private scheduleExpiry(): void {
    const expiresAt = this.entries.values().next().value?.expiresAt;
    if (expiresAt === this.alarmAt || !chrome.alarms) return;
    this.alarmAt = expiresAt;
    const scheduled =
      expiresAt === undefined
        ? chrome.alarms.clear(this.alarmName)
        : chrome.alarms.create(this.alarmName, { when: expiresAt });
    void Promise.resolve(scheduled).catch(() => {});
  }
}
