import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Script } from 'node:vm';
import { commandHelp, parseCommand } from 'chrome-mcp-shared';

const directory = mkdtempSync(join(tmpdir(), 'browserpaw-command-test-'));
jest.mock('node:os', () => ({
  ...jest.requireActual<typeof import('node:os')>('node:os'),
  homedir: () => directory,
}));

import { DEFAULT_LOCAL_ONLY_TRANSPORT, Server, getBridgeToken } from './index';
import { TOKEN_DIR } from './token';
import {
  createGatewayClientRecord,
  configureGatewayTailscale,
  configureGatewayAccess,
  revokeGatewayClientRecord,
  updateGatewayClientRecord,
} from '../gateway-clients';
import { browserPawHome } from '../learned-recipes';
import type { NativeMessagingHost } from '../native-messaging-host';
import { dispatchCommand } from '../command-dispatch';
import { BrowserTaskManager, type BrowserCall } from '../browser-tasks';
import { runCommands } from '../command-client';
import { writeFileSync } from 'node:fs';

jest.mock('../command-dispatch', () => ({
  ...jest.requireActual<typeof import('../command-dispatch')>('../command-dispatch'),
  dispatchCommand: jest.fn(),
}));

const dispatch = jest.mocked(dispatchCommand);

describe('CLI host transport', () => {
  const server = new Server();
  const host = { isConnected: true } as NativeMessagingHost;
  const extensionCall = jest.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
  (
    host as unknown as { sendRequestToExtensionAndWait: typeof extensionCall }
  ).sendRequestToExtensionAndWait = extensionCall;
  const post = (argv: string[], requestId = randomUUID()) =>
    fetch(`http://127.0.0.1:${server.port}/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-browserpaw-token': getBridgeToken() },
      body: JSON.stringify({ requestId, argv }),
    });

  beforeAll(async () => server.start(0, host));
  afterAll(async () => {
    await server.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  afterEach(() => extensionCall.mockReset());

  it('associates research only with active CLI tasks from the connected profile', async () => {
    const id = randomUUID();
    const file = join(TOKEN_DIR, 'tasks.json');
    const setTask = (overrides: Record<string, unknown>) =>
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          tasks: {
            [id]: {
              id,
              name: 'Research',
              status: 'active',
              ownerSessionId: 'browserpaw-cli:' + id,
              profileScope: 'local',
              maxPages: 1,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              pages: [],
              pendingCreations: [],
              ...overrides,
            },
          },
        }),
      );
    const search = ['websearch', 'test', '--task', id];
    const calls = dispatch.mock.calls.length;
    server.setNativeHost({
      ...host,
      getCanvasIdentity: () => ({ profileScope: 'local', browserInstanceId: 'local-browser' }),
    } as unknown as NativeMessagingHost);
    try {
      for (const state of [
        { profileScope: 'other' },
        { status: 'finished' },
        { ownerSessionId: 'another' },
      ]) {
        setTask(state);
        expect((await post(search)).status).toBe(409);
      }
      setTask({ policy: { allowDomains: ['example.org'], denyDomains: [] } });
      expect((await post(['webfetch', 'https://example.org/', '--task', id])).status).toBe(403);
      expect(dispatch.mock.calls).toHaveLength(calls);
      setTask({});
      dispatch.mockResolvedValueOnce({ content: [] });
      expect((await post(search)).status).toBe(200);
      expect(dispatch.mock.calls[calls][0].options.task).toBe(id);
    } finally {
      dispatch.mockClear();
      server.setNativeHost(host);
      rmSync(file, { force: true });
    }
  });

  it('accepts only explicit, negotiated phase signals and never enters the action or learning pipeline', async () => {
    const sendMessage = jest.fn();
    const active = {
      isConnected: true,
      getProtocolNegotiation: () => ({ ok: true }),
      hasExtensionCapability: (capability: string) => capability === 'agent.phase.v1',
      sendMessage,
    } as unknown as NativeMessagingHost;
    const signals = (...argv: string[]) => post(['agent', 'state', ...argv]);
    const count = dispatch.mock.calls.length;
    expect(await (await signals('thinking', '--tab', '8')).json()).toMatchObject({
      result: { content: [{ text: JSON.stringify({ forwarded: false }) }] },
    });
    server.setNativeHost(active);
    try {
      for (const args of [
        ['text', '--tab', '8'],
        ['thinking', 'surplus', '--tab', '8'],
        ['reading'],
        ['done', '--tab', '0'],
      ]) {
        expect((await signals(...args)).status).toBe(400);
      }
      expect((await signals('done', '--task', randomUUID())).status).toBe(200);
      expect((await signals('thinking', '--tab', '8')).status).toBe(200);
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledWith({
        type: 'agent_phase',
        payload: { tabId: 8, phase: 'thinking' },
      });
      expect(dispatch.mock.calls.length).toBe(count);

      // Legacy extension (agent.phase.v1 only) downgrades question/retrying and strips swarm fields.
      sendMessage.mockClear();
      expect(
        (await signals('question', '--tab', '8', '--agent', 'alpha', '--handoff', 'choose')).status,
      ).toBe(200);
      expect(
        (await signals('retrying', '--tab', '8', '--agent', 'alpha', '--retry-key', 'try-1'))
          .status,
      ).toBe(200);
      expect(sendMessage).toHaveBeenNthCalledWith(1, {
        type: 'agent_phase',
        payload: { tabId: 8, phase: 'waiting' },
      });
      expect(sendMessage).toHaveBeenNthCalledWith(2, {
        type: 'agent_phase',
        payload: { tabId: 8, phase: 'acting' },
      });

      // Invalid swarm flags are rejected cleanly.
      for (const bad of [
        ['thinking', '--tab', '8', '--agent', 'bad space'],
        ['thinking', '--tab', '8', '--role', 'owner'],
        ['question', '--tab', '8', '--handoff', 'free-text'],
        ['done', '--agent', 'primary'],
        ['done', '--agent', 'sample', '--handoff', 'choose'],
        ['acting', '--agent', 'sample'],
        ['retrying', '--tab', '8', '--retry-key', 'bad key'],
      ]) {
        expect((await signals(...bad)).status).toBe(400);
      }

      // Swarm-capable extension receives full question/retrying + agent color metadata.
      const swarmHost = {
        isConnected: true,
        getProtocolNegotiation: () => ({ ok: true }),
        hasExtensionCapability: (capability: string) =>
          capability === 'agent.phase.v1' || capability === 'agent.swarm.v1',
        sendMessage,
      } as unknown as NativeMessagingHost;
      server.setNativeHost(swarmHost);
      sendMessage.mockClear();
      expect(
        (
          await signals(
            'question',
            '--tab',
            '8',
            '--agent',
            'alpha-1',
            '--role',
            'primary',
            '--handoff',
            'choose',
          )
        ).status,
      ).toBe(200);
      expect(
        (await signals('retrying', '--tab', '8', '--agent', 'alpha-1', '--retry-key', 'step-2'))
          .status,
      ).toBe(200);
      expect(sendMessage).toHaveBeenNthCalledWith(1, {
        type: 'agent_phase',
        payload: expect.objectContaining({
          tabId: 8,
          phase: 'question',
          agentId: 'alpha-1',
          role: 'primary',
          handoffReason: 'choose',
          agentColor: expect.stringMatching(/^#[0-9a-f]{6}$/i),
        }),
      });
      expect(sendMessage).toHaveBeenNthCalledWith(2, {
        type: 'agent_phase',
        payload: expect.objectContaining({
          tabId: 8,
          phase: 'retrying',
          agentId: 'alpha-1',
          retryKey: 'step-2',
          agentColor: expect.stringMatching(/^#[0-9a-f]{6}$/i),
        }),
      });
      expect((await signals('done', '--agent', 'codex-e04')).status).toBe(200);
      expect(sendMessage).toHaveBeenLastCalledWith({
        type: 'agent_phase',
        payload: { agentId: 'codex-e04', phase: 'done', scope: 'agent' },
      });
      expect(dispatch).toHaveBeenCalledTimes(count);
    } finally {
      server.setNativeHost(host);
    }
  });

  it('requires the local token and rejects internal tokens on opt-in MCP transport', async () => {
    const base = `http://127.0.0.1:${server.port}`;
    const ping = await fetch(base + '/ping');
    expect(ping.status).toBe(200);
    expect(await ping.json()).toMatchObject({
      status: 'ok',
      service: 'browserpaw-native-host',
      protocol: 1,
      pid: process.pid,
      instanceId: expect.any(String),
    });
    expect((await fetch(base + '/v1/status')).status).toBe(401);
    expect(
      (await fetch(base + '/mcp', { headers: { 'x-browserpaw-token': getBridgeToken() } })).status,
    ).toBe(401);
    for (const route of ['/sse', '/messages', '/eval', '/call-tool']) {
      expect(
        (await fetch(base + route, { headers: { 'x-browserpaw-token': getBridgeToken() } })).status,
      ).toBe(404);
    }
    expect((await post(['chrome_navigate'])).status).toBe(400);
  });

  it('shares extension status probes and invalidates cached builds after refresh or disconnect', async () => {
    const status = (query = '') =>
      fetch(`http://127.0.0.1:${server.port}/v1/status${query}`, {
        headers: { 'x-browserpaw-token': getBridgeToken() },
      }).then((response) => response.json());
    const payload = (buildId: string) => ({ manifestVersion: '5.1.0', buildId });
    let buildId = 'paw-first';
    extensionCall.mockImplementation(async () => extensionPayload(payload(buildId)));
    try {
      const initial = await Promise.all([status(), status()]);
      expect(initial).toEqual(
        Array.from({ length: 2 }, () =>
          expect.objectContaining({
            connected: true,
            extension: payload('paw-first'),
          }),
        ),
      );
      expect(extensionCall).toHaveBeenCalledTimes(1);

      buildId = 'paw-reloaded';
      expect(await status()).toMatchObject({ extension: { buildId: 'paw-first' } });
      expect(await status('?fresh=1')).toMatchObject({ extension: { buildId: 'paw-reloaded' } });
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3000);
      try {
        buildId = 'paw-expired';
        expect(await status()).toMatchObject({ extension: { buildId: 'paw-expired' } });
      } finally {
        clock.mockRestore();
      }

      host.isConnected = false;
      const disconnected = await status();
      expect(disconnected).toMatchObject({ connected: false });
      expect(disconnected).not.toHaveProperty('extension');
      host.isConnected = true;
      buildId = 'paw-reconnected';
      expect(await status()).toMatchObject({ extension: { buildId: 'paw-reconnected' } });
      expect(extensionCall).toHaveBeenCalledTimes(4);
    } finally {
      host.isConnected = true;
      server.setNativeHost({ isConnected: false } as NativeMessagingHost);
      server.setNativeHost(host);
    }
  });

  it('preserves uncertain outcomes and rejects a concurrent command on the same page', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    dispatch.mockImplementationOnce(async () => {
      entered();
      await pending;
      return { content: [], structuredContent: { status: 'unknown', retry: false }, isError: true };
    });
    const first = post(['click', '4', '--tab', '9']);
    try {
      await started;
      expect((await post(['click', '4', '--tab', '9'])).status).toBe(409);
    } finally {
      release();
    }
    expect(await (await first).json()).toMatchObject({
      result: { isError: true, structuredContent: { status: 'unknown', retry: false } },
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('normalizes numeric tab locks so 01 and 1 serialize together', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    dispatch.mockClear();
    dispatch.mockImplementationOnce(async () => {
      entered();
      await pending;
      return { content: [] };
    });
    const first = post(['click', '4', '--tab', '01']);
    try {
      await started;
      expect((await post(['click', '4', '--tab', '1'])).status).toBe(409);
    } finally {
      release();
    }
    expect((await first).status).toBe(200);
  });

  it('serializes a task command with a direct --tab command on the same active tab', async () => {
    const taskId = randomUUID();
    mkdirSync(join(directory, '.browserpaw'), { recursive: true });
    writeFileSync(
      join(directory, '.browserpaw', 'tasks.json'),
      JSON.stringify({
        version: 1,
        tasks: {
          [taskId]: {
            id: taskId,
            name: 'Lock task',
            status: 'active',
            maxPages: 8,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            pages: [
              {
                tabId: 9,
                url: 'https://lock.example/',
                documentId: 'doc-lock',
                browserInstanceId: 'browser-1',
                ownership: 'owned',
                state: 'active',
                openedAt: Date.now(),
                lastVerifiedAt: Date.now(),
              },
            ],
            pendingCreations: [],
          },
        },
      }),
    );
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    dispatch.mockClear();
    dispatch.mockImplementationOnce(async () => {
      entered();
      await pending;
      return { content: [] };
    });
    const first = post(['click', '4', '--task', taskId]);
    try {
      await started;
      expect((await post(['click', '4', '--tab', '9'])).status).toBe(409);
    } finally {
      release();
    }
    expect((await first).status).toBe(200);
  });

  function writeActiveTask(taskId: string, tabId: number, browserInstanceId = 'browser-1'): void {
    mkdirSync(join(directory, '.browserpaw'), { recursive: true });
    writeFileSync(
      join(directory, '.browserpaw', 'tasks.json'),
      JSON.stringify({
        version: 1,
        tasks: {
          [taskId]: {
            id: taskId,
            name: 'Leased task',
            status: 'active',
            maxPages: 8,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            pages: [
              {
                tabId,
                url: 'https://locked.example/',
                documentId: `doc-${tabId}`,
                browserInstanceId,
                ownership: 'owned',
                state: 'active',
                openedAt: Date.now(),
                lastVerifiedAt: Date.now(),
              },
            ],
            pendingCreations: [],
          },
        },
      }),
    );
  }

  function extensionPayload(payload: unknown) {
    return {
      status: 'success',
      data: {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      },
    };
  }

  it('refuses to close a window containing an active task page', async () => {
    writeActiveTask(randomUUID(), 9);
    extensionCall.mockResolvedValueOnce(
      extensionPayload({
        browserInstanceId: 'browser-1',
        windows: [{ windowId: 5, tabs: [{ tabId: 8 }, { tabId: 9 }] }],
      }),
    );
    dispatch.mockClear();
    const response = await post(['window', 'close', '5']);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'active_task_tab' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('refuses to close a group containing an active task page', async () => {
    writeActiveTask(randomUUID(), 9);
    extensionCall
      .mockResolvedValueOnce(extensionPayload({ browserInstanceId: 'browser-1', windows: [] }))
      .mockResolvedValueOnce(extensionPayload({ success: true, groups: [{ id: 7, tabIds: [9] }] }));
    dispatch.mockClear();
    const response = await post(['group', 'close', '7']);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'active_task_tab' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('refuses to ungroup an active task page from explicit tab operands', async () => {
    writeActiveTask(randomUUID(), 9);
    extensionCall.mockResolvedValueOnce(
      extensionPayload({ browserInstanceId: 'browser-1', windows: [] }),
    );
    dispatch.mockClear();
    const response = await post(['group', 'ungroup', '9', '10']);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'active_task_tab' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('serializes window close with a concurrent command on a member tab', async () => {
    writeActiveTask(randomUUID(), 99);
    extensionCall.mockResolvedValueOnce(
      extensionPayload({
        browserInstanceId: 'browser-1',
        windows: [{ windowId: 5, tabs: [{ tabId: 9 }] }],
      }),
    );
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    dispatch.mockClear();
    dispatch.mockImplementationOnce(async () => {
      entered();
      await pending;
      return { content: [] };
    });
    const first = post(['click', '4', '--tab', '9']);
    try {
      await started;
      expect((await post(['window', 'close', '5'])).status).toBe(409);
    } finally {
      release();
    }
    expect((await first).status).toBe(200);
  });

  it('allows a group close that contains no busy or active-task tabs', async () => {
    writeActiveTask(randomUUID(), 9);
    extensionCall
      .mockResolvedValueOnce(extensionPayload({ browserInstanceId: 'browser-1', windows: [] }))
      .mockResolvedValueOnce(
        extensionPayload({ success: true, groups: [{ id: 7, tabIds: [20] }] }),
      );
    dispatch.mockClear();
    dispatch.mockResolvedValueOnce({
      content: [],
      structuredContent: { success: true },
    });
    const response = await post(['group', 'close', '7']);
    expect(response.status).toBe(200);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'group close', operands: ['7'] }),
      expect.any(AbortSignal),
      undefined,
      undefined,
    );
  });

  it('allows a window close whose tabId belongs to an active task in another browser instance', async () => {
    writeActiveTask(randomUUID(), 9, 'browser-1');
    extensionCall.mockResolvedValueOnce(
      extensionPayload({
        browserInstanceId: 'browser-2',
        windows: [{ windowId: 5, tabs: [{ tabId: 9 }] }],
      }),
    );
    dispatch.mockClear();
    dispatch.mockResolvedValueOnce({
      content: [],
      structuredContent: { success: true },
    });
    const response = await post(['window', 'close', '5']);
    expect(response.status).toBe(200);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('fails closed when a group/window member list cannot be resolved', async () => {
    extensionCall.mockResolvedValueOnce({
      status: 'error',
      error: 'extension unavailable',
    });
    dispatch.mockClear();
    const response = await post(['window', 'close', '5']);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'tab_scope_unresolved' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('dispatches task cancellation without releasing the running task lock', async () => {
    const task = randomUUID();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    dispatch
      .mockImplementationOnce(async () => {
        entered();
        await pending;
        return { content: [] };
      })
      .mockResolvedValueOnce({ content: [] });
    const first = post(['wait', '--text', 'fixture', '--task', task]);
    try {
      await started;
      expect((await post(['task', 'cancel', '--task', task])).status).toBe(200);
      expect((await post(['observe', '--task', task])).status).toBe(409);
    } finally {
      release();
      await first;
    }
  });

  it.each([
    ['--out=fixture', resolve('fixture')],
    ['--out', resolve('fixture')],
  ])('sends the parsed absolute download destination for %s', async (option, destination) => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      BROWSERPAW_HOME: join(directory, '.browserpaw'),
      BROWSERPAW_PORT: String(server.port),
      BROWSERPAW_NO_UPDATE_CHECK: '1',
    });
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      dispatch.mockResolvedValueOnce({ content: [] });
      expect(
        await runCommands([
          'download',
          '--url',
          'https://example.test/file',
          '--tab',
          '10',
          option,
          ...(option === '--out' ? ['fixture'] : []),
          '--json',
        ]),
      ).toBe(0);
      expect(dispatch.mock.lastCall?.[0]).toMatchObject({
        name: 'download',
        options: { out: destination },
      });
    } finally {
      log.mockRestore();
      env.restore();
    }
  });

  it('parses inline option values and keeps unknown or boolean flags rejected', () => {
    const parsed = parseCommand([
      'fetch',
      'https://example.com',
      '--method=POST',
      '--body=--literal',
      '--tab=01',
    ]);
    expect(parsed.options).toMatchObject({
      method: 'POST',
      body: '--literal',
      tab: '01',
    });
    expect(parseCommand(['console', '--level', 'error']).options.level).toBe('error');
    expect(() => parseCommand(['click', '4', '--json=true'])).toThrow('does not take a value');
    expect(() => parseCommand(['click', '4', '--unknown=value'])).toThrow('Unknown option');
  });

  it('documents command-specific filter semantics', () => {
    expect(commandHelp('console')).toContain('--level error');
    expect(commandHelp('open')).toContain('--foreground applies only to non-task opens');
    expect(commandHelp('network start')).toContain('--filter matches captured request URLs');
  });

  it('stops the host server after reload_extension and retries transient EADDRINUSE on startup', async () => {
    const holder = new Server();
    const sendRequestToExtensionAndWait = jest.fn(async () => ({ status: 'success' }));
    const holderHost = {
      isConnected: true,
      sendRequestToExtensionAndWait,
    } as unknown as NativeMessagingHost;
    await holder.start(0, holderHost);
    const port = holder.port!;

    const replacement = new Server();
    const replacementStart = replacement.start(port, host);
    const restartResponse = await fetch(`http://127.0.0.1:${port}/v1/restart`, {
      method: 'POST',
      headers: { 'x-browserpaw-token': getBridgeToken() },
    });
    expect(restartResponse.status).toBe(202);

    await replacementStart;
    try {
      expect(sendRequestToExtensionAndWait).toHaveBeenCalledWith({}, 'reload_extension', 2000);
      expect(holder.isRunning).toBe(false);
      expect(replacement.isRunning).toBe(true);
      expect(replacement.port).toBe(port);
    } finally {
      await replacement.stop();
      await holder.stop();
    }
  });

  it('falls back to an OS-assigned loopback port on EACCES when BROWSERPAW_PORT is unset', async () => {
    const previousPort = process.env.BROWSERPAW_PORT;
    delete process.env.BROWSERPAW_PORT;
    const fallbackServer = new Server();
    const internalServer = (fallbackServer as unknown as { server: http.Server }).server;
    const initialErrorListeners = internalServer.listenerCount('error');
    const initialListeningListeners = internalServer.listenerCount('listening');
    const originalListen = internalServer.listen.bind(internalServer);
    const listenSpy = jest.spyOn(internalServer, 'listen').mockImplementation(((
      ...args: unknown[]
    ) => {
      if (args[0] === 12307) {
        queueMicrotask(() => {
          internalServer.emit(
            'error',
            Object.assign(new Error('listen EACCES: permission denied 127.0.0.1:12307'), {
              code: 'EACCES',
            }),
          );
        });
        return internalServer;
      }
      return (originalListen as (...inner: unknown[]) => http.Server)(...args);
    }) as typeof internalServer.listen);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await fallbackServer.start(12307, host);
      const boundPort = fallbackServer.port;
      expect(boundPort).toBeGreaterThan(0);
      expect(boundPort).not.toBe(12307);
      expect(fallbackServer.requestedPort).toBe(12307);
      expect(listenSpy).toHaveBeenNthCalledWith(1, 12307, '127.0.0.1');
      expect(listenSpy).toHaveBeenNthCalledWith(2, 0, '127.0.0.1');
      expect(internalServer.listenerCount('error')).toBe(initialErrorListeners);
      expect(internalServer.listenerCount('listening')).toBe(initialListeningListeners);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`127.0.0.1:${boundPort}`));
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('127.0.0.1:12307'));
      const discovery = JSON.parse(readFileSync(join(TOKEN_DIR, 'host.json'), 'utf8')) as {
        port: number;
        instanceId: string;
      };
      expect(discovery.port).toBe(boundPort);
      expect(discovery.instanceId).toBe(fallbackServer.instanceId);
      const ping = await fetch(`http://127.0.0.1:${boundPort}/ping`);
      expect(ping.status).toBe(200);
      expect(await ping.json()).toMatchObject({
        status: 'ok',
        service: 'browserpaw-native-host',
        instanceId: fallbackServer.instanceId,
      });
    } finally {
      errorSpy.mockRestore();
      listenSpy.mockRestore();
      if (previousPort === undefined) delete process.env.BROWSERPAW_PORT;
      else process.env.BROWSERPAW_PORT = previousPort;
      await fallbackServer.stop();
      expect(fallbackServer.requestedPort).toBeUndefined();
    }
  });

  it('does not fall back on EACCES when BROWSERPAW_PORT is pinned or port is ephemeral', async () => {
    const previousPort = process.env.BROWSERPAW_PORT;
    const pinnedServer = new Server();
    const pinnedInternal = (pinnedServer as unknown as { server: http.Server }).server;
    const initialPinnedErrorListeners = pinnedInternal.listenerCount('error');
    const initialPinnedListeningListeners = pinnedInternal.listenerCount('listening');
    const pinnedListenSpy = jest.spyOn(pinnedInternal, 'listen').mockImplementation((() => {
      queueMicrotask(() => {
        pinnedInternal.emit(
          'error',
          Object.assign(new Error('listen EACCES: permission denied 127.0.0.1:12307'), {
            code: 'EACCES',
          }),
        );
      });
      return pinnedInternal;
    }) as typeof pinnedInternal.listen);
    const ephemeralServer = new Server();
    const ephemeralInternal = (ephemeralServer as unknown as { server: http.Server }).server;
    const initialEphemeralErrorListeners = ephemeralInternal.listenerCount('error');
    const initialEphemeralListeningListeners = ephemeralInternal.listenerCount('listening');
    const ephemeralListenSpy = jest.spyOn(ephemeralInternal, 'listen').mockImplementation((() => {
      queueMicrotask(() => {
        ephemeralInternal.emit(
          'error',
          Object.assign(new Error('listen EACCES: permission denied 127.0.0.1:0'), {
            code: 'EACCES',
          }),
        );
      });
      return ephemeralInternal;
    }) as typeof ephemeralInternal.listen);
    try {
      process.env.BROWSERPAW_PORT = '12307';
      await expect(pinnedServer.start(12307, host)).rejects.toMatchObject({ code: 'EACCES' });
      expect(pinnedListenSpy).toHaveBeenCalledTimes(1);
      expect(pinnedListenSpy).toHaveBeenCalledWith(12307, '127.0.0.1');
      expect(pinnedServer.isRunning).toBe(false);
      expect(pinnedServer.requestedPort).toBeUndefined();
      expect(pinnedInternal.listenerCount('error')).toBe(initialPinnedErrorListeners);
      expect(pinnedInternal.listenerCount('listening')).toBe(initialPinnedListeningListeners);

      delete process.env.BROWSERPAW_PORT;
      await expect(ephemeralServer.start(0, host)).rejects.toMatchObject({ code: 'EACCES' });
      expect(ephemeralListenSpy).toHaveBeenCalledTimes(1);
      expect(ephemeralListenSpy).toHaveBeenCalledWith(0, '127.0.0.1');
      expect(ephemeralServer.isRunning).toBe(false);
      expect(ephemeralServer.requestedPort).toBeUndefined();
      expect(ephemeralInternal.listenerCount('error')).toBe(initialEphemeralErrorListeners);
      expect(ephemeralInternal.listenerCount('listening')).toBe(initialEphemeralListeningListeners);
    } finally {
      pinnedListenSpy.mockRestore();
      ephemeralListenSpy.mockRestore();
      if (previousPort === undefined) delete process.env.BROWSERPAW_PORT;
      else process.env.BROWSERPAW_PORT = previousPort;
      await pinnedServer.stop();
      await ephemeralServer.stop();
    }
  });

  it('latches restarting state and rejects run and restart requests while draining', async () => {
    const holder = new Server();
    let releaseReload!: () => void;
    const reloadGate = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });
    const sendRequestToExtensionAndWait = jest.fn(async () => {
      await reloadGate;
      return { status: 'success' };
    });
    const holderHost = {
      isConnected: true,
      sendRequestToExtensionAndWait,
    } as unknown as NativeMessagingHost;
    await holder.start(0, holderHost);
    const base = `http://127.0.0.1:${holder.port}`;
    try {
      const first = await fetch(`${base}/v1/restart`, {
        method: 'POST',
        headers: { 'x-browserpaw-token': getBridgeToken() },
      });
      expect(first.status).toBe(202);

      const second = await fetch(`${base}/v1/restart`, {
        method: 'POST',
        headers: { 'x-browserpaw-token': getBridgeToken() },
      });
      expect(second.status).toBe(409);
      expect(await second.json()).toMatchObject({
        code: 'restarting',
        message: 'Native host is already restarting.',
      });

      const run = await fetch(`${base}/v1/run`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-browserpaw-token': getBridgeToken(),
        },
        body: JSON.stringify({ requestId: randomUUID(), argv: ['tabs'] }),
      });
      expect(run.status).toBe(503);
      expect(await run.json()).toMatchObject({
        code: 'restarting',
        message: 'Native host is restarting.',
      });
      expect(sendRequestToExtensionAndWait).toHaveBeenCalledWith({}, 'reload_extension', 2000);
    } finally {
      releaseReload();
      await holder.stop();
    }
  });

  it('rejects browser-originated ping requests while allowing CLI and extension probes', async () => {
    const ping = (secFetchSite?: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: server.port,
            path: '/ping',
            method: 'GET',
            headers: {
              host: `127.0.0.1:${server.port}`,
              ...(secFetchSite ? { 'sec-fetch-site': secFetchSite } : {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      });

    expect((await ping()).status).toBe(200);
    expect((await ping('none')).status).toBe(200);
    for (const value of ['cross-site', 'same-site', 'same-origin']) {
      const response = await ping(value);
      expect(response.status).toBe(403);
      expect(JSON.parse(response.body)).toMatchObject({
        code: 'forbidden',
        message: 'Use the local BrowserPaw CLI.',
      });
    }
  });

  it('does not delete a host.json that a newer instance has replaced', async () => {
    const holder = new Server();
    await holder.start(0, host);
    const discoveryPath = join(TOKEN_DIR, 'host.json');
    expect(JSON.parse(readFileSync(discoveryPath, 'utf8'))).toMatchObject({
      instanceId: holder.instanceId,
    });

    const newerInstanceId = randomUUID();
    writeFileSync(
      discoveryPath,
      JSON.stringify({
        port: 54321,
        pid: process.pid,
        version: '5.1.0',
        protocol: 1,
        service: 'browserpaw-native-host',
        instanceId: newerInstanceId,
      }),
      { encoding: 'utf8' },
    );

    await holder.stop();

    const remaining = JSON.parse(readFileSync(discoveryPath, 'utf8'));
    expect(remaining.instanceId).toBe(newerInstanceId);
  });

  it('reports in-flight request stages and removes completed request state', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    dispatch.mockClear();
    dispatch.mockImplementationOnce(async () => {
      entered();
      await pending;
      return { content: [], structuredContent: { ok: true } };
    });
    const requestId = randomUUID();
    const request = post(['wait', '--text', 'fixture', '--tab', '9'], requestId);
    try {
      await started;
      const statusResponse = await fetch(
        `http://127.0.0.1:${server.port}/v1/requests/${requestId}`,
        { headers: { 'x-browserpaw-token': getBridgeToken() } },
      );
      expect(statusResponse.status).toBe(200);
      expect(await statusResponse.json()).toMatchObject({
        requestId,
        command: 'wait',
        stage: 'dispatching',
        elapsedMs: expect.any(Number),
        stages: [{ stage: 'dispatching', at: expect.any(Number) }],
      });
      const missing = await fetch(`http://127.0.0.1:${server.port}/v1/requests/${randomUUID()}`, {
        headers: { 'x-browserpaw-token': getBridgeToken() },
      });
      expect(missing.status).toBe(404);
    } finally {
      release();
    }
    expect((await request).status).toBe(200);
    const completed = await fetch(`http://127.0.0.1:${server.port}/v1/requests/${requestId}`, {
      headers: { 'x-browserpaw-token': getBridgeToken() },
    });
    expect(completed.status).toBe(404);
  });

  it('prints a stage heartbeat for explicit progress and suppresses it with --quiet', async () => {
    const previousHome = process.env.BROWSERPAW_HOME;
    const previousPort = process.env.BROWSERPAW_PORT;
    const previousNoUpdate = process.env.BROWSERPAW_NO_UPDATE_CHECK;
    const previousNoAutoUpdate = process.env.BROWSERPAW_NO_AUTO_UPDATE;
    process.env.BROWSERPAW_HOME = join(directory, '.browserpaw');
    process.env.BROWSERPAW_PORT = String(server.port);
    process.env.BROWSERPAW_NO_UPDATE_CHECK = '1';
    process.env.BROWSERPAW_NO_AUTO_UPDATE = '1';
    const stdout = jest.spyOn(console, 'log').mockImplementation(() => {});
    const stderr: string[] = [];
    const stderrSpy = jest.spyOn(console, 'error').mockImplementation((...args) => {
      stderr.push(args.map(String).join(' '));
    });
    const slowDispatch = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return { content: [], structuredContent: { ok: true } };
    };
    dispatch.mockClear();
    dispatch.mockImplementation(slowDispatch);
    try {
      expect(
        await runCommands(['wait', '--text', 'fixture', '--tab', '9', '--progress', '--json']),
      ).toBe(0);
      expect(stderr.join('\n')).toMatch(/still running \(\d+\.\ds, dispatching\)/);
      stderr.length = 0;
      expect(
        await runCommands([
          'wait',
          '--text',
          'fixture',
          '--tab',
          '9',
          '--progress',
          '--quiet',
          '--json',
        ]),
      ).toBe(0);
      expect(stderr).toEqual([]);
    } finally {
      stdout.mockRestore();
      stderrSpy.mockRestore();
      if (previousHome === undefined) delete process.env.BROWSERPAW_HOME;
      else process.env.BROWSERPAW_HOME = previousHome;
      if (previousPort === undefined) delete process.env.BROWSERPAW_PORT;
      else process.env.BROWSERPAW_PORT = previousPort;
      if (previousNoUpdate === undefined) delete process.env.BROWSERPAW_NO_UPDATE_CHECK;
      else process.env.BROWSERPAW_NO_UPDATE_CHECK = previousNoUpdate;
      if (previousNoAutoUpdate === undefined) delete process.env.BROWSERPAW_NO_AUTO_UPDATE;
      else process.env.BROWSERPAW_NO_AUTO_UPDATE = previousNoAutoUpdate;
    }
  }, 10000);

  it('keeps CLI task list compact inline without leaking page or download URLs', async () => {
    const storageDir = mkdtempSync(join(tmpdir(), 'browserpaw-cli-task-list-'));
    const tasks: Record<string, Record<string, unknown>> = {};
    for (let i = 1; i <= 35; i++) {
      tasks[`task-${i}`] = {
        id: `task-${i}`,
        name: `Task ${i}`,
        status: i === 1 ? 'active' : 'finished',
        maxPages: 8,
        currentTabId: 100 + i,
        createdAt: i * 10,
        updatedAt: i * 10,
        ...(i === 1 ? {} : { finishedAt: i * 10 }),
        pages: [
          {
            tabId: 100 + i,
            url: `https://oauth.example.test/cb?access_token=secret-${i}-${'x'.repeat(200)}`,
            documentId: `doc-${i}`,
            browserInstanceId: 'browser-1',
            ownership: 'owned',
            state: i === 1 ? 'active' : 'closed',
            openedAt: i * 10,
            lastVerifiedAt: i * 10,
          },
        ],
        pendingCreations: [],
        downloads: [
          {
            downloadId: i,
            url: `https://dl.example.test/file-${i}.zip?token=dl-secret-${i}`,
            filename: `file-${i}.zip`,
            state: 'complete',
            browserInstanceId: 'browser-1',
          },
        ],
      };
    }
    writeFileSync(join(storageDir, 'tasks.json'), JSON.stringify({ version: 1, tasks }, null, 2));

    const manager = new BrowserTaskManager({ call: jest.fn<BrowserCall>(), storageDir });
    dispatch.mockImplementationOnce(async () => {
      const listed = await manager.execute({ action: 'list' });
      return { content: [{ type: 'text', text: JSON.stringify(listed) }], isError: !listed.ok };
    });

    const prevHome = process.env.BROWSERPAW_HOME;
    const prevPort = process.env.BROWSERPAW_PORT;
    const prevNoUpdate = process.env.BROWSERPAW_NO_UPDATE_CHECK;
    process.env.BROWSERPAW_HOME = join(directory, '.browserpaw');
    process.env.BROWSERPAW_PORT = String(server.port);
    process.env.BROWSERPAW_NO_UPDATE_CHECK = '1';
    const stdout: string[] = [];
    const logSpy = jest.spyOn(console, 'log').mockImplementation((...args) => {
      stdout.push(args.map(String).join(' '));
    });
    try {
      const code = await runCommands(['task', 'list', '--json']);
      expect(code).toBe(0);
      expect(stdout).toHaveLength(1);
      const raw = stdout[0]!;
      expect(raw.length).toBeLessThan(8000);
      expect(raw).not.toContain('access_token=');
      expect(raw).not.toContain('dl-secret-');
      const receipt = JSON.parse(raw) as {
        ok: boolean;
        data: { tasks?: Array<Record<string, unknown>>; resultPath?: string };
      };
      expect(receipt.ok).toBe(true);
      expect(receipt.data.resultPath).toBeUndefined();
      expect(receipt.data.tasks).toHaveLength(31);
      expect(receipt.data.tasks?.[0]).not.toHaveProperty('pages');
      expect(receipt.data.tasks?.[0]).not.toHaveProperty('downloads');
    } finally {
      logSpy.mockRestore();
      if (prevHome === undefined) delete process.env.BROWSERPAW_HOME;
      else process.env.BROWSERPAW_HOME = prevHome;
      if (prevPort === undefined) delete process.env.BROWSERPAW_PORT;
      else process.env.BROWSERPAW_PORT = prevPort;
      if (prevNoUpdate === undefined) delete process.env.BROWSERPAW_NO_UPDATE_CHECK;
      else process.env.BROWSERPAW_NO_UPDATE_CHECK = prevNoUpdate;
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it('rejects non-loopback Host headers, any Origin header, and bodies over 8 MiB', async () => {
    const rawRequest = (
      path: string,
      options: { method?: string; headers?: Record<string, string>; body?: Buffer | string } = {},
    ) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: server.port,
            path,
            method: options.method ?? 'GET',
            headers: options.headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        req.on('error', reject);
        if (options.body !== undefined) req.write(options.body);
        req.end();
      });

    const badHost = await rawRequest('/ping', {
      headers: { host: `evil.example:${server.port}` },
    });
    expect(badHost.status).toBe(403);

    const withOrigin = await rawRequest('/ping', {
      headers: {
        host: `127.0.0.1:${server.port}`,
        origin: 'https://evil.example',
      },
    });
    expect(withOrigin.status).toBe(403);

    const port = server.port!;
    const oversizedHeader = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const socket = net.connect({ host: '127.0.0.1', port }, () => {
          socket.write(
            [
              'POST /v1/run HTTP/1.1',
              `Host: 127.0.0.1:${server.port}`,
              `X-BrowserPaw-Token: ${getBridgeToken()}`,
              'Content-Type: application/json',
              `Content-Length: ${8 * 1024 * 1024 + 1}`,
              'Connection: close',
              '',
              '',
            ].join('\r\n'),
          );
        });
        const chunks: Buffer[] = [];
        socket.on('data', (chunk) => {
          chunks.push(Buffer.from(chunk));
          const raw = Buffer.concat(chunks).toString('utf8');
          if (raw.includes('too large')) {
            socket.destroy();
            const statusMatch = raw.match(/^HTTP\/1\.1 (\d+)/);
            resolve({ status: Number(statusMatch?.[1] ?? 0), body: raw });
          }
        });
        socket.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const statusMatch = raw.match(/^HTTP\/1\.1 (\d+)/);
          resolve({ status: Number(statusMatch?.[1] ?? 0), body: raw });
        });
        socket.on('error', reject);
      },
    );
    expect(oversizedHeader.status).toBe(400);
    expect(oversizedHeader.body).toContain('too large');

    const oversizedStream = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        let settled = false;
        let gotResponse = false;
        const req = http.request(
          {
            host: '127.0.0.1',
            port: server.port,
            path: '/v1/run',
            method: 'POST',
            headers: {
              host: `127.0.0.1:${server.port}`,
              'x-browserpaw-token': getBridgeToken(),
              'content-type': 'application/json',
              'transfer-encoding': 'chunked',
              connection: 'close',
            },
          },
          (res) => {
            gotResponse = true;
            const chunks: Buffer[] = [];
            res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
            const finish = () => {
              if (settled) return;
              settled = true;
              req.destroy();
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            };
            res.once('end', finish);
            res.once('close', finish);
          },
        );
        req.on('error', (err) => {
          if (!settled && !gotResponse) reject(err);
        });
        const chunk = Buffer.alloc(256 * 1024, 'a');
        let written = 0;
        const pump = () => {
          while (!settled && !gotResponse && !req.destroyed && written < 32) {
            written += 1;
            if (!req.write(chunk)) {
              req.once('drain', pump);
              return;
            }
          }
          if (!settled && !gotResponse && !req.destroyed) {
            req.end(Buffer.alloc(16, 'a'));
          }
        };
        pump();
      },
    );
    expect(oversizedStream.status).toBe(400);
    expect(oversizedStream.body).toContain('too large');
  });

  it('registers a request before lock resolution so cancel and restart observe it in flight', async () => {
    const requestId = randomUUID();
    let entered!: () => void;
    let release!: (value: unknown) => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    extensionCall.mockImplementationOnce(async () => {
      entered();
      return gate;
    });
    dispatch.mockClear();
    const run = post(['window', 'close', '5'], requestId);
    try {
      await started;
      const statusResponse = await fetch(
        `http://127.0.0.1:${server.port}/v1/requests/${requestId}`,
        { headers: { 'x-browserpaw-token': getBridgeToken() } },
      );
      expect(statusResponse.status).toBe(200);
      expect(await statusResponse.json()).toMatchObject({ requestId, stage: 'dispatching' });

      const restart = await fetch(`http://127.0.0.1:${server.port}/v1/restart`, {
        method: 'POST',
        headers: { 'x-browserpaw-token': getBridgeToken() },
      });
      expect(restart.status).toBe(409);

      const cancel = await fetch(`http://127.0.0.1:${server.port}/v1/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-browserpaw-token': getBridgeToken() },
        body: JSON.stringify({ requestId }),
      });
      expect(cancel.status).toBe(200);
      expect(await cancel.json()).toMatchObject({ cancelled: true });
    } finally {
      release(
        extensionPayload({ browserInstanceId: 'browser-1', windows: [{ windowId: 5, tabs: [] }] }),
      );
    }
    const runResponse = await run;
    expect(runResponse.status).toBe(499);
    expect(dispatch).not.toHaveBeenCalled();
    const after = await fetch(`http://127.0.0.1:${server.port}/v1/requests/${requestId}`, {
      headers: { 'x-browserpaw-token': getBridgeToken() },
    });
    expect(after.status).toBe(404);
  });

  it('accepts a Host header without :80 when the server listens on port 80', async () => {
    const realPort = server.port!;
    const addressSpy = jest
      .spyOn((server as unknown as { server: http.Server }).server, 'address')
      .mockReturnValue({ address: '127.0.0.1', family: 'IPv4', port: 80 } as never);
    const statusFor = (hostHeader: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: realPort,
            path: '/ping',
            method: 'GET',
            headers: { host: hostHeader },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end();
      });
    try {
      expect(await statusFor('127.0.0.1')).toBe(200);
      expect(await statusFor('127.0.0.1:80')).toBe(200);
      expect(await statusFor('evil.example')).toBe(403);
    } finally {
      addressSpy.mockRestore();
    }
  });

  it('exposes CLI-Host protocol metadata on /ping and /v1/status and enforces x-browserpaw-protocol-range while staying legacy-compatible', async () => {
    const pingResponse = await fetch(`http://127.0.0.1:${server.port}/ping`);
    expect(pingResponse.status).toBe(200);
    expect(await pingResponse.json()).toMatchObject({
      status: 'ok',
      protocol: 1,
      protocolRange: { min: 1, max: 1 },
      capabilities: expect.arrayContaining(['cli.run.v1', 'cli.status.fresh.v1']),
    });

    // Legacy CLI omitting x-browserpaw-protocol-range succeeds
    const legacyStatus = await fetch(`http://127.0.0.1:${server.port}/v1/status`, {
      headers: { 'x-browserpaw-token': getBridgeToken() },
    });
    expect(legacyStatus.status).toBe(200);
    expect(await legacyStatus.json()).toMatchObject({
      protocol: 1,
      protocolRange: { min: 1, max: 1 },
    });

    // Incompatible protocol range returns HTTP 426 without pretending legacy
    const incompatible = await fetch(`http://127.0.0.1:${server.port}/v1/status`, {
      headers: {
        'x-browserpaw-token': getBridgeToken(),
        'x-browserpaw-protocol-range': '2-3',
      },
    });
    expect(incompatible.status).toBe(426);
    expect(await incompatible.json()).toMatchObject({
      code: 'protocol_incompatible',
      hint: expect.any(String),
    });

    // Malformed header returns HTTP 426 protocol_invalid
    const malformed = await fetch(`http://127.0.0.1:${server.port}/v1/status`, {
      headers: {
        'x-browserpaw-token': getBridgeToken(),
        'x-browserpaw-protocol-range': '3-1',
      },
    });
    expect(malformed.status).toBe(426);
    expect(await malformed.json()).toMatchObject({
      code: 'protocol_invalid',
      hint: expect.any(String),
    });
  });

  it('serves /v1/capabilities and /v1/route and enriches /v1/run observe results on the Host', async () => {
    const base = `http://127.0.0.1:${server.port}`;
    expect((await fetch(base + '/v1/capabilities')).status).toBe(401);

    const capsRes = await fetch(base + '/v1/capabilities', {
      headers: { 'x-browserpaw-token': getBridgeToken() },
    });
    expect(capsRes.status).toBe(200);
    expect(await capsRes.json()).toMatchObject({
      pluginsMandatory: false,
      nativeFallback: 'browserpaw open URL --observe',
      summary: {
        cliHostCapabilities: expect.arrayContaining(['cli.unified_route_summary.v1']),
      },
      protocols: {
        cliHost: {
          range: { min: 1, max: 1 },
          capabilities: expect.arrayContaining(['cli.unified_route_summary.v1']),
        },
      },
    });

    const routeRes = await fetch(base + '/v1/route', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-browserpaw-token': getBridgeToken(),
      },
      body: JSON.stringify({ url: 'https://github.com/vuejs/core', inputs: [] }),
    });
    expect(routeRes.status).toBe(200);
    expect(await routeRes.json()).toMatchObject({
      route: {
        source: 'host',
        nativeFallback: 'browserpaw open URL --observe',
        preview: { id: 'github-repo-readme', missing: [] },
        args: ['github-repo-readme', 'owner=vuejs', 'repo=core'],
      },
    });

    const badRouteRes = await fetch(base + '/v1/route', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-browserpaw-token': getBridgeToken(),
      },
      body: JSON.stringify({ url: 'file:///etc/passwd', inputs: [] }),
    });
    expect(badRouteRes.status).toBe(400);

    // Legacy extension returns diffMeta without changeSummary; Host fills changeSummary without extra browser round-trip.
    dispatch.mockResolvedValueOnce({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            isTextDiff: true,
            treeString: '+[9] button "Confirm"',
            diffText: '+[9] button "Confirm"',
            diffMeta: { mode: 'diff', addedLines: 1, removedLines: 0, hunkCount: 1 },
          }),
        },
      ],
    });
    const runRes = await post(['observe', '--text-diff', '--tab', '5']);
    expect(runRes.status).toBe(200);
    const runBody = (await runRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const parsed = JSON.parse(runBody.result.content[0].text) as Record<string, unknown>;
    expect(parsed.changeSummary).toBe('+1 -0, 1 hunk');
    expect(parsed.diffText).toBeUndefined();
    expect(extensionCall).not.toHaveBeenCalled();
  });

  it('reports /v1/updater/idle accurately across tasks, downloads, confirmation windows, and in-flight requests, and enforces /v1/updater/handoff draining', async () => {
    const isolatedServer = new Server();
    const isolatedHost = { isConnected: true } as NativeMessagingHost;
    await isolatedServer.start(0, isolatedHost);
    const base = `http://127.0.0.1:${isolatedServer.port}`;
    const headers = {
      'content-type': 'application/json',
      'x-browserpaw-token': getBridgeToken(),
    };
    const tasksFile = join(TOKEN_DIR, 'tasks.json');
    const hadTasks = (() => {
      try {
        readFileSync(tasksFile);
        return true;
      } catch {
        return false;
      }
    })();
    const originalTasks = hadTasks ? readFileSync(tasksFile) : undefined;

    try {
      // 1. Clean idle state
      rmSync(tasksFile, { force: true });
      const idle1 = await fetch(`${base}/v1/updater/idle`, { headers });
      expect(idle1.status).toBe(200);
      expect(await idle1.json()).toMatchObject({
        idle: true,
        reasons: [],
        details: {
          inFlightRequests: 0,
          activeTasks: 0,
          activeTaskDownloads: 0,
          confirmationWindowActive: false,
          extensionConnected: true,
          draining: false,
        },
      });

      // 2. Active task + download in task ledger makes host busy and rejects handoff with 409
      writeFileSync(
        tasksFile,
        JSON.stringify({
          version: 1,
          tasks: {
            'task-1': {
              id: 'task-1',
              name: 'Busy task',
              status: 'active',
              maxPages: 3,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              pages: [{ tabId: 10, ownership: 'owned', state: 'active' }],
              pendingCreations: [],
              downloads: [{ downloadId: 1, state: 'inProgress' }],
            },
          },
        }),
      );
      const busySnap = await (await fetch(`${base}/v1/updater/idle`, { headers })).json();
      expect(busySnap).toMatchObject({
        idle: false,
        reasons: expect.arrayContaining([
          'active_tasks',
          'active_task_leases',
          'active_task_downloads',
        ]),
      });
      const busyHandoff = await fetch(`${base}/v1/updater/handoff`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expectedCurrentPid: process.pid }),
      });
      expect(busyHandoff.status).toBe(409);
      expect(await busyHandoff.json()).toMatchObject({
        code: 'busy',
        reasons: expect.arrayContaining(['active_tasks', 'active_task_downloads']),
      });
      rmSync(tasksFile, { force: true });

      // 3. Confirmation window blocks handoff until it expires
      isolatedServer.setConfirmationWindowUntilForTests(Date.now() + 60_000);
      const confirmSnap = await (await fetch(`${base}/v1/updater/idle`, { headers })).json();
      expect(confirmSnap).toMatchObject({
        idle: false,
        reasons: expect.arrayContaining(['confirmation_window_active']),
      });
      isolatedServer.setConfirmationWindowUntilForTests(0);

      // 4. PID mismatch returns 409 pid_mismatch without entering draining mode
      const pidMismatch = await fetch(`${base}/v1/updater/handoff`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expectedCurrentPid: process.pid + 999999 }),
      });
      expect(pidMismatch.status).toBe(409);
      expect(await pidMismatch.json()).toMatchObject({ code: 'pid_mismatch' });

      // 5. Idle handoff returns 202, drains new /v1/run requests with 503, and calls exit handler
      let handoffExited!: () => void;
      const exitedPromise = new Promise<void>((resolveExit) => {
        handoffExited = resolveExit;
      });
      isolatedServer.setHandoffExitHandler(() => {
        handoffExited();
      });
      const okHandoff = await fetch(`${base}/v1/updater/handoff`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expectedCurrentPid: process.pid }),
      });
      expect(okHandoff.status).toBe(202);
      expect(await okHandoff.json()).toMatchObject({
        accepted: true,
        draining: true,
        pid: process.pid,
      });
      await exitedPromise;
      expect(isolatedServer.isRunning).toBe(false);
    } finally {
      isolatedServer.setConfirmationWindowUntilForTests(0);
      if (hadTasks && originalTasks) writeFileSync(tasksFile, originalTasks);
      else rmSync(tasksFile, { force: true });
      await isolatedServer.stop();
    }
  });

  it('treats pages retained by cancelled tasks as preserved user pages, not active leases', async () => {
    const isolatedServer = new Server();
    const isolatedHost = { isConnected: true } as NativeMessagingHost;
    await isolatedServer.start(0, isolatedHost);
    const base = `http://127.0.0.1:${isolatedServer.port}`;
    const headers = {
      'content-type': 'application/json',
      'x-browserpaw-token': getBridgeToken(),
    };
    const tasksFile = join(TOKEN_DIR, 'tasks.json');
    const hadTasks = (() => {
      try {
        readFileSync(tasksFile);
        return true;
      } catch {
        return false;
      }
    })();
    const originalTasks = hadTasks ? readFileSync(tasksFile) : undefined;
    const writeTask = (status: 'active' | 'cancelled') =>
      writeFileSync(
        tasksFile,
        JSON.stringify({
          version: 1,
          tasks: {
            'task-lease': {
              id: 'task-lease',
              name: 'Lease task',
              status,
              maxPages: 3,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              ...(status === 'cancelled' ? { cancelledAt: Date.now() } : {}),
              pages: [{ tabId: 11, ownership: 'owned', state: 'active' }],
              pendingCreations: [],
              downloads: [],
              actions: [],
            },
          },
        }),
      );

    try {
      rmSync(tasksFile, { force: true });
      writeTask('cancelled');
      const cancelledSnap = (await (
        await fetch(`${base}/v1/updater/idle`, { headers })
      ).json()) as { idle: boolean; reasons: string[]; details: { activeTaskLeases: number } };
      expect(cancelledSnap.idle).toBe(true);
      expect(cancelledSnap.reasons).toEqual([]);
      expect(cancelledSnap.details.activeTaskLeases).toBe(0);

      writeTask('active');
      const activeSnap = (await (await fetch(`${base}/v1/updater/idle`, { headers })).json()) as {
        idle: boolean;
        reasons: string[];
        details: { activeTaskLeases: number };
      };
      expect(activeSnap.idle).toBe(false);
      expect(activeSnap.reasons).toEqual(
        expect.arrayContaining(['active_tasks', 'active_task_leases']),
      );
      expect(activeSnap.details.activeTaskLeases).toBe(1);
    } finally {
      if (hadTasks && originalTasks) writeFileSync(tasksFile, originalTasks);
      else rmSync(tasksFile, { force: true });
      await isolatedServer.stop();
    }
  });

  it('rejects a /v1/run request whose body completes after /v1/updater/handoff enters draining mode', async () => {
    const isolatedServer = new Server();
    const isolatedHost = { isConnected: true } as NativeMessagingHost;
    await isolatedServer.start(0, isolatedHost);
    const token = getBridgeToken();
    const tasksFile = join(TOKEN_DIR, 'tasks.json');
    const hadTasks = (() => {
      try {
        readFileSync(tasksFile);
        return true;
      } catch {
        return false;
      }
    })();
    const originalTasks = hadTasks ? readFileSync(tasksFile) : undefined;
    dispatch.mockClear();

    try {
      rmSync(tasksFile, { force: true });
      let handoffExited!: () => void;
      const exitedPromise = new Promise<void>((resolveExit) => {
        handoffExited = resolveExit;
      });
      isolatedServer.setHandoffExitHandler(() => {
        handoffExited();
      });

      const payload = JSON.stringify({ requestId: randomUUID(), argv: ['tabs'] });
      const splitAt = Math.floor(payload.length / 2);
      let runSettled = false;
      let runStatus = 0;
      let runBody = '';
      let slowReq!: http.ClientRequest;
      const runDone = new Promise<void>((resolveRun, rejectRun) => {
        slowReq = http.request(
          {
            host: '127.0.0.1',
            port: isolatedServer.port,
            path: '/v1/run',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(payload)),
              'x-browserpaw-token': token,
            },
          },
          (res) => {
            runStatus = res.statusCode ?? 0;
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              runBody += chunk;
            });
            res.on('end', () => {
              runSettled = true;
              resolveRun();
            });
          },
        );
        slowReq.on('error', rejectRun);
        slowReq.write(payload.slice(0, splitAt));
      });

      await new Promise((resolveDelay) => setTimeout(resolveDelay, 40));
      expect(runSettled).toBe(false);

      const originalEval = isolatedServer.evaluateUpdaterIdle.bind(isolatedServer);
      jest.spyOn(isolatedServer, 'evaluateUpdaterIdle').mockImplementationOnce(async (options) => {
        // Handoff has now set draining=true; complete the slow /v1/run body before handoff returns 202.
        slowReq.end(payload.slice(splitAt));
        await runDone;
        return await originalEval(options);
      });

      const handoff = await fetch(`http://127.0.0.1:${isolatedServer.port}/v1/updater/handoff`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-browserpaw-token': token,
        },
        body: JSON.stringify({ expectedCurrentPid: process.pid }),
      });

      expect(runStatus).toBe(503);
      expect(JSON.parse(runBody)).toMatchObject({ code: 'draining' });
      expect(dispatch).not.toHaveBeenCalled();
      expect(handoff.status).toBe(202);
      await exitedPromise;
    } finally {
      if (hadTasks && originalTasks) writeFileSync(tasksFile, originalTasks);
      else rmSync(tasksFile, { force: true });
      await isolatedServer.stop();
    }
  });

  it('FX-11: serves /manage with strict CSP and enforces loopback Host, Origin, token, and zero secret exposure', async () => {
    const base = `http://127.0.0.1:${server.port}`;
    const token = getBridgeToken();

    const rawReq = (path: string, method: string, headers: Record<string, string>, body?: string) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
        (resolveReq, rejectReq) => {
          const req = http.request(
            { host: '127.0.0.1', port: server.port, path, method, headers },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
              res.on('end', () =>
                resolveReq({
                  status: res.statusCode ?? 0,
                  headers: res.headers,
                  body: Buffer.concat(chunks).toString('utf8'),
                }),
              );
            },
          );
          req.on('error', rejectReq);
          if (body) req.write(body);
          req.end();
        },
      );

    // 1. Remote transport seam stays disabled and loopback-only.
    expect(DEFAULT_LOCAL_ONLY_TRANSPORT.enabled).toBe(false);
    expect(DEFAULT_LOCAL_ONLY_TRANSPORT.listenHost).toBe('127.0.0.1');
    expect(DEFAULT_LOCAL_ONLY_TRANSPORT.describe()).toEqual({
      listenHost: '127.0.0.1',
      remoteTransportEnabled: false,
      remoteTransportInterface: 'reserved_v1',
    });
    expect(DEFAULT_LOCAL_ONLY_TRANSPORT.authorizeRequest?.({} as http.IncomingMessage)).toEqual({
      allowed: false,
      reason: expect.any(String),
    });

    // 2. GET /manage renders HTML with strict nonce CSP and never leaks bridge token.
    const manageOk = await rawReq('/manage', 'GET', {
      host: `127.0.0.1:${server.port}`,
      'sec-fetch-site': 'none',
    });
    expect(manageOk.status).toBe(200);
    expect(String(manageOk.headers['content-type'])).toContain('text/html');
    expect(manageOk.headers['x-frame-options']).toBe('DENY');
    expect(String(manageOk.headers['cache-control'])).toContain('no-store');
    const csp = String(manageOk.headers['content-security-policy'] ?? '');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/);
    expect(csp).toMatch(/style-src 'nonce-[A-Za-z0-9+/=]+'/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(manageOk.body).toContain('BrowserPaw Local Management');
    expect(manageOk.body).not.toContain(token);
    expect(manageOk.body).toContain('safeHttpHref');
    const scriptMatch = manageOk.body.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    expect(() => new Script(scriptMatch![1])).not.toThrow();

    // 3. Reject non-loopback Host, foreign Origin, and cross-site fetch on /manage.
    expect((await rawReq('/manage', 'GET', { host: `localhost:${server.port}` })).status).toBe(403);
    expect(
      (
        await rawReq('/manage', 'GET', {
          host: `127.0.0.1:${server.port}`,
          origin: 'https://evil.example',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await rawReq('/manage', 'GET', {
          host: `127.0.0.1:${server.port}`,
          'sec-fetch-site': 'cross-site',
        })
      ).status,
    ).toBe(403);

    // 4. /v1/search, /v1/webfetch, /v1/management require token and reject foreign Origin.
    for (const route of ['/v1/search', '/v1/webfetch', '/v1/management']) {
      const noToken = await rawReq(
        route,
        'POST',
        { host: `127.0.0.1:${server.port}`, 'content-type': 'application/json' },
        JSON.stringify({ query: 'hello' }),
      );
      expect(noToken.status).toBe(401);

      const foreignOrigin = await rawReq(
        route,
        'POST',
        {
          host: `127.0.0.1:${server.port}`,
          origin: 'https://evil.example',
          'x-browserpaw-token': token,
          'content-type': 'application/json',
        },
        JSON.stringify({ query: 'hello' }),
      );
      expect(foreignOrigin.status).toBe(403);
    }

    // 5. Loopback and Chrome extension Origins succeed with valid token on /v1/management,
    //    and invalid /v1/search or /v1/webfetch payloads return 400.
    const loopbackStatus = await rawReq(
      '/v1/management',
      'POST',
      {
        host: `127.0.0.1:${server.port}`,
        origin: `http://127.0.0.1:${server.port}`,
        'x-browserpaw-token': token,
        'content-type': 'application/json',
      },
      JSON.stringify({ action: 'local_management_status' }),
    );
    expect(loopbackStatus.status).toBe(200);
    expect(JSON.parse(loopbackStatus.body)).toEqual({
      ok: true,
      data: {
        listenHost: '127.0.0.1',
        port: server.port,
        manageUrl: `${base}/manage`,
        remoteTransportEnabled: false,
        remoteTransportInterface: 'reserved_v1',
        tokenRequired: true,
      },
    });

    const extStatus = await rawReq(
      '/v1/management',
      'POST',
      {
        host: `127.0.0.1:${server.port}`,
        origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        'x-browserpaw-token': token,
        'content-type': 'application/json',
      },
      JSON.stringify({ action: 'search_config_get' }),
    );
    expect(extStatus.status).toBe(200);
    const extConfig = JSON.parse(extStatus.body);
    expect(extConfig.ok).toBe(true);
    expect(extConfig.data.autoAddResearchPlugins).toBe(false);

    const emptySearch = await fetch(`${base}/v1/search`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-browserpaw-token': token,
        origin: `http://127.0.0.1:${server.port}`,
      },
      body: JSON.stringify({ query: '   ' }),
    });
    expect(emptySearch.status).toBe(400);

    const emptyWebfetch = await fetch(`${base}/v1/webfetch`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-browserpaw-token': token,
        origin: `http://127.0.0.1:${server.port}`,
      },
      body: JSON.stringify({}),
    });
    expect(emptyWebfetch.status).toBe(400);
    for (const [route, body] of [
      ['search', { query: 'private query', providers: ['unknown'] }],
      ['search', { query: 'private query', provider: 'unknown' }],
      ['search', { query: 'private query', fetchCount: 0.5 }],
      ['search', { query: 'private query', time: 'invalid' }],
      ['search', { query: 'private query', sourcePolicy: 'invalid' }],
      ['search', { query: 'private query', provider: 'exa', providers: ['bing'] }],
      ['webfetch', { input: 'private query', providers: ['bing', 'unknown'] }],
      ['webfetch', { input: 'private query', sourcePolicy: 'invalid' }],
      ['webfetch', { url: 'https://example.org/', crawl: '3' }],
      ['webfetch', { url: 'https://example.org/', crawl: 3, headers: { 'X-Test': 'no' } }],
    ] as const) {
      const rejected = await fetch(`${base}/v1/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-browserpaw-token': token },
        body: JSON.stringify(body),
      });
      expect(rejected.status).toBe(400);
    }
  });

  it('checks research subactions, target aliases, disabled clients and scoped tasks before dispatch', async () => {
    const homeDir = browserPawHome();
    const base = `http://127.0.0.1:${server.port}`;
    const issued = createGatewayClientRecord(
      homeDir,
      {
        name: 'Limited',
        scopes: ['search', 'observe'],
        mcpEnabled: true,
        allowedDomains: ['example.org'],
        allowedTaskIds: ['own-task'],
      },
      server.port!,
      true,
    );
    const headers = { authorization: `Bearer ${issued.token}`, 'content-type': 'application/json' };
    const post = async (path: string, payload: Record<string, unknown>) =>
      (await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(payload) })).status;
    const tool = (name: string, args: Record<string, unknown>) =>
      post('/mcp', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'browserpaw_' + name, arguments: args },
      });
    const run = (...argv: string[]) => post('/v1/run', { requestId: randomUUID(), argv });
    try {
      const search = { query: 'manual', fetchCount: 1 };
      expect(await post('/v1/search', search)).toBe(403);
      expect(await tool('websearch', search)).toBe(403);
      expect(await run('websearch', 'manual', '--fetch', '1')).toBe(403);
      expect(await run('observe', '--task', 'other-task')).toBe(403);
      expect(await run('tabs')).toBe(403);
      updateGatewayClientRecord(
        homeDir,
        issued.client.id,
        { scopes: ['webfetch'] },
        server.port!,
        true,
      );
      for (const input of ['https://other.test/', 'site:other.test manuals', 'unscoped query']) {
        expect(await post('/v1/webfetch', { input })).toBe(403);
        expect(await tool('webfetch', { input })).toBe(403);
      }
      expect(await tool('webfetch', { url: 'https://example.org/', pluginId: 'sample' })).toBe(403);
      configureGatewayAccess(homeDir, false);
      expect((await fetch(base + '/v1/status', { headers })).status).toBe(403);
      expect(
        (await fetch(base + '/v1/status', { headers: { 'x-browserpaw-token': getBridgeToken() } }))
          .status,
      ).toBe(200);
      configureGatewayAccess(homeDir, true);
      expect((await fetch(base + '/v1/status', { headers })).status).toBe(200);
    } finally {
      configureGatewayAccess(homeDir, true);
      revokeGatewayClientRecord(homeDir, issued.client.id, server.port!, true);
    }
  });

  it('4D: enforces per-client gateway scopes, domain/workflow bounds, MCP discovery/call re-checks, and revocation isolation', async () => {
    const base = `http://127.0.0.1:${server.port}`;
    const homeDir = browserPawHome();
    const internalToken = getBridgeToken();

    const createdA = createGatewayClientRecord(
      homeDir,
      { name: 'Client A Public Research', scopes: ['search', 'webfetch'], mcpEnabled: false },
      server.port!,
      true,
    );
    const createdB = createGatewayClientRecord(
      homeDir,
      {
        name: 'Client B Scoped MCP',
        scopes: ['observe', 'plugins', 'workflows', 'mcp'],
        mcpEnabled: true,
        allowedDomains: ['docs.python.org', 'github.com', 'developer.mozilla.org'],
        allowedWorkflowIds: ['wf-allowed'],
      },
      server.port!,
      true,
    );

    // Client A: status hides internal handshake identity and extension details without observe.
    const statusA = await fetch(`${base}/v1/status`, {
      headers: { authorization: `Bearer ${createdA.token}` },
    });
    expect(statusA.status).toBe(200);
    const statusABody = (await statusA.json()) as Record<string, unknown>;
    expect(statusABody.extensionHandshakeIdentity).toBeUndefined();
    expect(statusABody.extension).toBeUndefined();

    // Client A: blocked from admin, updater, restart, MCP, plugin pivot, and interact/cookies.
    for (const [route, body] of [
      ['/v1/management', { action: 'gateway_status' }],
      ['/v1/restart', {}],
      ['/v1/updater/handoff', {}],
      ['/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }],
      ['/v1/webfetch', { url: 'https://docs.python.org/3/', pluginId: 'x-post-detail' }],
      ['/v1/webfetch', { url: 'https://docs.python.org/3/', sourcePolicy: 'plugin_only' }],
      ['/v1/run', { requestId: randomUUID(), argv: ['click', '@1'] }],
      ['/v1/run', { requestId: randomUUID(), argv: ['cookies', 'list'] }],
      ['/v1/run', { requestId: randomUUID(), argv: ['host', 'status'] }],
      [
        '/v1/run',
        {
          requestId: randomUUID(),
          argv: ['webfetch', 'https://x.com/OpenAI', '--plugin', 'x-profile-posts'],
        },
      ],
    ] as const) {
      const res = await fetch(`${base}${route}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${createdA.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
    }
    expect(
      (
        await fetch(`${base}/v1/updater/idle`, {
          headers: { authorization: `Bearer ${createdA.token}` },
        })
      ).status,
    ).toBe(403);

    // Client B: foreign Origin rejected on /mcp; internal bridge token also refused on /mcp.
    const foreignOrigin = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${createdB.token}`,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(foreignOrigin.status).toBe(403);
    const internalMcp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'x-browserpaw-token': internalToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(internalMcp.status).toBe(401);

    // Client B: MCP discovery lists only authorized tools (no click/open).
    const listB = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${createdB.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(listB.status).toBe(200);
    const toolsB = (
      (await listB.json()) as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((tool) => tool.name);
    expect(toolsB).toEqual(
      expect.arrayContaining(['browserpaw_route', 'browserpaw_tabs', 'browserpaw_workflow_resume']),
    );
    expect(toolsB).not.toContain('browserpaw_click');
    expect(toolsB).not.toContain('browserpaw_open');

    // Client B: route allowed for allowlisted domain, denied outside allowlist.
    const okRoute = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${createdB.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'browserpaw_route',
          arguments: { url: 'https://docs.python.org/3/tutorial/' },
        },
      }),
    });
    expect(okRoute.status).toBe(200);
    const deniedRoute = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${createdB.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'browserpaw_route', arguments: { url: 'https://evil.example/secret' } },
      }),
    });
    expect(deniedRoute.status).toBe(403);
    const deniedClick = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${createdB.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'browserpaw_click', arguments: { tabId: 1, target: '@1' } },
      }),
    });
    expect(deniedClick.status).toBe(403);

    // Narrowing Client B removes github.com immediately and revoking plugins drops tool immediately.
    updateGatewayClientRecord(
      homeDir,
      createdB.client.id,
      {
        scopes: ['observe', 'workflows', 'mcp'],
        mcpEnabled: true,
        allowedDomains: ['docs.python.org'],
      },
      server.port!,
      true,
    );
    const staleListCall = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${createdB.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'browserpaw_route', arguments: { url: 'https://github.com/openai/codex' } },
      }),
    });
    expect(staleListCall.status).toBe(403);

    // Revoking Client B rejects B immediately while Client A and internal CLI remain unaffected.
    revokeGatewayClientRecord(homeDir, createdB.client.id, server.port!, true);
    expect(
      (
        await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${createdB.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${base}/v1/status`, {
          headers: { authorization: `Bearer ${createdA.token}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${base}/v1/status`, {
          headers: { 'x-browserpaw-token': internalToken },
        })
      ).status,
    ).toBe(200);

    // Client A: batch containing unauthorized interact command is rejected before execution.
    const deniedBatch = await fetch(`${base}/v1/run`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${createdA.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        requestId: randomUUID(),
        argv: ['batch', '--steps', '[["tabs"]]'],
      }),
    });
    expect(deniedBatch.status).toBe(403);

    // Invalid MCP arguments return JSON-RPC -32602 instead of an unhandled server error.
    const createdC = createGatewayClientRecord(
      homeDir,
      { name: 'Client C Invalid Params', scopes: ['search', 'webfetch', 'mcp'], mcpEnabled: true },
      server.port!,
      true,
    );
    const badMcpSearch = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${createdC.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'browserpaw_websearch', arguments: { query: '' } },
      }),
    });
    expect(badMcpSearch.status).toBe(400);
    expect((await badMcpSearch.json()) as { error?: { code?: number } }).toMatchObject({
      error: { code: -32602 },
    });
    const badMcpFetch = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${createdC.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'browserpaw_webfetch',
          arguments: { url: 'https://example.org', crawl: 3, headers: { 'X-A': '1' } },
        },
      }),
    });
    expect(badMcpFetch.status).toBe(400);
    expect((await badMcpFetch.json()) as { error?: { code?: number } }).toMatchObject({
      error: { code: -32602 },
    });
    revokeGatewayClientRecord(homeDir, createdC.client.id, server.port!, true);

    // Revoking a client cancels its in-flight requests cleanly via abortGatewayClientRequests.
    expect(server.abortGatewayClientRequests('nonexistent-client')).toBe(0);
  }, 30_000);

  it('enforces Tailscale remote boundaries and exposes browserpaw_command over MCP', async () => {
    const homeDir = browserPawHome();
    const internalToken = await getBridgeToken();
    const port = server.port!;
    const rawRequest = (
      path: string,
      method: string,
      headers: Record<string, string>,
      body?: string,
    ) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) =>
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
          );
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
          );
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
      });

    configureGatewayAccess(homeDir, true);
    configureGatewayTailscale(homeDir, { mode: 'serve', servePort: 8443 });
    server.setTailscaleProbeForTests((activePort) => ({
      cliAvailable: true,
      connected: true,
      backendState: 'Running',
      tailscaleIp: '100.64.0.10',
      dnsName: 'desktop.example.ts.net',
      serveHttpsUrl: activePort > 0 ? 'https://desktop.example.ts.net:8443' : undefined,
      servePort: 8443,
    }));
    const remoteClient = createGatewayClientRecord(
      homeDir,
      { name: 'Remote Tailscale Agent', scopes: ['observe', 'mcp'], mcpEnabled: true },
      port,
      true,
    );
    try {
      const noBearer = await rawRequest('/v1/status', 'GET', {
        host: 'desktop.example.ts.net:8443',
        'tailscale-user-login': 'agent@example.com',
        'x-browserpaw-token': internalToken,
      });
      expect(noBearer.status).toBe(401);

      const remoteManage = await rawRequest('/manage', 'GET', {
        host: 'desktop.example.ts.net:8443',
        'tailscale-user-login': 'agent@example.com',
        authorization: `Bearer ${remoteClient.token}`,
      });
      expect(remoteManage.status).toBe(403);

      const remotePing = await rawRequest('/ping', 'GET', {
        host: 'desktop.example.ts.net:8443',
        'tailscale-user-login': 'agent@example.com',
        authorization: `Bearer ${remoteClient.token}`,
      });
      expect(remotePing.status).toBe(403);

      const remoteOrigin = await rawRequest('/v1/status', 'GET', {
        host: 'desktop.example.ts.net:8443',
        origin: 'https://evil.example',
        authorization: `Bearer ${remoteClient.token}`,
      });
      expect(remoteOrigin.status).toBe(403);

      const remoteStatus = await rawRequest('/v1/status', 'GET', {
        host: 'desktop.example.ts.net:8443',
        'tailscale-user-login': 'agent@example.com',
        authorization: `Bearer ${remoteClient.token}`,
      });
      expect(remoteStatus.status).toBe(200);

      dispatch.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"tabs":[{"tabId":9,"title":"Docs"}]}' }],
        structuredContent: { tabs: [{ tabId: 9, title: 'Docs' }] },
      });
      const mcpRun = await rawRequest(
        '/mcp',
        'POST',
        {
          host: 'desktop.example.ts.net:8443',
          'tailscale-user-login': 'agent@example.com',
          authorization: `Bearer ${remoteClient.token}`,
          'content-type': 'application/json',
        },
        JSON.stringify({
          jsonrpc: '2.0',
          id: 91,
          method: 'tools/call',
          params: { name: 'browserpaw_command', arguments: { argv: ['tabs'] } },
        }),
      );
      expect(mcpRun.status).toBe(200);
      const mcpRunJson = JSON.parse(mcpRun.body) as {
        jsonrpc: string;
        id: number;
        result?: { content?: Array<{ type: string; text: string }> };
      };
      expect(mcpRunJson).toMatchObject({ jsonrpc: '2.0', id: 91 });
      expect(JSON.parse(mcpRunJson.result?.content?.[0]?.text ?? '{}')).toMatchObject({
        structuredContent: { tabs: [{ tabId: 9, title: 'Docs' }] },
      });

      const mcpDenied = await rawRequest(
        '/mcp',
        'POST',
        {
          host: 'desktop.example.ts.net:8443',
          'tailscale-user-login': 'agent@example.com',
          authorization: `Bearer ${remoteClient.token}`,
          'content-type': 'application/json',
        },
        JSON.stringify({
          jsonrpc: '2.0',
          id: 92,
          method: 'tools/call',
          params: { name: 'browserpaw_command', arguments: { argv: ['click', '@e1'] } },
        }),
      );
      expect(mcpDenied.status).toBe(403);
    } finally {
      revokeGatewayClientRecord(homeDir, remoteClient.client.id, port, true);
      configureGatewayTailscale(homeDir, { mode: 'disabled' });
      server.setTailscaleProbeForTests(undefined);
    }
  }, 30_000);
});
