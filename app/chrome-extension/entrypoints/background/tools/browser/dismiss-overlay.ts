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

      const overlays: DismissedOverlayInfo[] = [];
      let dismissedCount = 0;
      const clickErrors: string[] = [];
      let outcomeUnknown = false;
      let firstDocumentId: string | undefined;

      for (let round = 0; round < maxDismissals; round++) {
        const remainingBudget = maxDismissals - dismissedCount;
        if (remainingBudget <= 0) break;

        let scanResults:
          Awaited<ReturnType<typeof executeInPage<DismissOverlaysResult>>> | undefined;
        try {
          scanResults = await executeInPage<DismissOverlaysResult>(
            { tabId: targetTabId },
            'inPageDismissOverlays',
            [{ maxDismissals: remainingBudget, collectClickTargets: true }],
          );
        } catch (error) {
          if (round === 0) throw error;
          break;
        }
        const scan = scanResults?.[0];
        if (!scan?.result) {
          if (round === 0) throw new Error('Could not inspect overlays in the target document');
          break;
        }
        if (round === 0) {
          firstDocumentId = scan.documentId;
        } else if (firstDocumentId && scan.documentId && scan.documentId !== firstDocumentId) {
          break;
        }

        const roundOverlays = scan.result.overlays;
        if (roundOverlays.length === 0) break;

        let roundDismissed = scan.result.dismissedCount;
        const roundClickErrors: string[] = [];
        let roundOutcomeUnknown = false;
        const needsVerification: Array<{ overlay: DismissedOverlayInfo; targetId: number }> = [];
        const targets = roundOverlays.flatMap((overlay) => {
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
            const physical = canClickPhysically && (!escape || overlay.topLayer === true);
            let state: DismissOverlayTargetState | undefined;
            try {
              state = await probe(targetId, !physical);
            } catch (error) {
              if (!physical) roundOutcomeUnknown = true;
              throw error;
            }
            if (!state?.point) {
              overlay.action = 'close_control_not_actionable';
              continue;
            }

            if (!escape) Object.assign(overlay, state.point);
            if (physical && escape) {
              const key = {
                key: 'Escape',
                code: 'Escape',
                windowsVirtualKeyCode: 27,
                nativeVirtualKeyCode: 27,
              };
              overlay.action = 'dispatched_escape';
              try {
                await raceCdp(targetTabId, 'Input.dispatchKeyEvent', {
                  ...key,
                  type: 'rawKeyDown',
                });
                overlay.isTrusted = true;
              } finally {
                await raceCdp(targetTabId, 'Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
              }
            } else if (physical) {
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
                roundDismissed++;
                continue;
              }
            }
            needsVerification.push({ overlay, targetId });
          }
        };

        if (targets.length > 0) {
          let attached = false;
          try {
            if (
              targets.some(
                ({ overlay }) => overlay.action === 'close_control_ready' || overlay.topLayer,
              )
            ) {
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
            roundOutcomeUnknown ||= isCdpOutcomeUncertainError(error);
            roundClickErrors.push(error instanceof Error ? error.message : String(error));
          }
        }

        if (args.waitForSettle !== false && (roundDismissed > 0 || needsVerification.length > 0)) {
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
              roundDismissed++;
            } else if (state?.dismissed !== false) {
              throw new Error('Could not verify the overlay after clicking its close control');
            }
          } catch (error) {
            roundOutcomeUnknown = true;
            roundClickErrors.push(error instanceof Error ? error.message : String(error));
          }
        }

        overlays.push(...roundOverlays);
        dismissedCount += roundDismissed;
        clickErrors.push(...roundClickErrors);
        outcomeUnknown ||= roundOutcomeUnknown;

        const roundRemaining = roundOverlays.filter(
          (overlay) => overlay.dismissed === false,
        ).length;
        if (
          targets.length === 0 ||
          roundDismissed === 0 ||
          roundClickErrors.length > 0 ||
          roundOutcomeUnknown ||
          roundRemaining > 0
        ) {
          break;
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
