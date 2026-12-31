import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { stdin, stdout } from 'node:process';

jest.mock('./server/token', () => ({
  getBridgeToken: () => 'f'.repeat(64),
}));

import {
  EXTENSION_NATIVE_CAPABILITIES,
  HOST_NATIVE_CAPABILITIES,
  NATIVE_CAPABILITIES,
  NATIVE_PROTOCOL_RANGE,
  NativeMessageType,
} from 'chrome-mcp-shared';
import { NativeMessagingHost } from './native-messaging-host';

type AnyListener = (...args: unknown[]) => void;

function startWithStdin(host: NativeMessagingHost): () => void {
  const snapshots = [
    { emitter: stdin, event: 'readable', before: stdin.rawListeners('readable') },
    { emitter: stdin, event: 'end', before: stdin.rawListeners('end') },
    { emitter: stdin, event: 'error', before: stdin.rawListeners('error') },
    { emitter: stdout, event: 'error', before: stdout.rawListeners('error') },
  ];
  host.start();
  const added = snapshots.map((snapshot) => ({
    emitter: snapshot.emitter,
    event: snapshot.event,
    listeners: snapshot.emitter
      .rawListeners(snapshot.event)
      .filter((listener) => !snapshot.before.includes(listener)),
  }));
  return () => {
    for (const entry of added)
      for (const listener of entry.listeners)
        entry.emitter.removeListener(entry.event, listener as AnyListener);
  };
}

function frame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

describe('native messaging regressions', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('reassembles frames split across fragmented stdin chunks', () => {
    const host = new NativeMessagingHost();
    const handle = jest.spyOn(host as any, 'handleMessage').mockResolvedValue(undefined);
    const stop = startWithStdin(host);
    try {
      const combined = Buffer.concat([
        frame({ type: 'ping_from_extension' }),
        frame({ type: 'pong_to_extension' }),
      ]);
      const queue = [
        Buffer.from(combined.subarray(0, 2)),
        Buffer.from(combined.subarray(2, 6)),
        Buffer.from(combined.subarray(6, 13)),
        Buffer.from(combined.subarray(13)),
      ];
      const read = jest
        .spyOn(stdin, 'read')
        .mockImplementation((() => (queue.length ? queue.shift()! : null)) as typeof stdin.read);
      try {
        stdin.emit('readable');
      } finally {
        read.mockRestore();
      }
      expect(handle).toHaveBeenCalledTimes(2);
      expect(handle.mock.calls[0][0]).toMatchObject({ type: 'ping_from_extension' });
      expect(handle.mock.calls[1][0]).toMatchObject({ type: 'pong_to_extension' });
    } finally {
      stop();
    }
  });

  it('flushes control frames ahead of blocked queued data', () => {
    const host = new NativeMessagingHost();
    const writes: Buffer[] = [];
    let first = true;
    const write = jest.spyOn(stdout, 'write').mockImplementation(((
      chunk: Buffer,
      callback?: (error?: Error | null) => void,
    ) => {
      writes.push(Buffer.from(chunk));
      if (first) {
        first = false;
        return false;
      }
      if (typeof callback === 'function') callback();
      return true;
    }) as typeof stdout.write);
    try {
      host.sendMessage({ type: 'big_data', payload: 'x'.repeat(1024 * 1000) });
      host.sendMessage({
        type: NativeMessageType.ERROR_FROM_NATIVE_HOST,
        payload: { message: 'boom' },
      });
      stdout.emit('drain');
    } finally {
      write.mockRestore();
    }
    const decoded = writes.map((chunk) => {
      const length = chunk.readUInt32LE(0);
      return JSON.parse(chunk.subarray(4, 4 + length).toString('utf8'));
    });
    const errorIndex = decoded.findIndex(
      (message) => message.type === NativeMessageType.ERROR_FROM_NATIVE_HOST,
    );
    expect(errorIndex).toBeGreaterThan(0);
    expect(decoded[errorIndex - 1]).toMatchObject({ __chunked__: true, index: 0 });
    expect(decoded[errorIndex + 1]).toMatchObject({ __chunked__: true, index: 1 });
  });

  it('waits for an in-flight async handler before flushing its response on EOF', async () => {
    const host = new NativeMessagingHost();
    const writes: Buffer[] = [];
    const write = jest.spyOn(stdout, 'write').mockImplementation(((
      chunk: Buffer,
      callback?: (error?: Error | null) => void,
    ) => {
      writes.push(Buffer.from(chunk));
      if (typeof callback === 'function') callback();
      return true;
    }) as typeof stdout.write);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handle = jest.spyOn(host as any, 'handleMessage').mockImplementation((async () => {
      await gate;
      host.sendMessage({ type: 'pong_to_extension' });
    }) as any);
    const stop = startWithStdin(host);
    try {
      const queue = [frame({ type: 'ping_from_extension' })];
      const read = jest
        .spyOn(stdin, 'read')
        .mockImplementation((() => (queue.length ? queue.shift()! : null)) as typeof stdin.read);
      try {
        stdin.emit('readable');
      } finally {
        read.mockRestore();
      }
      expect(handle).toHaveBeenCalledTimes(1);
      expect(writes).toHaveLength(0);

      stdin.emit('end');
      await new Promise((resolve) => setTimeout(resolve, 10));
      // The handler is still pending, so nothing should have been flushed yet.
      expect(writes).toHaveLength(0);

      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const decoded = writes.map((chunk) => {
        const length = chunk.readUInt32LE(0);
        return JSON.parse(chunk.subarray(4, 4 + length).toString('utf8'));
      });
      expect(decoded.some((message) => message.type === 'pong_to_extension')).toBe(true);
    } finally {
      stop();
      write.mockRestore();
    }
  });

  it.each(['get_server_info', 'get_token'])(
    'answers %s without a token while the server starts',
    async (type) => {
      const host = new NativeMessagingHost();
      const server = { isRunning: false, port: 53580, instanceId: 'warming' };
      host.setServer(server as never);
      const send = jest.spyOn(host, 'sendMessage').mockImplementation(() => undefined);
      const receive = (
        host as unknown as { handleMessage(message: unknown): Promise<void> }
      ).handleMessage.bind(host);
      await receive({ type, requestId: 'cold' });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toMatchObject({
        type: 'server_info_response',
        responseToRequestId: 'cold',
        payload: { isRunning: false },
      });
      expect(send.mock.calls[0][0]).not.toHaveProperty('payload.token');
      server.isRunning = true;
      await receive({ type, requestId: 'ready' });
      expect(send.mock.calls[1][0]).toMatchObject({
        type: 'server_info_response',
        responseToRequestId: 'ready',
        payload: { isRunning: true, token: expect.any(String) },
      });
    },
  );

  it('honors a valid START payload port and restarts when the port changes', async () => {
    const host = new NativeMessagingHost();
    const fakeServer = {
      isRunning: false,
      port: 1111,
      instanceId: 'inst-test',
      start: jest.fn(async (port: number) => {
        fakeServer.port = port;
        fakeServer.isRunning = true;
      }),
      stop: jest.fn(async () => {
        fakeServer.isRunning = false;
      }),
    };
    host.setServer(fakeServer as never);
    const send = jest.spyOn(host, 'sendMessage').mockImplementation(() => undefined);

    await (host as unknown as { handleMessage(message: unknown): Promise<void> }).handleMessage({
      type: NativeMessageType.START,
      payload: { port: 34567 },
    });
    expect(fakeServer.start).toHaveBeenCalledWith(34567, host);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: NativeMessageType.SERVER_STARTED,
        payload: expect.objectContaining({ port: 34567 }),
      }),
    );

    fakeServer.start.mockClear();
    await (host as unknown as { handleMessage(message: unknown): Promise<void> }).handleMessage({
      type: NativeMessageType.START,
      payload: { port: 34568 },
    });
    expect(fakeServer.stop).toHaveBeenCalled();
    expect(fakeServer.start).toHaveBeenCalledWith(34568, host);
  });

  it('preserves verbatim legacy START handling and exposes negotiated metadata on SERVER_STARTED and server_info_response', async () => {
    const host = new NativeMessagingHost();
    const fakeServer = {
      isRunning: false,
      port: 53580,
      instanceId: 'inst-legacy',
      getBuildFingerprint: () => '34adee681ea00fe0',
      start: jest.fn(async (port: number) => {
        fakeServer.port = port;
        fakeServer.isRunning = true;
      }),
      stop: jest.fn(async () => {
        fakeServer.isRunning = false;
      }),
    };
    host.setServer(fakeServer as never);
    const send = jest.spyOn(host, 'sendMessage').mockImplementation(() => undefined);

    // Verbatim d5d6021 START sample (no protocolRange or capabilities)
    await (host as unknown as { handleMessage(message: unknown): Promise<void> }).handleMessage({
      type: 'start',
      payload: { port: 53580 },
    });

    expect(host.getProtocolNegotiation()).toMatchObject({
      ok: true,
      mode: 'legacy',
      negotiatedProtocol: 1,
    });
    expect(host.hasExtensionCapability(NATIVE_CAPABILITIES.OBSERVE_TEXT_DIFF_V1)).toBe(true);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: NativeMessageType.SERVER_STARTED,
        payload: expect.objectContaining({
          port: 53580,
          instanceId: 'inst-legacy',
          token: 'f'.repeat(64),
          protocol: 1,
          protocolRange: NATIVE_PROTOCOL_RANGE,
          capabilities: [...HOST_NATIVE_CAPABILITIES],
          hostBuildFingerprint: '34adee681ea00fe0',
          negotiation: expect.objectContaining({ ok: true, mode: 'legacy' }),
        }),
      }),
    );

    send.mockClear();
    await (host as unknown as { handleMessage(message: unknown): Promise<void> }).handleMessage({
      type: 'get_server_info',
      requestId: 'info-1',
      payload: {
        protocolRange: NATIVE_PROTOCOL_RANGE,
        capabilities: [...EXTENSION_NATIVE_CAPABILITIES],
        extensionId: 'acgijhnbfiojlegncoakpnllhbepgjnf',
        extensionVersion: '5.2.0',
        extensionBuildId: 'paw-5eb87978668e',
      },
    });
    expect(host.getProtocolNegotiation()).toMatchObject({
      ok: true,
      mode: 'negotiated',
      negotiatedProtocol: 1,
      degradedReasons: [],
    });
    expect(host.getExtensionIdentity()).toEqual({
      extensionId: 'acgijhnbfiojlegncoakpnllhbepgjnf',
      extensionVersion: '5.2.0',
      extensionBuildId: 'paw-5eb87978668e',
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'server_info_response',
        responseToRequestId: 'info-1',
        payload: expect.objectContaining({
          isRunning: true,
          port: 53580,
          instanceId: 'inst-legacy',
          protocol: 1,
          negotiation: expect.objectContaining({ ok: true, mode: 'negotiated' }),
        }),
      }),
    );
  });

  it('rejects incompatible or malformed START protocol offers without disguising as legacy and refuses tool dispatch', async () => {
    const host = new NativeMessagingHost();
    const fakeServer = {
      isRunning: false,
      port: 53581,
      instanceId: 'inst-reject',
      start: jest.fn(async (port: number) => {
        fakeServer.port = port;
        fakeServer.isRunning = true;
      }),
      stop: jest.fn(async () => {
        fakeServer.isRunning = false;
      }),
    };
    host.setServer(fakeServer as never);
    const send = jest.spyOn(host, 'sendMessage').mockImplementation(() => undefined);

    await (host as unknown as { handleMessage(message: unknown): Promise<void> }).handleMessage({
      type: NativeMessageType.START,
      payload: {
        port: 53581,
        protocolRange: { min: 2, max: 3 },
        capabilities: [...EXTENSION_NATIVE_CAPABILITIES],
      },
    });
    expect(host.getProtocolNegotiation()).toMatchObject({
      ok: false,
      mode: 'rejected',
      errorCode: 'protocol_incompatible',
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: NativeMessageType.ERROR_FROM_NATIVE_HOST,
        payload: expect.objectContaining({
          code: 'protocol_incompatible',
          hint: expect.any(String),
        }),
      }),
    );
    expect(send).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: NativeMessageType.SERVER_STARTED }),
    );
    await expect(
      host.sendRequestToExtensionAndWait({ name: 'get_windows_and_tabs', args: {} }, 'call_tool'),
    ).rejects.toMatchObject({
      code: 'protocol_incompatible',
      requestDispatched: false,
    });

    send.mockClear();
    await (host as unknown as { handleMessage(message: unknown): Promise<void> }).handleMessage({
      type: NativeMessageType.START,
      payload: { port: 53581, protocolRange: { min: 3, max: 1 } },
    });
    expect(host.getProtocolNegotiation()).toMatchObject({
      ok: false,
      mode: 'rejected',
      errorCode: 'protocol_invalid',
    });
  });

  it('fails closed when core.tools.v1 is missing and clears protocol state on disconnect cleanup', async () => {
    const host = new NativeMessagingHost();
    const fakeServer = {
      isRunning: false,
      port: 53582,
      instanceId: 'inst-nocaps',
      start: jest.fn(async (port: number) => {
        fakeServer.port = port;
        fakeServer.isRunning = true;
      }),
      stop: jest.fn(async () => {
        fakeServer.isRunning = false;
      }),
    };
    host.setServer(fakeServer as never);
    jest.spyOn(host, 'sendMessage').mockImplementation(() => undefined);

    await (host as unknown as { handleMessage(message: unknown): Promise<void> }).handleMessage({
      type: NativeMessageType.START,
      payload: {
        port: 53582,
        protocolRange: NATIVE_PROTOCOL_RANGE,
        capabilities: [NATIVE_CAPABILITIES.CHUNKING_V1],
      },
    });
    expect(host.getProtocolNegotiation()?.ok).toBe(true);
    expect(host.hasExtensionCapability(NATIVE_CAPABILITIES.CORE_TOOLS_V1)).toBe(false);
    await expect(
      host.sendRequestToExtensionAndWait(
        { name: 'chrome_read_dom', args: {} },
        NativeMessageType.CALL_TOOL,
      ),
    ).rejects.toMatchObject({
      code: 'capability_unsupported',
      requestDispatched: false,
    });

    (host as unknown as { cleanup(): void }).cleanup();
    expect(host.getProtocolNegotiation()).toBeNull();
    expect(host.getExtensionIdentity()).toBeNull();
  });

  it('correlates responses and sends CANCEL_TOOL when an in-flight dispatched request is aborted', async () => {
    const host = new NativeMessagingHost();
    host.isConnected = true;
    const sent: any[] = [];
    jest.spyOn(stdout, 'write').mockImplementation(((chunk: Buffer, cb?: () => void) => {
      const len = chunk.readUInt32LE(0);
      sent.push(JSON.parse(chunk.subarray(4, 4 + len).toString('utf8')));
      cb?.();
      return true;
    }) as typeof stdout.write);

    const controller = new AbortController();
    const req1 = host.sendRequestToExtensionAndWait(
      { name: 'tool_a' },
      NativeMessageType.CALL_TOOL,
      10000,
    );
    const req2 = host.sendRequestToExtensionAndWait(
      { name: 'tool_b' },
      NativeMessageType.CALL_TOOL,
      10000,
      controller.signal,
    );

    expect(sent).toHaveLength(2);
    const id1 = sent[0].requestId;
    const id2 = sent[1].requestId;

    // Reply to req1 out of order and cancel req2
    controller.abort();
    expect(sent.at(-1)).toMatchObject({
      type: NativeMessageType.CANCEL_TOOL,
      payload: { requestId: id2 },
    });
    await (host as unknown as { handleMessage(message: unknown): Promise<void> }).handleMessage({
      responseToRequestId: id1,
      payload: { status: 'success', data: { ok: 1 } },
    });
    await (host as unknown as { handleMessage(message: unknown): Promise<void> }).handleMessage({
      responseToRequestId: id2,
      payload: { status: 'error', error: 'aborted' },
    });
    await expect(req1).resolves.toEqual({ status: 'success', data: { ok: 1 } });
    await expect(req2).resolves.toEqual({ status: 'error', error: 'aborted' });
  });

  it('reuses an active EACCES fallback server for the same requested port and restarts on a different port', async () => {
    const host = new NativeMessagingHost();
    const stop = jest.fn(async () => undefined);
    const start = jest.fn(async () => undefined);
    const fakeServer = {
      isRunning: true,
      port: 54321,
      requestedPort: 12307,
      instanceId: 'fallback-instance',
      stop,
      start,
    };
    host.setServer(fakeServer as unknown as Parameters<NativeMessagingHost['setServer']>[0]);
    const send = jest.spyOn(host, 'sendMessage').mockImplementation(() => undefined);

    await (host as unknown as { handleMessage(message: unknown): Promise<void> }).handleMessage({
      type: NativeMessageType.START,
      payload: {
        port: 12307,
        protocolRange: NATIVE_PROTOCOL_RANGE,
        capabilities: [...EXTENSION_NATIVE_CAPABILITIES],
      },
    });
    expect(stop).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledWith(12307, host);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: NativeMessageType.SERVER_STARTED,
        payload: expect.objectContaining({ port: 54321 }),
      }),
    );

    send.mockClear();
    await (host as unknown as { handleMessage(message: unknown): Promise<void> }).handleMessage({
      type: NativeMessageType.START,
      payload: {
        port: 12507,
        protocolRange: NATIVE_PROTOCOL_RANGE,
        capabilities: [...EXTENSION_NATIVE_CAPABILITIES],
      },
    });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(12507, host);
  });
});
