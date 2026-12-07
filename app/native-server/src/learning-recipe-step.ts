import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';
import { isRecord, tryParseCallResult } from './browser-task-results';
import type { RecipeRecordingStep } from './browser-task-types';
import { commandFailed } from './command-result';
import { parseTarget } from './command-utils';

type LearningRecipeStep = Exclude<RecipeRecordingStep, string>;

const operandTemplates = new Map<string, readonly (readonly string[])[]>([
  ['open', [['url']]],
  ['nav', [['url']]],
  ['observe', [[]]],
  ['text', [[], ['target']]],
  ['find', [['pattern']]],
  ['click', [['target']]],
  ['fill', [['target', 'input']]],
  ['select', [['target', 'input']]],
  ['press', [['keys'], ['keys', 'target']]],
]);
const frameCommands = new Set(['click', 'fill', 'select', 'text', 'press']);

function makeStep(name: string, inputs: readonly string[], mainFrame: boolean): LearningRecipeStep {
  return {
    argv: [
      name,
      ...(mainFrame ? ['--frame', '0'] : []),
      ...(inputs.length ? ['--', ...inputs.map((input) => `{{${input}}}`)] : []),
    ],
    inputs: inputs.map((input) => ({ name: input })),
  };
}

export function isLearningRecipeStep(value: unknown): value is LearningRecipeStep {
  if (!isRecord(value) || Object.keys(value).length !== 2) return false;
  const { argv, inputs } = value;
  if (!Array.isArray(argv) || !Array.isArray(inputs) || typeof argv[0] !== 'string') return false;
  const mainFrame = argv[1] === '--frame';
  if (mainFrame && !frameCommands.has(argv[0])) return false;
  return (operandTemplates.get(argv[0]) ?? []).some((names) => {
    const expected = makeStep(argv[0], names, mainFrame);
    return (
      expected.argv.length === argv.length &&
      expected.argv.every((part, index) => part === argv[index]) &&
      names.length === inputs.length &&
      names.every((name, index) => {
        const input = inputs[index];
        return isRecord(input) && Object.keys(input).length === 1 && input.name === name;
      })
    );
  });
}

export function learningRecipeStep(
  command: ParsedCommand,
  result: CallToolResult,
): LearningRecipeStep | undefined {
  const { name, operands, options } = command;
  const fields = operandTemplates.get(name)?.find((shape) => shape.length === operands.length);
  if (!fields) return undefined;
  const mainFrame = String(options.frame) === '0' && frameCommands.has(name);
  if (
    Object.keys(options).some(
      (option) => !['json', 'task'].includes(option) && !(mainFrame && option === 'frame'),
    )
  ) {
    return undefined;
  }
  if (fields[0] === 'url' && !/^https?:\/\//i.test(operands[0])) return undefined;
  const target = fields.indexOf('target');
  if (target >= 0) {
    try {
      const locator = parseTarget(operands[target]);
      if (locator.coordinate !== undefined || locator.index !== undefined) return undefined;
    } catch {
      return undefined;
    }
  }
  const data = tryParseCallResult(result);
  const plainTextSuccess =
    name === 'text' &&
    operands.length === 0 &&
    !data &&
    Array.isArray(result.content) &&
    result.content.some(
      (item) =>
        item.type === 'text' && typeof item.text === 'string' && item.text.trim().length > 0,
    );
  const interaction = isRecord(data?.interaction) ? data.interaction : undefined;
  if (
    (!data && !plainTextSuccess) ||
    commandFailed(result) ||
    (data &&
      (['unknown', 'failed', 'blocked', 'partial', 'cancelled', 'navigation_pending'].includes(
        String(data.outcome ?? data.status ?? ''),
      ) ||
        data.partial === true ||
        data.status === 'partial' ||
        data.status === 'navigation_pending' ||
        data.navigationPending === true ||
        (isRecord(data.navigation) && data.navigation.status === 'pending') ||
        (typeof data.frameId === 'number' && data.frameId !== 0) ||
        (isRecord(interaction?.execution) && interaction.execution.status === 'unknown') ||
        (isRecord(interaction?.verification) && interaction.verification.status === 'failed')))
  ) {
    return undefined;
  }
  return makeStep(name, fields, mainFrame);
}
