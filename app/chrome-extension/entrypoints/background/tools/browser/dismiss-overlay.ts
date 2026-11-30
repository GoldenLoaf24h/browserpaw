import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { executeInPage } from './in-page-engine';
import { waitForPageSettle } from '@/utils/action-watchdog';
import { tabFaviconManager } from './tab-favicon';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { dispatchMousePressRelease, isCdpOutcomeUncertainError, raceCdp } from '@/utils/race-cdp';
import type {
  DismissedOverlayInfo,
  DismissOverlaysResult,
  DismissOverlayTargetState,
} from './dom-indexer/dismiss-overlays';

export interface DismissOverlayToolParams {
  tabId?: number;
  windowId?: number;
  maxOverlays?: number;
  waitForSettle?: boolean;
  settleTimeoutMs?: number;
  sessionId?: string;
  sessionContext?: string;
}

export class DismissOverlayTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.DISMISS_OVERLAY;

  async execute(args: DismissOverlayToolParams = {}): Promise<ToolResult> {
    try {
      const tab = await this.resolveAffinityTab({
        tabId: args.tabId,
        windowId: args.windowId,
        sessionId: args.sessionId || args.sessionContext,
      });
      if (!tab.id) {
        return createErrorResponse('No active tab found for chrome_dismiss_overlay');
      }
      const targetTabId: number = tab.id;
      tabFaviconManager.markTabActive(targetTabId);

      const maxDismissals =
        typeof args.maxOverlays === 'number' && args.maxOverlays > 0 ? args.maxOverlays : 5;

      const [scan] = await executeInPage<DismissOverlaysResult>(
        { tabId: targetTabId },
        'inPageDismissOverlays',
        [{ maxDismissals, collectClickTargets: true }],
      );
      if (!scan?.result) throw new Error('Could not inspect overlays in the target document');
      const { overlays } = scan.result;
      let { dismissedCount } = scan.result;
      const clickErrors: string[] = [];
      let outcomeUnknown = false;
      const needsVerification: Array<{ overlay: DismissedOverlayInfo; targetId: number }> = [];
      const targets = overlays.flatMap((overlay) => {
        const targetId = overlay.targetId;
        delete overlay.targetId;
        return targetId === undefined ? [] : [{ overlay, targetId }];
      });

      const probe = async (targetId: number, dispatch = false) => {
        const documentId = scan.documentId;
        if (!documentId) throw new Error('Could not identify the overlay document');
        const [response] = await executeInPage<DismissOverlayTargetState>(
          { tabId: targetTabId, documentIds: [documentId] },
          'inPageDismissOverlays',
          [{ targetId, dispatch }],
        );
        return response?.result;
      };

      const closeTargets = async (canClickPhysically: boolean) => {
        for (const { overlay, targetId } of targets) {
          const escape = overlay.action === 'escape_ready';
          const physical = canClickPhysically && !escape;
          let state: DismissOverlayTargetState | undefined;
          try {
            state = await probe(targetId, !physical);
          } catch (error) {
            if (!physical) outcomeUnknown = true;
            throw error;
          }
          if (!state?.point) {
            overlay.action = 'close_control_not_actionable';
            continue;
          }

          if (!escape) Object.assign(overlay, state.point);
          if (physical) {
            overlay.action = 'physical_attempted_still_present';
            await dispatchMousePressRelease(
              (params) => raceCdp(targetTabId, 'Input.dispatchMouseEvent', params),
              {
                ...state.point,
                type: 'mousePressed',
                button: 'left',
                buttons: 1,
                clickCount: 1,
              },
            );
            overlay.isTrusted = true;
          } else {
            overlay.action = escape ? 'dispatched_escape' : 'synthetic_attempted_still_present';
            if (state.dismissed === true) {
              if (!escape) overlay.action = 'clicked_close_button';
              overlay.dismissed = true;
              dismissedCount++;
              continue;
            }
          }
          needsVerification.push({ overlay, targetId });
        }
      };

      if (targets.length > 0) {
        let attached = false;
        try {
          if (targets.some(({ overlay }) => overlay.action === 'close_control_ready')) {
            try {
              await cdpSessionManager.withSession(targetTabId, 'dismiss-overlay', async () => {
                attached = true;
                await closeTargets(true);
              });
            } catch (error) {
              // Once the session starts, a failed input may already have reached the page.
              if (attached) throw error;
              await closeTargets(false);
            }
          } else {
            await closeTargets(false);
          }
        } catch (error) {
          outcomeUnknown ||= isCdpOutcomeUncertainError(error);
          clickErrors.push(error instanceof Error ? error.message : String(error));
        }
      }

      if (args.waitForSettle !== false && (dismissedCount > 0 || needsVerification.length > 0)) {
        await waitForPageSettle(targetTabId, {
          timeoutMs: args.settleTimeoutMs ?? 800,
        });
      }

      for (const { overlay, targetId } of needsVerification) {
        try {
          const state = await probe(targetId);
          if (state?.dismissed === true) {
            if (overlay.action !== 'dispatched_escape') overlay.action = 'clicked_close_button';
            overlay.dismissed = true;
            dismissedCount++;
          } else if (state?.dismissed !== false) {
            throw new Error('Could not verify the overlay after clicking its close control');
          }
        } catch (error) {
          outcomeUnknown = true;
          clickErrors.push(error instanceof Error ? error.message : String(error));
        }
      }

      const remaining = overlays.filter((overlay) => overlay.dismissed === false).length;
      const success = clickErrors.length === 0 && remaining === 0;
      const outcome = {
        success,
        tabId: targetTabId,
        dismissedCount,
        overlays,
        ...(outcomeUnknown ? { outcome: 'unknown', retry: false } : {}),
        ...(clickErrors.length > 0 ? { errors: clickErrors } : {}),
        message:
          success && dismissedCount > 0
            ? `Successfully dismissed ${dismissedCount} overlay(s)/popup(s)`
            : success
              ? 'No active marketing popups or overlays detected on the page'
              : `Dismissed ${dismissedCount} overlay(s). ${remaining} dismissal(s) unverified.${
                  clickErrors.length > 0 ? ` ${clickErrors.join('; ')}` : ''
                }`,
      };

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(outcome),
          },
        ],
        isError: !success,
      };
    } catch (error) {
      return createErrorResponse(
        `Error executing chrome_dismiss_overlay: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const dismissOverlayTool = new DismissOverlayTool();
