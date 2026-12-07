import type { CallToolResult } from 'chrome-mcp-shared';
import { tryParseCallResult } from './browser-task-results';

export function commandFailed(result: CallToolResult) {
  const data = tryParseCallResult(result);
  return (
    result.isError ||
    data?.success === false ||
    data?.ok === false ||
    ['unknown', 'blocked', 'cancelled', 'failed', 'unverified'].includes(String(data?.status))
  );
}
