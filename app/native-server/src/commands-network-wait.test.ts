import { describe, expect, it, jest } from '@jest/globals';
import { parseCommand, type CallToolResult } from 'chrome-mcp-shared';
import type { CommandContext } from './command-context';
import { dispatchActions } from './commands-actions';
import { dispatchWait } from './commands-wait';
import { parseTarget } from './command-utils';

function makeContext() {
  const run = jest.fn<CommandContext['run']>().mockResolvedValue({ content: [] } as CallToolResult);
  return { run, target: parseTarget } as Pick<CommandContext, 'run' | 'target'> as CommandContext;
}

describe('CLI network action options', () => {
  it.each([
    {
      words: ['click', '1'],
      backend: 'chrome_interact_index',
      args: { action: 'click', index: 1 },
    },
    {
      words: ['click', 'css:#button'],
      backend: 'chrome_batch_actions',
      args: { actions: [{ type: 'click', selector: '#button' }] },
    },
    {
      words: ['fill', '1', 'text'],
      backend: 'chrome_fill_index',
      args: { index: 1, text: 'text', clear: true },
    },
    {
      words: ['fill', 'css:input', 'text'],
      backend: 'chrome_batch_actions',
      args: { actions: [{ type: 'fill', selector: 'input', value: 'text', clear: true }] },
    },
  ])('passes metadata-only options to $backend', async ({ words, backend, args }) => {
    const context = makeContext();
    const command = parseCommand([
      ...words,
      '--wait-network',
      '--network-timeout',
      '500',
      '--capture-network',
    ]);
    await dispatchActions(command, context, undefined);
    expect(context.run).toHaveBeenCalledWith(backend, {
      ...args,
      waitForNetworkQuiescence: true,
      quiescenceTimeoutMs: 500,
      captureNetwork: { urlPattern: '*', metadataOnly: true },
    });
  });

  it('requires --wait-network when a network timeout is supplied', () => {
    const context = makeContext();
    const command = parseCommand(['click', '1', '--network-timeout', '1000']);
    expect(() => dispatchActions(command, context, undefined)).toThrow('requires --wait-network');
    expect(context.run).not.toHaveBeenCalled();
  });

  it('passes a bounded response observation to the passive capture tool', async () => {
    const context = makeContext();
    const command = parseCommand(['wait', '--response', '/jobs[.]json$/', '--status', '204']);
    await dispatchWait(command, context, new AbortController().signal);
    expect(context.run).toHaveBeenCalledWith('chrome_network_capture', {
      action: 'wait',
      responsePattern: '/jobs[.]json$/',
      status: 204,
      timeoutMs: 10000,
    });
  });

  it('rejects a malformed response expression or multiple wait conditions before dispatch', async () => {
    const context = makeContext();
    const signal = new AbortController().signal;
    await expect(
      dispatchWait(parseCommand(['wait', '--response', '/[/']), context, signal),
    ).rejects.toThrow('Invalid response regular expression.');
    await expect(
      dispatchWait(
        parseCommand(['wait', '--response', '/api/jobs', '--text', 'Ready']),
        context,
        signal,
      ),
    ).rejects.toThrow('Provide one target');
    expect(context.run).not.toHaveBeenCalled();
  });
});
