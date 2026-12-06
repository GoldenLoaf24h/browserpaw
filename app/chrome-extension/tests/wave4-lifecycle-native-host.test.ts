import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Port = ReturnType<typeof makePort>;

function makePort() {
  return {
    postMessage: vi.fn(),
    disconnect: vi.fn(),
    onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
    onDisconnect: { addListener: vi.fn(), removeListener: vi.fn() },
  };
}

async function flush() {
  for (let i = 0; i < 30; i++) {
    await Promise.resolve();
  }
}

describe('Wave 4 lifecycle: native host keepalive & generation race', () => {
  let host: typeof import('../entrypoints/background/native-host');
  let keepalive: typeof import('../entrypoints/background/keepalive-manager');
  let chromeMock: any;

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function bootstrap(connectNative: ReturnType<typeof vi.fn>) {
    vi.resetModules();
    // Reuse the fully-populated global chrome from vitest.setup.ts (the native
    // host import graph registers many tabs/debugger/webRequest listeners).
    chromeMock = (globalThis as any).chrome;
    chromeMock.runtime.id = 'test-extension-id';
    chromeMock.runtime.connectNative = connectNative;
    chromeMock.runtime.sendMessage = vi.fn().mockResolvedValue(undefined);
    chromeMock.runtime.onMessage = { addListener: vi.fn(), removeListener: vi.fn() };
    chromeMock.runtime.onStartup ??= { addListener: vi.fn(), removeListener: vi.fn() };
    chromeMock.runtime.onInstalled ??= { addListener: vi.fn(), removeListener: vi.fn() };
    chromeMock.storage.local.get = vi.fn().mockResolvedValue({});
    chromeMock.storage.local.set = vi.fn().mockResolvedValue(undefined);
    chromeMock.storage.session.get = vi.fn().mockResolvedValue({});
    chromeMock.storage.session.set = vi.fn().mockResolvedValue(undefined);
    chromeMock.alarms ??= {
      create: vi.fn(),
      clear: vi.fn(),
      onAlarm: { addListener: vi.fn(), removeListener: vi.fn() },
    };
    chromeMock.runtime.lastError = undefined;
    keepalive = await import('../entrypoints/background/keepalive-manager');
    host = await import('../entrypoints/background/native-host');
  }

  it('releases the keepalive when the host is permanently missing, then re-acquires on an explicit connect', async () => {
    vi.useFakeTimers();
    const port1 = makePort();
    const port2 = makePort();
    const connectNative = vi.fn().mockReturnValueOnce(port1).mockReturnValueOnce(port2);
    await bootstrap(connectNative);

    expect(await host.ensureNativeConnected('connect')).toBe(true);
    expect(connectNative).toHaveBeenCalledTimes(1);
    expect(keepalive.getKeepaliveRefCount()).toBeGreaterThanOrEqual(1);

    const onDisconnect = port1.onDisconnect.addListener.mock.calls[0][0];
    chromeMock.runtime.lastError = { message: 'Specified native messaging host not found.' };
    onDisconnect();

    // A permanently-missing host must not pin the MV3 service worker awake.
    expect(keepalive.getKeepaliveRefCount()).toBe(0);

    // An intentional reconnect re-acquires the keepalive.
    expect(await host.ensureNativeConnected('reconnect')).toBe(true);
    expect(connectNative).toHaveBeenCalledTimes(2);
    expect(keepalive.getKeepaliveRefCount()).toBeGreaterThanOrEqual(1);
  });

  it('tears down a stale port when a manual disconnect lands while connectNative is in flight', async () => {
    vi.useFakeTimers();
    const port = makePort();
    const holder: { listener?: (message: any, sender: any, respond: any) => void } = {};
    let disconnectFired = false;
    const connectNative = vi.fn(() => {
      if (!disconnectFired) {
        disconnectFired = true;
        // The user disconnects while the port is still being established.
        holder.listener!({ type: 'disconnect_native' }, { id: chromeMock.runtime.id }, () => {});
      }
      return port;
    });
    await bootstrap(connectNative);

    host.initNativeHostListener();
    holder.listener = chromeMock.runtime.onMessage.addListener.mock.calls.at(-1)[0];

    await flush();

    expect(connectNative).toHaveBeenCalledTimes(1);
    // The generation guard tears the stale port down instead of adopting it.
    expect(port.disconnect).toHaveBeenCalled();
    expect(keepalive.getKeepaliveRefCount()).toBe(0);

    // No reconnect loop is scheduled for the cancelled attempt.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(connectNative).toHaveBeenCalledTimes(1);
  });

  it('cancels an ensure that is awaiting the auto-connect storage read when a manual disconnect arrives', async () => {
    vi.useFakeTimers();
    let resolveAutoConnectGet: (value: any) => void = () => {};
    const autoConnectGet = new Promise((resolve) => {
      resolveAutoConnectGet = resolve;
    });
    const connectNative = vi.fn(() => makePort());

    await bootstrap(connectNative);
    chromeMock.storage.local.get = vi.fn((keys: any) => {
      if (Array.isArray(keys) && keys.some((k) => String(k).includes('nativeAutoConnectEnabled'))) {
        return autoConnectGet;
      }
      return Promise.resolve({});
    });

    host.initNativeHostListener();
    const onMessageListener = chromeMock.runtime.onMessage.addListener.mock.calls.at(-1)[0];

    // The startup ensure is now blocked on the deferred storage read.
    await flush();
    expect(connectNative).not.toHaveBeenCalled();

    onMessageListener({ type: 'disconnect_native' }, { id: chromeMock.runtime.id }, () => {});
    await flush();
    // A stale read that resolves after the disconnect must not resurrect it.
    resolveAutoConnectGet({ nativeAutoConnectEnabled: true });
    await flush();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(connectNative).not.toHaveBeenCalled();
    expect(keepalive.getKeepaliveRefCount()).toBe(0);
  });

  it('does not tear down a healthy port while the verified status is being published', async () => {
    vi.useFakeTimers();
    const port1 = makePort();
    const connectNative = vi.fn().mockReturnValue(port1);
    await bootstrap(connectNative);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          status: 'ok',
          service: 'browserpaw-native-host',
          instanceId: 'inst-abc',
        }),
      })),
    );

    expect(await host.ensureNativeConnected('connect')).toBe(true);
    expect(connectNative).toHaveBeenCalledTimes(1);

    // Hold the SERVER_STATUS persistence open so the publish window stays active.
    let resolvePublish: () => void = () => {};
    const publishGate = new Promise<void>((resolve) => {
      resolvePublish = resolve;
    });
    chromeMock.storage.local.set = vi.fn((items: any) => {
      if (items && Object.prototype.hasOwnProperty.call(items, 'serverStatus')) {
        return publishGate;
      }
      return Promise.resolve();
    });

    const onMessage = port1.onMessage.addListener.mock.calls[0][0];
    void onMessage({
      type: 'server_started',
      payload: { port: 45678, instanceId: 'inst-abc', token: 'tok' },
    });
    await flush();

    // The handshake timer is already cleared and isRunning is not yet set; only
    // handshakePublishing prevents a concurrent ensure from killing the port.
    const again = await host.ensureNativeConnected('connect');
    expect(again).toBe(true);
    expect(connectNative).toHaveBeenCalledTimes(1);
    expect(port1.disconnect).not.toHaveBeenCalled();

    resolvePublish();
    await flush();
    expect(port1.disconnect).not.toHaveBeenCalled();
  });

  it('does not start a fast reconnect loop when the host is permanently missing', async () => {
    vi.useFakeTimers();
    const port1 = makePort();
    const connectNative = vi.fn().mockReturnValue(port1);
    await bootstrap(connectNative);

    expect(await host.ensureNativeConnected('connect')).toBe(true);
    expect(connectNative).toHaveBeenCalledTimes(1);

    const onDisconnect = port1.onDisconnect.addListener.mock.calls[0][0];
    chromeMock.runtime.lastError = { message: 'Specified native messaging host not found.' };
    onDisconnect();
    await flush();

    // A permanently-missing host must not pin the MV3 service worker awake.
    expect(keepalive.getKeepaliveRefCount()).toBe(0);

    // Sweeping the entire reconnect/backoff horizon must never re-attempt it:
    // scheduleReconnect() is latched off by permanentHostFailure.
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(connectNative).toHaveBeenCalledTimes(1);
    expect(keepalive.getKeepaliveRefCount()).toBe(0);
  });
});
