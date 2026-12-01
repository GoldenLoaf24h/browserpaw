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
import { tabFaviconManager } from './browser/tab-favicon';
import { logUnexpectedToolError } from '@/utils/restricted-url';
import { getBrowserInstanceId } from '@/utils/browser-identity';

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
}

type TaskExecutionGuard = NonNullable<ToolCallContext['taskExecutionGuard']>;

/**
 * Fail closed before a tool runs when a task-scoped call was verified against a
 * different browser instance, tab, or main-frame document. Navigation is
 * excluded because chrome_navigate validates taskNavigationTarget itself and
 * must be allowed to replace the document.
 */
export async function assertTaskExecutionGuard(
  guard: TaskExecutionGuard,
  frameId?: number,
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

export const handleCallTool = async (param: ToolCallParam, context?: ToolCallContext) => {
  if (param.name !== TOOL_NAMES.BROWSER.DOCTOR) {
    try {
      const session = await chrome.storage.session.get('agentControlEnabled');
      if (session?.agentControlEnabled === false) {
        return createErrorResponse(
          'Agent control is currently paused by the user via the extension popup switch. Please enable the switch in the extension popup to resume browser automation.',
        );
      }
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
    const args = param.args ?? {};
    // Strict schema-driven argument coercion: only coerce when explicitly declared as boolean or number/integer
    coerceArgsWithSchema(args, schemaProperties);

    if (param.sessionId) {
      args.sessionId = param.sessionId;
      args.sessionContext = param.sessionId;
    }

    if (context?.taskExecutionGuard && param.name !== TOOL_NAMES.BROWSER.NAVIGATE) {
      try {
        await assertTaskExecutionGuard(context.taskExecutionGuard, args.frameId);
      } catch (guardError) {
        return createErrorResponse(
          JSON.stringify({
            success: false,
            code: guardError instanceof TaskDomainPolicyError ? guardError.code : 'document_changed',
            ...(guardError instanceof TaskDomainPolicyError
              ? { status: 'blocked', dispatched: false, retry: false }
              : {}),
            reason: `Refusing to execute ${param.name}: ${
              guardError instanceof Error ? guardError.message : String(guardError)
            }`,
            tabId: context.taskExecutionGuard.tabId,
          }),
        );
      }
    }

    const result = await tool.execute(args, context);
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
    if (targetTabId && context?.taskExecutionGuard?.domainPolicy === undefined && args.taskDomainPolicy === undefined) {
      tabFaviconManager.markTabActive(targetTabId);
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
