import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';
import { createCommandContext } from './command-context';
import { argumentCount, CommandError, integer } from './command-utils';
import { dispatchActions, truncateTextResult } from './commands-actions';
import { dispatchAdvanced } from './commands-advanced';
import { batchCommands, runBatch } from './commands-batch';
import { dispatchData } from './commands-data';
import { dispatchDebug } from './commands-debug';
import { dispatchNavigation } from './commands-navigation';
import { dispatchPage } from './commands-page';
import { dispatchRecipe } from './commands-recipes';
import { dispatchTask } from './commands-tasks';
import { dispatchWait } from './commands-wait';

export { CommandError, integer, parseTarget } from './command-utils';
export { batchCommands } from './commands-batch';
export { matchesUrlExpectation, type UrlExpectationMatch } from './commands-wait';

export async function dispatchCommand(
  command: ParsedCommand,
  signal: AbortSignal,
  input?: unknown,
  preparedBatch?: ParsedCommand[],
): Promise<CallToolResult> {
  const { name, options } = command;
  const context = createCommandContext(command, signal);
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
    argumentCount(command, 1);
    return runBatch(dispatchCommand, preparedBatch ?? batchCommands(input, options), signal);
  }
  if (name === 'wait') return dispatchWait(command, context, signal);
  if (name.startsWith('recipe '))
    return dispatchRecipe(command, context, signal, input, dispatchCommand);

  const browserCommand =
    dispatchNavigation(command, context) ??
    dispatchActions(command, context, input) ??
    dispatchAdvanced(command, context, input) ??
    dispatchTask(command, context);
  if (browserCommand) return browserCommand;
  throw new CommandError(`Unsupported browser command ${name}.`);
}
