import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';
import { handleBrowserCall } from './browser-dispatch';
import { tryParseCallResult } from './browser-tasks';
import { taskPrefix, type Fields } from './command-context';
import { commandFailed } from './command-result';

export { batchCommands, recipeSteps, resolveBatchInput } from './batch-parse';

const intermediateBatchSteps = new WeakSet<ParsedCommand>();

export function isIntermediateBatchStep(command: ParsedCommand): boolean {
  return intermediateBatchSteps.has(command);
}

export type BatchDispatch = (
  command: ParsedCommand,
  signal: AbortSignal,
) => Promise<CallToolResult>;

export async function runBatch(
  dispatch: BatchDispatch,
  commands: ParsedCommand[],
  signal: AbortSignal,
  diagnosis?: { taskId?: string; recipeId?: string },
  templateSteps?: string[][],
) {
  const steps: { command: string; result?: CallToolResult; error?: string }[] = [];
  for (const [index, command] of commands.entries()) {
    try {
      signal.throwIfAborted();
      const stepCommand = index < commands.length - 1 ? { ...command } : command;
      if (index < commands.length - 1) {
        intermediateBatchSteps.add(stepCommand);
      }
      const result = await dispatch(stepCommand, signal);
      steps.push({ command: command.name, result });
      if (commandFailed(result)) {
        const data = tryParseCallResult(result);
        const diagnostic = await failureDiagnosis(
          index,
          commands,
          templateSteps,
          diagnosis,
          signal,
        );
        return {
          content: result.content,
          structuredContent: {
            ...data,
            steps,
            ...diagnostic,
          },
          isError: true,
        };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      steps.push({ command: command.name, error: message });
      const diagnostic = await failureDiagnosis(index, commands, templateSteps, diagnosis, signal);
      return {
        content: [],
        structuredContent: {
          steps,
          error: message,
          status: signal.aborted ? 'cancelled' : 'failed',
          ...diagnostic,
        },
        isError: true,
      };
    }
  }
  return {
    content: [],
    structuredContent: { steps, completedSteps: commands.length, totalSteps: commands.length },
    isError: false,
  };
}

async function failureDiagnosis(
  failedStepIndex: number,
  commands: ParsedCommand[],
  templateSteps: string[][] | undefined,
  diagnosis: { taskId?: string; recipeId?: string } | undefined,
  signal: AbortSignal,
) {
  const template = templateSteps?.[failedStepIndex];
  const base = {
    ...(diagnosis?.recipeId ? { recipeId: diagnosis.recipeId } : {}),
    failedStepIndex,
    failedStep: {
      index: failedStepIndex,
      command: commands[failedStepIndex]?.name,
      ...(template ? { template } : {}),
    },
    completedSteps: failedStepIndex,
    totalSteps: commands.length,
    retry: false,
  };
  if (!diagnosis?.taskId || signal.aborted) return base;
  try {
    const dom = await handleBrowserCall(
      'chrome_read_dom',
      { taskId: diagnosis.taskId, limit: 20 },
      taskPrefix + diagnosis.taskId,
      AbortSignal.timeout(3000),
    );
    const domData = tryParseCallResult(dom) ?? {};
    return {
      ...base,
      pageSummary: {
        ...(typeof domData.tabUrl === 'string' ? { url: domData.tabUrl } : {}),
        ...(typeof domData.tabTitle === 'string' ? { title: domData.tabTitle } : {}),
        ...(typeof domData.interactiveCount === 'number'
          ? { interactiveElements: domData.interactiveCount }
          : {}),
      },
    };
  } catch {
    return base;
  }
}
