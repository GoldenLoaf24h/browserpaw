import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';
import { tryParseCallResult, withStructuredPayload } from './browser-tasks';
import type { CommandContext } from './command-context';
import { commandFailed } from './command-result';
import { argumentCount, CommandError, integer } from './command-utils';
import { indexedRouteMatches } from './learned-recipes';

export function dispatchNavigation(
  command: ParsedCommand,
  context: CommandContext,
): Promise<CallToolResult> | undefined {
  const { name } = command;
  const [first] = command.operands;
  const { run, taskId } = context;
  switch (name) {
    case 'open':
      return openPage(command, context);
    case 'nav':
      return navigatePage(command, context);
    case 'tab focus':
      argumentCount(command, 1);
      return run('chrome_switch_tab', { tabId: integer(first, 'Tab ID'), background: false });
    case 'tab close':
      argumentCount(command, 1, Infinity);
      if (taskId) throw new CommandError('Use task finish to close task-owned pages.');
      return run(
        'chrome_close_tabs',
        { tabIds: command.operands.map((id) => integer(id, 'Tab ID')) },
        false,
      );
    default:
      return undefined;
  }
}

async function openPage(command: ParsedCommand, { run, task, taskId, tabId }: CommandContext) {
  const { options } = command;
  const [first] = command.operands;
  argumentCount(command, 1);
  if (taskId && options.foreground)
    throw new CommandError('Open the task page in the background, then use tab focus.');
  const opened = await (tabId !== undefined
    ? run('chrome_navigate', {
        url: first,
        ...(options.foreground ? { background: false } : {}),
      })
    : taskId
      ? task('open', { url: first })
      : run(
          'chrome_navigate',
          { url: first, newTab: true, background: !options.foreground },
          false,
        ));
  const data = taskId && tabId === undefined ? tryParseCallResult(opened) : undefined;
  const baseResult =
    data?.ok === true && typeof data.tabId === 'number'
      ? { ...opened, content: [], structuredContent: { ...data, created: true } }
      : opened;
  if (!options.observe || commandFailed(baseResult)) return attachMatchedRecipes(baseResult, first);
  const openedData = tryParseCallResult(baseResult);
  const targetTabId = typeof openedData?.tabId === 'number' ? openedData.tabId : tabId;
  if (targetTabId === undefined) {
    const result = withStructuredPayload(baseResult, {
      ...openedData,
      observationError: 'Navigation did not return a tab ID for observation.',
    });
    return attachMatchedRecipes(result, first);
  }
  const result = await attachImmediateObservation(
    baseResult,
    run,
    { tabId: targetTabId },
    taskId !== undefined || tabId !== undefined,
  );
  return attachMatchedRecipes(result, first);
}

async function navigatePage(command: ParsedCommand, { run, taskId }: CommandContext) {
  const { options } = command;
  const [first] = command.operands;
  argumentCount(command, 1);
  const navigated = await run(
    'chrome_navigate',
    first === 'reload' ? { refresh: true } : { url: first },
  );
  const baseResult = attachTaskAdoptionHint(navigated, taskId);
  if (!options.observe || commandFailed(baseResult)) return attachMatchedRecipes(baseResult, first);
  return attachMatchedRecipes(await attachImmediateObservation(baseResult, run, {}, true), first);
}

async function attachImmediateObservation(
  navigationResult: CallToolResult,
  run: CommandContext['run'],
  args: Record<string, unknown>,
  includeContext: boolean,
): Promise<CallToolResult> {
  const baseData = tryParseCallResult(navigationResult) ?? {};
  try {
    const observed = await run('chrome_read_dom', args, includeContext);
    const obsData = tryParseCallResult(observed);
    if (commandFailed(observed)) {
      const errText =
        (typeof obsData?.error === 'string' && obsData.error) ||
        observed.content
          ?.filter((item): item is { type: 'text'; text: string } => item?.type === 'text')
          .map((item) => item.text)
          .join(' ')
          .trim() ||
        'Observation failed after navigation.';
      return {
        ...navigationResult,
        content: [],
        structuredContent: {
          ...baseData,
          observationError: errText,
        },
      };
    }
    return {
      ...navigationResult,
      content: [],
      structuredContent: {
        ...baseData,
        observation: obsData ?? observed,
      },
    };
  } catch (error) {
    return {
      ...navigationResult,
      content: [],
      structuredContent: {
        ...baseData,
        observationError: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

function attachTaskAdoptionHint(result: CallToolResult, taskId?: string): CallToolResult {
  if (!taskId || !commandFailed(result)) return result;
  const data = tryParseCallResult(result);
  if (!data) return result;
  const pendingIdentity =
    data.status === 'unverified' ||
    Boolean(data.pendingDocumentId) ||
    /unverified|pendingDocumentId|document identity/i.test(String(data.error || ''));
  if (!pendingIdentity) return result;
  const errorText = String(data.error || '');
  if (/task resume/i.test(errorText)) return result;
  const nextStep = `browserpaw task resume --task ${taskId} --adopt`;
  const hint = ` Run ${nextStep} to verify and adopt the navigated page.`;
  return {
    ...withStructuredPayload(result, {
      ...data,
      error: errorText ? `${errorText}${hint}` : hint.trim(),
      nextStep,
    }),
    isError: result.isError === true,
  };
}

function attachMatchedRecipes(result: CallToolResult, requestedUrl: string): CallToolResult {
  if (commandFailed(result)) return result;
  try {
    const data = tryParseCallResult(result) ?? {};
    const observation = data.observation as Record<string, unknown> | undefined;
    const url = observation?.url ?? observation?.tabUrl ?? data.url ?? data.tabUrl ?? requestedUrl;
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return result;
    const matches = indexedRouteMatches(url);
    if (!matches.length) return result;
    return {
      ...result,
      structuredContent: {
        ...data,
        matchedRecipes: matches.map((item) => ({
          id: item.id,
          name: item.name,
          command: item.command,
          ...(item.urlMatch ? { specificity: item.urlMatch.specificity } : {}),
          ...(item.confidence === undefined ? {} : { confidence: item.confidence }),
        })),
      },
    };
  } catch {
    return result;
  }
}
