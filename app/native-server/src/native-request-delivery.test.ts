import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { NativeMessageType } from 'chrome-mcp-shared';
import { stdout } from 'node:process';
import { NativeMessagingHost } from './native-messaging-host';

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('Native request delivery evidence', () => {
  test('disconnected requests are rejected before sending', async () => {
    const host = new NativeMessagingHost();
    const send = jest.spyOn(host, 'sendMessage').mockImplementation(() => undefined);
    await expect(host.sendRequestToExtensionAndWait({})).rejects.toMatchObject({
      requestDispatched: false,
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('an already cancelled request is rejected before sending', async () => {
    const host = new NativeMessagingHost();
    host.isConnected = true;
    const send = jest.spyOn(host, 'sendMessage').mockImplementation(() => undefined);
    const controller = new AbortController();
    controller.abort();
    await expect(
      host.sendRequestToExtensionAndWait({}, 'call_tool', 1000, controller.signal),
    ).rejects.toMatchObject({ requestDispatched: false });
    expect(send).not.toHaveBeenCalled();
  });

  test('unserializable requests are rejected before sending', async () => {
    const host = new NativeMessagingHost();
    host.isConnected = true;
    const send = jest.spyOn(host, 'sendMessage').mockImplementation(() => undefined);
    const payload: Record<string, unknown> = {};
    payload.self = payload;
    await expect(host.sendRequestToExtensionAndWait(payload)).rejects.toMatchObject({
      requestDispatched: false,
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('a response timeout proves one request attempt, not a physical action', async () => {
    jest.useFakeTimers();
    try {
      const host = new NativeMessagingHost();
      host.isConnected = true;
      jest.spyOn(stdout, 'write').mockReturnValue(true);
      const send = jest.spyOn(host, 'sendMessage');
      const rejected = host
        .sendRequestToExtensionAndWait({}, 'call_tool', 1000)
        .catch((error: unknown) => error);
      jest.advanceTimersByTime(1000);
      const error = await rejected;
      expect(error).toMatchObject({ requestDispatched: true });
      expect(error).not.toHaveProperty('dispatched');
      expect(send).toHaveBeenCalledTimes(2);
      const [original, cancellation] = send.mock.calls.map(([message]) => message as any);
      expect(original).toMatchObject({ type: 'call_tool' });
      expect(
        send.mock.calls.filter(([message]) => (message as any)?.type === 'call_tool'),
      ).toHaveLength(1);
      expect(cancellation).toEqual({
        type: NativeMessageType.CANCEL_TOOL,
        payload: { requestId: original.requestId },
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('reports attempted writes and queued requests separately when stdout fails', async () => {
    const host = new NativeMessagingHost();
    host.isConnected = true;
    let failWrite: ((error: Error) => void) | undefined;
    const write = jest.spyOn(stdout, 'write').mockImplementation(((
      _frame: Buffer,
      callback: (error: Error) => void,
    ) => {
      failWrite = callback;
      return false;
    }) as typeof stdout.write);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const attempted = host.sendRequestToExtensionAndWait({}, NativeMessageType.CALL_TOOL);
    const queued = host.sendRequestToExtensionAndWait({}, NativeMessageType.CALL_TOOL);
    const checked = Promise.all([
      expect(attempted).rejects.toMatchObject({
        code: 'native_write_failed',
        requestDispatched: true,
      }),
      expect(queued).rejects.toMatchObject({
        code: 'native_write_failed',
        requestDispatched: false,
      }),
    ]);
    expect(failWrite).toBeDefined();
    failWrite?.(new Error('broken pipe'));
    await checked;
    stdout.emit('drain');
    expect(write).toHaveBeenCalledTimes(1);
    expect(host.isConnected).toBe(false);
  });

  test.each(['cancelled', 'timed out'])(
    'drops a queued request %s before the first write',
    async (ending) => {
      jest.useFakeTimers();
      const host = new NativeMessagingHost();
      host.isConnected = true;
      const write = jest.spyOn(stdout, 'write').mockReturnValueOnce(false).mockReturnValue(true);
      host.sendMessage({ type: 'ping' });
      const abort = new AbortController();
      const queued = host.sendRequestToExtensionAndWait(
        {},
        NativeMessageType.CALL_TOOL,
        1000,
        abort.signal,
      );
      const rejected = expect(queued).rejects.toMatchObject({ requestDispatched: false });
      if (ending === 'cancelled') abort.abort();
      else jest.advanceTimersByTime(1000);
      await rejected;
      stdout.emit('drain');
      expect(write).toHaveBeenCalledTimes(1);
    },
  );
});
