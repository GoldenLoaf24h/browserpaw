import { createApp, defineComponent, h, nextTick } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConnectionStatus } from '../common/connection-status';
import { BACKGROUND_MESSAGE_TYPES, NATIVE_CONNECTION_STATUS_KEY } from '../common/message-types';

const offline = {
  connected: false,
  serverStatus: { isRunning: false, lastUpdated: 1, issue: 'host_missing' },
};
const online = {
  connected: true,
  serverStatus: { isRunning: true, lastUpdated: 2 },
};

describe('extension connection diagnostics', () => {
  let mountPoint: HTMLElement;
  let unmount: (() => void) | undefined;

  function mount() {
    const app = createApp(
      defineComponent({
        setup() {
          const { status, reason, repairCommand } = useConnectionStatus();
          return () => h('p', [status.value, reason.value, repairCommand.value].join(' | '));
        },
      }),
    );
    app.mount(mountPoint);
    unmount = () => app.unmount();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    mountPoint = document.createElement('div');
  });

  afterEach(() => {
    unmount?.();
    unmount = undefined;
    vi.useRealTimers();
  });

  it('renders the missing host reason and updates directly on a trusted worker event', async () => {
    vi.mocked(chrome.runtime.sendMessage).mockResolvedValue({ success: true, ...offline });
    mount();
    await vi.advanceTimersByTimeAsync(0);
    expect(mountPoint.textContent).toContain('Chrome could not find the BrowserPaw Native Host.');
    expect(mountPoint.textContent).toContain('browserpaw setup');

    const listener = vi.mocked(chrome.runtime.onMessage.addListener).mock.lastCall?.[0];
    const message = { type: BACKGROUND_MESSAGE_TYPES.SERVER_STATUS_CHANGED, payload: online };
    listener?.(message, { id: chrome.runtime.id, tab: { id: 4 } as chrome.tabs.Tab }, vi.fn());
    await nextTick();
    expect(mountPoint.textContent).toContain('offline');

    listener?.(message, { id: chrome.runtime.id }, vi.fn());
    await nextTick();
    expect(mountPoint.textContent).toBe('online |  | browserpaw doctor --fix');
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(2);
  });

  it('reads the sanitized session status if the options tab cannot use the UI RPC', async () => {
    vi.mocked(chrome.runtime.sendMessage).mockRejectedValue(new Error('No message response'));
    vi.mocked(chrome.storage.session.get).mockResolvedValue({
      [NATIVE_CONNECTION_STATUS_KEY]: online,
    });
    mount();
    await vi.advanceTimersByTimeAsync(0);
    expect(mountPoint.textContent).toBe('online |  | browserpaw doctor --fix');
  });
});
