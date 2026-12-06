import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { stdin, stdout } from 'node:process';

jest.mock('./server/token', () => ({
  getBridgeToken: () => 'f'.repeat(64),
}));

import { NativeMessageType } from 'chrome-mcp-shared';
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
});
