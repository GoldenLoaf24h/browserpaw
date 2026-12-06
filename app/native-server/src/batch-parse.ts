import { parseCommand, type ParsedCommand } from 'chrome-mcp-shared';
import { assertBatchStep, CommandError } from './command-utils';

// Pure batch parsing. This module must stay free of host imports (no
// ./browser-dispatch or ./browser-tasks) so the CLI bundle does not pull in the
// Native host graph through offline recipe validation.

export function recipeSteps(input: unknown): string[][] {
  if (!Array.isArray(input) || !input.length || input.length > 100)
    throw new CommandError('Expected an array of 1–100 command argument arrays.');
  return input.map((args) => {
    if (!Array.isArray(args) || args.some((part) => typeof part !== 'string'))
      throw new CommandError('Each batch step must be an array of arguments.');
    return args;
  });
}

export function batchCommands(input: unknown, options: ParsedCommand['options']): ParsedCommand[] {
  return recipeSteps(input).map((args) => {
    let parsed: ParsedCommand;
    try {
      parsed = parseCommand(args);
    } catch (error) {
      throw new CommandError(error instanceof Error ? error.message : String(error));
    }
    assertBatchStep(parsed);
    return {
      ...parsed,
      options: {
        ...parsed.options,
        ...(options.task === undefined ? {} : { task: options.task }),
        ...(options.tab === undefined ? {} : { tab: options.tab }),
        ...(options.frame === undefined ? {} : { frame: options.frame }),
      },
    };
  });
}
