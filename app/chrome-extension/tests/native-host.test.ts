import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  EXTENSION_NATIVE_CAPABILITIES,
  HOST_NATIVE_CAPABILITIES,
  NATIVE_CAPABILITIES,
  NATIVE_PROTOCOL_RANGE,
  NativeMessageType,
} from 'chrome-mcp-shared';
import { BACKGROUND_MESSAGE_TYPES, NATIVE_CONNECTION_STATUS_KEY } from '../common/message-types';

/**
 * E-14: the `forward_to_native` handler must surface safePostMessage's boolean
 * result instead of unconditionally reporting `success: true`. These tests drive
 * the REAL onMessage listener registered by initNativeHostListener and the REAL
 * safePostMessage helper (never mocked) against a connected native port.
 */

type MessageListener = (
  message: any,
  sender: any,
  sendResponse: (response: any) => void,
) => unknown;

let nativeHost: typeof import('../entrypoints/background/native-host');

function makePort(overrides: Record<string, any> = {}) {
  return {
    postMessage: vi.fn(),
    disconnect: vi.fn(),
    onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
    onDisconnect: { addListener: vi.fn(), removeListener: vi.fn() },
    ...overrides,
  } as any;
}

async function loadListener(port: any, connect: boolean): Promise<MessageListener> {
  const runtime = chrome.runtime as any;
  runtime.connectNative = vi.fn().mockReturnValue(port);
  if (connect) {
    nativeHost.connectNativeHost(12345);
    port.postMessage.mockClear(); // Drop the START handshake sent on connect
  }
  (chrome.runtime.onMessage.addListener as any).mockClear();
  nativeHost.initNativeHostListener();
  const calls = (chrome.runtime.onMessage.addListener as any).mock.calls;
  return calls[calls.length - 1][0] as MessageListener;
}

// A sender that passes the trust boundary at native-host.ts:717-721.
const trustedSender = () => ({ id: chrome.runtime.id });

describe('E-14: forward_to_native reports the real delivery outcome', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.useFakeTimers();
    vi.resetModules();
    const runtime = chrome.runtime as any;
    runtime.onStartup ??= { addListener: vi.fn(), removeListener: vi.fn() };
    runtime.onInstalled ??= { addListener: vi.fn(), removeListener: vi.fn() };
    // Background graph loading is setup; delivery assertions below are synchronous.
    nativeHost = await import('../entrypoints/background/native-host');
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reports success: true only when the message is actually posted', async () => {
    const port = makePort();
    const listener = await loadListener(port, true);
    const sendResponse = vi.fn();

    const returned = listener(
      { type: 'forward_to_native', message: { hello: 'world' } },
      trustedSender(),
      sendResponse,
    );

    expect(returned).toBe(true);
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    expect(sendResponse).toHaveBeenCalledWith({ success: true });
  });

  it('reports success: false when the port is disconnected (postMessage throws)', async () => {
    const port = makePort({
      postMessage: vi.fn(() => {
        throw new Error('Attempting to use a disconnected port object');
      }),
    });
    const listener = await loadListener(port, true);
    const sendResponse = vi.fn();

    listener(
      { type: 'forward_to_native', message: { hello: 'world' } },
      trustedSender(),
      sendResponse,
    );

    expect(sendResponse).toHaveBeenCalledTimes(1);
    expect(sendResponse.mock.calls[0][0]).toMatchObject({ success: false });
    expect(sendResponse.mock.calls[0][0].error).toBeTruthy();
  });

  it('reports success: false when the message fails serialization', async () => {
    const port = makePort();
    const listener = await loadListener(port, true);
    const sendResponse = vi.fn();

    // BigInt is not JSON-serializable: safePostMessage returns false at its catch.
    listener({ type: 'forward_to_native', message: { huge: 1n } }, trustedSender(), sendResponse);

    expect(port.postMessage).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledTimes(1);
    expect(sendResponse.mock.calls[0][0]).toMatchObject({ success: false });
    expect(sendResponse.mock.calls[0][0].error).toBeTruthy();
  });

  it('reports success: false when no native port is connected', async () => {
    const listener = await loadListener(makePort(), false);
    const sendResponse = vi.fn();

    listener(
      { type: 'forward_to_native', message: { hello: 'world' } },
      trustedSender(),
      sendResponse,
    );

    expect(sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'Native host not connected',
    });
  });

  it('keeps the _sender.id / _sender.tab trust boundary (no relaxation)', async () => {
    const port = makePort();
    const listener = await loadListener(port, true);

    const fromContentScript = vi.fn();
    expect(
      listener(
        { type: 'forward_to_native', message: { hello: 'world' } },
        { id: chrome.runtime.id, tab: { id: 7 } },
        fromContentScript,
      ),
    ).toBe(false);
    expect(fromContentScript).not.toHaveBeenCalled();

    const fromForeignExtension = vi.fn();
    expect(
      listener(
        { type: 'forward_to_native', message: { hello: 'world' } },
        { id: 'someone-else' },
        fromForeignExtension,
      ),
    ).toBe(false);
    expect(fromForeignExtension).not.toHaveBeenCalled();
    expect(port.postMessage).not.toHaveBeenCalled();
  });

  it('publishes a classified disconnect to extension UI without copying native error details', async () => {
    const port = makePort();
    const listener = await loadListener(port, true);
    const disconnect = port.onDisconnect.addListener.mock.calls[0][0];
    const runtime = chrome.runtime as any;
    runtime.lastError = { message: 'Specified native messaging host not found. private-detail' };
    try {
      disconnect();
    } finally {
      delete runtime.lastError;
    }
    const sendResponse = vi.fn();
    listener({ type: BACKGROUND_MESSAGE_TYPES.GET_SERVER_STATUS }, trustedSender(), sendResponse);
    const expected = {
      connected: false,
      serverStatus: expect.objectContaining({ isRunning: false, issue: 'host_missing' }),
    };
    expect(sendResponse).toHaveBeenCalledWith({ success: true, ...expected });
    expect(JSON.stringify(sendResponse.mock.calls)).not.toContain('private-detail');
    await vi.waitFor(() => {
      expect(chrome.storage.session.set).toHaveBeenCalledWith({
        [NATIVE_CONNECTION_STATUS_KEY]: expected,
      });
      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
        type: BACKGROUND_MESSAGE_TYPES.SERVER_STATUS_CHANGED,
        payload: expected,
      });
    });
  });

  describe('native agent control', () => {
    it('reports persistent pause state through get_agent_control', async () => {
      vi.mocked(chrome.storage.local.get).mockResolvedValue({ agentPausePersistent: true });
      vi.mocked(chrome.storage.session.get).mockResolvedValue({ agentControlEnabled: true });
      const port = makePort();
      await loadListener(port, true);
      const onMessage = port.onMessage.addListener.mock.calls[0][0];

      await onMessage({ type: 'get_agent_control', requestId: 'control-1' });

      expect(port.postMessage).toHaveBeenCalledWith({
        responseToRequestId: 'control-1',
        payload: {
          status: 'success',
          agentControlEnabled: false,
          persistentPaused: true,
          sessionPaused: false,
        },
      });
    });

    it('rejects native-initiated unpause through set_agent_control', async () => {
      const port = makePort();
      await loadListener(port, true);
      const onMessage = port.onMessage.addListener.mock.calls[0][0];
      vi.mocked(chrome.storage.session.set).mockClear();

      await onMessage({
        type: 'set_agent_control',
        requestId: 'control-2',
        payload: { enabled: true },
      });

      expect(port.postMessage).toHaveBeenCalledWith({
        responseToRequestId: 'control-2',
        payload: expect.objectContaining({
          status: 'error',
          code: 'native_agent_control_forbidden',
          error: expect.stringMatching(/cannot modify or resume agent control/i),
        }),
      });
      expect(chrome.storage.session.set).not.toHaveBeenCalledWith({
        agentControlEnabled: true,
      });
    });
  });
});

describe('PR 1: native-host protocol negotiation and reconnect isolation', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useFakeTimers();
    vi.resetModules();
    const runtime = chrome.runtime as any;
    runtime.onStartup ??= { addListener: vi.fn(), removeListener: vi.fn() };
    runtime.onInstalled ??= { addListener: vi.fn(), removeListener: vi.fn() };
    runtime.getManifest = vi.fn().mockReturnValue({ version: '5.2.0' });
    nativeHost = await import('../entrypoints/background/native-host');
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const mockPing = (instanceId: string) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          service: 'browserpaw-native-host',
          instanceId,
          protocol: 1,
        }),
      })),
    );
  };

  it('sends optional protocol fields on START without an extra roundtrip and accepts verbatim legacy SERVER_STARTED', async () => {
    const port = makePort();
    (chrome.runtime as any).connectNative = vi.fn().mockReturnValue(port);
    mockPing('legacy-inst-1');

    expect(nativeHost.connectNativeHost(53580)).toBe(true);
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    expect(port.postMessage).toHaveBeenCalledWith({
      type: NativeMessageType.START,
      payload: expect.objectContaining({
        port: 53580,
        protocolRange: NATIVE_PROTOCOL_RANGE,
        capabilities: [...EXTENSION_NATIVE_CAPABILITIES],
        extensionVersion: '5.2.0',
      }),
    });

    // Verbatim legacy d5d6021 SERVER_STARTED frame (no protocolRange or capabilities)
    const onMessage = port.onMessage.addListener.mock.calls[0][0];
    await onMessage({
      type: NativeMessageType.SERVER_STARTED,
      payload: { port: 53580, instanceId: 'legacy-inst-1', token: 'legacy-token' },
    });

    const negotiation = nativeHost.getNativeProtocolNegotiation();
    expect(negotiation).toMatchObject({
      ok: true,
      channel: 'native',
      mode: 'legacy',
      negotiatedProtocol: 1,
    });
    expect(nativeHost.hasNativeCapability(NATIVE_CAPABILITIES.CORE_TOOLS_V1)).toBe(true);
    expect(nativeHost.hasNativeCapability(NATIVE_CAPABILITIES.CHUNKING_V1)).toBe(true);
    expect(negotiation?.degradedReasons).toContain('legacy_peer_without_negotiation');
  });

  it('negotiates modern SERVER_STARTED and rejects incompatible or malformed protocol metadata without falling back to legacy', async () => {
    const modernPort = makePort();
    (chrome.runtime as any).connectNative = vi.fn().mockReturnValue(modernPort);
    mockPing('modern-inst-1');

    expect(nativeHost.connectNativeHost(53581)).toBe(true);
    await modernPort.onMessage.addListener.mock.calls[0][0]({
      type: NativeMessageType.SERVER_STARTED,
      payload: {
        port: 53581,
        instanceId: 'modern-inst-1',
        token: 'modern-token',
        protocol: 1,
        protocolRange: NATIVE_PROTOCOL_RANGE,
        capabilities: [...HOST_NATIVE_CAPABILITIES],
      },
    });
    expect(nativeHost.getNativeProtocolNegotiation()).toMatchObject({
      ok: true,
      mode: 'negotiated',
      negotiatedProtocol: 1,
      degradedReasons: [],
    });

    // Disconnect and simulate incompatible future host protocol range
    modernPort.onDisconnect.addListener.mock.calls[0][0]();
    expect(nativeHost.getNativeProtocolNegotiation()).toBeNull();

    const incompatiblePort = makePort();
    (chrome.runtime as any).connectNative = vi.fn().mockReturnValue(incompatiblePort);
    expect(nativeHost.connectNativeHost(53582)).toBe(true);
    await incompatiblePort.onMessage.addListener.mock.calls[0][0]({
      type: NativeMessageType.SERVER_STARTED,
      payload: {
        port: 53582,
        instanceId: 'future-inst',
        token: 'tok',
        protocolRange: { min: 2, max: 3 },
        capabilities: [...HOST_NATIVE_CAPABILITIES],
      },
    });
    expect(incompatiblePort.disconnect).toHaveBeenCalledTimes(1);
    expect(nativeHost.getNativeProtocolNegotiation()).toMatchObject({
      ok: false,
      mode: 'rejected',
      errorCode: 'protocol_incompatible',
    });

    // Malformed protocol metadata must be rejected as protocol_invalid
    const malformedPort = makePort();
    (chrome.runtime as any).connectNative = vi.fn().mockReturnValue(malformedPort);
    expect(nativeHost.connectNativeHost(53583)).toBe(true);
    await malformedPort.onMessage.addListener.mock.calls[0][0]({
      type: NativeMessageType.SERVER_STARTED,
      payload: {
        port: 53583,
        instanceId: 'bad-inst',
        protocolRange: { min: 3, max: 1 },
      },
    });
    expect(malformedPort.disconnect).toHaveBeenCalledTimes(1);
    expect(nativeHost.getNativeProtocolNegotiation()).toMatchObject({
      ok: false,
      mode: 'rejected',
      errorCode: 'protocol_invalid',
    });
  });

  it('ignores late SERVER_STARTED and server_info_response from a replaced port after reconnect', async () => {
    const oldPort = makePort();
    const newPort = makePort();
    const connectNative = vi.fn().mockReturnValueOnce(oldPort).mockReturnValueOnce(newPort);
    (chrome.runtime as any).connectNative = connectNative;
    mockPing('new-inst');

    expect(nativeHost.connectNativeHost(53590)).toBe(true);
    const oldOnMessage = oldPort.onMessage.addListener.mock.calls[0][0];
    const oldOnDisconnect = oldPort.onDisconnect.addListener.mock.calls[0][0];

    // Old port disconnects, resetting negotiation state
    oldOnDisconnect();
    expect(nativeHost.getNativeProtocolNegotiation()).toBeNull();

    // New port connects and completes explicit negotiation
    expect(nativeHost.connectNativeHost(53591)).toBe(true);
    const newOnMessage = newPort.onMessage.addListener.mock.calls[0][0];
    await newOnMessage({
      type: NativeMessageType.SERVER_STARTED,
      payload: {
        port: 53591,
        instanceId: 'new-inst',
        token: 'new-tok',
        protocol: 1,
        protocolRange: NATIVE_PROTOCOL_RANGE,
        capabilities: [NATIVE_CAPABILITIES.CORE_TOOLS_V1, NATIVE_CAPABILITIES.CHUNKING_V1],
      },
    });
    expect(nativeHost.getNativeProtocolNegotiation()).toMatchObject({
      ok: true,
      mode: 'negotiated',
      capabilities: [NATIVE_CAPABILITIES.CORE_TOOLS_V1, NATIVE_CAPABILITIES.CHUNKING_V1],
    });

    // Late legacy SERVER_STARTED and invalid server_info_response on oldPort must be ignored
    await oldOnMessage({
      type: NativeMessageType.SERVER_STARTED,
      payload: { port: 53590, instanceId: 'old-inst', token: 'old-tok' },
    });
    await oldOnMessage({
      type: 'server_info_response',
      payload: {
        isRunning: true,
        port: 53590,
        instanceId: 'old-inst',
        protocolRange: { min: 9, max: 9 },
      },
    });

    expect(nativeHost.getNativeProtocolNegotiation()).toMatchObject({
      ok: true,
      mode: 'negotiated',
      capabilities: [NATIVE_CAPABILITIES.CORE_TOOLS_V1, NATIVE_CAPABILITIES.CHUNKING_V1],
    });
    expect(newPort.disconnect).not.toHaveBeenCalled();
  });
});
