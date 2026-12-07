import {
  commandContext,
  isProfileCommand,
  type CallToolResult,
  type ParsedCommand,
} from 'chrome-mcp-shared';
import { handleBrowserCall } from './browser-dispatch';
import { CommandError, integer, parseTarget, type CommandRun } from './command-utils';

export type Fields = Record<string, unknown>;
export const taskPrefix = 'browserpaw-cli:';

export interface CommandContext {
  run: CommandRun;
  task(action: string, args?: Fields): Promise<CallToolResult>;
  taskId?: string;
  tabId?: number;
  frameId?: number;
  timeoutMs?: number;
  target(value: string): Fields;
  selector(value: string): string;
  indexOrSelector(value: string): Fields;
  batchAction(action: Fields): Promise<CallToolResult>;
}

const withoutPage = new Set([
  'tabs',
  'open',
  'task start',
  'task list',
  'task status',
  'task resume',
  'task finish',
  'task cancel',
  'task prune',
  'task borrow',
  'task release',
  'tab focus',
  'tab close',
  'batch',
  'recipe run',
  'recipe save',
  'recipe patch',
  'recipe validate',
  'recipe rm',
  'doctor',
  'webfetch',
  'websearch',
  'context',
  'context memory',
  'context clear',
]);

export function createCommandContext(command: ParsedCommand, signal: AbortSignal): CommandContext {
  const { name, options } = command;
  const [first] = command.operands;
  const taskId =
    typeof options.task === 'string' ? options.task : name === 'task status' ? first : undefined;
  if (taskId !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(taskId))
    throw new CommandError('Expected a task ID returned by task start.');
  if (taskId && name === 'task status' && first && first !== taskId)
    throw new CommandError('Conflicting task IDs.');
  if (isProfileCommand(name) && (taskId || options.tab || options.frame))
    throw new CommandError(
      'This command uses browser profile IDs. Omit --task, --tab and --frame.',
    );
  const tabId = options.tab === undefined ? undefined : integer(options.tab, 'Tab ID');
  const frameId = options.frame === undefined ? undefined : integer(options.frame, 'Frame ID', 0);
  const timeoutMs =
    options.timeout === undefined ? undefined : integer(options.timeout, 'Timeout', 1, 300000);
  if (!withoutPage.has(name) && !isProfileCommand(name) && !taskId && tabId === undefined) {
    const targetContext = commandContext(name);
    if (!targetContext.task && targetContext.tab) {
      throw new CommandError('Select a tab with --tab ID.');
    }
    throw new CommandError('Select a page with --task ID or --tab ID.');
  }
  const owner = taskId ? taskPrefix + taskId : tabId ? 'cli-tab:' + tabId : undefined;
  const context = { ...(taskId ? { taskId } : {}), ...(tabId ? { tabId } : {}) };
  const run: CommandRun = (backend, args = {}, includeContext = true) =>
    handleBrowserCall(backend, { ...(includeContext ? context : {}), ...args }, owner, signal);
  const task = (action: string, args: Fields = {}) => {
    if (action !== 'start' && action !== 'list' && action !== 'prune' && !taskId)
      throw new CommandError('Select a task with --task ID.');
    return handleBrowserCall(
      'chrome_task',
      {
        action,
        ...(taskId ? { taskId } : {}),
        ...args,
      },
      action === 'start' ? taskPrefix : owner,
      signal,
    );
  };
  const target = (value: string): Fields => ({
    ...parseTarget(value),
    ...(frameId === undefined ? {} : { frameId }),
  });
  const selector = (value: string) => {
    const result = parseTarget(value);
    if (typeof result.selector !== 'string')
      throw new CommandError('This option requires a css:SELECTOR target.');
    return result.selector;
  };
  const indexOrSelector = (value: string) => {
    const fields = target(value);
    if (!fields.index && !fields.selector)
      throw new CommandError('Use an observed ref or css:SELECTOR.');
    return fields;
  };
  const batchAction = (action: Fields) => run('chrome_batch_actions', { actions: [action] });
  return {
    run,
    task,
    taskId,
    tabId,
    frameId,
    timeoutMs,
    target,
    selector,
    indexOrSelector,
    batchAction,
  };
}
