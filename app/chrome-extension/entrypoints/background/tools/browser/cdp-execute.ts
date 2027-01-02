import { assertTaskDomainUrl, type TaskDomainPolicy } from 'chrome-mcp-shared';
import { assertAgentSiteUrl, readAgentControl, type AgentSitePolicy } from '@/common/agent-policy';
import { createErrorResponse, type ToolCallContext, type ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { cdpSessionManager, isReadOnlyCdpMethod } from '@/utils/cdp-session-manager';
import { tabFaviconManager } from './tab-favicon';
import { tabGroupManager } from './tab-group-manager';

let cdpExecuteLeaseSequence = 0;

interface SpecificTargetLease {
  refCount: number;
  attachedByUs: boolean;
}

const specificTargetLeases = new Map<string, SpecificTargetLease>();
const specificTargetQueues = new Map<string, Promise<void>>();

interface CdpPolicyContext {
  active: boolean;
  sitePolicy?: AgentSitePolicy;
  domainPolicy?: TaskDomainPolicy;
}

async function serializeSpecificTarget<T>(targetId: string, op: () => Promise<T>): Promise<T> {
  const previous = specificTargetQueues.get(targetId) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  specificTargetQueues.set(targetId, current);
  try {
    await previous.catch(() => {});
    return await op();
  } finally {
    release();
    if (specificTargetQueues.get(targetId) === current) {
      specificTargetQueues.delete(targetId);
    }
  }
}

async function isTargetManagedBySessionManager(targetId: string): Promise<boolean> {
  if (typeof chrome === 'undefined' || typeof chrome.debugger?.getTargets !== 'function') {
    return false;
  }
  try {
    const targets = await chrome.debugger.getTargets();
    const match = Array.isArray(targets)
      ? targets.find((entry) => {
          const candidate = entry as chrome.debugger.TargetInfo & { targetId?: string };
          return candidate.id === targetId || candidate.targetId === targetId;
        })
      : undefined;
    return typeof match?.tabId === 'number' && cdpSessionManager.isAttached(match.tabId);
  } catch {
    return false;
  }
}

export const BLOCKED_CDP_METHODS = new Set([
  'Browser.close',
  'Browser.crash',
  'Browser.crashGpuProcess',
  'Browser.setDownloadBehavior',
  'DOM.setFileInputFiles',
  'Page.setDownloadBehavior',
  'Target.disposeBrowserContext',
]);

/**
 * When a BrowserPaw site policy or a task domain policy is active, raw CDP must
 * not become a policy bypass. These commands operate on browser-wide state or
 * on origins other than the verified target tab.
 */
const POLICY_BLOCKED_METHOD_PATTERNS: RegExp[] = [
  /^Browser\./,
  /^Target\.(?!getTargets$)/,
  /^SystemInfo\./,
  /^ServiceWorker\./,
  /^BackgroundService\./,
  /^DOMStorage\./,
  /^CacheStorage\./,
  /^IndexedDB\./,
  /^Storage\./,
  /^WebAuthn\./,
  /^Fetch\./,
];

const POLICY_BLOCKED_NETWORK_METHODS = new Set([
  'Network.getAllCookies',
  'Network.getCookies',
  'Network.setCookie',
  'Network.setCookies',
  'Network.deleteCookies',
  'Network.clearBrowserCookies',
  'Network.clearBrowserCache',
]);

const POLICY_CONTEXT_SENSITIVE_METHODS = new Set([
  'Runtime.compileScript',
  'Runtime.callFunctionOn',
  'Runtime.evaluate',
  'Runtime.runScript',
  'Runtime.addBinding',
]);

// Commands whose destination/history entry cannot be verified against the
// active policy, so they are refused outright.
const POLICY_UNVERIFIABLE_DESTINATION_METHODS = new Set([
  'Page.navigateToHistoryEntry',
  'Page.goBack',
  'Page.goForward',
]);

// Commands that inject or execute code in a (possibly future or cross-frame)
// document, bypassing the verified execution-context check.
const POLICY_SCRIPT_INJECTION_METHODS = new Set([
  'Page.addScriptToEvaluateOnNewDocument',
  'Page.setDocumentContent',
  'Page.createIsolatedWorld',
  'Runtime.callFunctionOn',
  'Runtime.evaluate',
  'Runtime.runScript',
  'Runtime.compileScript',
]);

function isPolicyBlockedMethod(method: string): boolean {
  if (POLICY_BLOCKED_NETWORK_METHODS.has(method)) return true;
  return POLICY_BLOCKED_METHOD_PATTERNS.some((pattern) => pattern.test(method));
}

/**
 * Keep only http(s) targets whose URL the active policy permits. Non-http
 * targets (workers, extensions, about: pages) have no verifiable site and are
 * dropped while a policy is active, preventing hidden-tab enumeration.
 */
function targetAllowedByPolicy(policy: CdpPolicyContext, target: { url?: string }): boolean {
  const url = target?.url;
  if (typeof url !== 'string') return false;
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return false;
  }
  if (protocol !== 'http:' && protocol !== 'https:') return false;
  try {
    if (policy.sitePolicy) assertAgentSiteUrl(policy.sitePolicy, url);
    if (policy.domainPolicy) assertTaskDomainUrl(policy.domainPolicy, url);
    return true;
  } catch {
    return false;
  }
}

function hasUnverifiedExecutionContext(params: Record<string, unknown>): boolean {
  return (
    params.contextId !== undefined ||
    params.executionContextId !== undefined ||
    params.uniqueContextId !== undefined
  );
}

export interface CdpExecuteTarget {
  tabId?: number;
  targetId?: string;
  sessionId?: string;
}

export interface CdpExecuteParams {
  tabId?: number;
  target?: CdpExecuteTarget;
  method: string;
  params?: Record<string, unknown>;
  timeoutMs?: number;
  preserveDebuggerOnTimeout?: boolean;
  preserveDebugger?: boolean;
  sessionId?: string;
  sessionContext?: string;
}

/**
 * Industrial-grade raw Chrome DevTools Protocol (CDP) execution tool.
 *
 * Implements 1:1 architecture parity with ChatGPT official extension (Kf.executeCdp + mg engine):
 * 1. Target Polymorphic Routing: handles tabId, iframe targetId, and session-level targets.
 * 2. Target.getTargets Interception: maps directly to chrome.debugger.getTargets().
 * 3. Timeout Guard & Auto-Detach: on command timeout, automatically detaches debugger to prevent
 *    Chromium renderer freeze unless explicitly requested otherwise.
 * 4. Lifecycle Cleanups: intercepts Page.close / Target.closeTarget to cleanly restore favicons
 *    and tear down empty tab groups without orphan residue.
 */
export class CdpExecuteTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.CDP_EXECUTE;

  private async resolvePolicyContext(context?: ToolCallContext): Promise<CdpPolicyContext> {
    if (context?.agentSitePolicy || context?.taskExecutionGuard?.domainPolicy) {
      return {
        active: true,
        sitePolicy: context.agentSitePolicy,
        domainPolicy: context.taskExecutionGuard?.domainPolicy,
      };
    }
    if (typeof chrome === 'undefined' || !chrome.storage) {
      return { active: false };
    }
    const control = await readAgentControl();
    return { active: control.sitePolicy !== undefined, sitePolicy: control.sitePolicy };
  }

  private enforcePolicy(
    method: string,
    args: CdpExecuteParams,
    params: Record<string, unknown>,
    policy: CdpPolicyContext,
  ): ToolResult | null {
    if (isPolicyBlockedMethod(method)) {
      return createErrorResponse(
        `Security restriction: CDP command "${method}" is blocked while a BrowserPaw site policy is active because it can access browser-wide or cross-site state`,
      );
    }
    if (
      args.target?.targetId ||
      args.target?.sessionId ||
      params.targetId !== undefined ||
      params.sessionId !== undefined
    ) {
      return createErrorResponse(
        'Security restriction: the selected CDP target cannot be verified against the BrowserPaw site policy',
      );
    }
    if (POLICY_UNVERIFIABLE_DESTINATION_METHODS.has(method)) {
      return createErrorResponse(
        'Security restriction: the CDP destination cannot be verified against the BrowserPaw site policy',
      );
    }
    if (POLICY_SCRIPT_INJECTION_METHODS.has(method)) {
      return createErrorResponse(
        `Security restriction: CDP command "${method}" is blocked while a BrowserPaw site policy is active because it can inject or run code in an unverified document`,
      );
    }
    if (POLICY_CONTEXT_SENSITIVE_METHODS.has(method) && hasUnverifiedExecutionContext(params)) {
      return createErrorResponse(
        `Security restriction: CDP command "${method}" cannot target an unverified execution context while a BrowserPaw site policy is active`,
      );
    }
    if (typeof params.url === 'string') {
      try {
        if (policy.sitePolicy) assertAgentSiteUrl(policy.sitePolicy, params.url);
        if (policy.domainPolicy) assertTaskDomainUrl(policy.domainPolicy, params.url);
      } catch {
        return createErrorResponse(
          'Security restriction: the CDP destination cannot be verified against the BrowserPaw site policy',
        );
      }
    }
    if ('urls' in params && params.urls !== undefined) {
      if (!Array.isArray(params.urls)) {
        return createErrorResponse(
          'Security restriction: CDP command parameter "urls" must be an array of URLs',
        );
      }
      for (const url of params.urls) {
        if (typeof url !== 'string') {
          return createErrorResponse(
            'Security restriction: every CDP command parameter in "urls" must be a URL string',
          );
        }
        try {
          if (policy.sitePolicy) assertAgentSiteUrl(policy.sitePolicy, url);
          if (policy.domainPolicy) assertTaskDomainUrl(policy.domainPolicy, url);
        } catch {
          return createErrorResponse(
            'Security restriction: a CDP destination in "urls" cannot be verified against the BrowserPaw site policy',
          );
        }
      }
    }
    return null;
  }

  async execute(args: CdpExecuteParams, context?: ToolCallContext): Promise<ToolResult> {
    if (!args || typeof args.method !== 'string' || !args.method.trim()) {
      return createErrorResponse(
        'method is required and must be a valid CDP command string (e.g. "Page.navigate", "Runtime.evaluate")',
      );
    }

    const method = args.method.trim();
    if (BLOCKED_CDP_METHODS.has(method)) {
      if (method === 'DOM.setFileInputFiles') {
        return createErrorResponse(
          'Security restriction: CDP command "DOM.setFileInputFiles" is blocked because it bypasses BrowserPaw local file path protection. Use chrome_upload_file (browserpaw upload), which enforces local path protection.',
        );
      }
      return createErrorResponse(
        `Security restriction: Execution of dangerous CDP command "${method}" is blocked`,
      );
    }
    const commandParams = args.params || {};
    let policy: CdpPolicyContext;
    try {
      policy = await this.resolvePolicyContext(context);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return createErrorResponse(
        `Unable to resolve BrowserPaw agent policy; refusing CDP execution: ${message}`,
      );
    }
    if (policy.active) {
      const policyError = this.enforcePolicy(method, args, commandParams, policy);
      if (policyError) return policyError;
    }
    const timeoutMs =
      typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
        ? args.timeoutMs
        : 10000;

    // Special case 1: Target.getTargets query does not require an attached target
    if (method === 'Target.getTargets') {
      try {
        if (typeof chrome !== 'undefined' && chrome.debugger?.getTargets) {
          const targets = await chrome.debugger.getTargets();
          const visibleTargets = policy.active
            ? targets.filter((target) => targetAllowedByPolicy(policy, target))
            : targets;
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  { success: true, method, result: { targetInfos: visibleTargets } },
                  null,
                  2,
                ),
              },
            ],
            isError: false,
          };
        }
      } catch (error) {
        return createErrorResponse(
          `Target.getTargets failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // Resolve target identity
    const sessionAffinityId = args.sessionId || args.sessionContext;
    let targetTabId: number | undefined;

    if (args.target && typeof args.target.tabId === 'number') {
      targetTabId = args.target.tabId;
    } else if (typeof args.tabId === 'number') {
      targetTabId = args.tabId;
    }

    // If targetId is provided without a tabId (e.g. background worker or out-of-process iframe)
    const specificTargetId =
      args.target && typeof args.target.targetId === 'string' ? args.target.targetId : undefined;

    if (targetTabId === undefined && !specificTargetId) {
      try {
        const resolved = await this.resolveAffinityTab({ sessionId: sessionAffinityId });
        targetTabId = resolved.id;
      } catch (error) {
        return createErrorResponse(
          `Failed to resolve target tab: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (targetTabId !== undefined && typeof targetTabId === 'number') {
      const tab = await this.tryGetTab(targetTabId, sessionAffinityId);
      if (!tab || !tab.id) {
        return createErrorResponse(`Tab with ID ${targetTabId} not found`);
      }
      targetTabId = tab.id;
    }

    // Special case 2: Lifecycle intercept for tab-closing commands
    if (targetTabId !== undefined && (method === 'Page.close' || method === 'Target.closeTarget')) {
      await tabFaviconManager.restoreFavicon(targetTabId).catch(() => {});
    }

    // Build execution target for chrome.debugger
    const debuggee: chrome.debugger.DebuggerSession = {};
    if (specificTargetId) {
      debuggee.targetId = specificTargetId;
    } else if (targetTabId !== undefined) {
      debuggee.tabId = targetTabId;
    }
    if (args.target?.sessionId) {
      debuggee.sessionId = args.target.sessionId;
    }

    // Execute with timeout and anti-hang guard
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let isTimedOut = false;
    let specificTargetLeaseHeld = false;
    let standardTabOwner: string | undefined;
    let standardTabLeaseHeld = false;

    const releaseStandardTabLease = async (useTimeoutGuard: boolean): Promise<void> => {
      if (!standardTabLeaseHeld) return;
      standardTabLeaseHeld = false;
      if (targetTabId === undefined || !standardTabOwner) return;
      try {
        if (useTimeoutGuard) {
          await cdpSessionManager.detach(targetTabId, 'timeout-guard', standardTabOwner);
        } else {
          await cdpSessionManager.detach(targetTabId, standardTabOwner);
        }
      } catch {}
    };

    const acquireSpecificTargetLease = async (targetId: string): Promise<void> => {
      await serializeSpecificTarget(targetId, async () => {
        const existing = specificTargetLeases.get(targetId);
        if (existing) {
          existing.refCount += 1;
          specificTargetLeaseHeld = true;
          return;
        }
        let attachedByUs = false;
        if (typeof chrome !== 'undefined' && typeof chrome.debugger?.attach === 'function') {
          try {
            await chrome.debugger.attach({ targetId }, '1.3');
            attachedByUs = true;
          } catch (attErr) {
            const attMsg = String(attErr instanceof Error ? attErr.message : attErr).toLowerCase();
            if (!attMsg.includes('already attached') && !attMsg.includes('another client')) {
              console.warn('[CdpExecuteTool] attach target warning:', attErr);
            }
          }
        }
        specificTargetLeases.set(targetId, { refCount: 1, attachedByUs });
        specificTargetLeaseHeld = true;
      });
    };

    const releaseSpecificTargetLease = async (
      targetId: string,
      allowPhysicalDetach: boolean,
    ): Promise<void> => {
      if (!specificTargetLeaseHeld) return;
      specificTargetLeaseHeld = false;
      await serializeSpecificTarget(targetId, async () => {
        const lease = specificTargetLeases.get(targetId);
        if (!lease) return;
        lease.refCount = Math.max(0, lease.refCount - 1);
        if (lease.refCount > 0) return;
        specificTargetLeases.delete(targetId);
        if (
          !allowPhysicalDetach ||
          !lease.attachedByUs ||
          typeof chrome === 'undefined' ||
          typeof chrome.debugger?.detach !== 'function'
        ) {
          return;
        }
        if (await isTargetManagedBySessionManager(targetId)) {
          return;
        }
        try {
          await chrome.debugger.detach({ targetId });
        } catch {}
      });
    };

    try {
      const commandPromise = (async () => {
        // Route through cdpSessionManager if targeting a standard tab
        if (targetTabId !== undefined && !specificTargetId) {
          standardTabOwner = `cdp-execute:${targetTabId}:${method}:${++cdpExecuteLeaseSequence}`;
          standardTabLeaseHeld = true;
          try {
            await cdpSessionManager.attach(targetTabId, standardTabOwner);
            if (isTimedOut) return undefined;
            return await cdpSessionManager.sendCommand<unknown>(
              targetTabId,
              method,
              commandParams,
              timeoutMs,
            );
          } finally {
            await releaseStandardTabLease(false);
          }
        }
        // Direct chrome.debugger fallback for out-of-process targetId
        if (specificTargetId) {
          await acquireSpecificTargetLease(specificTargetId);
        }
        try {
          return await chrome.debugger.sendCommand(debuggee, method, commandParams);
        } catch (err) {
          if (!isReadOnlyCdpMethod(method)) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new Error(
              `CDP ${method} outcome unknown: command failed after dispatch (${msg}). The command may have executed; inspect page state before retrying.`,
            );
          }
          throw err;
        }
      })();

      const timeoutPromise = new Promise((_, reject) => {
        timeoutTimer = setTimeout(async () => {
          isTimedOut = true;
          // Release this call's lease; physical detach is safe only when no other owner remains.
          if (targetTabId !== undefined && standardTabLeaseHeld) {
            if (args.preserveDebuggerOnTimeout !== true) {
              // Do not await: detach is serialized behind the in-flight command
              // and must never prevent the timeout from rejecting.
              void releaseStandardTabLease(true);
            }
          }
          if (specificTargetId && args.preserveDebuggerOnTimeout !== true) {
            await releaseSpecificTargetLease(specificTargetId, true);
          }
          const suffix = isReadOnlyCdpMethod(method)
            ? ''
            : ' outcome unknown: inspect page state before retrying.';
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for CDP command "${method}".${suffix}`,
            ),
          );
        }, timeoutMs);
      });

      const result = await Promise.race([commandPromise, timeoutPromise]);
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);

      // Post-close cleanup
      if (
        targetTabId !== undefined &&
        (method === 'Page.close' || method === 'Target.closeTarget')
      ) {
        setTimeout(() => {
          tabGroupManager.cleanupEmptyOrOrphanGroups().catch(() => {});
        }, 100);
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                success: true,
                target: debuggee,
                method,
                result: result ?? {},
              },
              null,
              2,
            ),
          },
        ],
        isError: false,
      };
    } catch (error) {
      clearTimeout(timeoutTimer);
      const msg = error instanceof Error ? error.message : String(error);
      return createErrorResponse(`CDP execution error (${method}): ${msg}`);
    } finally {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
      if (specificTargetId && specificTargetLeaseHeld) {
        await releaseSpecificTargetLease(
          specificTargetId,
          !isTimedOut && args.preserveDebugger !== true,
        );
      }
      if (targetTabId !== undefined && standardTabLeaseHeld) {
        await releaseStandardTabLease(isTimedOut && args.preserveDebuggerOnTimeout !== true);
      }
    }
  }
}

export const cdpExecuteTool = new CdpExecuteTool();
