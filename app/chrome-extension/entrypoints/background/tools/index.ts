import { createErrorResponse, type ToolCallContext } from '@/common/tool-handler';
import { ERROR_MESSAGES } from '@/common/constants';
import {
  assertTaskDomainUrl,
  formatErrorForAgent,
  TaskDomainPolicyError,
  TOOL_NAMES,
  TOOL_SCHEMAS,
} from 'chrome-mcp-shared';
import * as browserTools from './browser';
import {
  beginTabAgentActivity,
  endTabAgentActivity,
  pulseTabAgentActivity,
} from './browser/agent-cursor';
import { tabFaviconManager } from './browser/tab-favicon';
import { logUnexpectedToolError } from '@/utils/restricted-url';
import { getBrowserInstanceId } from '@/utils/browser-identity';
import {
  AgentSitePolicyError,
  agentSitePolicyResult,
  assertAgentSiteFrames,
  assertAgentSiteTab,
  assertAgentSiteUrl,
  readAgentControl,
  type AgentSitePolicy,
} from '@/common/agent-policy';
import { sessionTabAffinity } from '@/utils/session-tab-affinity';

const tools = { ...browserTools } as any;
// Only schemas declared in TOOL_SCHEMAS are callable. Some modules export
// internal-only instances — network capture start/stop are invoked directly by
// network-capture.ts, and userscript/inject-script register page listeners
// without being extension bridge entry points.
const declaredToolNames = new Set(TOOL_SCHEMAS.map((t) => t.name));
const toolSchemasMap = new Map(TOOL_SCHEMAS.map((t) => [t.name, t]));
const toolsMap = new Map(
  Object.values(tools)
    .filter((tool: any) => tool && declaredToolNames.has(tool.name))
    .map((tool: any) => [tool.name, tool]),
);

/**
 * Tool call parameter interface
 */
export interface ToolCallParam {
  name: string;
  args: any;
  sessionId?: string;
  displayAgentId?: string;
}

type TaskExecutionGuard = NonNullable<ToolCallContext['taskExecutionGuard']>;

class TaskTabScopeError extends Error {
  readonly code = 'tab_scope_violation';

  constructor(
    message = 'The requested tab is outside the task execution scope.',
    readonly requestedTabId?: unknown,
  ) {
    super(message);
  }
}

/**
 * Subframes that inherit their parent's document or have an opaque origin
 * (about:blank/srcdoc, blob:, data:) have no host of their own. They are
 * skipped for domain verification so a legitimate page is not blocked just for
 * containing such a child frame; the top frame is always verified separately.
 */
function isInheritedOrOpaqueFrameUrl(url: string | undefined): boolean {
  if (!url) return true;
  const lower = url.trim().toLowerCase();
  return (
    lower.startsWith('about:blank') ||
    lower.startsWith('about:srcdoc') ||
    lower.startsWith('blob:') ||
    lower.startsWith('data:')
  );
}

async function assertTaskDomainFrames(
  guard: TaskExecutionGuard,
  tabId: number,
  frames: ReadonlySet<number> | 'all',
): Promise<void> {
  if (guard.domainPolicy === undefined) return;
  if (frames === 'all') {
    if (typeof chrome.webNavigation?.getAllFrames !== 'function') {
      throw new TaskDomainPolicyError();
    }
    const allFrames = await chrome.webNavigation.getAllFrames({ tabId });
    const activeFrames = allFrames?.filter(
      (frame) => !frame.documentLifecycle || frame.documentLifecycle === 'active',
    );
    const mainFrame = activeFrames?.find(({ frameId }) => frameId === 0);
    if (!mainFrame) {
      throw new TaskDomainPolicyError(
        'The frames of this tab could not be verified against the task domain policy.',
      );
    }
    // The top frame must always resolve to an in-policy http(s) URL.
    assertTaskDomainUrl(guard.domainPolicy, mainFrame.url);
    for (const frame of activeFrames!) {
      if (frame.frameId === 0) continue;
      if (isInheritedOrOpaqueFrameUrl(frame.url)) continue;
      assertTaskDomainUrl(guard.domainPolicy, frame.url);
    }
    return;
  }
  for (const frameId of frames) {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId });
    assertTaskDomainUrl(guard.domainPolicy, frame?.url);
  }
}

/**
 * Fail closed before a tool runs when a task-scoped call was verified against a
 * different browser instance, tab, or main-frame document. Navigation is
 * excluded because chrome_navigate validates taskNavigationTarget itself and
 * must be allowed to replace the document.
 */
export async function assertTaskExecutionGuard(
  guard: TaskExecutionGuard,
  frameId?: number,
  frames?: ReadonlySet<number> | 'all',
  contextId?: unknown,
): Promise<void> {
  if (
    !Number.isInteger(guard.tabId) ||
    guard.tabId <= 0 ||
    typeof guard.documentId !== 'string' ||
    !guard.documentId ||
    typeof guard.browserInstanceId !== 'string' ||
    !guard.browserInstanceId
  ) {
    throw new Error('Task execution guard is malformed');
  }

  let currentBrowserInstanceId: string;
  try {
    currentBrowserInstanceId = await getBrowserInstanceId();
  } catch {
    throw new Error('Browser instance identity could not be verified');
  }
  if (currentBrowserInstanceId !== guard.browserInstanceId) {
    throw new Error('Browser instance changed since task preflight');
  }

  if (typeof chrome === 'undefined') {
    if (guard.domainPolicy !== undefined) throw new TaskDomainPolicyError();
    return;
  }

  // A raw CDP execution context cannot be tied back to a verified frame, so a
  // task domain policy must fail closed rather than let contextId bypass it.
  if (guard.domainPolicy !== undefined && contextId !== undefined) {
    throw new TaskDomainPolicyError(
      'The selected execution context cannot be verified against the task domain policy.',
    );
  }

  const getFrame = chrome.webNavigation?.getFrame;
  if (typeof getFrame === 'function') {
    let frame: chrome.webNavigation.GetFrameResultDetails | null = null;
    try {
      frame = (await chrome.webNavigation.getFrame({ tabId: guard.tabId, frameId: 0 })) || null;
    } catch {
      throw new Error(`Tab ${guard.tabId} no longer exists or its main frame is unavailable`);
    }
    if (!frame?.documentId) {
      throw new Error(`Main frame document identity is unavailable for tab ${guard.tabId}`);
    }
    if (frame.documentId !== guard.documentId) {
      throw new Error('Main frame document changed since task preflight');
    }
    if (guard.domainPolicy !== undefined) {
      assertTaskDomainUrl(guard.domainPolicy, frame.url);
      const tab = await chrome.tabs.get(guard.tabId);
      if (!tab) throw new TaskDomainPolicyError();
      assertTaskDomainUrl(guard.domainPolicy, tab.url);
      if (tab.pendingUrl) assertTaskDomainUrl(guard.domainPolicy, tab.pendingUrl);
      if (frameId !== undefined && frameId !== 0) {
        const target = await chrome.webNavigation.getFrame({ tabId: guard.tabId, frameId });
        assertTaskDomainUrl(guard.domainPolicy, target?.url);
      }
      if (frames !== undefined) {
        await assertTaskDomainFrames(guard, guard.tabId, frames);
      }
    }
    return;
  }

  if (guard.domainPolicy !== undefined) throw new TaskDomainPolicyError();

  if (typeof chrome.tabs?.get === 'function') {
    try {
      const tab = await chrome.tabs.get(guard.tabId);
      if (!tab) throw new Error('missing');
    } catch {
      throw new Error(`Tab ${guard.tabId} no longer exists`);
    }
  }
}

/**
 * Handle tool execution
 */
function coerceArgsWithSchema(argsObj: Record<string, any>, properties: Record<string, any>): void {
  if (!argsObj || typeof argsObj !== 'object' || !properties) return;
  for (const key of Object.keys(argsObj)) {
    const val = argsObj[key];
    const prop = properties[key];
    if (!prop) continue;

    if (typeof val === 'string') {
      const trimmed = val.trim();
      const lower = trimmed.toLowerCase();
      if (prop.type === 'boolean') {
        if (lower === 'true') {
          argsObj[key] = true;
        } else if (lower === 'false') {
          argsObj[key] = false;
        }
      } else if (prop.type === 'integer' && /^-?\d+$/.test(trimmed)) {
        argsObj[key] = parseInt(trimmed, 10);
      } else if (prop.type === 'number' && /^-?\d+(\.\d+)?$/.test(trimmed)) {
        argsObj[key] = Number(trimmed);
      }
    } else if (
      val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      (prop.type === 'object' || prop.properties)
    ) {
      coerceArgsWithSchema(val, prop.properties || {});
    }
  }
}

const browserToolsByName = TOOL_NAMES.BROWSER;
const profileTools = new Set<string>([
  browserToolsByName.GET_WINDOWS_AND_TABS,
  browserToolsByName.HISTORY,
  browserToolsByName.BOOKMARKS,
  browserToolsByName.DOWNLOADS,
  browserToolsByName.TAB_GROUP_LIST,
]);

/**
 * Tools that do not operate on a single guarded page. Task-scoped calls may
 * legitimately target other tabs, windows, groups, or browser-wide state, so
 * their tabId must not be forced onto the guarded tab.
 */
const taskGuardTabExemptTools = new Set<string>([
  browserToolsByName.NAVIGATE,
  browserToolsByName.GET_WINDOWS_AND_TABS,
  browserToolsByName.DOCTOR,
  browserToolsByName.HISTORY,
  browserToolsByName.BOOKMARKS,
  browserToolsByName.DOWNLOADS,
  browserToolsByName.COOKIES,
  browserToolsByName.CLOSE_TABS,
  browserToolsByName.SWITCH_TAB,
  browserToolsByName.PAGE,
  browserToolsByName.NETWORK_CAPTURE,
  browserToolsByName.TAB_GROUP_CREATE,
  browserToolsByName.TAB_GROUP_UPDATE,
  browserToolsByName.TAB_GROUP_UNGROUP,
  browserToolsByName.TAB_GROUP_CLOSE,
  browserToolsByName.TAB_GROUP_LIST,
]);

/**
 * Bind a page-scoped task call to the guarded tab. An explicit tabId outside
 * the guard is a scope violation; an omitted tabId must not silently fall back
 * to whichever tab happens to be active.
 */
function bindTaskGuardTab(
  name: string,
  args: Record<string, any>,
  guard: TaskExecutionGuard,
): void {
  if (taskGuardTabExemptTools.has(name)) return;
  if (name === browserToolsByName.HANDLE_DOWNLOAD) {
    // directUrl/downloadId are browser-wide flows; only tab-scoped download
    // intents (tabId/guid/index/frameId) belong to the guarded page.
    const scoped =
      args.tabId !== undefined ||
      args.guid !== undefined ||
      args.clickTargetIndex !== undefined ||
      args.index !== undefined ||
      args.frameId !== undefined;
    if (!scoped) return;
  }
  if (name === browserToolsByName.CDP_EXECUTE) {
    // A task-scoped CDP call may only drive the bound tab. A raw targetId or
    // sessionId addresses an arbitrary tab/frame/worker, so it is refused even
    // when no domain policy is configured.
    if (args.target?.targetId !== undefined || args.target?.sessionId !== undefined) {
      const offending = args.target?.targetId ?? args.target?.sessionId;
      throw new TaskTabScopeError(
        'A task-scoped call cannot address a CDP targetId or sessionId; only the bound tab is permitted.',
        offending,
      );
    }
    if (args.target?.tabId !== undefined) {
      // CDP's explicit target.tabId takes precedence over args.tabId.
      if (args.target.tabId !== guard.tabId) {
        throw new TaskTabScopeError(
          `Tab ${String(args.target.tabId)} is outside the task-scoped tab ${guard.tabId}.`,
          args.target.tabId,
        );
      }
      if (args.tabId !== undefined && args.tabId !== guard.tabId) {
        throw new TaskTabScopeError(
          `Tab ${String(args.tabId)} is outside the task-scoped tab ${guard.tabId}.`,
          args.tabId,
        );
      }
      args.tabId = guard.tabId;
      return;
    }
  }
  if (args.tabId !== undefined) {
    if (args.tabId !== guard.tabId) {
      throw new TaskTabScopeError(
        `Tab ${String(args.tabId)} is outside the task-scoped tab ${guard.tabId}.`,
        args.tabId,
      );
    }
    return;
  }
  args.tabId = guard.tabId;
}

const wideFrameTools = new Set<string>([
  browserToolsByName.READ_DOM,
  browserToolsByName.GREP,
  browserToolsByName.SCREENSHOT,
  browserToolsByName.INSPECT_MEDIA,
  browserToolsByName.CONSOLE,
  browserToolsByName.CDP_EXECUTE,
]);

const implicitFrameTools = new Set<string>([
  browserToolsByName.FILL_INDEX,
  browserToolsByName.INTERACT_INDEX,
  browserToolsByName.KEYBOARD,
  browserToolsByName.FILE_UPLOAD,
  browserToolsByName.GET_DROPDOWN_OPTIONS,
]);

function sitePolicyFrames(name: string, args: Record<string, any>): Set<number> | 'all' {
  const frames = new Set<number>();
  const includeTarget = (target: { frameId?: unknown } | undefined): boolean => {
    const frameId = target?.frameId;
    if (typeof frameId !== 'number' || !Number.isSafeInteger(frameId) || frameId < 0) return false;
    frames.add(frameId);
    return true;
  };

  if (wideFrameTools.has(name)) return 'all';
  const hasFrame = includeTarget(args);
  if (implicitFrameTools.has(name) && !hasFrame) return 'all';
  if (args.submitTarget && !includeTarget(args.submitTarget)) return 'all';
  if (name === browserToolsByName.BATCH_ACTIONS && Array.isArray(args.actions)) {
    for (const action of args.actions) {
      if (!includeTarget(action)) return 'all';
      if (action?.submitTarget && !includeTarget(action.submitTarget)) return 'all';
      if (Array.isArray(action?.fields) && !action.fields.every(includeTarget)) return 'all';
    }
  }
  frames.delete(0);
  return frames;
}

async function tabForSitePolicy(name: string, args: Record<string, any>) {
  if (typeof args.tabId === 'number') return chrome.tabs.get(args.tabId);
  if (name === browserToolsByName.NETWORK_REQUEST && typeof args.tabUrl === 'string') {
    const [tab] = await chrome.tabs.query({ url: args.tabUrl });
    return tab;
  }
  const sessionId = args.sessionId || args.sessionContext;
  if (sessionId && name !== browserToolsByName.JAVASCRIPT) {
    const tab = await sessionTabAffinity.resolveSessionTab(sessionId);
    if (tab?.id) return tab;
  }
  if (typeof args.windowId === 'number' && name !== browserToolsByName.JAVASCRIPT) {
    const [tab] = await chrome.tabs.query({ active: true, windowId: args.windowId });
    return tab;
  }
  const [lastFocused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (lastFocused?.id) return lastFocused;
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (current?.id) return current;
  const [active] = await chrome.tabs.query({ active: true });
  return active;
}

async function assertToolSitePolicy(
  policy: AgentSitePolicy,
  name: string,
  args: Record<string, any>,
  context?: ToolCallContext,
) {
  const tools = browserToolsByName;
  if (name === tools.NAVIGATE) return;
  const assertUrl = (url: unknown) =>
    assertAgentSiteUrl(policy, typeof url === 'string' ? url : undefined);
  if (
    name === tools.NETWORK_REQUEST ||
    (name === tools.CONSOLE && typeof args.tabId !== 'number' && args.url !== undefined)
  ) {
    assertUrl(args.url);
    if (name === tools.CONSOLE) return;
  }
  if (name === tools.HANDLE_DOWNLOAD && args.directUrl !== undefined) {
    assertUrl(args.directUrl);
    if (args.tabId === undefined) return;
  }
  if (name === tools.HANDLE_DOWNLOAD && args.downloadId !== undefined && args.tabId === undefined)
    return;
  if (name === tools.COOKIES) {
    if (args.url !== undefined) assertUrl(args.url);
    else if (typeof args.domain === 'string') {
      if (!/^(?:\.?[\p{L}\p{N}.-]+|\[[\da-f:.]+\])$/iu.test(args.domain))
        throw new AgentSitePolicyError(
          'Cookie reads require a verified site under the BrowserPaw site policy.',
        );
      assertUrl(`https://${args.domain.replace(/^\./, '')}`);
    } else if (args.values === true) {
      throw new AgentSitePolicyError(
        'Cookie values require a verified site under the BrowserPaw site policy.',
      );
    }
    return;
  }
  if (profileTools.has(name)) return;

  if (name === tools.CLOSE_TABS || (name === tools.PAGE && args.action === 'tabs_search')) return;
  if (name === tools.PAGE && (args.action === 'window_focus' || args.action === 'window_close')) {
    const tabs = await chrome.tabs.query({ windowId: args.windowId });
    for (const tab of tabs) assertAgentSiteTab(policy, tab);
    return;
  }
  if (name === tools.TAB_GROUP_CREATE || name === tools.TAB_GROUP_UNGROUP) {
    for (const tabId of args.tabIds ?? []) assertAgentSiteTab(policy, await chrome.tabs.get(tabId));
    if (name === tools.TAB_GROUP_CREATE && Number.isSafeInteger(args.groupId) && args.groupId > 0) {
      const tabs = await chrome.tabs.query({ groupId: args.groupId });
      for (const tab of tabs) assertAgentSiteTab(policy, tab);
    }
    return;
  }
  if (name === tools.TAB_GROUP_UPDATE || name === tools.TAB_GROUP_CLOSE) {
    const tabs = await chrome.tabs.query({ groupId: args.groupId });
    for (const tab of tabs) assertAgentSiteTab(policy, tab);
    return;
  }

  if (name === tools.CDP_EXECUTE) {
    if (args.method === 'Target.getTargets') return;
    if (
      args.target?.targetId ||
      args.target?.sessionId ||
      args.params?.targetId ||
      args.params?.sessionId ||
      args.method?.startsWith('Target.')
    )
      throw new AgentSitePolicyError(
        'The selected CDP target cannot be verified against the BrowserPaw site policy.',
      );
    if (typeof args.target?.tabId === 'number') args.tabId = args.target.tabId;
    if (args.params?.url !== undefined) assertUrl(args.params.url);
    if (args.method === 'Page.navigateToHistoryEntry' || args.method === 'Target.closeTarget')
      throw new AgentSitePolicyError(
        'The destination cannot be verified against the BrowserPaw site policy.',
      );
  }
  if (name === tools.JAVASCRIPT && args.contextId !== undefined)
    throw new AgentSitePolicyError(
      'The selected execution context cannot be verified against the BrowserPaw site policy.',
    );

  const tab = await tabForSitePolicy(name, args);
  assertAgentSiteTab(policy, tab);
  if (
    typeof tab?.id !== 'number' ||
    (context?.taskExecutionGuard && context.taskExecutionGuard.tabId !== tab.id)
  )
    throw new AgentSitePolicyError();
  args.tabId = tab.id;

  const frames = sitePolicyFrames(name, args);
  await assertAgentSiteFrames(policy, tab.id, frames);
  return async () => {
    assertAgentSiteTab(policy, await chrome.tabs.get(tab.id!));
    await assertAgentSiteFrames(policy, tab.id!, frames);
  };
}

const READ_ACTIVITY_TOOLS = new Set<string>([
  TOOL_NAMES.BROWSER.READ_DOM,
  TOOL_NAMES.BROWSER.GET_MARKDOWN,
  TOOL_NAMES.BROWSER.GET_DROPDOWN_OPTIONS,
  TOOL_NAMES.BROWSER.GREP,
]);

const ACTIVITY_SILENT_TOOLS = new Set<string>([
  TOOL_NAMES.BROWSER.SCREENSHOT,
  TOOL_NAMES.BROWSER.INSPECT_MEDIA,
  TOOL_NAMES.BROWSER.DOCTOR,
]);

export const handleCallTool = async (param: ToolCallParam, context?: ToolCallContext) => {
  let sitePolicy: AgentSitePolicy | undefined;
  if (param.name !== TOOL_NAMES.BROWSER.DOCTOR) {
    try {
      const control = await readAgentControl();
      if (control.persistentPaused || control.sessionPaused) {
        return createErrorResponse(
          control.persistentPaused
            ? 'Agent control is persistently paused. Resume it in the BrowserPaw extension options.'
            : 'Agent control is currently paused by the user via the extension popup switch. Please enable the switch in the extension popup to resume browser automation.',
        );
      }
      sitePolicy = control.sitePolicy;
    } catch {
      return createErrorResponse(
        'Agent control state could not be verified due to storage failure. Actions are blocked to prevent unauthorized automation.',
      );
    }
  }

  const tool = toolsMap.get(param.name);
  if (!tool) {
    return createErrorResponse(`Tool ${param.name} not found`);
  }

  const schema = toolSchemasMap.get(param.name);
  const schemaProperties = (schema?.inputSchema as any)?.properties || {};

  try {
    const args = { ...(param.args ?? {}) };
    // Strict schema-driven argument coercion: only coerce when explicitly declared as boolean or number/integer
    coerceArgsWithSchema(args, schemaProperties);

    if (param.sessionId) {
      args.sessionId = param.sessionId;
      args.sessionContext = param.sessionId;
    }

    if (context?.taskExecutionGuard && param.name !== TOOL_NAMES.BROWSER.NAVIGATE) {
      try {
        bindTaskGuardTab(param.name, args, context.taskExecutionGuard);
        await assertTaskExecutionGuard(
          context.taskExecutionGuard,
          args.frameId,
          sitePolicyFrames(param.name, args),
          args.contextId,
        );
      } catch (guardError) {
        const code =
          guardError instanceof TaskDomainPolicyError || guardError instanceof TaskTabScopeError
            ? guardError.code
            : 'document_changed';
        return createErrorResponse(
          JSON.stringify({
            success: false,
            code,
            ...(code !== 'document_changed'
              ? { status: 'blocked', dispatched: false, retry: false }
              : {}),
            reason: `Refusing to execute ${param.name}: ${
              guardError instanceof Error ? guardError.message : String(guardError)
            }`,
            tabId: context.taskExecutionGuard.tabId,
            ...(guardError instanceof TaskTabScopeError && guardError.requestedTabId !== undefined
              ? { requestedTabId: guardError.requestedTabId }
              : {}),
          }),
        );
      }
    }

    let recheckSite: (() => Promise<void>) | undefined;
    if (sitePolicy !== undefined) {
      try {
        recheckSite = await assertToolSitePolicy(sitePolicy, param.name, args, context);
      } catch (error) {
        return agentSitePolicyResult(
          error instanceof AgentSitePolicyError ? error : new AgentSitePolicyError(),
        );
      }
    }
    const initialActivityTabId =
      !ACTIVITY_SILENT_TOOLS.has(param.name) && typeof args.tabId === 'number' && args.tabId > 0
        ? args.tabId
        : undefined;
    const phase = READ_ACTIVITY_TOOLS.has(param.name)
      ? 'reading'
      : param.name === TOOL_NAMES.BROWSER.REQUEST_HUMAN_INTERVENTION
        ? 'waiting'
        : 'acting';
    const activityAgent = { agentId: param.displayAgentId ?? 'primary' };
    if (initialActivityTabId) {
      beginTabAgentActivity(initialActivityTabId, phase, activityAgent);
    }
    let result: any;
    try {
      result = await tool.execute(
        args,
        sitePolicy === undefined ? context : { ...context, agentSitePolicy: sitePolicy },
      );
    } finally {
      if (initialActivityTabId) {
        endTabAgentActivity(
          initialActivityTabId,
          650,
          !result || Boolean(result.isError),
          activityAgent,
          !recheckSite,
        );
      }
    }
    try {
      if (
        !result.isError &&
        !(param.name === browserToolsByName.CDP_EXECUTE && args.method === 'Page.close')
      )
        await recheckSite?.();
    } catch (error) {
      return agentSitePolicyResult(
        error instanceof AgentSitePolicyError ? error : new AgentSitePolicyError(),
        true,
        { tabId: args.tabId },
      );
    }
    let targetTabId = typeof args.tabId === 'number' && args.tabId > 0 ? args.tabId : undefined;
    if (!targetTabId && result && typeof result === 'object') {
      if (typeof (result as any).tabId === 'number') {
        targetTabId = (result as any).tabId;
      } else if (
        Array.isArray((result as any).content) &&
        (result as any).content[0]?.type === 'text'
      ) {
        try {
          const parsed = JSON.parse((result as any).content[0].text);
          if (typeof parsed?.tabId === 'number' && parsed.tabId > 0) {
            targetTabId = parsed.tabId;
          }
        } catch {}
      }
    }
    if (
      targetTabId &&
      sitePolicy === undefined &&
      context?.taskExecutionGuard?.domainPolicy === undefined &&
      args.taskDomainPolicy === undefined
    ) {
      tabFaviconManager.markTabActive(targetTabId);
    }
    if (
      targetTabId &&
      !initialActivityTabId &&
      !ACTIVITY_SILENT_TOOLS.has(param.name) &&
      !result?.isError
    ) {
      pulseTabAgentActivity(targetTabId, 1600, phase, activityAgent);
    }
    return result;
  } catch (error) {
    logUnexpectedToolError(`Tool execution failed for ${param.name}:`, error);
    // Keep a bounded stack so an unexpected failure can be located without
    // reproducing it under a debugger.
    return createErrorResponse(
      error instanceof Error
        ? formatErrorForAgent(error, { context: `Tool ${param.name} failed` })
        : ERROR_MESSAGES.TOOL_EXECUTION_FAILED,
    );
  }
};
