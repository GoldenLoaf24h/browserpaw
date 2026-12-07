import {
  SNAPSHOT_DIFF_CONTEXT_LINES,
  SNAPSHOT_DIFF_MAX_EDITS,
  SNAPSHOT_TEXT_MAX_BYTES,
  buildSnapshotTextDiff,
  type SnapshotTextDiffResult,
} from 'chrome-mcp-shared';
import { snapshotCacheManager, type SnapshotRepresentation } from './snapshot-cache-manager';

export interface SnapshotTextCacheKeyParams {
  observationKey: string;
  representation: SnapshotRepresentation;
  format?: string;
  limit?: number;
  maxTextLength?: number;
  maxChars?: number;
  budgetBytes?: number;
  url: string;
}

export function resolveSnapshotTextBudgetBytes(maxChars?: number): number {
  if (typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars > 0) {
    return Math.min(Math.floor(maxChars), SNAPSHOT_TEXT_MAX_BYTES);
  }
  return SNAPSHOT_TEXT_MAX_BYTES;
}

export function snapshotTextCacheKey(params: SnapshotTextCacheKeyParams): string {
  return JSON.stringify([
    params.observationKey,
    params.representation,
    params.format ?? 'compact',
    typeof params.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : 250,
    typeof params.maxTextLength === 'number' && params.maxTextLength > 0
      ? Math.floor(params.maxTextLength)
      : 120,
    params.url,
  ]);
}

export interface ComputeTextDiffForTabOptions {
  textCacheKey: string;
  url: string;
  completeCoverage: boolean;
  maxBytes?: number;
  maxEdits?: number;
  contextLines?: number;
}

export function computeTextDiffForTab(
  tabId: number,
  currentText: string,
  options: ComputeTextDiffForTabOptions,
): SnapshotTextDiffResult {
  const previousText = options.completeCoverage
    ? snapshotCacheManager.getTextBaseline(tabId, options.textCacheKey, options.url)
    : null;
  const result = buildSnapshotTextDiff(previousText, currentText, {
    maxBytes: options.maxBytes ?? SNAPSHOT_TEXT_MAX_BYTES,
    maxEdits: options.maxEdits ?? SNAPSHOT_DIFF_MAX_EDITS,
    contextLines: options.contextLines ?? SNAPSHOT_DIFF_CONTEXT_LINES,
  });
  if (options.completeCoverage) {
    snapshotCacheManager.setTextBaseline(tabId, {
      text: currentText,
      textCacheKey: options.textCacheKey,
      url: options.url,
    });
  }
  return result;
}
