import { createHash } from 'node:crypto';
import { normalizeLearningHost, type CallToolResult, type ParsedCommand } from 'chrome-mcp-shared';
import { appendLearningStep, learningCliEnabled } from './activity-learning';
import { getLearningTaskPage } from './browser-dispatch';
import { sameHttpOrigin } from './browser-task-navigation';
import { isRecord, tryParseCallResult } from './browser-task-results';
import { taskPrefix } from './command-context';
import { commandFailed } from './command-result';
import { learningRecipeStep } from './learning-recipe-step';

function objectScope(value: string | undefined) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const selectors = [
      'account',
      'account_id',
      'user',
      'uid',
      'user_id',
      'org',
      'workspace',
      'project',
      'id',
      'item',
      'object',
      'team',
    ];
    const identity = selectors.map((key) => url.searchParams.get(key));
    return createHash('sha256')
      .update(JSON.stringify([url.origin, url.pathname, identity]))
      .digest('hex')
      .slice(0, 24);
  } catch {
    return undefined;
  }
}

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
    command.name === 'task status' ||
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
  if (command.name === 'task cancel' || command.name === 'task finish') {
    const result = await execute();
    try {
      if (!signal.aborted && !commandFailed(result)) {
        appendLearningStep(taskId, undefined, undefined, {
          startedAt,
          finished: command.name === 'task finish',
        });
      }
    } catch {}
    return result;
  }
  const owner = taskPrefix + taskId;
  const before = getLearningTaskPage(taskId, owner);
  let result: CallToolResult | undefined;
  try {
    result = await execute();
    return result;
  } finally {
    try {
      const after = getLearningTaskPage(taskId, owner);
      const receipt = result && tryParseCallResult(result);
      const pending =
        command.name === 'nav' &&
        after?.pendingDocumentId &&
        receipt?.pendingDocumentId === after.pendingDocumentId
          ? after.pendingDocumentId
          : undefined;
      const url = pending ? after?.pendingUrl : after?.url;
      const host = url && learningHostFromUrl(url);
      const step =
        !signal.aborted && result && host ? learningRecipeStep(command, result) : undefined;
      const pageChanged =
        before && after && (before.documentId !== after.documentId || before.url !== after.url);
      if (
        pageChanged &&
        step &&
        result &&
        ['click', 'press', 'select', 'fill'].includes(command.name) &&
        sameHttpOrigin(before.url, after.url)
      ) {
        const interaction = receipt?.interaction;
        if (
          isRecord(interaction) &&
          isRecord(interaction.execution) &&
          interaction.execution.status === 'dispatched' &&
          receipt?.urlChanged === true &&
          receipt.previousUrl === before.url &&
          receipt.currentUrl === after.url
        )
          step.navigated = true;
      }
      const verified =
        step &&
        (!after?.pendingDocumentId || pending) &&
        (command.name === 'open'
          ? host === learningHostFromUrl(command.operands[0])
          : before &&
            before.tabId === after?.tabId &&
            (command.name === 'nav' || learningHostFromUrl(before.url) === host) &&
            (command.name === 'nav'
              ? host === learningHostFromUrl(command.operands[0])
              : !pageChanged || step.navigated === true));
      const failed =
        !signal.aborted &&
        result &&
        (commandFailed(result) || receipt?.success === false || receipt?.conditionMet === false);
      const adopted =
        command.name === 'task resume' &&
        command.options.adopt === true &&
        !signal.aborted &&
        result &&
        !failed &&
        before?.pendingDocumentId &&
        before.tabId === after?.tabId &&
        before.pendingDocumentId === after.documentId &&
        !after.pendingDocumentId;
      if (!(
        command.name === 'observe' &&
        before?.pendingDocumentId &&
        before.pendingDocumentId === after?.pendingDocumentId
      ))
        appendLearningStep(taskId, host, verified ? step : undefined, {
          startedAt,
          ...(before ? { previousHost: learningHostFromUrl(before.url) } : {}),
          ...(verified && ['open', 'nav'].includes(command.name)
            ? { scopeKey: objectScope(url) }
            : {}),
          ...(pending && verified ? { pendingDocument: pending } : {}),
          ...(adopted
            ? { adoptedDocument: after.documentId, scopeKey: objectScope(after.url) }
            : {}),
          ...(failed ? { failedCommand: command.name } : {}),
        });
    } catch {}
  }
}

function interruptLearning(taskId: string, startedAt: number) {
  try {
    appendLearningStep(taskId, undefined, undefined, { startedAt });
  } catch {}
}
