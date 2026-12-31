import { createErrorResponse, type ToolCallContext, type ToolResult } from '@/common/tool-handler';
import { assertAgentSiteTab, readAgentControl } from '@/common/agent-policy';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'chrome-mcp-shared';

export interface HumanInterventionParams {
  reason: string;
  timeoutMs?: number;
  tabId?: number;
  sessionId?: string;
  sessionContext?: string;
}

const TRANSIENT_NAVIGATION_ERROR_RE =
  /message port closed|receiving end does not exist|could not establish connection|frame was removed|back\/forward cache|bfcache|tab.*not ready/i;

function isTransientNavigationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return TRANSIENT_NAVIGATION_ERROR_RE.test(message);
}

async function waitForTabReady(tabId: number, maxWaitMs: number): Promise<void> {
  if (maxWaitMs <= 0) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) {
    throw new Error(`Tab ${tabId} was closed during human intervention`);
  }
  if (tab.status !== 'loading') {
    await new Promise((resolve) => setTimeout(resolve, Math.min(120, maxWaitMs)));
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        chrome.tabs.onUpdated?.removeListener(onUpdated);
      } catch {}
      try {
        chrome.tabs.onRemoved?.removeListener(onRemoved);
      } catch {}
      resolve();
    };
    const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.TabChangeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        finish();
      }
    };
    const onRemoved = (removedTabId: number) => {
      if (removedTabId === tabId) {
        finish();
      }
    };
    try {
      chrome.tabs.onUpdated?.addListener(onUpdated);
      chrome.tabs.onRemoved?.addListener(onRemoved);
    } catch {}
    timer = setTimeout(finish, Math.min(500, maxWaitMs));
  });
}

/**
 * Human-in-the-Loop intervention tool.
 * Enables the agent to request real human assistance (SMS 2FA, drag captcha, payment verification).
 * Displays a non-intrusive floating glassmorphism banner in the webpage and waits for human completion.
 */
export class HumanInterventionTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.REQUEST_HUMAN_INTERVENTION;

  async execute(args: HumanInterventionParams, context?: ToolCallContext): Promise<ToolResult> {
    if (!args || typeof args.reason !== 'string' || !args.reason.trim()) {
      return createErrorResponse('reason is required and must explain what the user needs to do');
    }

    const sessionId = args.sessionId || args.sessionContext;
    let targetTab: chrome.tabs.Tab;

    try {
      if (typeof args.tabId === 'number') {
        const t = await this.tryGetTab(args.tabId, sessionId);
        if (!t || !t.id) return createErrorResponse(`Tab with ID ${args.tabId} not found`);
        targetTab = t;
      } else {
        targetTab = await this.resolveAffinityTab({ tabId: args.tabId, sessionId });
      }
    } catch (error) {
      return createErrorResponse(
        `Failed to resolve tab: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const tabId = targetTab.id;
    if (typeof tabId !== 'number') return createErrorResponse('Invalid target tab ID');

    const timeoutMs =
      typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
        ? args.timeoutMs
        : 60000;
    const reason = args.reason.trim();
    const startTime = Date.now();
    const deadline = startTime + timeoutMs;
    let navigationsSurvived = 0;
    const requestId = crypto.randomUUID();
    const cancel = () => {
      void Promise.resolve()
        .then(() =>
          chrome.tabs.sendMessage(
            tabId,
            { type: 'HUMAN_INTERVENTION_CANCEL', requestId },
            { frameId: 0 },
          ),
        )
        .catch(() => {});
    };
    const signal = context?.signal;

    try {
      let response: any;
      while (true) {
        signal?.throwIfAborted();
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          throw new Error(`Human intervention timed out after ${timeoutMs / 1000}s`);
        }

        const requestPromise = chrome.tabs.sendMessage(
          tabId,
          {
            type: 'HUMAN_INTERVENTION_REQUEST',
            requestId,
            reason,
            timeoutMs: remainingMs,
          },
          { frameId: 0 },
        );

        let timer: ReturnType<typeof setTimeout> | null = null;
        let onAbort: (() => void) | undefined;
        const timeoutPromise = new Promise<never>((_, reject) => {
          onAbort = () => {
            cancel();
            reject(new Error('Human intervention cancelled'));
          };
          signal?.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(() => {
            cancel();
            reject(new Error(`Human intervention timed out after ${timeoutMs / 1000}s`));
          }, remainingMs);
        });

        try {
          response = (await Promise.race([requestPromise, timeoutPromise])) as any;
          if (response?.reason === 'navigation') throw new Error('Frame was removed');
          if (response?.reason === 'timeout') throw new Error('Human intervention timed out');
          break;
        } catch (attemptError) {
          if (!isTransientNavigationError(attemptError)) {
            throw attemptError;
          }
          const afterFailRemainingMs = deadline - Date.now();
          if (afterFailRemainingMs <= 0) {
            throw new Error(`Human intervention timed out after ${timeoutMs / 1000}s`);
          }
          navigationsSurvived += 1;
          await waitForTabReady(tabId, afterFailRemainingMs);
          const tabStillOpen = await chrome.tabs.get(tabId).catch(() => null);
          if (!tabStillOpen) {
            throw new Error(`Tab ${tabId} was closed during human intervention`);
          }
          const control = await readAgentControl();
          if (control.persistentPaused || control.sessionPaused)
            throw new Error('Agent control paused');
          if (control.sitePolicy) assertAgentSiteTab(control.sitePolicy, tabStillOpen);
        } finally {
          if (onAbort) signal?.removeEventListener('abort', onAbort);
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
        }
      }
      if (response?.ok !== true || response?.action !== 'completed_by_user' || response.cancelled) {
        const cancelReason =
          (typeof response?.reason === 'string' && response.reason.trim()) ||
          (typeof response?.error === 'string' && response.error.trim()) ||
          'confirmation missing';
        return createErrorResponse(`Human intervention not completed: ${cancelReason}`);
      }
      const durationMs = Date.now() - startTime;

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                success: true,
                resolved: true,
                action: response.action,
                tabId,
                readyToResume: false,
                verification: 'required',
                durationSeconds: Math.round(durationMs / 1000),
                ...(navigationsSurvived > 0 ? { navigationsSurvived } : {}),
                message:
                  'User acknowledged the handoff. Check the page for the requested result before resuming.',
              },
              null,
              2,
            ),
          },
        ],
        isError: false,
      };
    } catch (error) {
      return createErrorResponse(
        `Human intervention not completed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const humanInterventionTool = new HumanInterventionTool();
