import { describe, expect, it, jest } from '@jest/globals';
import { parseCommand, type CallToolResult } from 'chrome-mcp-shared';
import type { CommandContext } from './command-context';
import { dispatchActions } from './commands-actions';
import { dispatchWait, matchesUrlExpectation } from './commands-wait';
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

  it('uses an in-page MutationObserver script for wait --text and resolves in a single RPC', async () => {
    const context = makeContext();
    const runMock = context.run as unknown as jest.Mock<
      (toolName: string, args: Record<string, unknown>) => Promise<unknown>
    >;
    runMock.mockResolvedValueOnce({
      content: [{ type: 'text', text: JSON.stringify({ result: { matched: true, done: true } }) }],
      isError: false,
    });
    const res = await dispatchWait(
      parseCommand(['wait', '--text', 'Order confirmed']),
      context,
      new AbortController().signal,
    );
    expect(runMock).toHaveBeenCalledTimes(1);
    const [toolName, args] = runMock.mock.calls[0];
    expect(toolName).toBe('chrome_javascript');
    expect(String(args.code)).toContain('MutationObserver');
    expect(String(args.code)).toContain('"Order confirmed"');
    expect(String(args.code)).toContain('attributeFilter');
    expect(String(args.code)).toContain('host.shadowRoot');
    expect(String(args.code)).toContain('checkVisibility');
    expect(res.structuredContent).toEqual({
      matched: true,
      conditionMet: true,
      expectedText: 'Order confirmed',
    });
  });

  it.each([
    {
      gone: false,
      receipt: {
        result: '{"matched":true,"done":true}',
        resultValue: { matched: true, done: true },
      },
    },
    { gone: false, receipt: { result: '{"matched":true,"done":true}' } },
    {
      gone: true,
      receipt: {
        result: '{"matched":false,"done":true}',
        resultValue: { matched: false, done: true },
      },
    },
    { gone: true, receipt: { result: '{"matched":false,"done":true}' } },
  ])(
    'consumes structured and serialized observer receipts without searching their keys: %j',
    async ({ gone, receipt }) => {
      const context = makeContext();
      jest.mocked(context.run).mockResolvedValueOnce({ content: [], structuredContent: receipt });
      const result = await dispatchWait(
        parseCommand(['wait', '--text', gone ? 'matched' : 'Save', ...(gone ? ['--gone'] : [])]),
        context,
        new AbortController().signal,
      );
      expect(result.structuredContent).toMatchObject({ matched: !gone, conditionMet: true });
      expect(context.run).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { result: '{"matched":false,"done":true}', truncated: true },
    { result: '{"matched":false,"done":true}', resultMeta: { structuralTruncated: true } },
    { result: '{"matched":false,"done":true}', redacted: true },
    { result: '{"matched":' },
    { result: { matched: 'false' } },
    { result: { matched: null, done: false } },
    { result: { matched: false, done: false } },
    {},
  ])('never confirms disappearance from an unreadable observer receipt: %j', async (receipt) => {
    const context = makeContext();
    jest.mocked(context.run).mockResolvedValueOnce({ content: [], structuredContent: receipt });
    const result = await dispatchWait(
      parseCommand(['wait', '--text', 'Save', '--gone']),
      context,
      new AbortController().signal,
    );
    expect(result.isError).toBe(true);
    expect(context.run).toHaveBeenCalledTimes(1);
  });

  it('uses changed URL objects and distinguishes same-document hash routes', async () => {
    const context = makeContext();
    jest
      .mocked(context.run)
      .mockResolvedValueOnce({
        content: [],
        structuredContent: { result: 'https://shop.test/#cart' },
      })
      .mockResolvedValueOnce({
        content: [],
        structuredContent: { result: '{"url":"https://shop.test/#pay","changed":true}' },
      });
    const result = await dispatchWait(
      parseCommand(['wait', '--url', '#pay']),
      context,
      new AbortController().signal,
    );
    expect(result.structuredContent).toMatchObject({
      conditionMet: true,
      actualUrl: 'https://shop.test/#pay',
    });
    expect(context.run).toHaveBeenCalledTimes(2);
    expect(
      matchesUrlExpectation('https://shop.test/#done', 'https://shop.test/#draft').matched,
    ).toBe(false);
    jest
      .mocked(context.run)
      .mockResolvedValueOnce({ content: [], structuredContent: { result: {} } });
    expect(
      (
        await dispatchWait(
          parseCommand(['wait', '--url', '/pay', '--gone']),
          context,
          new AbortController().signal,
        )
      ).isError,
    ).toBe(true);
  });

  it('waits in-page for URL changes after initial mismatch and applies matchesUrlExpectation', async () => {
    const context = makeContext();
    const runMock = context.run as unknown as jest.Mock<
      (toolName: string, args: Record<string, unknown>) => Promise<unknown>
    >;
    runMock
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: JSON.stringify({ result: 'https://shop.test/cart' }) }],
        isError: false,
      })
      .mockResolvedValueOnce({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              result: { url: 'https://shop.test/checkout/done', changed: true },
            }),
          },
        ],
        isError: false,
      });
    const res = await dispatchWait(
      parseCommand(['wait', '--url', '/checkout/*']),
      context,
      new AbortController().signal,
    );
    expect(runMock).toHaveBeenCalledTimes(2);
    expect(String(runMock.mock.calls[1][1].code)).toContain('popstate');
    expect(String(runMock.mock.calls[1][1].code)).toContain('currententrychange');
    expect(res.structuredContent).toEqual({
      matched: true,
      conditionMet: true,
      actualUrl: 'https://shop.test/checkout/done',
      expectedUrl: '/checkout/*',
      matchMode: 'glob',
    });
  });
});
