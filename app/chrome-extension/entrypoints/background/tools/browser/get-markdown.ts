import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES, truncateTextToChars } from 'chrome-mcp-shared';
import { executeInPage } from './in-page-engine';

export const DEFAULT_MARKDOWN_MAX_CHARS = 100_000;

export interface GetMarkdownParams {
  includeLinks?: boolean;
  /** Content-only mode: strip nav/header/footer/aside/form and scope to the main region */
  fit?: boolean;
  tabId?: number;
  windowId?: number;
  sessionId?: string;
  sessionContext?: string;
  /** Restrict extraction to one frame. Omit to merge all frames. */
  frameId?: number;
  /** Unicode-character budget for the returned markdown. */
  maxChars?: number;
}

export class GetMarkdownTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.GET_MARKDOWN;

  async execute(args: GetMarkdownParams = {}): Promise<ToolResult> {
    try {
      const tab = await this.resolveAffinityTab({
        tabId: args.tabId,
        windowId: args.windowId,
        sessionId: args.sessionId || args.sessionContext,
      });
      if (!tab.id) {
        return createErrorResponse('No active tab found for chrome_get_markdown');
      }

      const requestedFrameId = args.frameId;
      const hasExplicitFrame =
        typeof requestedFrameId === 'number' &&
        Number.isInteger(requestedFrameId) &&
        requestedFrameId >= 0;
      const target = hasExplicitFrame
        ? { tabId: tab.id, frameIds: [requestedFrameId] }
        : { tabId: tab.id, allFrames: true };

      const results = await executeInPage<string>(target, 'inPageExtractMarkdown', [
        args.includeLinks ?? true,
        args.fit ?? false,
      ]);

      const isErrorPageResult = (result: unknown): boolean =>
        Boolean(
          result && typeof result === 'object' && (result as { isErrorPage?: boolean }).isErrorPage,
        );

      const mainFrameResult = results?.find((result) => result.frameId === 0);
      const errorPageResult =
        (mainFrameResult && isErrorPageResult(mainFrameResult.result) && mainFrameResult) ||
        (hasExplicitFrame
          ? results?.find((result) => isErrorPageResult(result.result))
          : undefined);
      if (errorPageResult) {
        const rawResult = errorPageResult.result as { error?: string };
        const errMessage = rawResult?.error || 'Frame is showing Chrome error page';
        return createErrorResponse(`Cannot extract markdown from error page: ${errMessage}`);
      }

      const toMarkdownText = (rawResult: unknown): string =>
        typeof rawResult === 'string'
          ? rawResult
          : rawResult == null
            ? ''
            : JSON.stringify(rawResult);

      const frameTexts = (results ?? [])
        .filter((result) => !isErrorPageResult(result.result))
        .map((result) => ({
          frameId: result.frameId,
          text: toMarkdownText(result.result),
        }))
        .filter((entry) => entry.text.trim().length > 0);

      const mainFrame = frameTexts.find((entry) => entry.frameId === 0);
      const childFrames = frameTexts
        .filter((entry) => entry.frameId !== 0)
        .sort((a, b) => a.frameId - b.frameId);
      const orderedFrames = mainFrame ? [mainFrame, ...childFrames] : childFrames;

      const seen = new Set<string>();
      const segments: string[] = [];
      for (const frame of orderedFrames) {
        const dedupeKey = frame.text.trim();
        if (!dedupeKey || seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        segments.push(frame.text);
      }

      const markdown = segments.join('\n\n---\n\n');
      const requestedMaxChars = args.maxChars;
      const maxChars =
        typeof requestedMaxChars === 'number' &&
        Number.isFinite(requestedMaxChars) &&
        requestedMaxChars > 0
          ? Math.floor(requestedMaxChars)
          : DEFAULT_MARKDOWN_MAX_CHARS;
      const finalMarkdown = truncateTextToChars(markdown, maxChars, '\n\n...[truncated]').text;

      return {
        content: [
          {
            type: 'text',
            text: finalMarkdown,
          },
        ],
        isError: false,
      };
    } catch (error) {
      return createErrorResponse(
        `Error executing chrome_get_markdown: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const getMarkdownTool = new GetMarkdownTool();
