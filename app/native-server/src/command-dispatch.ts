import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';
import { createCommandContext } from './command-context';
import { argumentCount, CommandError, integer, isOfflineRecipeCommand } from './command-utils';
import { dispatchActions, truncateTextResult } from './commands-actions';
import { dispatchAdvanced } from './commands-advanced';
import { batchCommands, resolveBatchInput, runBatch } from './commands-batch';
import { dispatchData } from './commands-data';
import { dispatchDebug } from './commands-debug';
import { dispatchNavigation } from './commands-navigation';
import { dispatchPage } from './commands-page';
import { dispatchRecipe } from './commands-recipes';
import { dispatchTask } from './commands-tasks';
import { dispatchWait } from './commands-wait';
import { dispatchContext, dispatchContextClear, dispatchContextMemory } from './commands-context';
import { runLearningCommand } from './commands-learning';
import { commandDisplayAgent } from './command-tab-reservation';
import { dispatchWebfetch } from './commands-webfetch';
import { dispatchWebsearch } from './commands-websearch';
import { runOfflineRecipeCommand } from './recipe-offline';
import { dispatchRecipeRecording, recordCompletedRecipeStep } from './recipe-recording';

export { CommandError, integer, parseTarget } from './command-utils';
export { batchCommands, resolveBatchInput } from './commands-batch';
export { matchesUrlExpectation, type UrlExpectationMatch } from './commands-wait';

export function ensureTextContentFallback(result: CallToolResult): CallToolResult {
  if (
    !Array.isArray(result.content) ||
    result.content.length > 0 ||
    result.structuredContent === undefined
  )
    return result;
  return {
    ...result,
    content: [{ type: 'text', text: JSON.stringify(result.structuredContent) }],
  };
}

export async function dispatchCommand(
  command: ParsedCommand,
  signal: AbortSignal,
  input?: unknown,
  preparedBatch?: ParsedCommand[],
  idleForLearning = false,
): Promise<CallToolResult> {
  const result = ensureTextContentFallback(
    await dispatch(command, signal, input, preparedBatch, idleForLearning),
  );
  if (
    !command.options.task ||
    command.name === 'webfetch' ||
    command.name === 'websearch' ||
    command.name.startsWith('recipe ')
  )
    return result;
  return ensureTextContentFallback(await recordCompletedRecipeStep(command, result));
}

async function dispatch(
  command: ParsedCommand,
  signal: AbortSignal,
  input?: unknown,
  preparedBatch?: ParsedCommand[],
  idleForLearning = false,
): Promise<CallToolResult> {
  if (isOfflineRecipeCommand(command)) {
    return {
      content: [],
      structuredContent: runOfflineRecipeCommand(
        command,
        typeof input === 'string' ? input : undefined,
      ),
    };
  }
  const { name, options } = command;
  if (name === 'webfetch') return dispatchWebfetch(command, signal);
  if (name === 'websearch') return dispatchWebsearch(command, signal);
  if (name === 'context memory') return dispatchContextMemory(command);
  if (name === 'context clear') return dispatchContextClear(command);
  if (name.startsWith('context learn ')) {
    return {
      content: [],
      structuredContent: runLearningCommand(
        command,
        undefined,
        commandDisplayAgent.getStore(),
        idleForLearning,
      ) as unknown as Record<string, unknown>,
    };
  }
  const context = createCommandContext(command, signal);
  if (name === 'context') return dispatchContext(command, context, signal);
  const { run } = context;
  const delegated =
    dispatchData(command, run) ?? dispatchDebug(command, run) ?? dispatchPage(command, run);
  if (delegated) {
    if (name === 'text' && options['max-chars'] !== undefined) {
      const maxChars = integer(options['max-chars'], 'Character limit');
      return truncateTextResult(await delegated, maxChars, command.operands[0] !== undefined);
    }
    return delegated;
  }

  if (name === 'batch') {
    argumentCount(command, 0, 1);
    return runBatch(
      dispatchCommand,
      preparedBatch ?? batchCommands(resolveBatchInput(command, input), options),
      signal,
    );
  }
  if (name === 'wait') return dispatchWait(command, context, signal);
  if (name === 'recipe record' || name === 'recipe record start' || name === 'recipe record stop') {
    return dispatchRecipeRecording(command, context.taskId);
  }
  if (name.startsWith('recipe '))
    return dispatchRecipe(command, context, signal, input, dispatchCommand);

  const browserCommand =
    dispatchNavigation(command, context) ??
    dispatchActions(command, context, input) ??
    dispatchAdvanced(command, context, input, signal) ??
    dispatchTask(command, context);
  if (browserCommand) return browserCommand;
  throw new CommandError(`Unsupported browser command ${name}.`);
}
