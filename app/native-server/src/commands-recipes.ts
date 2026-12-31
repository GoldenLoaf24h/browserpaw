import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseCommand, type CallToolResult, type ParsedCommand } from 'chrome-mcp-shared';
import { tryParseCallResult } from './browser-tasks';
import type { CommandContext, Fields } from './command-context';
import { commandFailed, hasStrongHint, hasFindMatches } from './command-result';
import { argumentCount, CommandError } from './command-utils';
import { recipeSteps, type BatchDispatch } from './commands-batch';
import { executeSavedRecipe } from './commands-recipe-runner';
import { prepareSkillRun } from './prepare-skill-run';
import { recipeCandidateReceipt } from './recipe-offline';
import {
  activateRecipeCandidate,
  browserPawHome,
  candidateRecipeFilePath,
  coerceWorkflowInputs,
  expandRecipeSteps,
  inspectLearnedWorkflow,
  isAgentCuratedRecipe,
  isVerifiedSkillPayload,
  parseRecipeKeyValues,
  patchSavedRecipe,
  removeSavedRecipe,
  resolveWorkflowKind,
  saveRecipeCandidate,
  savedRecipeFilePath,
  savedRecipeInputs,
  schemaToInputSpecs,
  showLearnedWorkflow,
  skillsDirectory,
  syncLearnedRouting,
  validateSavedRecipe,
  type SavedRecipe,
} from './learned-recipes';

function isPostcondition(command: ParsedCommand): boolean {
  const { name, options, operands } = command;
  return (
    (name === 'find' && Boolean(operands[0]?.trim())) ||
    (name === 'wait' && options.response === undefined) ||
    (name === 'text' && Boolean(operands[0])) ||
    (name === 'observe' && Boolean(options.hint) && !Number(options.cursor))
  );
}

function hasVerifiedPostcondition(command: ParsedCommand, receipt?: CallToolResult): boolean {
  const data = receipt && tryParseCallResult(receipt);
  if (!data || data.partial === true || data.status === 'partial') return false;
  if (command.name === 'observe') return hasStrongHint(data, command.options.scope !== undefined);
  if (command.name === 'find') return hasFindMatches(data);
  if (command.name === 'text') {
    const extracted = data.extractedData as Fields | undefined;
    return (
      data.success === true && typeof extracted?.text === 'string' && Boolean(extracted.text.trim())
    );
  }
  if (command.operands.length) {
    return (
      data.success === true &&
      Array.isArray(data.assertions) &&
      data.assertions.length === 1 &&
      data.assertions[0]?.passed === true
    );
  }
  return data.conditionMet === true && data.matched === !command.options.gone;
}

export async function dispatchRecipe(
  command: ParsedCommand,
  context: CommandContext,
  signal: AbortSignal,
  input: unknown,
  dispatch: BatchDispatch,
): Promise<CallToolResult> {
  const { name, options } = command;
  const [first] = command.operands;
  const { run, taskId, tabId } = context;
  switch (name) {
    case 'recipe run': {
      argumentCount(command, 1, Infinity);
      const homeDir = browserPawHome();
      let rawInputs: Record<string, string>;
      try {
        rawInputs = parseRecipeKeyValues(command.operands.slice(1));
      } catch (error) {
        throw new CommandError(error instanceof Error ? error.message : String(error));
      }
      let inspected;
      try {
        const kind =
          options.kind === undefined
            ? undefined
            : resolveWorkflowKind(first, homeDir, options.kind);
        inspected = inspectLearnedWorkflow(first, homeDir, undefined, true, kind);
      } catch (error) {
        throw new CommandError(error instanceof Error ? error.message : String(error));
      }
      if (!inspected) {
        return {
          content: [{ type: 'text', text: `Unknown learned skill or recipe: ${first}.` }],
          structuredContent: {
            success: false,
            code: 'recipe_not_found',
            error: `Unknown learned skill or recipe: ${first}.`,
          },
          isError: true,
        };
      }
      if (inspected.summary.kind === 'skill') {
        if (tabId !== undefined) {
          throw new CommandError(
            'Verified skills open their own page. Omit --tab to run this skill.',
          );
        }
        const skillResult = await prepareSkillRun(run, first, homeDir, signal);
        if (commandFailed(skillResult)) return skillResult;
        const skillMeta = tryParseCallResult(skillResult);
        const effectiveStatus = skillMeta?.status ?? inspected.summary.status;
        if (effectiveStatus === 'candidate' || effectiveStatus === 'bundled') {
          return {
            content: [],
            structuredContent: {
              success: false,
              status: 'blocked',
              code: 'skill_unvalidated',
              error: `Skill ${first} is a candidate and has not been validated yet. Run browserpaw recipe validate ${first} first.`,
              ...(Array.isArray(skillMeta?.warnings) ? { warnings: skillMeta.warnings } : {}),
            },
            isError: true,
          };
        }
        let coercedInputs: Record<string, unknown>;
        try {
          const inputSchema = (skillMeta?.definition as Fields | undefined)?.inputSchema;
          coercedInputs = coerceWorkflowInputs(
            rawInputs,
            inputSchema ? schemaToInputSpecs(inputSchema) : inspected.summary.inputs,
          );
        } catch (error) {
          throw new CommandError(error instanceof Error ? error.message : String(error));
        }
        return run('chrome_skill', { action: 'run', id: first, inputs: coercedInputs });
      }
      const definition = inspected.definition as SavedRecipe;
      if (definition.origin === 'learned' && !isAgentCuratedRecipe(definition)) {
        throw new CommandError(
          'Uncurated evidence cannot be replayed as a recipe.',
          'agent_curation_required',
        );
      }
      return executeSavedRecipe(dispatch, first, definition, rawInputs, options, signal);
    }
    case 'recipe save': {
      argumentCount(command, 1);
      if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new CommandError('Expected a recipe object with id and steps.');
      if (isVerifiedSkillPayload(input)) {
        const proposedId = (input as Fields).id;
        if (
          typeof proposedId === 'string' &&
          resolveWorkflowKind(proposedId, browserPawHome()) === 'recipe'
        ) {
          throw new CommandError(
            'This ID belongs to a saved workflow. Choose a distinct site reader ID.',
            'recipe_id_conflict',
          );
        }
        const proposed = await run('chrome_skill', { action: 'propose', definition: input });
        if (commandFailed(proposed)) return proposed;
        const data = tryParseCallResult(proposed) ?? {};
        return {
          ...proposed,
          structuredContent: {
            ...data,
            kind: 'skill',
            next: `Run browserpaw recipe validate ${String(data.id ?? (input as Fields).id)} to verify and activate.`,
          },
        };
      }
      const homeDir = browserPawHome();
      try {
        const saved = saveRecipeCandidate(input, homeDir);
        return {
          content: [],
          structuredContent: recipeCandidateReceipt(saved.recipe, saved.file, homeDir),
        };
      } catch (error) {
        if (error instanceof CommandError) throw error;
        throw new CommandError(error instanceof Error ? error.message : String(error));
      }
    }
    case 'recipe patch': {
      argumentCount(command, 2, Infinity);
      const stepIndex = options.step;
      const homeDir = browserPawHome();
      if (typeof stepIndex !== 'string' || !/^\d+$/.test(stepIndex)) {
        throw new CommandError('Use recipe patch ID --step INDEX -- ARGS....');
      }
      try {
        const patched = patchSavedRecipe(first, stepIndex, command.operands.slice(1), homeDir);
        const routing = syncLearnedRouting(browserPawHome());
        return {
          content: [],
          structuredContent: {
            id: patched.id,
            kind: 'recipe',
            status: 'candidate',
            stepIndex: Number(stepIndex),
            path: candidateRecipeFilePath(patched.id, homeDir),
            learnedCount: routing.workflowCount,
            routingSynced: routing.syncedSkillPaths,
            next: `Run browserpaw recipe validate ${patched.id} key=value... to promote this candidate.`,
          },
        };
      } catch (error) {
        throw new CommandError(error instanceof Error ? error.message : String(error));
      }
    }
    case 'recipe validate': {
      argumentCount(command, 1, Infinity);
      const homeDir = browserPawHome();
      let inspected;
      try {
        const kind = resolveWorkflowKind(first, homeDir, options.kind);
        inspected = showLearnedWorkflow(first, homeDir, undefined, kind);
      } catch (error) {
        if (error instanceof CommandError) throw error;
        throw new CommandError(error instanceof Error ? error.message : String(error));
      }
      if (!inspected) {
        return {
          content: [],
          structuredContent: {
            success: false,
            code: 'recipe_not_found',
            error: `Unknown learned skill or recipe: ${first}.`,
          },
          isError: true,
        };
      }
      if (inspected.summary.kind === 'skill') {
        if (tabId !== undefined || taskId !== undefined) {
          throw new CommandError('Verified skills validate in fresh tasks. Omit --task and --tab.');
        }
        const validated = await run('chrome_skill', { action: 'validate', id: first });
        if (commandFailed(validated)) return validated;
        const routing = syncLearnedRouting(homeDir);
        const data = tryParseCallResult(validated) ?? {};
        return {
          ...validated,
          structuredContent: {
            ...data,
            learnedCount: routing.workflowCount,
            routingSynced: routing.syncedSkillPaths,
          },
        };
      }
      const candidatePath = candidateRecipeFilePath(first, homeDir);
      if (!existsSync(candidatePath)) {
        return {
          content: [],
          structuredContent: {
            success: false,
            status: 'active',
            code: 'recipe_candidate_not_found',
            error: `Recipe ${first} has no candidate revision to validate.`,
            retry: false,
            requestDispatched: false,
          },
          isError: true,
        };
      }
      let definition: SavedRecipe;
      let rawInputs: Record<string, string>;
      let steps: string[][];
      let templateSteps: string[][];
      try {
        definition = validateSavedRecipe(inspected.definition);
        rawInputs = parseRecipeKeyValues(command.operands.slice(1));
        templateSteps = recipeSteps(definition.steps);
        steps = expandRecipeSteps(
          templateSteps,
          coerceWorkflowInputs(rawInputs, savedRecipeInputs(definition)),
        );
      } catch (error) {
        throw new CommandError(error instanceof Error ? error.message : String(error));
      }
      if (definition.origin === 'learned' && !isAgentCuratedRecipe(definition)) {
        return {
          content: [],
          structuredContent: {
            success: false,
            status: 'candidate',
            code: 'agent_curation_required',
            error:
              'Learned recipes require Agent analysis and curation (curation: { by: "agent", summary }) before validation and activation.',
            retry: false,
            requestDispatched: false,
          },
          isError: true,
        };
      }
      const commands = steps.map((step) => parseCommand(step));
      const readOnly = commands.every((parsed) => {
        return (
          (['open', 'observe', 'text', 'find', 'wait', 'screenshot'].includes(parsed.name) ||
            (parsed.name === 'nav' && /^https?:\/\//i.test(parsed.operands[0] ?? ''))) &&
          parsed.options.out === undefined
        );
      });
      if (!readOnly) {
        return {
          content: [],
          structuredContent: {
            success: false,
            status: 'candidate',
            code: 'manual_validation_required',
            error:
              'Automatic validation is limited to read-only recipes. Review and run this candidate explicitly; its active revision was not changed.',
            retry: false,
            requestDispatched: false,
          },
          isError: true,
        };
      }
      const learned = definition.origin === 'learned';
      const checkedOutcome = commands.reduce(
        (checked, step) =>
          step.name === 'open' || step.name === 'nav' ? false : checked || isPostcondition(step),
        false,
      );
      if (learned && !checkedOutcome) {
        return {
          content: [],
          isError: true,
          structuredContent: {
            success: false,
            status: 'candidate',
            code: 'recipe_postcondition_required',
            requestDispatched: false,
            error:
              'Add a find, wait for a target, text or URL, targeted text extraction, or observe --hint after the last navigation. A successful page load alone does not verify a learned workflow.',
            retry: false,
          },
        };
      }
      const result = await executeSavedRecipe(
        dispatch,
        first,
        definition,
        rawInputs,
        options,
        signal,
      );
      if (commandFailed(result)) return result;
      const receipts = tryParseCallResult(result)?.steps;
      const failedStepIndex = commands.findIndex((step, index) => {
        if (!isPostcondition(step) || (!learned && step.name !== 'find')) return false;
        const receipt = Array.isArray(receipts) ? receipts[index] : undefined;
        return receipt?.command !== step.name || !hasVerifiedPostcondition(step, receipt?.result);
      });
      if (failedStepIndex >= 0) {
        return {
          content: [],
          structuredContent: {
            success: false,
            status: 'candidate',
            code: 'recipe_verification_empty',
            error: `Recipe ${first} was not activated: step ${failedStepIndex} (${commands[failedStepIndex].name}) returned no conclusive verification. Check the target, scope and expected result.`,
            failedStepIndex,
            retry: false,
          },
          isError: true,
        };
      }
      const verifiedDefinition: SavedRecipe = {
        ...definition,
        verifiedAt: new Date().toISOString(),
      };
      if (!activateRecipeCandidate(verifiedDefinition, homeDir)) {
        return {
          content: [],
          structuredContent: {
            success: false,
            code: 'recipe_candidate_changed',
            error: `Recipe ${first} changed during validation. Review the current revision before validating it.`,
            retry: false,
          },
          isError: true,
        };
      }
      const routing = syncLearnedRouting(homeDir);
      const data = tryParseCallResult(result) ?? {};
      return {
        content: [],
        structuredContent: {
          id: first,
          kind: 'recipe',
          status: 'active',
          ...(typeof data.taskId === 'string' ? { taskId: data.taskId } : {}),
          learnedCount: routing.workflowCount,
          routingSynced: routing.syncedSkillPaths,
        },
      };
    }
    case 'recipe rm': {
      argumentCount(command, 1);
      const homeDir = browserPawHome();
      let filePath: string;
      try {
        filePath = savedRecipeFilePath(first, homeDir);
      } catch (error) {
        throw new CommandError(error instanceof Error ? error.message : String(error));
      }
      const kind = resolveWorkflowKind(first, homeDir, options.kind);
      let removedKind: 'recipe' | 'skill' | undefined;
      if (
        kind === 'recipe' &&
        (existsSync(filePath) || existsSync(candidateRecipeFilePath(first, homeDir)))
      ) {
        removeSavedRecipe(first, homeDir);
        removedKind = 'recipe';
      } else if (
        kind !== 'recipe' &&
        (existsSync(join(skillsDirectory(homeDir), `${first}.json`)) ||
          showLearnedWorkflow(first, homeDir, undefined, 'skill'))
      ) {
        const disabled = await run('chrome_skill', { action: 'disable', id: first });
        if (commandFailed(disabled)) return disabled;
        removedKind = 'skill';
      }
      if (removedKind === undefined) {
        throw new CommandError(`Recipe or skill ${first} was not found.`);
      }
      const routing = syncLearnedRouting(homeDir);
      return {
        content: [],
        structuredContent: {
          id: first,
          removed: true,
          ...(removedKind ? { kind: removedKind } : {}),
          learnedCount: routing.workflowCount,
          routingSynced: routing.syncedSkillPaths,
        },
      };
    }
    default:
      throw new CommandError(`Unsupported browser command ${name}.`);
  }
}
