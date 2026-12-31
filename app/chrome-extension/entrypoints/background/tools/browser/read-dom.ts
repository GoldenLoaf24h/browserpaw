import { tabFaviconManager } from './tab-favicon';
import { createErrorResponse, type ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from 'chrome-mcp-shared';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { DialogOpenedError, createDialogInterruptResponse } from '@/utils/race-cdp';
import { executeInPage } from './in-page-engine';
import { waitForPageSettle } from '@/utils/action-watchdog';
import { readFastDOM } from './read-dom-fast';
import { readStandardDOM } from './read-dom-standard';

export { fuseAccessibilityTreeIntoElements } from './read-dom-ax';

export interface ReadDOMParams {
  hint?: string;
  viewportThreshold?: number;
  tabId?: number;
  windowId?: number;
  highlight?: boolean;
  sessionId?: string;
  sessionContext?: string;
  cursor?: number;
  limit?: number;
  deltaOnly?: boolean;
  textDiff?: boolean;
  diffFormat?: 'json' | 'unified';
  maxChars?: number;
  maxTextLength?: number;
  format?: 'compact' | 'html' | 'fast';
  fast?: boolean;
  legacyVisibility?: boolean;
  viewportOnly?: boolean;
  activeViewportOnly?: boolean;
  /**
   * Prefer the visible main landmark, or exclude page chrome regions
   * (nav/aside/footer) when no main landmark exists. Active modals,
   * file inputs, labels, and aria-controls bindings are preserved.
   */
  mainOnly?: boolean;
  /**
   * CSS selector to scope parsing to a specific container/element (e.g. "#main-cart").
   * Only descendants and self within matching containers are indexed.
   */
  selector?: string;
  /**
   * Alias for selector. CSS selector to scope parsing to a specific container/element.
   */
  scope?: string;
  /**
   * CSS selector(s) to exclude from parsing (e.g. "#footer, #recommendations, .ad-banner").
   * Matching elements and their entire subtrees are pruned.
   */
  exclude?: string | string[];
  /**
   * Opt in to the bulky per-element detail blocks (indexedElements + indexMap).
   * Off by default: the pruned tree already carries index/tag/attributes/text
   * for every element, and the detail blocks duplicated it as pretty-printed
   * JSON — roughly 7x the payload for the same information. Only request them
   * when you need geometry (rect/safeClickPoint), per-element flags, or the
   * fast engine's structured actions and validation metadata.
   */
  includeDetails?: boolean;
  /**
   * When true and an active modal is detected, prunes background page elements
   * and scopes indexing to the active modal while protecting portals, dropdowns, and alerts.
   */
  isolateModal?: boolean;
  /**
   * When true, automatically detects and dismisses visible marketing popups, coupon modals,
   * and promotional overlays before indexing DOM nodes (default: false).
   */
  dismissOverlays?: boolean;
  /**
   * When true (default on long/feed/waterfall pages without selector), virtualizes and folds
   * repetitive offscreen subtrees into concise summaries to slash token overhead.
   */
  virtualizeViewport?: boolean;
  /**
   * When true (default: true), identifies composite card containers (article, [role="article"],
   * [role="listitem"], li) and aggregates fragmented leaf text nodes into unified structured card summaries.
   */
  flattenCards?: boolean;
}

export class ReadDOMTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.READ_DOM;

  async execute(args: ReadDOMParams = {}): Promise<ToolResult> {
    try {
      if (args.hint !== undefined) {
        if (
          typeof args.hint !== 'string' ||
          args.hint.length > 160 ||
          !/[\p{L}\p{N}]/u.test(args.hint)
        ) {
          return createErrorResponse(
            'Use a label hint containing letters or numbers (1-160 characters).',
          );
        }
        if (args.deltaOnly || args.textDiff || args.diffFormat) {
          return createErrorResponse('A label hint requires a full observation, not a delta.');
        }
      }
      const tab = await this.resolveAffinityTab({
        tabId: args.tabId,
        windowId: args.windowId,
        sessionId: args.sessionId || args.sessionContext,
      });
      if (!tab.id) {
        return createErrorResponse(`No active tab found for browserpaw observe`);
      }
      tabFaviconManager.markTabActive(tab.id);
      const existingDialog = cdpSessionManager.getPendingDialog(tab.id);
      if (existingDialog) {
        return createDialogInterruptResponse(new DialogOpenedError(existingDialog, 'before'));
      }

      if (args.dismissOverlays) {
        try {
          const dismissRes = await executeInPage({ tabId: tab.id }, 'inPageDismissOverlays', []);
          const count = dismissRes?.[0]?.result?.dismissedCount ?? 0;
          if (count > 0) {
            await waitForPageSettle(tab.id, { timeoutMs: 500 }).catch(() => {});
          }
        } catch {}
      }

      // Fast Snapshot Engine branch (bounded actions/text with WeakMap caching)
      const hasNonZeroCursor = typeof args.cursor === 'number' && args.cursor > 0;
      if (
        (args.fast || args.format === 'fast') &&
        !args.deltaOnly &&
        !args.hint &&
        !hasNonZeroCursor
      ) {
        return await readFastDOM({ ...tab, id: tab.id }, args);
      }

      return await readStandardDOM({ ...tab, id: tab.id }, args);
    } catch (error) {
      if (error instanceof DialogOpenedError) {
        return createDialogInterruptResponse(error);
      }
      return createErrorResponse(
        `Error executing browserpaw observe: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const readDOMTool = new ReadDOMTool();
