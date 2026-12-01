import { constants } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';
import { tryParseCallResult } from './browser-tasks';
import type { CommandContext, Fields } from './command-context';
import { commandFailed } from './command-result';
import { argumentCount, CommandError, integer } from './command-utils';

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

export function dispatchAdvanced(
  command: ParsedCommand,
  context: CommandContext,
  input: unknown,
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
      return run('chrome_request_human_intervention', { reason: first, timeoutMs });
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
