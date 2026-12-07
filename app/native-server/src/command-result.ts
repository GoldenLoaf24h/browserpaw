import type { CallToolResult } from 'chrome-mcp-shared';
import { tryParseCallResult } from './browser-task-results';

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

export function commandFailed(result: CallToolResult): boolean {
  const data = tryParseCallResult(result);
  return Boolean(result.isError) || isFailureData(data ?? undefined);
}
