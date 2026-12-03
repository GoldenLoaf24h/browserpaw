import { MAX_TASK_PAGES, type CallToolResult, type ParsedCommand } from 'chrome-mcp-shared';
import { isRecord, tryParseCallResult } from './browser-task-results';
import type { CommandContext } from './command-context';
import { argumentCount, CommandError, integer } from './command-utils';

export function dispatchTask(
  command: ParsedCommand,
  context: CommandContext,
): Promise<CallToolResult> | undefined {
  const { name, options } = command;
  const [first] = command.operands;
  const { task, taskId, tabId, frameId } = context;
  switch (name) {
    case 'task start':
      argumentCount(command, 1);
      if (taskId) throw new CommandError('Task start creates a new task. Omit --task.');
      return task('start', {
        name: first,
        goal: options.goal,
        ...(options['max-pages'] === undefined
          ? {}
          : { maxPages: integer(options['max-pages'], 'Page budget', 1, MAX_TASK_PAGES) }),
        ...(options['allow-domain'] ? { allowDomains: options['allow-domain'] } : {}),
        ...(options['deny-domain'] ? { denyDomains: options['deny-domain'] } : {}),
      });
    case 'task list':
      argumentCount(command, 0);
      return task('list');
    case 'task status':
      argumentCount(command, 0, 1);
      return task('status').then((result) => {
        const data = tryParseCallResult(result);
        if (result.isError || data?.ok !== true || !isRecord(data.task)) return result;
        return {
          ...result,
          structuredContent: {
            ...data,
            task: {
              ...data.task,
              domainPolicy: data.task.domainPolicy ??
                data.task.policy ?? { allowDomains: [], denyDomains: [] },
            },
          },
        };
      });
    case 'task resume':
      argumentCount(command, 0);
      if (tabId !== undefined || frameId !== undefined)
        throw new CommandError('Task resume applies to the whole task. Omit --tab and --frame.');
      if (options.observe && !options.adopt)
        throw new CommandError('Use task resume --adopt --observe to observe the verified page.');
      return task('resume', {
        adopt: options.adopt === true,
        ...(options.observe ? { observe: true } : {}),
      });
    case 'task cancel':
      argumentCount(command, 0);
      return task('cancel');
    case 'task prune':
      argumentCount(command, 0);
      return task('prune', {
        ...(options['older-than'] === undefined
          ? {}
          : {
              olderThanHours: integer(options['older-than'], 'Older-than hours', 1, 24 * 365),
            }),
        includeStaleActive: options['include-stale-active'] === true,
        dryRun: options['dry-run'] === true,
      });
    case 'task finish':
      argumentCount(command, 0);
      return task('finish', {
        keep: ((options.keep as string[]) ?? []).map((id) => integer(id, 'Tab ID')),
        ...(options['keep-unknown'] ? { keepUnknownPages: true, confirm: true } : {}),
      });
    case 'task borrow':
    case 'task release':
      argumentCount(command, 1);
      return task(name === 'task borrow' ? 'borrow' : 'handOff', {
        tabId: integer(first, 'Tab ID'),
      });
    default:
      return undefined;
  }
}
