import { NATIVE_CAPABILITIES, type CallToolResult, type ParsedCommand } from 'chrome-mcp-shared';
import { tryParseCallResult, withStructuredPayload } from './browser-tasks';
import nativeMessagingHost from './native-messaging-host';
import { isIntermediateBatchStep } from './commands-batch';
import type { CommandContext, Fields } from './command-context';
import { argumentCount, CommandError, integer, parseTarget } from './command-utils';

export function truncateTextResult(
  result: CallToolResult,
  maxChars: number,
  extractedTarget: boolean,
): CallToolResult {
  if (result.isError) return result;
  const data = extractedTarget ? tryParseCallResult(result) : result.structuredContent;
  const extracted =
    data?.extractedData &&
    typeof data.extractedData === 'object' &&
    !Array.isArray(data.extractedData)
      ? (data.extractedData as Fields)
      : undefined;
  const resultEntry = Array.isArray(data?.results)
    ? data.results.find(
        (entry): entry is Fields =>
          Boolean(entry) &&
          typeof entry === 'object' &&
          !Array.isArray(entry) &&
          (entry as Fields).variableName === 'text',
      )
    : undefined;
  let contentIndex: number | undefined = result.content?.findIndex(
    (block) => block.type === 'text' && typeof block.text === 'string',
  );
  if (contentIndex !== undefined && contentIndex < 0) contentIndex = undefined;
  const contentBlock = contentIndex === undefined ? undefined : result.content?.[contentIndex];
  const original =
    (typeof extracted?.text === 'string' ? extracted.text : undefined) ??
    (typeof resultEntry?.value === 'string' ? resultEntry.value : undefined) ??
    (contentBlock?.type === 'text' ? contentBlock.text : undefined);
  if (original === undefined) return result;

  const text = original.slice(0, maxChars);
  const truncated = text.length !== original.length;
  const updatedData = data ? { ...data } : undefined;
  if (updatedData && extracted && typeof extracted.text === 'string')
    updatedData.extractedData = { ...extracted, text };
  if (updatedData && resultEntry) {
    updatedData.results = (updatedData.results as Fields[]).map((entry) =>
      entry === resultEntry || entry.variableName === 'text' ? { ...entry, value: text } : entry,
    );
  }
  const content = result.content?.map((block, index) => {
    if (extractedTarget && updatedData && index === 0 && block.type === 'text')
      return { ...block, text: JSON.stringify(updatedData) };
    if ((!extractedTarget || !updatedData) && index === contentIndex) return { ...block, text };
    return block;
  });
  return {
    ...result,
    ...(content ? { content } : {}),
    structuredContent: {
      ...(updatedData ?? {}),
      truncated,
      originalChars: original.length,
    },
  };
}

export function dispatchActions(
  command: ParsedCommand,
  context: CommandContext,
  input: unknown,
): Promise<CallToolResult> | undefined {
  const { name, options } = command;
  const [first, second] = command.operands;
  const { run, frameId, target, selector, indexOrSelector, batchAction } = context;
  const intermediateDeltaOpt = isIntermediateBatchStep(command) ? { includeDelta: false } : {};
  const networkOptions = () => {
    const timeout = options['network-timeout'];
    if (timeout !== undefined && options['wait-network'] !== true)
      throw new CommandError('--network-timeout requires --wait-network.');
    return {
      ...(options['wait-network'] === true ? { waitForNetworkQuiescence: true } : {}),
      ...(timeout === undefined
        ? {}
        : { quiescenceTimeoutMs: integer(timeout, 'Network timeout', 1, 30000) }),
      ...(options['capture-network'] === true
        ? { captureNetwork: { urlPattern: '*', metadataOnly: true } }
        : {}),
    };
  };
  const interact = (action: string, network = {}) => {
    const fields = target(first);
    if (fields.coordinate) {
      if (typeof options.capture !== 'string')
        throw new CommandError('Coordinates require --capture ID.');
      return run('chrome_interact_index', {
        ...fields,
        action,
        ...network,
        ...intermediateDeltaOpt,
        captureId: options.capture,
        coordinateSpace: 'screenshot',
        autoSnap: false,
      });
    }
    if (fields.index)
      return run('chrome_interact_index', {
        ...fields,
        action,
        ...network,
        ...intermediateDeltaOpt,
      });
    return run('chrome_batch_actions', { actions: [{ type: action, ...fields }], ...network });
  };
  switch (name) {
    case 'observe': {
      argumentCount(command, 0);
      const deltaFormat =
        options['delta-format'] === undefined
          ? undefined
          : String(options['delta-format']).trim().toLowerCase();
      if (deltaFormat !== undefined && deltaFormat !== 'json' && deltaFormat !== 'unified') {
        throw new CommandError('--delta-format must be "json" or "unified".');
      }
      const wantsTextDiff = Boolean(options['text-diff']) || deltaFormat === 'unified';
      if ((options.delta || wantsTextDiff) && options.cursor !== undefined)
        throw new CommandError(
          '--cursor requires a full observation. Omit --delta and --text-diff.',
        );
      if (options.main && (options.scope || options.selector))
        throw new CommandError('Use --main or --scope/--selector, not both.');
      const maxChars =
        options['max-chars'] === undefined
          ? undefined
          : integer(options['max-chars'], 'Character limit');
      const negotiation = nativeMessagingHost.getProtocolNegotiation();
      const hint = options.hint;
      if (hint !== undefined) {
        if (typeof hint !== 'string' || hint.length > 160 || !/[\p{L}\p{N}]/u.test(hint)) {
          throw new CommandError(
            '--hint requires a label containing letters or numbers (1-160 characters).',
          );
        }
        if (options.delta || options['text-diff'] || deltaFormat !== undefined) {
          throw new CommandError(
            '--hint requires a full observation. Omit delta and text diff flags.',
          );
        }
        if (
          negotiation?.ok &&
          !nativeMessagingHost.hasExtensionCapability(NATIVE_CAPABILITIES.OBSERVE_HINT_V1)
        ) {
          throw new CommandError(
            'The connected extension does not support --hint. Reload the updated extension or omit --hint.',
            'capability_unsupported',
          );
        }
      }
      const textDiffDegraded =
        wantsTextDiff &&
        negotiation?.ok === true &&
        !nativeMessagingHost.hasExtensionCapability(NATIVE_CAPABILITIES.OBSERVE_TEXT_DIFF_V1);
      const requestTextDiff = wantsTextDiff && !textDiffDegraded;
      const readResult = run('chrome_read_dom', {
        ...(hint ? { hint: String(hint).trim() } : {}),
        ...(options.scope ? { selector: String(options.scope).replace(/^css:/, '') } : {}),
        ...(options.selector
          ? {
              selector: String(options.selector).replace(/^css:/, ''),
            }
          : {}),
        ...(options.exclude ? { exclude: options.exclude as string[] } : {}),
        ...(options.viewport ? { viewportOnly: true } : {}),
        ...(options.main ? { mainOnly: true } : {}),
        ...(options.max ? { limit: integer(options.max, 'Limit') } : {}),
        ...(maxChars === undefined ? {} : { maxChars }),
        ...(options.cursor === undefined ? {} : { cursor: integer(options.cursor, 'Cursor', 0) }),
        ...(options.delta && !requestTextDiff ? { deltaOnly: true } : {}),
        ...(requestTextDiff ? { textDiff: true, diffFormat: 'unified' } : {}),
        ...(deltaFormat === 'json' && options.delta ? { diffFormat: 'json' } : {}),
      });
      if (!textDiffDegraded) return readResult;
      return readResult.then((result) => {
        if (result.isError) return result;
        const parsed = tryParseCallResult(result);
        if (!parsed) return result;
        return {
          ...withStructuredPayload(result, {
            ...parsed,
            degradedCapability: NATIVE_CAPABILITIES.OBSERVE_TEXT_DIFF_V1,
            textDiffFallbackReason: 'capability_unsupported',
          }),
          isError: false,
        };
      });
    }
    case 'text': {
      argumentCount(command, 0, 1);
      const maxChars =
        options['max-chars'] === undefined
          ? undefined
          : integer(options['max-chars'], 'Character limit');
      const result = first
        ? batchAction({ type: 'extract', ...target(first), property: 'text', variableName: 'text' })
        : run('chrome_get_markdown', options.content ? { fit: true } : {});
      return maxChars === undefined
        ? result
        : result.then((value) => truncateTextResult(value, maxChars, first !== undefined));
    }
    case 'find':
      argumentCount(command, 1);
      return run('chrome_grep', {
        query: first,
        isRegex: !!options.regex,
        autoScroll: !!options.scroll,
      });
    case 'screenshot': {
      argumentCount(command, 0, 1);
      const explicitFormat =
        typeof options.format === 'string' ? options.format.trim().toLowerCase() : undefined;
      if (explicitFormat !== undefined && explicitFormat !== 'png' && explicitFormat !== 'jpeg') {
        throw new CommandError('Format must be png or jpeg.');
      }
      const inferredFormat =
        typeof options.out === 'string' && /\.jpe?g$/i.test(options.out) ? 'jpeg' : 'png';
      return run('chrome_screenshot', {
        ...(first
          ? /^\d+$/.test(first)
            ? { targetIndex: integer(first, 'Ref') }
            : { selector: selector(first) }
          : {}),
        fullPage: !!options.full,
        savePng: false,
        saveToDisk: false,
        format: explicitFormat ?? inferredFormat,
        ...(typeof options.resolution === 'string' ? { resolution: options.resolution } : {}),
        ...(options.quality !== undefined
          ? { quality: integer(options.quality, 'Quality', 0, 100) }
          : {}),
        ...(options['max-width'] !== undefined
          ? { maxWidth: integer(options['max-width'], 'Max width', 64, 16384) }
          : {}),
        ...(options['max-dimension'] !== undefined
          ? { maxDimension: integer(options['max-dimension'], 'Max dimension', 64, 16384) }
          : {}),
        ...(options['max-pixels'] !== undefined
          ? { maxPixels: integer(options['max-pixels'], 'Max pixels', 4096, 268435456) }
          : {}),
        ...(options['high-clarity'] === true ? { highClarity: true } : {}),
      });
    }
    case 'click':
      argumentCount(command, 1);
      if (options.double && options.right)
        throw new CommandError('Select either --double or --right.');
      return interact(
        options.double ? 'double_click' : options.right ? 'right_click' : 'click',
        networkOptions(),
      );
    case 'hover':
      argumentCount(command, 1);
      return interact('hover');
    case 'fill': {
      argumentCount(command, options.input ? 1 : 2);
      const text = options.input ? input : second;
      if (typeof text !== 'string') throw new CommandError('Fill input must be text.');
      const fields = target(first);
      if (fields.coordinate) throw new CommandError('Fill requires a ref or strict locator.');
      const fill = { ...fields, clear: !options.append };
      const network = networkOptions();
      return fields.index
        ? run('chrome_fill_index', { ...fill, text, ...network, ...intermediateDeltaOpt })
        : run('chrome_batch_actions', {
            actions: [{ type: 'fill', ...fill, value: text }],
            ...network,
          });
    }
    case 'select': {
      argumentCount(command, 1, Infinity);
      if (second === undefined) return run('chrome_get_dropdown_options', indexOrSelector(first));
      const fields = target(first);
      if (fields.coordinate) throw new CommandError('Select requires a ref or strict locator.');
      const selectValues = command.operands.slice(1);
      return fields.index
        ? run('chrome_fill_index', {
            ...fields,
            text: second,
            selectValues,
            ...intermediateDeltaOpt,
          })
        : batchAction({ type: 'fill', ...fields, value: second, selectValues });
    }
    case 'press': {
      argumentCount(command, 1, 2);
      const fields = second ? target(second) : frameId === undefined ? {} : { frameId };
      if ('coordinate' in fields) throw new CommandError('Press requires a ref or strict locator.');
      const { targetText, ...locator } = fields as Fields;
      return run('chrome_keyboard', {
        keys: first,
        ...locator,
        ...(targetText ? { text: targetText } : {}),
      });
    }
    case 'scroll': {
      argumentCount(command, 0, 1);
      const directions = ['up', 'down', 'top', 'bottom'].filter((key) => options[key]);
      if (directions.length > 1) throw new CommandError('Select a single scroll direction.');
      const edge = options.top || options.bottom;
      if (edge && options.by)
        throw new CommandError('Use --by with a direction or select a page edge.');
      return run('chrome_smart_scroll', {
        ...(first ? indexOrSelector(first) : {}),
        direction: options.top ? 'top' : options.bottom ? 'bottom' : (directions[0] ?? 'down'),
        ...(edge
          ? { toEdge: true }
          : options.by
            ? { amount: integer(options.by, 'Scroll distance') }
            : {}),
      });
    }
    case 'drag': {
      argumentCount(command, 2);
      const start = target(first);
      const end = parseTarget(second);
      if ((!start.index && !start.coordinate) || (!end.index && !end.coordinate))
        throw new CommandError('Drag requires refs or capture coordinates.');
      if ((start.coordinate || end.coordinate) && !options.capture)
        throw new CommandError('Coordinates require --capture ID.');
      return run('chrome_interact_index', {
        ...start,
        end,
        action: 'drag',
        ...intermediateDeltaOpt,
        ...(options.capture
          ? { captureId: options.capture, coordinateSpace: 'screenshot', autoSnap: false }
          : {}),
      });
    }
    case 'upload': {
      argumentCount(command, 2, Infinity);
      const fields = target(first);
      if ('coordinate' in fields)
        throw new CommandError('Upload requires a ref or strict locator, not coordinates.');
      if (
        fields.index === undefined &&
        !fields.selector &&
        !fields.role &&
        !fields.targetText &&
        !fields.label
      )
        throw new CommandError(
          'Upload requires a ref, css: selector, role:, text:, or label: target.',
        );
      return run('chrome_upload_file', {
        ...fields,
        filePaths: command.operands.slice(1),
        multiple: command.operands.length > 2,
        ...(options.click === true ? { click: true } : {}),
      });
    }
    case 'dialog':
      argumentCount(command, 1);
      if (first !== 'accept' && first !== 'dismiss')
        throw new CommandError('Use dialog accept or dismiss.');
      return run('chrome_handle_dialog', {
        action: first,
        dialogId: options.id,
        promptText: options.text,
      });
    default:
      return undefined;
  }
}
