import { lstatSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ParsedCommand } from 'chrome-mcp-shared';
import { argumentCount, CommandError } from './command-utils';
import { batchCommands } from './commands-batch';
import { assertNotSensitivePath } from './file-handler';
import {
  browserPawHome,
  coerceWorkflowInputs,
  expandRecipeSteps,
  formatRunCommand,
  readRecipeDefinition,
  parseRecipeKeyValues,
  rollbackSavedRecipe,
  savedRecipeInputs,
  saveRecipeCandidate,
  serializeSavedRecipe,
  showLearnedWorkflow,
  syncLearnedRouting,
  validateSavedRecipe,
  type SavedRecipe,
} from './learned-recipes';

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
      const saved = saveRecipeCandidate(readRecipeDefinition(path), homeDir);
      return recipeCandidateReceipt(saved.recipe, saved.file, homeDir);
    }
    const readFile = name === 'recipe lint' && !/^[a-z][a-z0-9-]{0,63}$/.test(first);
    const inspected = readFile ? undefined : showLearnedWorkflow(first, homeDir);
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
      const { assertNoLinks, atomicWrite } = require('./cli-files.cjs');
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
