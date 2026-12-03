import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';
import { updateRecipeRecording } from './browser-dispatch';
import { isRecord, tryParseCallResult } from './browser-task-results';
import {
  MAX_RECORDED_RECIPE_STEPS,
  type RecipeRecordingStep,
  type RecipeRecordingWarning,
} from './browser-task-types';
import { taskPrefix } from './command-context';
import { commandFailed } from './command-result';
import { argumentCount, CommandError, parseTarget } from './command-utils';
import {
  assertNoStoredCredentials,
  browserPawHome,
  saveRecipeCandidate,
  type SavedRecipe,
} from './learned-recipes';
import { recipeCandidateReceipt } from './recipe-offline';

const allowedOptions = new Map<string, readonly string[]>([
  ['open', []],
  ['nav', []],
  ['observe', ['scope', 'delta', 'max']],
  ['text', ['content', 'links', 'media', 'max-chars', 'limit', 'frame']],
  ['find', ['regex', 'scroll']],
  ['screenshot', ['full']],
  ['click', ['double', 'right', 'wait-network', 'network-timeout', 'frame']],
  ['fill', ['append', 'wait-network', 'network-timeout', 'frame']],
  ['select', ['frame']],
  ['press', ['frame']],
  ['wait', ['text', 'url', 'response', 'status', 'gone', 'timeout', 'frame']],
  [
    'scroll',
    ['up', 'down', 'top', 'bottom', 'by', 'until', 'selector', 'max', 'step', 'timeout', 'regex'],
  ],
]);

const targetOperands = new Map<string, number>([
  ['text', 0],
  ['screenshot', 0],
  ['click', 0],
  ['fill', 0],
  ['select', 0],
  ['press', 1],
  ['wait', 0],
  ['scroll', 0],
]);

type NewRecordingStep = Exclude<RecipeRecordingStep, string>;

function safeLiteral(value: string): boolean {
  if (
    !value.trim() ||
    value.length > 512 ||
    /\{\{|\}\}|\p{Cc}|[\u202a-\u202e\u2066-\u2069]/u.test(value) ||
    /(?:\bauthorization|\bcookie|\bpassword|\bpasswd|\bsecret|\btoken|\bapi[_-]?key|\bsession[_-]?id)\s*[:=]\s*\S/i.test(
      value,
    )
  )
    return false;
  try {
    assertNoStoredCredentials(value);
    for (const url of value.matchAll(/https?:\/\/[^\s"'<>]+/gi)) assertNoStoredCredentials(url[0]);
    return true;
  } catch {
    return false;
  }
}

function recordedTarget(locator: unknown): string | undefined {
  if (!isRecord(locator)) return;
  const { role, text, label, selector, exact } = locator;
  if (
    exact === true &&
    typeof role === 'string' &&
    /^[a-z][a-z0-9-]{0,30}$/.test(role) &&
    typeof text === 'string' &&
    safeLiteral(text)
  )
    return 'role:' + role + ':' + text;
  if (exact === true && typeof label === 'string' && safeLiteral(label)) return 'label:' + label;
  if (
    typeof selector === 'string' &&
    safeLiteral(selector) &&
    /^(?:#[a-z][\w-]{0,63}|\[(?:data-testid|name)="[a-z][\w-]{0,63}"\])$/i.test(selector)
  )
    return 'css:' + selector;
  if (exact === true && typeof text === 'string' && safeLiteral(text)) return 'text:' + text;
}

export function recordableRecipeStep(
  command: ParsedCommand,
  data?: Record<string, unknown> | null,
): NewRecordingStep | undefined {
  const { name, operands, options } = command;
  const allowed = allowedOptions.get(name);
  if (
    !allowed ||
    options.tab !== undefined ||
    Object.keys(options).some(
      (option) => option !== 'task' && option !== 'json' && !allowed.includes(option),
    ) ||
    (options.frame !== undefined && !/^0+$/.test(String(options.frame)))
  )
    return;

  const replayOperands = [...operands];
  const inputs: NewRecordingStep['inputs'] = [];
  const parameter = (name: string, value: string, emptyAllowed = false) => {
    const allowEmpty = emptyAllowed && value === '';
    inputs.push({ name, ...(allowEmpty ? { allowEmpty } : {}) });
    return '{{' + name + '}}';
  };
  if (name === 'open' || name === 'nav' || name === 'find') {
    if (operands.length !== 1 || (name !== 'find' && !/^https?:\/\//i.test(operands[0]))) return;
    replayOperands[0] = parameter(name === 'find' ? 'pattern' : 'url', operands[0]);
  }
  if (
    (name === 'fill' && operands.length !== 2) ||
    (name === 'select' && (operands.length < 2 || operands.length > 33))
  )
    return;
  if (name === 'fill' || name === 'select') {
    for (let index = 1; index < operands.length; index++) {
      replayOperands[index] = parameter(
        index === 1 ? 'input' : 'input_extra' + index,
        operands[index],
        true,
      );
    }
  }
  if (name === 'press') {
    if (!operands.length || operands.length > 2) return;
    replayOperands[0] = parameter('keys', operands[0]);
  }

  let pinMainFrame = options.frame !== undefined;
  const targetIndex = targetOperands.get(name);
  if (targetIndex !== undefined && operands[targetIndex] !== undefined) {
    const target = operands[targetIndex];
    try {
      const parsed = parseTarget(target);
      if (parsed.index !== undefined) {
        if (!['click', 'fill', 'select'].includes(name) || data?.success !== true) return;
        const durable = recordedTarget(data.recordedLocator);
        if (!durable) return;
        replayOperands[targetIndex] = durable;
        pinMainFrame = true;
      } else if (
        parsed.coordinate !== undefined ||
        (['screenshot', 'scroll'].includes(name) && typeof parsed.selector !== 'string') ||
        !safeLiteral(target)
      )
        return;
    } catch {
      return;
    }
  }
  if (name === 'click' && operands.length !== 1) return;

  const argv: string[] = [name];
  for (const key of allowed) {
    const value = options[key];
    if (key === 'frame' || value === undefined) continue;
    if (value === true) {
      argv.push('--' + key);
    } else if (typeof value === 'string') {
      if (['until', 'response', 'text', 'url'].includes(key)) {
        argv.push('--' + key + '=' + parameter(key, value));
      } else {
        if (!safeLiteral(value)) return;
        argv.push('--' + key + '=' + value);
      }
    } else return;
  }
  if (pinMainFrame) argv.push('--frame', '0');
  if (replayOperands.length) argv.push('--', ...replayOperands);
  if (argv.some((part) => part.length > 512)) return;
  return { argv, inputs };
}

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

export async function recordCompletedRecipeStep(command: ParsedCommand, result: CallToolResult) {
  const taskId = command.options.task;
  if (typeof taskId !== 'string' || !allowedOptions.has(command.name)) return result;
  const data = tryParseCallResult(result);
  const interaction = isRecord(data?.interaction) ? data.interaction : undefined;
  if (
    commandFailed(result) ||
    data?.outcome === 'unknown' ||
    (isRecord(interaction?.execution) && interaction.execution.status === 'unknown') ||
    (isRecord(interaction?.verification) && interaction.verification.status === 'failed') ||
    data?.partial === true ||
    data?.status === 'partial' ||
    (isRecord(data?.navigation) && data.navigation.status === 'pending') ||
    data?.navigationPending === true ||
    data?.status === 'navigation_pending'
  )
    return result;
  const step = recordableRecipeStep(command, data);
  const warn = (code: RecipeRecordingWarning['code']): RecipeRecordingWarning => ({
    command: command.name,
    code,
  });
  const withWarning = (warning: RecipeRecordingWarning): CallToolResult => ({
    ...result,
    structuredContent: { ...data, recipeRecordingWarning: warning },
  });
  try {
    const index = targetOperands.get(command.name);
    const warning = warn(
      index !== undefined &&
        /^\d+$/.test(command.operands[index] ?? '') &&
        !recordedTarget(data?.recordedLocator)
        ? 'unstable_locator'
        : 'unsupported_step',
    );
    const trace = await updateRecipeRecording(taskId, taskPrefix + taskId, step ?? warning);
    if (!trace) return result;
    if (trace.limitExceeded) return withWarning(warn('recording_limit'));
    return step ? result : withWarning(warning);
  } catch {
    return withWarning(warn('recording_write_failed'));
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
          ...(capturing
            ? { steps: 0 }
            : {
                discardedSteps: trace.steps.length,
                ...(trace.warnings?.length ? { skippedSteps: trace.warnings } : {}),
              }),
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
    const recipe = recordedRecipe(id, trace.steps, title);
    const saved = saveRecipeCandidate(recipe, home);
    const receipt = recipeCandidateReceipt(saved.recipe, saved.file, home);
    await updateRecipeRecording(taskId, owner, 'clear');
    return {
      content: [],
      structuredContent: {
        ...receipt,
        ...(recipe.steps.some(([name]) =>
          ['click', 'fill', 'select', 'press', 'scroll'].includes(name),
        )
          ? { next: 'Review the candidate and run it explicitly with ' + receipt.command + '.' }
          : {}),
        taskId,
        recordedSteps: trace.steps.length,
        limitReached: trace.steps.length >= MAX_RECORDED_RECIPE_STEPS,
        ...(trace.warnings?.length ? { skippedSteps: trace.warnings } : {}),
      },
    };
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError(error instanceof Error ? error.message : String(error));
  }
}
