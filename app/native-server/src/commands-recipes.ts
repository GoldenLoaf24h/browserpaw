import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseCommand, type CallToolResult, type ParsedCommand } from 'chrome-mcp-shared';
import { tryParseCallResult } from './browser-tasks';
import type { CommandContext, Fields } from './command-context';
import { commandFailed } from './command-result';
import { argumentCount, CommandError } from './command-utils';
import { recipeSteps, type BatchDispatch } from './commands-batch';
import { executeSavedRecipe } from './commands-recipe-runner';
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

function emptyFindStepIndexes(result: CallToolResult): number[] {
  const data = tryParseCallResult(result);
  const steps = Array.isArray(data?.steps) ? (data.steps as Fields[]) : [];
  return steps.flatMap((step, index) => {
    if (step.command !== 'find' || !step.result || typeof step.result !== 'object') return [];
    const stepData = tryParseCallResult(step.result as CallToolResult) ?? {};
    const total =
      typeof stepData.totalMatches === 'number'
        ? stepData.totalMatches
        : Array.isArray(stepData.matches)
          ? stepData.matches.length
          : undefined;
    return total === 0 ? [index] : [];
  });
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
        inspected = inspectLearnedWorkflow(first, homeDir, undefined, true);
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
        let skillResult = await run('chrome_skill', { action: 'get', id: first });
        let skillMeta = tryParseCallResult(skillResult);
        const pending = skillMeta?.pendingBundledCandidate as
          { version?: number; hash?: string } | undefined;
        if (!commandFailed(skillResult) && typeof pending?.version === 'number') {
          const validated = await run('chrome_skill', {
            action: 'validate',
            id: first,
            version: pending.version,
          });
          if (!commandFailed(validated)) {
            syncLearnedRouting(homeDir);
            skillResult = await run('chrome_skill', { action: 'get', id: first });
            skillMeta = tryParseCallResult(skillResult);
          } else {
            const validatedMeta = tryParseCallResult(validated);
            const validatedStatus = validatedMeta?.status;
            const validatedOutcome = validatedMeta?.outcome;
            const mustStop =
              signal.aborted ||
              validatedStatus === 'cancelled' ||
              validatedStatus === 'unknown' ||
              validatedOutcome === 'unknown' ||
              validatedMeta?.code === 'extension_disconnected';
            const canFallbackToActive =
              !mustStop &&
              skillMeta?.status === 'active' &&
              skillMeta?.executionSupported !== false;
            if (!canFallbackToActive) {
              return validated;
            }
          }
        }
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
        if (commandFailed(skillResult)) return skillResult;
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
      return executeSavedRecipe(dispatch, first, definition, rawInputs, options, signal);
    }
    case 'recipe save': {
      argumentCount(command, 1);
      if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new CommandError('Expected a recipe object with id and steps.');
      if (isVerifiedSkillPayload(input)) {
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
        inspected = showLearnedWorkflow(first, homeDir);
      } catch (error) {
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
      const readOnly = steps.every((step) => {
        const parsed = parseCommand(step);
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
      const result = await executeSavedRecipe(
        dispatch,
        first,
        definition,
        rawInputs,
        options,
        signal,
      );
      if (commandFailed(result)) return result;
      const emptyMatches = emptyFindStepIndexes(result);
      if (emptyMatches.length) {
        const failedStepIndex = emptyMatches[0];
        return {
          content: [],
          structuredContent: {
            success: false,
            status: 'candidate',
            code: 'recipe_verification_empty',
            error: `Recipe ${first} was not activated: verification step ${failedStepIndex} (find) returned zero matches for ${JSON.stringify(templateSteps?.[failedStepIndex] ?? [])}.`,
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
      const canonical = showLearnedWorkflow(first, homeDir);
      let removedKind: 'recipe' | 'skill' | undefined;
      const hadSavedRecipe = existsSync(filePath);
      const candidatePath = candidateRecipeFilePath(first, homeDir);
      const hadCandidate = existsSync(candidatePath);
      if (canonical?.summary.kind === 'skill') {
        const disabled = await run('chrome_skill', { action: 'disable', id: first });
        if (commandFailed(disabled)) return disabled;
        removedKind = 'skill';
      } else if (hadSavedRecipe || hadCandidate) {
        removeSavedRecipe(first, homeDir);
        removedKind = 'recipe';
      } else if (existsSync(join(skillsDirectory(homeDir), `${first}.json`))) {
        const disabled = await run('chrome_skill', { action: 'disable', id: first });
        if (commandFailed(disabled)) return disabled;
        removedKind = 'skill';
      }
      if (hadCandidate && removedKind === 'skill') removeSavedRecipe(first, homeDir, true);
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
