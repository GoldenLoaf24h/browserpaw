import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';
import { updateRecipeRecording } from './browser-dispatch';
import { tryParseCallResult } from './browser-tasks';
import type { RecipeRecordingStep } from './browser-task-types';
import { taskPrefix } from './command-context';
import { commandFailed } from './command-result';
import { argumentCount, CommandError } from './command-utils';
import { browserPawHome, saveRecipeCandidate, type SavedRecipe } from './learned-recipes';
import { recipeCandidateReceipt } from './recipe-offline';

export function recordableRecipeStep(command: ParsedCommand): RecipeRecordingStep | undefined {
  const { name, operands, options } = command;
  if (Object.keys(options).some((option) => option !== 'task' && option !== 'json')) return;
  if (
    (name === 'open' || name === 'nav') &&
    operands.length === 1 &&
    /^https?:\/\//i.test(operands[0])
  )
    return name;
  if (name === 'find' && operands.length === 1) return name;
  if (operands.length === 0 && (name === 'observe' || name === 'text' || name === 'screenshot')) {
    return name;
  }
}

export function recordedRecipe(id: string, steps: readonly RecipeRecordingStep[], title?: string) {
  const inputs: NonNullable<SavedRecipe['inputs']> = {};
  const recipeSteps = steps.map((step, index) => {
    if (step === 'open' || step === 'nav' || step === 'find') {
      const input = `${step === 'find' ? 'pattern' : 'url'}_${index + 1}`;
      inputs[input] = { type: 'string', required: true };
      return [step, '--', `{{${input}}}`];
    }
    if (step === 'observe' || step === 'text' || step === 'screenshot') return [step];
    throw new CommandError('The recorded step is unsupported.');
  });
  return { id, ...(title ? { name: title } : {}), steps: recipeSteps, inputs };
}

export async function recordCompletedRecipeStep(command: ParsedCommand, result: CallToolResult) {
  const taskId = command.options.task;
  const data = tryParseCallResult(result);
  if (
    typeof taskId !== 'string' ||
    commandFailed(result) ||
    data?.outcome === 'unknown' ||
    data?.navigationPending === true ||
    data?.status === 'navigation_pending'
  )
    return result;
  const step = recordableRecipeStep(command);
  if (!step) return result;
  try {
    await updateRecipeRecording(taskId, taskPrefix + taskId, step);
    return result;
  } catch {
    return {
      ...result,
      structuredContent: {
        ...data,
        recipeRecordingWarning: 'The completed step could not be saved to the task recording.',
      },
    };
  }
}

export async function dispatchRecipeRecording(
  command: ParsedCommand,
  taskId?: string,
): Promise<CallToolResult> {
  argumentCount(command, 0);
  if (!taskId) throw new CommandError('Select a task with --task ID.');
  try {
    const owner = taskPrefix + taskId;
    if (command.name === 'recipe record start' || command.name === 'recipe record stop') {
      const capturing = command.name === 'recipe record start';
      const trace = await updateRecipeRecording(taskId, owner, capturing ? 'start' : 'clear');
      if (!trace) throw new CommandError('This task does not have a recipe recording.');
      return {
        content: [],
        structuredContent: {
          taskId,
          capturing,
          ...(capturing ? { steps: 0 } : { discardedSteps: trace.steps.length }),
        },
      };
    }
    const id = command.options.id;
    if (typeof id !== 'string') throw new CommandError('Select a candidate ID with --id NAME.');
    const trace = await updateRecipeRecording(taskId, owner, 'read');
    if (!trace?.steps.length)
      throw new CommandError(
        'Record at least one eligible successful step before saving a candidate.',
      );
    const title = typeof command.options.title === 'string' ? command.options.title : undefined;
    const home = browserPawHome();
    const saved = saveRecipeCandidate(recordedRecipe(id, trace.steps, title), home);
    await updateRecipeRecording(taskId, owner, 'clear');
    return {
      content: [],
      structuredContent: {
        ...recipeCandidateReceipt(saved.recipe, saved.file, home),
        taskId,
        recordedSteps: trace.steps.length,
        limitReached: trace.steps.length >= 100,
      },
    };
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError(error instanceof Error ? error.message : String(error));
  }
}
