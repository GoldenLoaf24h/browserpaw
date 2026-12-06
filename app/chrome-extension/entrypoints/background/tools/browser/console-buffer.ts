import { cdpSessionManager } from '@/utils/cdp-session-manager';
import {
  diagnosticJsonWithinBudget,
  truncateDiagnosticText,
  utf8Bytes,
} from '@/utils/diagnostic-budget';
import { isErrorLevel, matchesPattern } from './console-shared';
import { sanitizeText, sanitizeValue } from '@/utils/output-sanitizer';
import { scrubUrl } from '@/utils/url-sanitizer';

/**
 * ConsoleBuffer - Persistent console log buffer manager
 *
 * Maintains a rolling buffer for each tab, continuously capturing console events.
 * Automatically clears the buffer when navigating to a new origin to avoid mixing site logs.
 */

const DEFAULT_MAX_BUFFER_MESSAGES = 2000;
const DEFAULT_MAX_BUFFER_EXCEPTIONS = 500;
const MAX_MESSAGE_BYTES = 768 * 1024;
const MAX_EXCEPTION_BYTES = 256 * 1024;
const MAX_CONSOLE_TEXT_BYTES = 8 * 1024;
const MAX_STACK_BYTES = 16 * 1024;
const MAX_PREVIEW_ARGS = 16;
const MAX_PREVIEW_FIELD_BYTES = 1024;
const MAX_REDACTION_INPUT_CHARS = 16 * 1024;

function redactConsoleText(text: string): string {
  // Bound the input before running the sanitizer; entries are already clipped to
  // MAX_CONSOLE_TEXT_BYTES, but streamed events may arrive longer.
  const bounded =
    text.length > MAX_REDACTION_INPUT_CHARS ? text.slice(0, MAX_REDACTION_INPUT_CHARS) : text;
  return sanitizeText(bounded).text;
}

function redactConsoleValue(value: unknown): unknown {
  return sanitizeValue(value).value;
}

export interface BufferedConsoleMessage {
  timestamp: number;
  level: string;
  text: string;
  args?: unknown[];
  source?: string;
  url?: string;
  lineNumber?: number;
  stackTrace?: unknown;
  truncated?: true;
}

export interface BufferedConsoleException {
  timestamp: number;
  text: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  stackTrace?: unknown;
  truncated?: true;
}

interface TabConsoleBufferState {
  tabId: number;
  tabUrl: string;
  // Raw (un-scrubbed) URL of the last observed navigation. Only used to detect
  // real URL changes for opaque origins; never emitted.
  lastUrl: string;
  tabTitle: string;
  origin: string;
  captureStartTime: number;
  messages: ConsoleEntries<BufferedConsoleMessage>;
  exceptions: ConsoleEntries<BufferedConsoleException>;
}

export interface ConsoleBufferReadOptions {
  pattern?: RegExp;
  onlyErrors?: boolean;
  levels?: string[];
  limit?: number;
  includeExceptions?: boolean;
}

export interface ConsoleBufferReadResult {
  tabId: number;
  tabUrl: string;
  tabTitle: string;
  captureStartTime: number;
  captureEndTime: number;
  totalDurationMs: number;
  messages: BufferedConsoleMessage[];
  exceptions: BufferedConsoleException[];
  totalBufferedMessages: number;
  totalBufferedExceptions: number;
  messageCount: number;
  exceptionCount: number;
  messageLimitReached: boolean;
  droppedMessageCount: number;
  droppedExceptionCount: number;
}

class ConsoleEntries<Entry extends { truncated?: true }> {
  private readonly entries = new Map<number, { entry: Entry; bytes: number }>();
  private sequence = 0;
  private bytes = 0;
  droppedCount = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  push(entry: Entry): void {
    const bytes = utf8Bytes(JSON.stringify(entry));
    if (bytes > this.maxBytes) {
      this.droppedCount++;
      return;
    }
    this.entries.set(this.sequence++, { entry, bytes });
    this.bytes += bytes;
    while (this.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.entries.delete(oldest[0]);
      this.bytes -= oldest[1].bytes;
      this.droppedCount++;
    }
  }

  read(): Entry[] {
    return Array.from(this.entries.values(), ({ entry }) => entry);
  }

  clear(): void {
    this.entries.clear();
    this.sequence = 0;
    this.bytes = 0;
    this.droppedCount = 0;
  }
}

function extractOrigin(url?: string): string {
  if (!url) return '';
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/**
 * Decide whether a tab update means the captured buffer belongs to a different
 * document. Opaque origins (origin === 'null', e.g. data:/blob: pages) must be
 * compared by their raw URL, not the scrubbed `tabUrl` output; otherwise a URL
 * carrying `?token=` is scrubbed for output and appears "new" on every update,
 * wiping the buffer on each event.
 */
export function shouldClearConsoleBufferOnNavigation(args: {
  nextOrigin: string;
  nextUrl: string;
  currentOrigin: string;
  lastUrl: string;
}): boolean {
  return (
    args.nextOrigin !== args.currentOrigin ||
    (args.nextOrigin === 'null' && args.nextUrl !== args.lastUrl)
  );
}

function formatConsoleArgs(args: unknown[]): string {
  if (!args || args.length === 0) return '';

  return args
    .map((arg: unknown) => {
      const preview = arg as Record<string, unknown>;
      if (preview.type === 'string') return safeString(preview.value);
      if (preview.type === 'number' || preview.type === 'boolean')
        return String(preview.value ?? '');
      if (preview.type === 'object') return safeString(preview.description) || '[Object]';
      if (preview.type === 'undefined') return 'undefined';
      if (preview.type === 'function') return safeString(preview.description) || '[Function]';
      return safeString(preview.description) || safeString(preview.value);
    })
    .join(' ');
}

/**
 * Extract safe preview data from CDP RemoteObject, discarding objectId to prevent memory leaks
 */
function extractArgPreviews(rawArgs: unknown[]): {
  args: Record<string, unknown>[];
  truncated: boolean;
} {
  let truncated = rawArgs.length > MAX_PREVIEW_ARGS;
  const args = rawArgs.slice(0, MAX_PREVIEW_ARGS).map((argument) => {
    const source = (argument ?? {}) as Record<string, unknown>;
    const preview: Record<string, unknown> = {};
    for (const field of [
      'type',
      'value',
      'unserializableValue',
      'description',
      'subtype',
      'className',
    ]) {
      const value = source[field];
      if (typeof value === 'string') {
        const clipped = truncateDiagnosticText(value, MAX_PREVIEW_FIELD_BYTES);
        preview[field] = clipped;
        truncated ||= clipped !== value;
      } else if (value !== undefined) {
        if (diagnosticJsonWithinBudget(value, MAX_PREVIEW_FIELD_BYTES)) preview[field] = value;
        else truncated = true;
      }
    }
    return preview;
  });
  return { args, truncated };
}

function boundEntry<Entry extends BufferedConsoleMessage | BufferedConsoleException>(
  entry: Entry,
): Entry {
  const text = truncateDiagnosticText(entry.text, MAX_CONSOLE_TEXT_BYTES);
  const url =
    entry.url === undefined ? undefined : truncateDiagnosticText(entry.url, MAX_CONSOLE_TEXT_BYTES);
  if (text !== entry.text || url !== entry.url) entry.truncated = true;
  entry.text = text;
  entry.url = url;
  if (entry.stackTrace && !diagnosticJsonWithinBudget(entry.stackTrace, MAX_STACK_BYTES)) {
    delete entry.stackTrace;
    entry.truncated = true;
  }
  return entry;
}

function safeTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return Date.now();
}

function safeString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function safeNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

class ConsoleBuffer {
  private buffers = new Map<number, TabConsoleBufferState>();
  private starting = new Map<number, Promise<void>>();
  private static instance: ConsoleBuffer | null = null;

  constructor() {
    if (ConsoleBuffer.instance) {
      return ConsoleBuffer.instance;
    }
    ConsoleBuffer.instance = this;

    chrome.debugger.onEvent.addListener(this.handleDebuggerEvent.bind(this));
    chrome.debugger.onDetach.addListener(this.handleDebuggerDetach.bind(this));
    chrome.tabs.onRemoved.addListener(this.handleTabRemoved.bind(this));
    chrome.tabs.onReplaced?.addListener((_addedTabId, removedTabId) => {
      this.handleTabRemoved(removedTabId);
    });
    chrome.tabs.onUpdated.addListener(this.handleTabUpdated.bind(this));
  }

  /**
   * Check if buffer mode capture is active for the specified tab
   */
  isCapturing(tabId: number): boolean {
    return this.buffers.has(tabId);
  }

  /**
   * Ensure buffer capture is started for the specified tab
   */
  async ensureStarted(tabId: number): Promise<void> {
    if (this.buffers.has(tabId)) return;

    const existing = this.starting.get(tabId);
    if (existing) return existing;

    const promise = this.startCapture(tabId).finally(() => {
      this.starting.delete(tabId);
    });
    this.starting.set(tabId, promise);
    return promise;
  }

  /**
   * Stop buffer capture for the specified tab.
   *
   * Idempotent: a tab with no active capture reports `false`. A start that is still
   * in flight is awaited first, so a stop issued during startup tears down the session
   * that start created instead of leaving an orphaned capture behind.
   */
  async stop(tabId: number, reason: string = 'manual'): Promise<boolean> {
    const pendingStart = this.starting.get(tabId);
    if (pendingStart) {
      await pendingStart.catch(() => {});
    }

    if (!this.buffers.has(tabId)) return false;

    await this.stopCapture(tabId, reason);
    return true;
  }

  /**
   * Clear buffer for the specified tab
   */
  clear(
    tabId: number,
    reason: string = 'manual',
  ): { clearedMessages: number; clearedExceptions: number } | null {
    const state = this.buffers.get(tabId);
    if (!state) return null;

    const clearedMessages = state.messages.size;
    const clearedExceptions = state.exceptions.size;

    state.messages.clear();
    state.exceptions.clear();
    state.captureStartTime = Date.now();

    console.log(
      `ConsoleBuffer: Cleared buffer for tab ${tabId} (reason=${reason}). ` +
        `${clearedMessages} messages, ${clearedExceptions} exceptions.`,
    );

    return { clearedMessages, clearedExceptions };
  }

  /**
   * Read buffer contents for the specified tab
   */
  read(tabId: number, options: ConsoleBufferReadOptions = {}): ConsoleBufferReadResult | null {
    const state = this.buffers.get(tabId);
    if (!state) return null;

    const { pattern, onlyErrors = false, levels, limit, includeExceptions = true } = options;

    const totalBufferedMessages = state.messages.size;
    const totalBufferedExceptions = state.exceptions.size;

    // Filter messages
    let messages = state.messages.read();
    if (onlyErrors) {
      messages = messages.filter((m) => isErrorLevel(m.level));
    }
    if (levels?.length) {
      messages = messages.filter((m) => {
        const level = (m.level || '').toLowerCase();
        return levels.some((candidate) =>
          candidate === 'warn' ? level === 'warning' || level === 'warn' : candidate === level,
        );
      });
    }
    if (pattern) {
      messages = messages.filter((m) => matchesPattern(pattern, m.text || ''));
    }

    // Sort by timestamp
    messages.sort((a, b) => a.timestamp - b.timestamp);

    // Apply limit
    let messageLimitReached = false;
    const normalizedLimit =
      typeof limit === 'number' && Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : null;
    if (normalizedLimit !== null && messages.length > normalizedLimit) {
      messageLimitReached = true;
      // Keep latest messages
      messages = messages.slice(messages.length - normalizedLimit);
    }

    // Filter exceptions
    let exceptions: BufferedConsoleException[] = [];
    if (includeExceptions) {
      exceptions = state.exceptions.read();
      if (pattern) {
        exceptions = exceptions.filter((e) => matchesPattern(pattern, e.text || ''));
      }
      exceptions.sort((a, b) => a.timestamp - b.timestamp);
    }

    const now = Date.now();

    return {
      tabId,
      tabUrl: state.tabUrl,
      tabTitle: state.tabTitle,
      captureStartTime: state.captureStartTime,
      captureEndTime: now,
      totalDurationMs: now - state.captureStartTime,
      messages,
      exceptions,
      totalBufferedMessages,
      totalBufferedExceptions,
      messageCount: messages.length,
      exceptionCount: exceptions.length,
      messageLimitReached,
      droppedMessageCount: state.messages.droppedCount,
      droppedExceptionCount: state.exceptions.droppedCount,
    };
  }

  private async startCapture(tabId: number): Promise<void> {
    const tab = await chrome.tabs.get(tabId);
    const url = tab.url || '';
    const title = tab.title || '';

    const state: TabConsoleBufferState = {
      tabId,
      tabUrl: truncateDiagnosticText(scrubUrl(url), MAX_CONSOLE_TEXT_BYTES),
      lastUrl: url,
      tabTitle: truncateDiagnosticText(title, MAX_CONSOLE_TEXT_BYTES),
      origin: extractOrigin(url),
      captureStartTime: Date.now(),
      messages: new ConsoleEntries(DEFAULT_MAX_BUFFER_MESSAGES, MAX_MESSAGE_BYTES),
      exceptions: new ConsoleEntries(DEFAULT_MAX_BUFFER_EXCEPTIONS, MAX_EXCEPTION_BYTES),
    };

    this.buffers.set(tabId, state);

    const acquiredDomains: string[] = [];

    try {
      await cdpSessionManager.attach(tabId, 'console-buffer');
      for (const domain of ['Runtime', 'Log']) {
        await cdpSessionManager.enableDomain(tabId, domain);
        acquiredDomains.push(domain);
      }
    } catch (error) {
      // Release only the domains this capture acquired; detach alone would leave
      // their reference counts held against the tab.
      for (const domain of acquiredDomains.reverse()) {
        await cdpSessionManager.disableDomain(tabId, domain).catch(() => {});
      }
      this.buffers.delete(tabId);
      await cdpSessionManager.detach(tabId, 'console-buffer').catch(() => {});
      throw error;
    }
  }

  private handleTabRemoved(tabId: number): void {
    const pendingStart = this.starting.get(tabId);
    if (pendingStart) {
      void pendingStart
        .catch(() => {})
        .finally(() => {
          void this.stopCapture(tabId, 'tab_closed');
        });
      return;
    }
    if (!this.buffers.has(tabId)) return;
    void this.stopCapture(tabId, 'tab_closed');
  }

  private handleTabUpdated(
    tabId: number,
    changeInfo: chrome.tabs.TabChangeInfo,
    tab: chrome.tabs.Tab,
  ): void {
    const state = this.buffers.get(tabId);
    if (!state) return;

    const nextUrl = changeInfo.url ?? tab.url;
    const nextTitle = tab.title;

    if (typeof nextUrl === 'string') {
      const nextOrigin = extractOrigin(nextUrl);
      // Clear buffer when the origin (or, for opaque origins, the raw URL) changes.
      if (
        shouldClearConsoleBufferOnNavigation({
          nextOrigin,
          nextUrl,
          currentOrigin: state.origin,
          lastUrl: state.lastUrl,
        })
      ) {
        this.clear(tabId, 'origin_changed');
        state.origin = nextOrigin;
      }
      state.lastUrl = nextUrl;
      state.tabUrl = truncateDiagnosticText(scrubUrl(nextUrl), MAX_CONSOLE_TEXT_BYTES);
    }

    if (typeof nextTitle === 'string') {
      state.tabTitle = truncateDiagnosticText(nextTitle, MAX_CONSOLE_TEXT_BYTES);
    }
  }

  private handleDebuggerDetach(source: chrome.debugger.Debuggee, reason: string): void {
    if (typeof source.tabId !== 'number') return;
    if (!this.buffers.has(source.tabId)) return;

    console.log(
      `ConsoleBuffer: Debugger detached from tab ${source.tabId} (reason=${reason}), cleaning up.`,
    );

    this.buffers.delete(source.tabId);
    this.starting.delete(source.tabId);
    cdpSessionManager.detach(source.tabId, 'console-buffer').catch(() => {});
  }

  private handleDebuggerEvent(
    source: chrome.debugger.Debuggee,
    method: string,
    params?: unknown,
  ): void {
    const tabId = source.tabId;
    if (typeof tabId !== 'number') return;

    const state = this.buffers.get(tabId);
    if (!state) return;

    const p = params as Record<string, unknown>;

    if (method === 'Log.entryAdded' && p?.entry) {
      const entry = p.entry as Record<string, unknown>;
      state.messages.push(
        boundEntry({
          timestamp: safeTimestamp(entry.timestamp),
          level: safeString(entry.level) || 'log',
          text: redactConsoleText(safeString(entry.text)),
          source: safeString(entry.source),
          url: scrubUrl(safeString(entry.url)),
          lineNumber: safeNumber(entry.lineNumber),
          stackTrace: redactConsoleValue(entry.stackTrace),
        }),
      );
      return;
    }

    if (method === 'Runtime.consoleAPICalled' && p) {
      const stackTrace = p.stackTrace as Record<string, unknown[]> | undefined;
      const callFrame = stackTrace?.callFrames?.[0] as Record<string, unknown> | undefined;
      const { args, truncated } = extractArgPreviews(Array.isArray(p.args) ? p.args : []);

      state.messages.push(
        boundEntry({
          timestamp: safeTimestamp(p.timestamp),
          level: safeString(p.type) || 'log',
          text: redactConsoleText(formatConsoleArgs(args)),
          source: 'console-api',
          url: scrubUrl(safeString(callFrame?.url)),
          lineNumber: safeNumber(callFrame?.lineNumber),
          stackTrace: redactConsoleValue(stackTrace),
          // Store only safe preview data to prevent memory leaks
          args: redactConsoleValue(args) as Record<string, unknown>[],
          ...(truncated ? { truncated: true as const } : {}),
        }),
      );
      return;
    }

    if (method === 'Runtime.exceptionThrown' && p?.exceptionDetails) {
      const exceptionDetails = p.exceptionDetails as Record<string, unknown>;
      const exception = exceptionDetails.exception as Record<string, unknown> | undefined;
      state.exceptions.push(
        boundEntry({
          timestamp: Date.now(),
          text: redactConsoleText(
            safeString(exceptionDetails.text) ||
              safeString(exception?.description) ||
              'Unknown exception',
          ),
          url: scrubUrl(safeString(exceptionDetails.url)),
          lineNumber: safeNumber(exceptionDetails.lineNumber),
          columnNumber: safeNumber(exceptionDetails.columnNumber),
          stackTrace: redactConsoleValue(exceptionDetails.stackTrace),
        }),
      );
    }
  }

  private async stopCapture(tabId: number, reason: string): Promise<void> {
    if (!this.buffers.has(tabId)) return;

    this.buffers.delete(tabId);
    this.starting.delete(tabId);

    // Release this capture's own domain claims. disableDomain decrements the shared
    // reference count, so a domain another tool also enabled stays physically enabled.
    for (const domain of ['Runtime', 'Log']) {
      await cdpSessionManager.disableDomain(tabId, domain).catch(() => {});
    }

    await cdpSessionManager.detach(tabId, 'console-buffer').catch(() => {});
    console.log(`ConsoleBuffer: Stopped buffer for tab ${tabId} (reason=${reason}).`);
  }
}

export const consoleBuffer = new ConsoleBuffer();
