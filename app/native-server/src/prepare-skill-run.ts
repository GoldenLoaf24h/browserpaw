import { tryParseCallResult } from './browser-task-results';
import { commandFailed } from './command-result';
import type { CommandRun } from './command-utils';
import { syncLearnedRouting } from './learned-recipes';

export async function prepareSkillRun(
  run: CommandRun,
  id: string,
  homeDir: string,
  signal: AbortSignal,
) {
  const current = await run('chrome_skill', { action: 'get', id });
  const metadata = tryParseCallResult(current);
  const pending = metadata?.pendingBundledCandidate as { version?: number } | undefined;
  if (commandFailed(current) || typeof pending?.version !== 'number') return current;
  const validated = await run(
    'chrome_skill',
    { action: 'validate', id, version: pending.version },
    false,
  );
  if (!commandFailed(validated)) {
    syncLearnedRouting(homeDir);
    return run('chrome_skill', { action: 'get', id });
  }
  const failed = tryParseCallResult(validated);
  const mustStop =
    signal.aborted ||
    failed?.status === 'cancelled' ||
    failed?.status === 'unknown' ||
    failed?.code === 'profile_not_configured' ||
    failed?.code === 'profile_unavailable' ||
    failed?.outcome === 'unknown' ||
    failed?.code === 'extension_disconnected';
  return !mustStop && metadata?.status === 'active' && metadata.executionSupported !== false
    ? current
    : validated;
}
