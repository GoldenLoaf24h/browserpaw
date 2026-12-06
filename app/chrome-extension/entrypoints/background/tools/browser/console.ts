import { createErrorResponse, type ToolCallContext, type ToolResult } from '@/common/tool-handler';
import {
  AgentSitePolicyError,
  agentSitePolicyResult,
  assertAgentSiteTab,
  type AgentSitePolicy,
} from '@/common/agent-policy';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { consoleBuffer } from './console-buffer';
import { isPopupUrl } from '@/utils/popup-guard';
import { isErrorLevel, matchesPattern } from './console-shared';
import { isSensitiveKey, sanitizeText, sanitizeValue } from '@/utils/output-sanitizer';
import { scrubUrl } from '@/utils/url-sanitizer';

const DEFAULT_MAX_MESSAGES = 100;
const MAX_REDACTION_INPUT_CHARS = 16 * 1024;

function redactConsoleText(text: string | undefined): string | undefined {
  if (typeof text !== 'string' || !text) return text;
  // Truncate before sanitization so very large log lines stay bounded; the
  // regex/Base64 scans are linear but there is no reason to walk the whole tail.
  const bounded =
    text.length > MAX_REDACTION_INPUT_CHARS ? text.slice(0, MAX_REDACTION_INPUT_CHARS) : text;
  return sanitizeText(bounded).text;
}

function redactConsoleValue(value: unknown): unknown {
  return sanitizeValue(value).value;
}

/**
 * Prepare a CDP RemoteObject console argument for redaction.
 *
 * `Runtime.consoleAPICalled` objects carry `objectId` (a live handle we must not
 * keep) and `preview.properties` shaped as `{ name, value }`. `sanitizeValue`
 * only looks at object keys, so a preview entry `{ name: 'password', value:
 * 'hunter2' }` would leak the plaintext. Strip the handle, drop `customPreview`
 * markup, and redact each previewed property by its declared name.
 */
export function sanitizeConsoleApiArg(arg: unknown): unknown {
  if (!arg || typeof arg !== 'object') return arg;
  const {
    objectId: _objectId,
    customPreview: _customPreview,
    preview,
    ...rest
  } = arg as Record<string, unknown>;
  if (preview && typeof preview === 'object') {
    const { properties, ...previewRest } = preview as Record<string, unknown>;
    if (Array.isArray(properties)) {
      (previewRest as Record<string, unknown>).properties = properties.map((property) => {
        if (!property || typeof property !== 'object') return property;
        const entry = property as Record<string, unknown>;
        const name = typeof entry.name === 'string' ? entry.name : '';
        return name && isSensitiveKey(name) ? { ...entry, value: '<redacted>' } : entry;
      });
    }
    return { ...rest, preview: previewRest };
  }
  return rest;
}

export function sanitizeConsoleApiArgs(args: unknown[]): unknown[] {
  return args.map((arg) => sanitizeConsoleApiArg(arg));
}

type ConsoleMode = 'snapshot' | 'buffer' | 'stop';

interface ConsoleToolParams {
  url?: string;
  tabId?: number;
  background?: boolean;
  windowId?: number;
  includeExceptions?: boolean;
  maxMessages?: number;
  // Additional parameters
  mode?: ConsoleMode;
  buffer?: boolean; // Alias for mode="buffer"
  clear?: boolean; // Clear before reading
  clearAfterRead?: boolean; // Clear after reading (mcp-tools.js style)
  pattern?: string;
  levels?: string[];
  onlyErrors?: boolean;
  limit?: number;
  waitMs?: number;
  durationMs?: number;
  sessionId?: string;
  sessionContext?: string;
}

interface ConsoleMessage {
  timestamp: number;
  level: string;
  text: string;
  args?: any[];
  argsSerialized?: any[];
  source?: string;
  url?: string;
  lineNumber?: number;
  stackTrace?: any;
}

interface ConsoleException {
  timestamp: number;
  text: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  stackTrace?: any;
}

interface ConsoleResult {
  success: boolean;
  message: string;
  tabId: number;
  tabUrl: string;
  tabTitle: string;
  captureStartTime: number;
  captureEndTime: number;
  totalDurationMs: number;
  messages: ConsoleMessage[];
  exceptions: ConsoleException[];
  messageCount: number;
  exceptionCount: number;
  messageLimitReached: boolean;
  droppedMessageCount: number;
  droppedExceptionCount: number;
  truncated: boolean;
}

// Helper functions

function normalizeLimit(value: unknown, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(0, n);
}

function parseRegexPattern(pattern?: string): RegExp | undefined {
  if (typeof pattern !== 'string') return undefined;
  const trimmed = pattern.trim();
  if (!trimmed) return undefined;
  // Support /pattern/flags syntax
  const match = trimmed.match(/^\/(.+)\/([gimsuy]*)$/);
  try {
    return match ? new RegExp(match[1], match[2]) : new RegExp(trimmed);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`Invalid regex pattern: ${msg}`);
  }
}

function isSelectedLevel(level: string | undefined, levels?: string[]): boolean {
  if (!levels?.length) return true;
  const normalized = String(level || '').toLowerCase();
  return levels.some((candidate) =>
    candidate === 'warn'
      ? normalized === 'warning' || normalized === 'warn'
      : candidate === normalized,
  );
}

function applyResultFilters(
  result: ConsoleResult,
  options: {
    pattern?: RegExp;
    onlyErrors?: boolean;
    levels?: string[];
    includeExceptions: boolean;
  },
): ConsoleResult {
  const { pattern, onlyErrors = false, levels, includeExceptions } = options;

  let messages = result.messages;
  if (onlyErrors) {
    messages = messages.filter((m) => isErrorLevel(m.level));
  }
  if (levels?.length)
    messages = messages.filter((message) => isSelectedLevel(message.level, levels));
  if (pattern) {
    messages = messages.filter((m) => matchesPattern(pattern, m.text || ''));
  }

  let exceptions = includeExceptions ? result.exceptions : [];
  if (includeExceptions && pattern) {
    exceptions = exceptions.filter((e) => matchesPattern(pattern, e.text || ''));
  }

  return {
    ...result,
    messages,
    exceptions,
    messageCount: messages.length,
    exceptionCount: exceptions.length,
  };
}

function isDebuggerConflictError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return msg.includes('debugger is already attached') || msg.includes('another client');
}

function formatDebuggerConflictMessage(tabId: number, originalMessage: string): string {
  return (
    `Failed to attach Chrome Debugger to tab ${tabId}: another debugger client is already attached ` +
    `(likely DevTools or another extension). Close DevTools for this tab or disable the conflicting extension, ` +
    `then retry. Original error: ${originalMessage}`
  );
}

/**
 * Tool for capturing console output from browser tabs
 */
class ConsoleTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.CONSOLE;

  async execute(args: ConsoleToolParams, context?: ToolCallContext): Promise<ToolResult> {
    const {
      url,
      tabId,
      windowId,
      background = true,
      includeExceptions = true,
      maxMessages = DEFAULT_MAX_MESSAGES,
      mode = 'snapshot',
      buffer,
      clear = false,
      clearAfterRead = false,
      pattern,
      onlyErrors = false,
      levels,
      limit,
    } = args;

    let targetTab: chrome.tabs.Tab;
    let targetTabId: number | undefined;
    let createdTab: chrome.tabs.Tab | undefined;

    // Guard against popup.html
    if (url && isPopupUrl(url)) {
      return createErrorResponse(
        'Access denied: popup.html cannot be opened or navigated to by agent code paths. Popup is reserved exclusively for user manual interaction.',
      );
    }

    // Parse regular expression
    let compiledPattern: RegExp | undefined;
    try {
      compiledPattern = parseRegexPattern(pattern);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return createErrorResponse(msg);
    }

    try {
      const sessionId = (args as any)?.sessionId || (args as any)?.sessionContext;
      if (typeof tabId === 'number') {
        // Use explicit tab
        const t = await this.tryGetTab(tabId, sessionId).catch(() => null);
        if (!t?.id) return createErrorResponse('Failed to identify target tab.');
        targetTab = t;
      } else if (url) {
        // Navigate to the specified URL (background by default)
        targetTab = await this.navigateToUrl(
          url,
          background !== false,
          windowId,
          context?.agentSitePolicy,
          (tab) => {
            createdTab = tab;
          },
        );
      } else {
        // ARCH-05: Use session TabAffinity resolution
        targetTab = await this.resolveAffinityTab({ windowId, sessionId });
      }

      if (!targetTab?.id) {
        return createErrorResponse('Failed to identify target tab.');
      }

      targetTabId = targetTab.id;
      if (context?.agentSitePolicy) {
        const current = await chrome.tabs.get(targetTabId).catch(() => undefined);
        assertAgentSiteTab(context.agentSitePolicy, current);
      }

      // Determine mode: buffer param is alias for mode="buffer"
      const resolvedMode: ConsoleMode =
        mode === 'stop' ? 'stop' : mode === 'buffer' || buffer === true ? 'buffer' : 'snapshot';

      // Calculate effective message limit
      const normalizedMaxMessages = normalizeLimit(maxMessages, DEFAULT_MAX_MESSAGES);
      const effectiveLimit =
        typeof limit === 'number'
          ? normalizeLimit(limit, normalizedMaxMessages)
          : normalizedMaxMessages;

      // Stop mode: explicitly release this tab's persistent buffer
      if (resolvedMode === 'stop') {
        const stopped = await consoleBuffer.stop(targetTabId, 'manual');
        const result = {
          success: true,
          message: stopped
            ? `Console buffer stopped for tab ${targetTabId}.`
            : `No console buffer was active for tab ${targetTabId}.`,
          tabId: targetTabId,
          tabUrl: scrubUrl(targetTab.url || ''),
          tabTitle: targetTab.title || '',
          stopped,
          isCapturing: consoleBuffer.isCapturing(targetTabId),
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          isError: false,
        };
      }

      // Buffer mode
      if (resolvedMode === 'buffer') {
        try {
          await consoleBuffer.ensureStarted(targetTabId);
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          if (isDebuggerConflictError(error)) {
            return createErrorResponse(formatDebuggerConflictMessage(targetTabId, msg));
          }
          throw error;
        }

        // Handle clear before read request
        let clearedBefore: { clearedMessages: number; clearedExceptions: number } | null = null;
        if (clear === true) {
          clearedBefore = consoleBuffer.clear(targetTabId, 'manual');
        }

        // Read buffer
        const read = consoleBuffer.read(targetTabId, {
          pattern: compiledPattern,
          onlyErrors,
          levels,
          limit: effectiveLimit,
          includeExceptions,
        });

        if (!read) {
          return createErrorResponse('Console buffer is not available for this tab.');
        }

        // Handle clear after read request (mcp-tools.js style, prevents duplicate reads)
        let clearedAfter: { clearedMessages: number; clearedExceptions: number } | null = null;
        if (clearAfterRead === true) {
          clearedAfter = consoleBuffer.clear(targetTabId, 'manual');
        }

        // Build clear summary
        let clearedSummary = '';
        if (clearedBefore) {
          clearedSummary += ` Cleared ${clearedBefore.clearedMessages} messages and ${clearedBefore.clearedExceptions} exceptions before reading.`;
        }
        if (clearedAfter) {
          clearedSummary += ` Cleared ${clearedAfter.clearedMessages} messages and ${clearedAfter.clearedExceptions} exceptions after reading.`;
        }

        const result: ConsoleResult = {
          success: true,
          message:
            `Console buffer read for tab ${targetTabId}.` +
            clearedSummary +
            ` Returned ${read.messageCount} messages and ${read.exceptionCount} exceptions.`,
          tabId: targetTabId,
          tabUrl: read.tabUrl || '',
          tabTitle: read.tabTitle || '',
          captureStartTime: read.captureStartTime,
          captureEndTime: read.captureEndTime,
          totalDurationMs: read.totalDurationMs,
          messages: read.messages as ConsoleMessage[],
          exceptions: read.exceptions as ConsoleException[],
          messageCount: read.messageCount,
          exceptionCount: read.exceptionCount,
          messageLimitReached: read.messageLimitReached,
          droppedMessageCount: read.droppedMessageCount,
          droppedExceptionCount: read.droppedExceptionCount,
          truncated:
            read.messageLimitReached ||
            read.droppedMessageCount > 0 ||
            read.droppedExceptionCount > 0 ||
            read.messages.some((entry) => entry.truncated) ||
            read.exceptions.some((entry) => entry.truncated),
        };

        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          isError: false,
        };
      }

      // Snapshot mode (one-shot capture)
      const requestedWaitMs =
        typeof args?.waitMs === 'number'
          ? args.waitMs
          : typeof (args as any)?.durationMs === 'number'
            ? (args as any).durationMs
            : 0;

      const result = await this.captureConsoleMessages(targetTabId, {
        includeExceptions,
        maxMessages: effectiveLimit,
        waitMs: requestedWaitMs,
      });

      // Apply filters
      const filtered = applyResultFilters(result, {
        pattern: compiledPattern,
        onlyErrors,
        levels,
        includeExceptions,
      });

      return {
        content: [{ type: 'text', text: JSON.stringify(filtered) }],
        isError: false,
      };
    } catch (error: unknown) {
      if (error instanceof AgentSitePolicyError)
        return agentSitePolicyResult(error, Boolean(createdTab), {
          ...(createdTab && { created: true, tabId: createdTab.id, windowId: createdTab.windowId }),
        });
      console.error('ConsoleTool: Critical error during execute:', error);
      const msg = error instanceof Error ? error.message : String(error);
      if (typeof targetTabId === 'number' && isDebuggerConflictError(error)) {
        return createErrorResponse(formatDebuggerConflictMessage(targetTabId, msg));
      }
      return createErrorResponse(`Error in ConsoleTool: ${msg}`);
    }
  }

  private async navigateToUrl(
    url: string,
    background = true,
    windowId?: number,
    policy?: AgentSitePolicy,
    onCreated?: (tab: chrome.tabs.Tab) => void,
  ): Promise<chrome.tabs.Tab> {
    if (isPopupUrl(url)) {
      throw new Error(
        'Access denied: popup.html cannot be opened or navigated to by agent code paths.',
      );
    }
    // Check if URL is already open
    const existingTabs = await chrome.tabs.query({ url });

    if (existingTabs.length > 0 && existingTabs[0]?.id) {
      const tab = existingTabs[0];
      if (policy) assertAgentSiteTab(policy, tab);
      if (background === false) {
        // Activate the existing tab only if background is explicitly false
        await chrome.tabs.update(tab.id!, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
      }
      return tab;
    } else {
      // Create new tab with the URL (default active: false to protect user focus)
      const createInfo: chrome.tabs.CreateProperties = { url, active: background === false };
      if (typeof windowId === 'number') createInfo.windowId = windowId;
      const newTab = await chrome.tabs.create(createInfo);
      onCreated?.(newTab);
      // Wait for tab to be ready
      await this.waitForTabReady(newTab.id!);
      return newTab;
    }
  }

  private static readonly TAB_READY_TIMEOUT_MS = 15000;

  private async waitForTabReady(tabId: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let timerId: ReturnType<typeof setTimeout> | undefined;
      const startTime = Date.now();

      const cleanup = () => {
        if (timerId !== undefined) {
          clearTimeout(timerId);
          timerId = undefined;
        }
      };

      const checkTab = async () => {
        try {
          if (Date.now() - startTime >= ConsoleTool.TAB_READY_TIMEOUT_MS) {
            cleanup();
            reject(
              new Error(
                `TAB_READY_TIMEOUT: tab ${tabId} did not reach complete within ${ConsoleTool.TAB_READY_TIMEOUT_MS}ms`,
              ),
            );
            return;
          }
          const tab = await chrome.tabs.get(tabId);
          if (tab.status === 'complete') {
            cleanup();
            resolve();
          } else {
            timerId = setTimeout(checkTab, 100);
          }
        } catch (error) {
          // Tab might be closed, resolve anyway
          cleanup();
          resolve();
        }
      };
      checkTab();
    });
  }

  private formatConsoleArgs(args: any[]): string {
    if (!args || args.length === 0) return '';

    return args
      .map((arg) => {
        if (arg.type === 'string') {
          return arg.value || '';
        } else if (arg.type === 'number') {
          return String(arg.value || '');
        } else if (arg.type === 'boolean') {
          return String(arg.value || '');
        } else if (arg.type === 'object') {
          return arg.description || '[Object]';
        } else if (arg.type === 'undefined') {
          return 'undefined';
        } else if (arg.type === 'function') {
          return arg.description || '[Function]';
        } else {
          return arg.description || arg.value || String(arg);
        }
      })
      .join(' ');
  }

  private async captureConsoleMessages(
    tabId: number,
    options: {
      includeExceptions: boolean;
      maxMessages: number;
      waitMs?: number;
    },
  ): Promise<ConsoleResult> {
    const { includeExceptions, maxMessages } = options;
    const startTime = Date.now();
    const messages: ConsoleMessage[] = [];
    const exceptions: ConsoleException[] = [];
    let limitReached = false;
    let droppedMessageCount = 0;
    let droppedExceptionCount = 0;

    try {
      // Get tab information
      const tab = await chrome.tabs.get(tabId);

      // Attach via shared manager
      await cdpSessionManager.attach(tabId, 'console');

      // Set up event listener to collect messages
      const collectedMessages: any[] = [];
      const collectedExceptions: any[] = [];

      const eventListener = (source: chrome.debugger.Debuggee, method: string, params?: any) => {
        if (source.tabId !== tabId) return;

        if (method === 'Log.entryAdded' && params?.entry) {
          if (collectedMessages.length < maxMessages) {
            collectedMessages.push(params.entry);
          } else {
            droppedMessageCount += 1;
            limitReached = true;
          }
        } else if (method === 'Runtime.consoleAPICalled' && params) {
          // Convert Runtime.consoleAPICalled to Log.entryAdded format
          const logEntry = {
            timestamp: params.timestamp,
            level: params.type || 'log',
            text: this.formatConsoleArgs(params.args || []),
            source: 'console-api',
            url: params.stackTrace?.callFrames?.[0]?.url,
            lineNumber: params.stackTrace?.callFrames?.[0]?.lineNumber,
            stackTrace: params.stackTrace,
            args: params.args,
          };
          if (collectedMessages.length < maxMessages) {
            collectedMessages.push(logEntry);
          } else {
            droppedMessageCount += 1;
            limitReached = true;
          }
        } else if (
          method === 'Runtime.exceptionThrown' &&
          includeExceptions &&
          params?.exceptionDetails
        ) {
          if (collectedExceptions.length < maxMessages) {
            collectedExceptions.push(params.exceptionDetails);
          } else {
            droppedExceptionCount += 1;
            limitReached = true;
          }
        }
      };

      chrome.debugger.onEvent.addListener(eventListener);

      try {
        // Enable Runtime domain first to capture console API calls and exceptions
        await cdpSessionManager.sendCommand(tabId, 'Runtime.enable');

        // Also enable Log domain to capture other log entries
        await cdpSessionManager.sendCommand(tabId, 'Log.enable');

        // PERF-03: Explicit observation window waitMs; snapshot defaults to micro-settle (50ms) instead of 2000ms hard wait
        const flushDelay =
          typeof options.waitMs === 'number' && options.waitMs > 0
            ? Math.min(options.waitMs, 30000)
            : 50;
        await new Promise((resolve) => setTimeout(resolve, flushDelay));

        // Process collected messages
        // Helper to deeply serialize console arguments when possible
        const serializeArg = async (arg: any): Promise<any> => {
          try {
            if (!arg) return arg;
            if (Object.prototype.hasOwnProperty.call(arg, 'unserializableValue')) {
              return arg.unserializableValue;
            }
            if (Object.prototype.hasOwnProperty.call(arg, 'value')) {
              return arg.value;
            }
            if (arg.objectId) {
              const resp = await cdpSessionManager.sendCommand(tabId, 'Runtime.callFunctionOn', {
                objectId: arg.objectId,
                functionDeclaration:
                  'function(maxDepth, maxProps){\n' +
                  '  const seen=new WeakSet();\n' +
                  '  function S(v,d){\n' +
                  '    try{\n' +
                  '      if(d<0) return "[MaxDepth]";\n' +
                  '      if(v===null) return null;\n' +
                  '      const t=typeof v;\n' +
                  '      if(t!=="object"){\n' +
                  '        if(t==="bigint") return v.toString()+"n";\n' +
                  '        return v;\n' +
                  '      }\n' +
                  '      if(seen.has(v)) return "[Circular]";\n' +
                  '      seen.add(v);\n' +
                  '      if(Array.isArray(v)){\n' +
                  '        const out=[];\n' +
                  '        for(let i=0;i<v.length;i++){\n' +
                  '          if(i>=maxProps){ out.push("[...truncated]"); break; }\n' +
                  '          out.push(S(v[i], d-1));\n' +
                  '        }\n' +
                  '        return out;\n' +
                  '      }\n' +
                  '      if(v instanceof Date) return {__type:"Date", value:v.toISOString()};\n' +
                  '      if(v instanceof RegExp) return {__type:"RegExp", value:String(v)};\n' +
                  '      if(v instanceof Map){\n' +
                  '        const out={__type:"Map", entries:[]}; let c=0;\n' +
                  '        for(const [k,val] of v.entries()){\n' +
                  '          if(c++>=maxProps){ out.entries.push(["[...truncated]","[...truncated]"]); break; }\n' +
                  '          out.entries.push([S(k,d-1), S(val,d-1)]);\n' +
                  '        }\n' +
                  '        return out;\n' +
                  '      }\n' +
                  '      if(v instanceof Set){\n' +
                  '        const out={__type:"Set", values:[]}; let c=0;\n' +
                  '        for(const val of v.values()){\n' +
                  '          if(c++>=maxProps){ out.values.push("[...truncated]"); break; }\n' +
                  '          out.values.push(S(val,d-1));\n' +
                  '        }\n' +
                  '        return out;\n' +
                  '      }\n' +
                  '      const out={}; let c=0;\n' +
                  '      for(const key in v){\n' +
                  '        if(c++>=maxProps){ out.__truncated__=true; break; }\n' +
                  '        try{ out[key]=S(v[key], d-1); }catch(e){ out[key]="[Thrown]"; }\n' +
                  '      }\n' +
                  '      return out;\n' +
                  '    }catch(e){ return "[Unserializable]" }\n' +
                  '  }\n' +
                  '  return S(this, maxDepth);\n' +
                  '}',
                arguments: [{ value: 3 }, { value: 100 }],
                silent: true,
                returnByValue: true,
              });
              return resp?.result?.value ?? '[Unavailable]';
            }
            return '[Unknown]';
          } catch (e) {
            return '[SerializeError]';
          }
        };

        for (const entry of collectedMessages) {
          if (messages.length >= maxMessages) {
            limitReached = true;
            break;
          }

          const message: ConsoleMessage = {
            timestamp: entry.timestamp,
            level: entry.level || 'log',
            text: redactConsoleText(entry.text || '') || '',
            source: entry.source,
            url: entry.url ? scrubUrl(entry.url) : entry.url,
            lineNumber: entry.lineNumber,
          };

          if (entry.stackTrace) {
            message.stackTrace = redactConsoleValue(entry.stackTrace);
          }

          if (entry.args && Array.isArray(entry.args)) {
            // Sanitize the CDP RemoteObjects first: strip objectId/customPreview and
            // redact preview.properties by name, then run the generic redactor.
            message.args = redactConsoleValue(sanitizeConsoleApiArgs(entry.args)) as any[];
            // Attempt deep serialization for better fidelity. Use the raw args so
            // the live objectId handles still resolve; the result is plain values.
            const serialized: any[] = [];
            for (const a of entry.args) {
              serialized.push(await serializeArg(a));
            }
            message.argsSerialized = redactConsoleValue(serialized) as any[];
          }

          messages.push(message);
        }

        // Process collected exceptions
        for (const exceptionDetails of collectedExceptions) {
          const exception: ConsoleException = {
            timestamp: Date.now(),
            text:
              redactConsoleText(
                exceptionDetails.text ||
                  exceptionDetails.exception?.description ||
                  'Unknown exception',
              ) || 'Unknown exception',
            url: exceptionDetails.url ? scrubUrl(exceptionDetails.url) : exceptionDetails.url,
            lineNumber: exceptionDetails.lineNumber,
            columnNumber: exceptionDetails.columnNumber,
          };

          if (exceptionDetails.stackTrace) {
            exception.stackTrace = redactConsoleValue(exceptionDetails.stackTrace);
          }

          exceptions.push(exception);
        }
      } finally {
        // Clean up
        chrome.debugger.onEvent.removeListener(eventListener);

        // Do not disable Runtime/Log domains if buffer mode is active for this tab
        const keepDomainsEnabled = consoleBuffer.isCapturing(tabId);
        if (!keepDomainsEnabled) {
          try {
            await cdpSessionManager.sendCommand(tabId, 'Runtime.disable');
          } catch (e) {
            console.warn(`ConsoleTool: Error disabling Runtime for tab ${tabId}:`, e);
          }

          try {
            await cdpSessionManager.sendCommand(tabId, 'Log.disable');
          } catch (e) {
            console.warn(`ConsoleTool: Error disabling Log for tab ${tabId}:`, e);
          }
        }

        try {
          await cdpSessionManager.detach(tabId, 'console');
        } catch (e) {
          console.warn(`ConsoleTool: Error detaching debugger for tab ${tabId}:`, e);
        }
      }

      const endTime = Date.now();

      // Sort messages by timestamp
      messages.sort((a, b) => a.timestamp - b.timestamp);
      exceptions.sort((a, b) => a.timestamp - b.timestamp);

      return {
        success: true,
        message: `Console capture completed for tab ${tabId}. ${messages.length} messages, ${exceptions.length} exceptions captured.`,
        tabId,
        tabUrl: scrubUrl(tab.url || ''),
        tabTitle: tab.title || '',
        captureStartTime: startTime,
        captureEndTime: endTime,
        totalDurationMs: endTime - startTime,
        messages,
        exceptions,
        messageCount: messages.length,
        exceptionCount: exceptions.length,
        messageLimitReached: limitReached,
        droppedMessageCount,
        droppedExceptionCount,
        truncated: limitReached,
      };
    } catch (error: any) {
      console.error(`ConsoleTool: Error capturing console messages for tab ${tabId}:`, error);
      throw error;
    }
  }
}

export const consoleTool = new ConsoleTool();
