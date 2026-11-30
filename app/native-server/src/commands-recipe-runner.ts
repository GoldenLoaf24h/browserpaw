import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';
import { handleBrowserCall } from './browser-dispatch';
import { tryParseCallResult } from './browser-tasks';
import { taskPrefix, type Fields } from './command-context';
import { commandFailed } from './command-result';
import { CommandError } from './command-utils';
import { batchCommands, recipeSteps, runBatch, type BatchDispatch } from './commands-batch';
import {
  coerceWorkflowInputs,
  expandRecipeSteps,
  savedRecipeInputs,
  type SavedRecipe,
} from './learned-recipes';

export async function executeSavedRecipe(
  dispatch: BatchDispatch,
  id: string,
  definition: SavedRecipe,
  rawInputs: Record<string, string>,
  options: ParsedCommand['options'],
  signal: AbortSignal,
) {
  let steps: string[][];
  const templateSteps = recipeSteps(definition.steps);
  try {
    const coercedInputs = coerceWorkflowInputs(rawInputs, savedRecipeInputs(definition));
    steps = expandRecipeSteps(templateSteps, coercedInputs);
  } catch (error) {
    throw new CommandError(error instanceof Error ? error.message : String(error));
  }
  const needsAutoTask = !options.task && !options.tab && steps.some((step) => step[0] === 'open');
  if (!needsAutoTask) {
    const result = await runBatch(
      dispatch,
      batchCommands(steps, options),
      signal,
      {
        recipeId: id,
        ...(typeof options.task === 'string' ? { taskId: options.task } : {}),
      },
      templateSteps,
    );
    return { ...result, structuredContent: { ...result.structuredContent, recipeId: id } };
  }

  const started = await handleBrowserCall(
    'chrome_task',
    { action: 'start', name: `Recipe: ${id}` },
    taskPrefix,
    signal,
  );
  const startedData = tryParseCallResult(started);
  const autoTaskId = (startedData?.task as Fields | undefined)?.id;
  if (commandFailed(started) || typeof autoTaskId !== 'string') return started;
  let batchResult: CallToolResult | undefined;
  let batchError: unknown;
  try {
    batchResult = await runBatch(
      dispatch,
      batchCommands(steps, { ...options, task: autoTaskId }),
      signal,
      {
        taskId: autoTaskId,
        recipeId: id,
      },
      templateSteps,
    );
  } catch (error) {
    batchError = error;
  }
  let cleanupError: string | undefined;
  try {
    const finished = await handleBrowserCall(
      'chrome_task',
      { action: 'finish', taskId: autoTaskId },
      taskPrefix + autoTaskId,
      AbortSignal.timeout(15000),
    );
    if (commandFailed(finished)) {
      const data = tryParseCallResult(finished);
      const errorBlock = finished.content?.find((block) => block.type === 'text');
      cleanupError = String(
        data?.error ??
          data?.message ??
          (errorBlock?.type === 'text' ? errorBlock.text : undefined) ??
          'chrome_task finish failed',
      );
    }
  } catch (error) {
    cleanupError = error instanceof Error ? error.message : String(error);
  }
  if (batchError) {
    return {
      content: [],
      structuredContent: {
        success: false,
        status: 'failed',
        taskId: autoTaskId,
        error: batchError instanceof Error ? batchError.message : String(batchError),
        ...(cleanupError
          ? {
              cleanupPending: true,
              cleanupError,
              recovery: `browserpaw task finish --task ${autoTaskId}`,
            }
          : {}),
      },
      isError: true,
    };
  }
  const data = tryParseCallResult(batchResult!) ?? {};
  if (!cleanupError) return { ...batchResult!, structuredContent: { ...data, taskId: autoTaskId } };
  return {
    ...batchResult!,
    isError: true,
    structuredContent: {
      ...data,
      taskId: autoTaskId,
      cleanupPending: true,
      cleanupError,
      recovery: `browserpaw task finish --task ${autoTaskId}`,
      ...(!commandFailed(batchResult!)
        ? {
            success: false,
            status: 'cleanup_pending',
            error: `Recipe completed, but task cleanup failed: ${cleanupError}. Run browserpaw task finish --task ${autoTaskId}.`,
          }
        : {}),
    },
  };
}
