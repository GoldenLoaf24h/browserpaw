import { constants } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';
import { tryParseCallResult } from './browser-tasks';
import type { CommandContext, Fields } from './command-context';
import { commandFailed } from './command-result';
import { argumentCount, CommandError, integer } from './command-utils';
import { dispatchWait } from './commands-wait';

function object(value: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new CommandError('Expected a JSON object.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new CommandError('Expected a JSON object.');
  return parsed as Fields;
}

async function requestHandoff(
  command: ParsedCommand,
  context: CommandContext,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { text, url } = command.options;
  if (
    [text, url].filter((value) => value !== undefined).length > 1 ||
    [text, url].some((value) => value !== undefined && (typeof value !== 'string' || !value.trim()))
  ) {
    throw new CommandError('Use one nonempty --text or --url condition.');
  }
  const timeoutMs = context.timeoutMs ?? 60000;
  const deadline = Date.now() + timeoutMs;
  const reply = await context.run('chrome_request_human_intervention', {
    reason: command.operands[0],
    timeoutMs,
  });
  if (commandFailed(reply)) return reply;
  const receipt = tryParseCallResult(reply);
  if (receipt?.resolved !== true || receipt.action !== 'completed_by_user') {
    throw new CommandError(
      'No explicit handoff receipt. Re-observe before continuing.',
      'handoff_unverified',
    );
  }
  const outcome = {
    action: receipt.action,
    durationSeconds: receipt.durationSeconds,
    navigationsSurvived: receipt.navigationsSurvived,
  };
  if (text === undefined && url === undefined) {
    return {
      content: [],
      structuredContent: {
        ...outcome,
        success: true,
        resolved: true,
        readyToResume: false,
        verification: 'required',
        message: 'Observe and verify the page before continuing.',
      },
    };
  }
  if (context.tabId && receipt.tabId !== undefined && receipt.tabId !== context.tabId) {
    throw new CommandError(
      'Handoff tab changed. Re-observe before continuing.',
      'handoff_unverified',
    );
  }
  const remaining = Math.min(5000, deadline - Date.now());
  const checked =
    remaining > 0
      ? await dispatchWait(
          { ...command, name: 'wait', operands: [], options: command.options },
          { ...context, timeoutMs: remaining },
          signal,
        )
      : undefined;
  if (!checked || commandFailed(checked) || tryParseCallResult(checked)?.conditionMet !== true) {
    throw new CommandError(
      'User confirmed, but the page did not verify the requested result. Re-observe before continuing.',
      'handoff_unverified',
    );
  }
  return {
    content: [],
    structuredContent: {
      ...outcome,
      success: true,
      resolved: true,
      readyToResume: true,
      verification: 'verified',
    },
  };
}

export function dispatchAdvanced(
  command: ParsedCommand,
  context: CommandContext,
  input: unknown,
  signal: AbortSignal,
): Promise<CallToolResult> | undefined {
  const { name, options } = command;
  const [first, second] = command.operands;
  const { run, frameId, timeoutMs } = context;
  switch (name) {
    case 'doctor':
      argumentCount(command, 0);
      return run('chrome_doctor', { verbose: true }, false);
    case 'download':
      return download(command, context);
    case 'eval': {
      argumentCount(command, options.file ? 0 : 1);
      if (options.file && typeof input !== 'string')
        throw new CommandError('Expected JavaScript source.');
      const allowNavigation = options['allow-navigation'] === true;
      if (allowNavigation && (!context.taskId || (frameId !== undefined && frameId !== 0)))
        throw new CommandError('--allow-navigation requires a task and its main frame.');
      const maxBytes = options['max-bytes'];
      return run('chrome_javascript', {
        code: options.file ? input : first,
        frameId,
        timeoutMs,
        ...(maxBytes === undefined
          ? {}
          : { maxOutputBytes: integer(maxBytes, 'Output byte limit', 1, 512 * 1024) }),
        ...(options.observe === true ? { observeEffects: 'snapshot' } : {}),
        ...(allowNavigation ? { allowNavigation: true } : {}),
      });
    }
    case 'fetch': {
      argumentCount(command, 1);
      const headers = Object.fromEntries(
        ((options.header as string[]) ?? []).map((header) => {
          const split = header.indexOf(':');
          if (split < 1) throw new CommandError('Request headers use KEY:VALUE.');
          return [header.slice(0, split), header.slice(split + 1).trim()];
        }),
      );
      const method = String(options.method ?? 'GET').toUpperCase();
      return run('chrome_network_request', { url: first, method, headers, body: options.body });
    }
    case 'cdp':
      argumentCount(command, 1, 2);
      return run('chrome_cdp_execute', {
        method: first,
        params: second === undefined ? {} : object(second),
      });
    case 'ask-human':
      argumentCount(command, 1);
      return requestHandoff(command, context, signal);
    default:
      return undefined;
  }
}

async function download(
  command: ParsedCommand,
  { run, target, frameId, timeoutMs }: CommandContext,
) {
  const { options } = command;
  const [first] = command.operands;
  argumentCount(command, options.url ? 0 : 1);
  const fields = options.url ? {} : target(first);
  if (!options.url && !fields.index) throw new CommandError('Use an observed ref or --url URL.');
  if (options.out && !options.url)
    throw new CommandError(
      'Use --url URL to obtain a file path. A page-triggered download returns its source receipt.',
    );
  const result = await run('chrome_handle_download', {
    ...(options.url ? { directUrl: options.url } : { clickTargetIndex: fields.index, frameId }),
    timeoutMs,
    waitForComplete: true,
  });
  const data = tryParseCallResult(result);
  const path = data?.verifiedPath
    ? (data?.filePath ?? (data?.download as Fields | undefined)?.filename)
    : undefined;
  if (options.out && !commandFailed(result) && typeof path === 'string') {
    const directory = String(options.out);
    const destination = join(directory, basename(path));
    try {
      await mkdir(directory, { recursive: true });
      await copyFile(path, destination, constants.COPYFILE_EXCL);
    } catch (error) {
      return {
        ...result,
        isError: true,
        structuredContent: {
          ...data,
          code: 'output_failed',
          filePath: path,
          error: error instanceof Error ? error.message : String(error),
        },
      };
    }
    return { ...result, structuredContent: { ...data, filePath: destination } };
  }
  if (options.url && !commandFailed(result)) {
    return {
      ...result,
      isError: typeof path !== 'string',
      structuredContent: {
        ...data,
        ...(typeof path === 'string'
          ? { filePath: path }
          : {
              code: 'download_path_unverified',
              error: 'Chrome completed the download without a verified file path.',
            }),
      },
    };
  }
  return result;
}
