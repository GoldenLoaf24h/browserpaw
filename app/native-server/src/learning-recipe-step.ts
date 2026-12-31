import { LEARNING_CLICK_ROLES, type CallToolResult, type ParsedCommand } from 'chrome-mcp-shared';
import { isRecord, tryParseCallResult } from './browser-task-results';
import type { RecipeRecordingStep } from './browser-task-types';
import {
  commandFailed,
  hasStrongHint,
  hasFindMatches,
  hasCompleteObservation,
} from './command-result';
import { parseTarget } from './command-utils';

const targetKinds = ['ref', 'css', 'role', 'text', 'label'] as const;
const targetRoles = [
  ...LEARNING_CLICK_ROLES,
  'checkbox',
  'radio',
  'switch',
  'textbox',
  'searchbox',
  'combobox',
  'option',
  'listbox',
  'treeitem',
  'slider',
  'spinbutton',
] as const;
type TargetKind = (typeof targetKinds)[number];
export type LearningRecipeStep = Exclude<RecipeRecordingStep, string> & {
  targetKind?: TargetKind;
  targetRole?: (typeof targetRoles)[number];
  scoped?: true;
  focused?: true;
  verified?: true;
  navigated?: true;
};

const allowedFlags = new Map<string, string[]>([
  ['open', ['observe']],
  ['nav', ['observe']],
  ['observe', ['main', 'viewport']],
  ['find', ['regex', 'scroll']],
  ['text', ['content']],
  ['fill', ['append']],
  ['click', ['double', 'right']],
  ['scroll', ['up', 'down', 'top', 'bottom']],
  ['wait', ['text', 'url', 'gone']],
]);

const operandTemplates = new Map<string, readonly (readonly string[])[]>([
  ['open', [['url']]],
  ['nav', [['url']]],
  ['observe', [[]]],
  ['text', [[], ['target']]],
  ['find', [['pattern']]],
  ['scroll', [[], ['target']]],
  ['wait', [['expectation']]],
  ['click', [['target']]],
  ['fill', [['target', 'input']]],
  ['select', [['target', 'input']]],
  ['press', [['keys'], ['keys', 'target']]],
]);
const frameCommands = new Set(['click', 'fill', 'select', 'text', 'press', 'wait']);

function makeStep(
  name: string,
  inputs: readonly string[],
  mainFrame: boolean,
  flags: string[],
  targetKind?: TargetKind,
): LearningRecipeStep {
  return {
    argv: [
      name,
      ...(mainFrame ? ['--frame', '0'] : []),
      ...flags.map((flag) => `--${flag}`),
      ...(inputs.length ? ['--', ...inputs.map((input) => `{{${input}}}`)] : []),
    ],
    inputs: inputs.map((input) => ({ name: input })),
    ...(targetKind ? { targetKind } : {}),
  };
}

export function isLearningRecipeStep(value: unknown): value is LearningRecipeStep {
  if (!isRecord(value)) return false;
  const { argv, inputs, targetKind, targetRole, scoped, focused, verified, navigated } = value;
  if (
    Object.keys(value).some(
      (key) =>
        ![
          'argv',
          'inputs',
          'targetKind',
          'targetRole',
          'scoped',
          'focused',
          'verified',
          'navigated',
        ].includes(key),
    ) ||
    (targetRole !== undefined &&
      (targetKind !== 'role' || !targetRoles.some((role) => role === targetRole))) ||
    (targetKind !== undefined && !targetKinds.some((kind) => kind === targetKind))
  )
    return false;
  if (!Array.isArray(argv) || !Array.isArray(inputs) || typeof argv[0] !== 'string') return false;
  if (scoped !== undefined && (scoped !== true || argv[0] !== 'observe' || argv.includes('--main')))
    return false;
  if (focused !== undefined && (focused !== true || argv[0] !== 'observe')) return false;
  if (
    verified !== undefined &&
    (verified !== true || !['click', 'fill', 'select', 'press'].includes(argv[0]))
  )
    return false;
  if (
    navigated !== undefined &&
    (navigated !== true || !['click', 'press', 'select', 'fill'].includes(argv[0]))
  )
    return false;
  const mainFrame = argv[1] === '--frame';
  if (mainFrame && !frameCommands.has(argv[0])) return false;
  return (operandTemplates.get(argv[0]) ?? []).some((names) => {
    if (targetKind && !names.includes('target')) return false;
    const flags = (allowedFlags.get(argv[0]) ?? []).filter((flag) => argv.includes(`--${flag}`));
    if (
      (argv[0] === 'scroll' && flags.length !== 1) ||
      (argv[0] === 'click' && flags.length > 1) ||
      (argv[0] === 'wait' && flags.includes('text') === flags.includes('url'))
    )
      return false;
    const expected = makeStep(argv[0], names, mainFrame, flags);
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
  if (name === 'wait' && operands.length) return undefined;
  const fieldCount = name === 'wait' ? 1 : operands.length;
  const fields = operandTemplates.get(name)?.find((shape) => shape.length === fieldCount);
  if (!fields) return undefined;
  const mainFrame = String(options.frame) === '0' && frameCommands.has(name);
  const flags = (allowedFlags.get(name) ?? []).filter((flag) =>
    name === 'wait' && flag !== 'gone'
      ? typeof options[flag] === 'string' && options[flag] !== ''
      : options[flag] === true,
  );
  if (name === 'wait' && flags.includes('text') === flags.includes('url')) return undefined;
  if (name === 'scroll' && !flags.length) flags.push('down');
  if (
    Object.keys(options).some(
      (option) =>
        !['json', 'task'].includes(option) &&
        !flags.includes(option) &&
        !(mainFrame && option === 'frame') &&
        !(name === 'scroll' && option === 'by') &&
        !(name === 'text' && option === 'max-chars') &&
        !(name === 'wait' && option === 'timeout') &&
        !(name === 'observe' && ['max', 'max-chars', 'hint', 'scope'].includes(option)),
    )
  ) {
    return undefined;
  }
  if (fields[0] === 'url' && !/^https?:\/\//i.test(operands[0])) return undefined;
  const target = fields.indexOf('target');
  let targetKind: TargetKind | undefined;
  let targetRole: LearningRecipeStep['targetRole'];
  if (target >= 0) {
    try {
      const locator = parseTarget(operands[target]);
      if (locator.coordinate !== undefined) return undefined;
      targetKind =
        locator.index !== undefined
          ? 'ref'
          : targetKinds.find((kind) => operands[target].startsWith(`${kind}:`));
      if (!targetKind) return undefined;
      if (targetKind === 'role' && typeof locator.role === 'string') {
        const roleName = locator.role.trim().toLowerCase();
        targetRole = targetRoles.find((role) => role === roleName);
      }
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
    name === 'text' &&
    target >= 0 &&
    (data?.success !== true ||
      !isRecord(data.extractedData) ||
      typeof data.extractedData.text !== 'string' ||
      !data.extractedData.text.trim())
  )
    return undefined;
  if (name === 'wait' && (data?.conditionMet !== true || data.matched !== !options.gone))
    return undefined;
  if (
    name === 'scroll' &&
    (data?.success !== true ||
      data.direction !== flags[0] ||
      typeof data.scrolledPixels !== 'number' ||
      !Number.isFinite(data.scrolledPixels) ||
      data.scrolledPixels === 0)
  )
    return undefined;
  const focused = name === 'observe' && typeof options.hint === 'string';
  const scoped = name === 'observe' && options.scope !== undefined;
  if (
    name === 'observe' &&
    !(focused ? hasStrongHint(data, scoped) : hasCompleteObservation(data, scoped))
  )
    return undefined;
  if (
    (!data && !plainTextSuccess) ||
    commandFailed(result) ||
    (targetKind === 'ref' &&
      name !== 'text' &&
      name !== 'scroll' &&
      (!isRecord(interaction?.execution) || interaction.execution.status !== 'dispatched')) ||
    (name === 'find' && !hasFindMatches(data)) ||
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
        (isRecord(interaction?.execution) &&
          interaction.execution.status !== 'dispatched' &&
          !(
            name === 'text' &&
            target >= 0 &&
            interaction.execution.status === 'not_dispatched' &&
            data.completedActions === 1 &&
            data.totalActions === 1
          )) ||
        (isRecord(interaction?.verification) && interaction.verification.status === 'failed')))
  ) {
    return undefined;
  }
  const step = makeStep(name, fields, mainFrame, flags, targetKind);
  if (targetRole) step.targetRole = targetRole;
  if (scoped) step.scoped = true;
  if (focused) step.focused = true;
  if (
    ['click', 'fill', 'select', 'press'].includes(name) &&
    isRecord(interaction?.verification) &&
    interaction.verification.status === 'verified'
  )
    step.verified = true;
  return isLearningRecipeStep(step) ? step : undefined;
}
