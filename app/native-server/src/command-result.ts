import type { CallToolResult } from 'chrome-mcp-shared';
import { isRecord, tryParseCallResult } from './browser-task-results';

export function isFailureData(data: Record<string, unknown> | undefined): boolean {
  return (
    data?.success === false ||
    data?.ok === false ||
    ['unknown', 'blocked', 'cancelled', 'failed', 'unverified', 'error'].includes(
      String(data?.status ?? ''),
    ) ||
    ['failed', 'blocked', 'unknown', 'cancelled'].includes(String(data?.outcome ?? ''))
  );
}

export function hasCompleteObservation(
  data: Record<string, unknown> | null,
  scoped: boolean,
): boolean {
  if (
    !data ||
    data.partial === true ||
    data.status === 'partial' ||
    data.scanTruncated === true ||
    data.treeTruncated === true ||
    data.occlusionBudgetExhausted === true ||
    (data.omittedCandidates !== undefined && data.omittedCandidates !== 0) ||
    (isRecord(data.coverage) && data.coverage.status !== 'complete')
  )
    return false;
  return (
    !scoped ||
    (data.selectorMatched === true &&
      typeof data.totalElements === 'number' &&
      Number.isSafeInteger(data.totalElements) &&
      data.totalElements > 0)
  );
}

export function hasStrongHint(data: Record<string, unknown> | null, scoped = false): boolean {
  const hint = data?.hintSummary;
  return (
    hasCompleteObservation(data, scoped) &&
    isRecord(hint) &&
    typeof hint.matchedElements === 'number' &&
    Number.isSafeInteger(hint.matchedElements) &&
    hint.matchedElements > 0 &&
    (hint.topMatches === undefined || hint.topMatches === 1) &&
    (hint.actionableMatches === undefined ||
      (typeof hint.actionableMatches === 'number' &&
        Number.isSafeInteger(hint.actionableMatches) &&
        hint.actionableMatches > 0 &&
        hint.actionableMatches <= hint.matchedElements)) &&
    hint.partial === false &&
    hint.ambiguousBest === false &&
    hint.bestBlocked === false &&
    (hint.bestMatch === 'exact' || hint.bestMatch === 'phrase' || hint.bestMatch === 'terms')
  );
}

export function hasFindMatches(data: Record<string, unknown> | null): boolean {
  if (!data) return false;
  const count =
    data.totalMatches ?? (Array.isArray(data.matches) ? data.matches.length : undefined);
  return (
    typeof count === 'number' &&
    Number.isSafeInteger(count) &&
    count > 0 &&
    (!Array.isArray(data.matches) || data.matches.length > 0)
  );
}

export function commandFailed(result: CallToolResult): boolean {
  const data = tryParseCallResult(result);
  return Boolean(result.isError) || isFailureData(data ?? undefined);
}
