import { computed, onMounted, onUnmounted, ref } from 'vue';
import {
  BACKGROUND_MESSAGE_TYPES,
  NATIVE_CONNECTION_STATUS_KEY,
  type NativeConnectionIssue,
  type NativeConnectionStatus,
} from './message-types';

const ISSUE_MESSAGES: Record<NativeConnectionIssue, string> = {
  host_missing: 'Chrome could not find the BrowserPaw Native Host.',
  host_forbidden: 'Chrome blocked access to the BrowserPaw Native Host.',
  host_start_failed: 'Chrome could not start the BrowserPaw Native Host.',
  native_messaging_unavailable: 'Native Messaging is unavailable in this browser.',
  native_disconnected: 'The BrowserPaw Native Host disconnected.',
  handshake_identity_mismatch: 'The local service did not match the BrowserPaw Native Host.',
  handshake_timeout: 'The BrowserPaw Native Host did not finish connecting.',
  protocol_incompatible:
    'The BrowserPaw extension and Native Host do not share a compatible protocol version.',
  protocol_invalid: 'The BrowserPaw Native Host sent invalid protocol negotiation metadata.',
  server_stopped: 'The BrowserPaw Native Host stopped.',
  manual_disconnect: 'The BrowserPaw Native Host was disconnected manually.',
};

export function useConnectionStatus() {
  const snapshot = ref<NativeConnectionStatus | null>();
  const status = computed(() =>
    !snapshot.value
      ? snapshot.value === null
        ? 'unavailable'
        : 'checking'
      : snapshot.value.connected && snapshot.value.serverStatus.isRunning
        ? 'online'
        : 'offline',
  );
  const issue = computed(() => snapshot.value?.serverStatus.issue);
  const reason = computed(() => {
    if (status.value === 'unavailable') return 'The extension background could not be reached.';
    if (status.value !== 'offline') return '';
    return issue.value && Object.hasOwn(ISSUE_MESSAGES, issue.value)
      ? ISSUE_MESSAGES[issue.value]
      : 'The BrowserPaw Native Host is not connected.';
  });
  const repairCommand = computed(() =>
    issue.value === 'host_missing' ? 'browserpaw setup' : 'browserpaw doctor --fix',
  );
  let revision = 0;
  let inFlight = false;
  let pollTimer: ReturnType<typeof setInterval>;

  async function refreshStatus() {
    if (inFlight) return;
    inFlight = true;
    const read = revision;
    let next: NativeConnectionStatus | null = null;
    try {
      const response = await chrome.runtime.sendMessage({
        type: BACKGROUND_MESSAGE_TYPES.GET_SERVER_STATUS,
      });
      if (response?.success === true) next = response;
    } catch {}
    if (!next) {
      try {
        const values = await chrome.storage.session.get(NATIVE_CONNECTION_STATUS_KEY);
        next = values[NATIVE_CONNECTION_STATUS_KEY] ?? null;
      } catch {}
    }
    if (read === revision) snapshot.value = next;
    inFlight = false;
  }

  function handleRuntimeMessage(
    message: { type?: string; payload?: NativeConnectionStatus },
    sender: chrome.runtime.MessageSender,
  ) {
    if (
      sender.id !== chrome.runtime.id ||
      sender.tab ||
      message?.type !== BACKGROUND_MESSAGE_TYPES.SERVER_STATUS_CHANGED ||
      !message.payload
    ) {
      return;
    }
    revision++;
    snapshot.value = message.payload;
  }

  function handleVisibilityChange() {
    if (!document.hidden) void refreshStatus();
  }

  onMounted(() => {
    chrome.runtime.onMessage.addListener(handleRuntimeMessage);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    void refreshStatus();
    pollTimer = setInterval(handleVisibilityChange, 15_000);
  });

  onUnmounted(() => {
    revision++;
    chrome.runtime.onMessage.removeListener(handleRuntimeMessage);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    clearInterval(pollTimer);
  });

  return { status, reason, repairCommand };
}
