import { lstatSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ParsedCommand } from 'chrome-mcp-shared';
import { batchCommands } from './batch-parse';
import type { RecipeRecordingStep } from './browser-task-types';
import { argumentCount, CommandError } from './command-utils';
import { assertNotSensitivePath } from './file-handler';
import { assertNoLinks, atomicWrite } from './cli-files';
import {
  browserPawHome,
  coerceWorkflowInputs,
  expandRecipeSteps,
  formatRunCommand,
  readRecipeDefinition,
  parseRecipeKeyValues,
  resolveWorkflowKind,
  rollbackSavedRecipe,
  savedRecipeInputs,
  saveRecipeCandidate,
  serializeSavedRecipe,
  showLearnedWorkflow,
  syncLearnedRouting,
  validateSavedRecipe,
  type SavedRecipe,
} from './learned-recipes';

export function recordedRecipe(id: string, steps: readonly RecipeRecordingStep[], title?: string) {
  const inputs: NonNullable<SavedRecipe['inputs']> = {};
  const recipeSteps = steps.map((step, index) => {
    if (typeof step === 'object') {
      const aliases = new Map<string, string>();
      for (const parameter of step.inputs) {
        const extra = /^input_extra(\d+)$/.exec(parameter.name)?.[1];
        const input = extra
          ? 'input_' + (index + 1) + '_' + extra
          : parameter.name + '_' + (index + 1);
        aliases.set(parameter.name, input);
        inputs[input] = parameter.allowEmpty
          ? { type: 'string', default: '' }
          : { type: 'string', required: true };
      }
      return step.argv.map((part) =>
        part.replace(/\{\{([a-z0-9_]+)\}\}/g, (placeholder, name) => {
          const input = aliases.get(name);
          return input ? '{{' + input + '}}' : placeholder;
        }),
      );
    }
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

export function recipeCandidateReceipt(recipe: SavedRecipe, path: string, homeDir: string) {
  const routing = syncLearnedRouting(homeDir);
  const command = formatRunCommand(recipe.id, savedRecipeInputs(recipe));
  return {
    id: recipe.id,
    kind: 'recipe',
    status: 'candidate',
    path,
    command,
    learnedCount: routing.workflowCount,
    routingSynced: routing.syncedSkillPaths,
    next: `Review the candidate, then run ${command.replace('recipe run ', 'recipe validate ')}.`,
  };
}

export function runOfflineRecipeCommand(command: ParsedCommand, stdin?: string) {
  const { name, options } = command;
  argumentCount(command, 1, name === 'recipe validate' ? Infinity : 1);
  const [first, ...inputArgs] = command.operands;
  const homeDir = browserPawHome();
  try {
    if (name === 'recipe rollback') {
      const path = rollbackSavedRecipe(first, homeDir);
      const routing = syncLearnedRouting(homeDir);
      return {
        id: first,
        kind: 'recipe',
        status: 'active',
        path,
        learnedCount: routing.workflowCount,
      };
    }
    if (name === 'recipe install') {
      if (first === '-') throw new CommandError('Recipe install expects a local file.');
      const path = resolve(first);
      assertNotSensitivePath(path);
      const definition = readRecipeDefinition(path);
      const saved = saveRecipeCandidate(
        definition && typeof definition === 'object' && !Array.isArray(definition)
          ? {
              ...definition,
              origin: 'origin' in definition ? 'custom' : undefined,
              curation: undefined,
            }
          : definition,
        homeDir,
      );
      return recipeCandidateReceipt(saved.recipe, saved.file, homeDir);
    }
    const readFile = name === 'recipe lint' && !/^[a-z][a-z0-9-]{0,63}$/.test(first);
    const kind =
      name === 'recipe validate' ? resolveWorkflowKind(first, homeDir, options.kind) : 'recipe';
    const inspected = readFile ? undefined : showLearnedWorkflow(first, homeDir, undefined, kind);
    if (!readFile && !inspected) {
      throw new CommandError(`Unknown learned skill or recipe: ${first}.`, 'recipe_not_found');
    }
    if (inspected?.summary.kind === 'skill') {
      throw new CommandError(
        'This offline command supports saved CLI recipes. Verified skills use recipe show and live recipe validate.',
      );
    }
    let definition = inspected?.definition;
    if (readFile) {
      if (first === '-') {
        if (stdin === undefined || Buffer.byteLength(stdin) > 256 * 1024) {
          throw new CommandError('Expected a recipe definition on stdin no larger than 256 KiB.');
        }
        definition = JSON.parse(stdin);
      } else {
        const path = resolve(first);
        assertNotSensitivePath(path);
        definition = readRecipeDefinition(path);
      }
    }
    const recipe = validateSavedRecipe(definition);
    if (name === 'recipe export') {
      if (typeof options.out !== 'string') throw new CommandError('Select a file with --out FILE.');
      const path = resolve(options.out);
      assertNotSensitivePath(path);
      assertNoLinks(path);
      const serialized = serializeSavedRecipe(recipe);
      if (options.force === true) {
        const existing = lstatSync(path, { throwIfNoEntry: false });
        if (existing && !existing.isFile())
          throw new CommandError('Expected a regular output file.');
        atomicWrite(path, serialized);
      } else {
        writeFileSync(path, serialized, { flag: 'wx', mode: 0o600 });
      }
      return { id: recipe.id, kind: 'recipe', path };
    }
    const inputs = savedRecipeInputs(recipe);
    if (name === 'recipe validate') {
      if (options.task || options.tab || options.frame) {
        throw new CommandError('Offline validation does not select a live task, tab or frame.');
      }
      const coerced = coerceWorkflowInputs(parseRecipeKeyValues(inputArgs), inputs);
      const commands = batchCommands(expandRecipeSteps(recipe.steps, coerced), {});
      return {
        id: recipe.id,
        dryRun: true,
        requestDispatched: false,
        commands: commands.map(({ name }) => name),
        inputs,
      };
    }
    serializeSavedRecipe(recipe);
    return { id: recipe.id, valid: true, steps: recipe.steps.length, inputs };
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError(error instanceof Error ? error.message : String(error));
  }
}
