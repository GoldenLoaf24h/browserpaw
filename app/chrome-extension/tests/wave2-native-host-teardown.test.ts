import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeMessageType } from 'chrome-mcp-shared';

const { handleCallToolMock } = vi.hoisted(() => ({
  handleCallToolMock: vi.fn(
    (_payload: any, context: any) =>
      new Promise((_resolve, reject) => {
        context.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  ),
}));

vi.mock('../entrypoints/background/tools', () => ({
  handleCallTool: handleCallToolMock,
}));

type Port = ReturnType<typeof makePort>;

function makePort() {
  return {
    postMessage: vi.fn(),
    disconnect: vi.fn(),
    onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
    onDisconnect: { addListener: vi.fn(), removeListener: vi.fn() },
  };
}

describe('Wave 2 native host teardown before port replacement', () => {
  let host: typeof import('../entrypoints/background/native-host');
  let firstPort: Port;
  let secondPort: Port;
  let connectNative: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.clearAllMocks();

    firstPort = makePort();
    secondPort = makePort();
    connectNative = vi.fn().mockReturnValueOnce(firstPort).mockReturnValueOnce(secondPort);

    const chrome = globalThis.chrome as any;
    chrome.runtime.connectNative = connectNative;
    chrome.runtime.onStartup ??= { addListener: vi.fn(), removeListener: vi.fn() };
    chrome.runtime.onInstalled ??= { addListener: vi.fn(), removeListener: vi.fn() };
    chrome.runtime.onMessage.addListener = vi.fn();
    chrome.runtime.onMessage.removeListener = vi.fn();
    chrome.runtime.sendMessage = vi.fn().mockResolvedValue(undefined);
    chrome.storage.local.get = vi.fn().mockResolvedValue({});
    chrome.storage.local.set = vi.fn().mockResolvedValue(undefined);
    chrome.storage.session.get = vi.fn().mockResolvedValue({});
    chrome.storage.session.set = vi.fn().mockResolvedValue(undefined);

    host = await import('../entrypoints/background/native-host');
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('relays measured progress only while the native installation request is pending', async () => {
    expect(await host.ensureNativeConnected('test')).toBe(true);
    host.initNativeHostListener();
    const onMessage = (chrome.runtime.onMessage.addListener as any).mock.calls.at(-1)[0];
    const receive = firstPort.onMessage.addListener.mock.calls[0][0];
    const response = vi.fn();
    onMessage(
      {
        type: NativeMessageType.MANAGEMENT_OPERATION,
        payload: { action: 'marketplace_install_media', params: { tool: 'yt-dlp' } },
      },
      { id: chrome.runtime.id, frameId: 0, url: chrome.runtime.getURL('options.html') },
      response,
    );
    const request = firstPort.postMessage.mock.calls.find(
      ([message]) => message.payload?.action === 'marketplace_install_media',
    )?.[0];
    expect(request.requestId).toBeTruthy();
    const progress = {
      type: NativeMessageType.MEDIA_INSTALL_PROGRESS,
      payload: { tool: 'yt-dlp', stage: 'downloading', installer: 'pip', percent: 37 },
    };
    const forwarded = () =>
      vi
        .mocked(chrome.runtime.sendMessage)
        .mock.calls.map(([message]) => message)
        .filter((message) => message?.type === progress.type);
    await receive({ ...progress, responseToRequestId: 'unknown' });
    expect(forwarded()).toEqual([]);
    await receive({ ...progress, responseToRequestId: request.requestId });
    expect(forwarded()).toEqual([progress]);
    expect(response).not.toHaveBeenCalled();
    await receive({
      type: NativeMessageType.MANAGEMENT_OPERATION_RESPONSE,
      responseToRequestId: request.requestId,
      payload: { ok: true, data: { installed: true } },
    });
    expect(response).toHaveBeenCalledTimes(1);
    await receive({ ...progress, responseToRequestId: request.requestId });
    expect(forwarded()).toEqual([progress]);
  });

  it('aborts pending tool calls and rejects pending callbacks before replacing a wedged port', async () => {
    expect(await host.ensureNativeConnected('test')).toBe(true);
    expect(connectNative).toHaveBeenCalledTimes(1);

    const portMessage = firstPort.onMessage.addListener.mock.calls[0][0];
    const portDisconnect = firstPort.onDisconnect.addListener.mock.calls[0][0];

    const fileCallback = vi.fn();
    expect(
      host.sendFileOperationToNative(
        { type: 'file_operation', requestId: 'file-1', payload: {} },
        fileCallback,
      ),
    ).toBe(true);

    host.initNativeHostListener();
    const onMessage = (chrome.runtime.onMessage.addListener as any).mock.calls.at(-1)[0];
    const managementResponse = vi.fn();
    onMessage(
      { type: NativeMessageType.MANAGEMENT_OPERATION, payload: { action: 'status' } },
      {
        id: chrome.runtime.id,
        frameId: 0,
        url: chrome.runtime.getURL('options.html'),
      },
      managementResponse,
    );

    const callPromise = portMessage({
      type: NativeMessageType.CALL_TOOL,
      requestId: 'tool-1',
      payload: { name: 'chrome_read_dom', args: {} },
    });
    expect(handleCallToolMock).toHaveBeenCalledTimes(1);
    const signal = handleCallToolMock.mock.calls[0][1].signal as AbortSignal;

    // SERVER_STOPPED clears the handshake watchdog without disconnecting the
    // port, which is exactly the wedged state ensureNativeConnected replaces.
    await portMessage({ type: NativeMessageType.SERVER_STOPPED, payload: {} });

    expect(await host.ensureNativeConnected('wedge')).toBe(true);
    expect(connectNative).toHaveBeenCalledTimes(2);
    expect(firstPort.disconnect).toHaveBeenCalledTimes(1);
    expect(signal.aborted).toBe(true);
    expect(fileCallback).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'file_operation_response',
        responseToRequestId: 'file-1',
        payload: expect.objectContaining({
          success: false,
          error: expect.stringMatching(/wedged/i),
        }),
      }),
    );
    expect(managementResponse).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, code: 'native_disconnected' }),
    );
    await callPromise;

    // The old port's disconnect listener must not trigger reconnect/state
    // changes now that a replacement port is current.
    portDisconnect();
    expect(connectNative).toHaveBeenCalledTimes(2);
  });
});
