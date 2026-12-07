import { normalizeLearningHost, type CallToolResult, type ParsedCommand } from 'chrome-mcp-shared';
import { appendLearningStep, learningCliEnabled } from './activity-learning';
import { getLearningTaskPage } from './browser-dispatch';
import { taskPrefix } from './command-context';
import { learningRecipeStep } from './learning-recipe-step';

function learningHostFromUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) {
      return normalizeLearningHost(url.hostname);
    }
  } catch {}
  return undefined;
}

export async function captureCliLearning(
  command: ParsedCommand,
  signal: AbortSignal,
  execute: () => Promise<CallToolResult>,
  batch?: readonly ParsedCommand[],
): Promise<CallToolResult> {
  const taskId = command.options.task;
  if (
    (typeof taskId !== 'string' && !batch?.length) ||
    command.name.startsWith('context') ||
    ['task status', 'task finish', 'task cancel'].includes(command.name) ||
    command.name.startsWith('recipe record') ||
    !learningCliEnabled()
  ) {
    return execute();
  }
  const startedAt = Date.now();
  if (batch) {
    const touched = new Set(batch.map((step) => step.options.task));
    for (const touchedTask of touched) {
      if (typeof touchedTask === 'string') interruptLearning(touchedTask, startedAt);
    }
    return execute();
  }
  if (typeof taskId !== 'string') return execute();
  const owner = taskPrefix + taskId;
  const before = getLearningTaskPage(taskId, owner);
  let result: CallToolResult | undefined;
  try {
    result = await execute();
    return result;
  } finally {
    try {
      const after = getLearningTaskPage(taskId, owner);
      const host = after && learningHostFromUrl(after.url);
      const step =
        !signal.aborted && result && host ? learningRecipeStep(command, result) : undefined;
      const verified =
        step &&
        (command.name === 'open'
          ? host === learningHostFromUrl(command.operands[0])
          : before &&
            before.tabId === after?.tabId &&
            learningHostFromUrl(before.url) === host &&
            (command.name === 'nav'
              ? host === learningHostFromUrl(command.operands[0])
              : before.documentId === after?.documentId && before.url === after?.url));
      appendLearningStep(taskId, host, verified ? step : undefined, { startedAt });
    } catch {}
  }
}

function interruptLearning(taskId: string, startedAt: number) {
  try {
    appendLearningStep(taskId, undefined, undefined, { startedAt });
  } catch {}
}
