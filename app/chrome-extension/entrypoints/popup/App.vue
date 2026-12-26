<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { GITHUB_REPO_URL } from 'chrome-mcp-shared';
import { readAgentControl } from '@/common/agent-policy';
import { useConnectionStatus } from '@/common/connection-status';
import { useI18n } from '@/common/i18n';
import { checkExtensionVersionUpdate } from '@/utils/version-checker';

declare const __BROWSERPAW_BUILD_ID__: string;
declare const __BROWSERPAW_CWS_BUILD__: boolean;

const buildId = __BROWSERPAW_BUILD_ID__;
const manifest = chrome.runtime.getManifest();
const version = manifest.version_name ?? manifest.version;
const DEFAULT_RELEASE_URL = GITHUB_REPO_URL + '/releases/latest';
const releaseUrl = ref(DEFAULT_RELEASE_URL);
const cursorIconUrl = chrome.runtime.getURL('images/cursor-chat.png');
const { t } = useI18n();

const statusLabels = computed(() => ({
  checking: t('popupStatusChecking'),
  online: t('popupStatusOnline'),
  offline: t('popupStatusOffline'),
  unavailable: t('popupStatusUnavailable'),
}));
const cursorOptions = computed(
  () =>
    [
      { value: 'off', label: t('cursorOff') },
      { value: 'auto', label: t('cursorAuto') },
      { value: 'always', label: t('cursorAlways') },
    ] as const,
);
const windowOptions = computed(
  () =>
    [
      { value: 'tab', label: t('windowTab') },
      { value: 'window', label: t('windowWindow') },
    ] as const,
);

type CursorMode = 'off' | 'auto' | 'always';
type WindowMode = 'tab' | 'window';
type Preferences = {
  agentControlEnabled: boolean;
  agentCursorMode: CursorMode;
  agentWindowMode: WindowMode;
};
type AgentControl = Awaited<ReturnType<typeof readAgentControl>>;

const { status, reason, repairCommand } = useConnectionStatus();
const copyMessage = ref('');
const preferences = ref<(Preferences & AgentControl) | null>();
const saving = ref(false);
const saveFailed = ref(false);
const controlsDisabled = computed(() => !preferences.value || saving.value);
const hasUpdate = ref(false);
// Stay still until the stored state is painted, so indicators do not slide in from defaults.
const settled = ref(false);
let preferencesRead = 0;
let settleTimer: ReturnType<typeof setTimeout> | undefined;
let copyResetTimer: ReturnType<typeof setTimeout> | undefined;

async function copyRepairCommand() {
  try {
    await navigator.clipboard.writeText(repairCommand.value);
    copyMessage.value = t('copiedCommand');
  } catch {
    copyMessage.value = t('selectCommand');
  }
  if (copyResetTimer !== undefined) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    copyResetTimer = undefined;
    copyMessage.value = '';
  }, 1800);
}

async function readPreferences() {
  const read = ++preferencesRead;
  try {
    const [control, local] = await Promise.all([
      readAgentControl(),
      chrome.storage.local.get(['agentCursorMode', 'agentWindowMode']),
    ]);
    if (read !== preferencesRead) return;
    preferences.value = {
      ...control,
      agentControlEnabled: !control.sessionPaused && !control.persistentPaused,
      agentCursorMode:
        local.agentCursorMode === 'off' || local.agentCursorMode === 'auto'
          ? local.agentCursorMode
          : 'always',
      agentWindowMode: local.agentWindowMode === 'window' ? 'window' : 'tab',
    };
  } catch {
    if (read === preferencesRead) preferences.value = null;
  }
}

async function savePreference<Key extends keyof Preferences>(key: Key, value: Preferences[Key]) {
  if (controlsDisabled.value || preferences.value?.[key] === value) return;
  if (key === 'agentControlEnabled' && preferences.value?.persistentPaused) return;
  saving.value = true;
  saveFailed.value = false;
  const storage = key === 'agentControlEnabled' ? chrome.storage.session : chrome.storage.local;
  try {
    await storage.set({ [key]: value });
  } catch {
    saveFailed.value = true;
  } finally {
    await readPreferences();
    saving.value = false;
  }
}

function handleStorageChange(changes: Record<string, chrome.storage.StorageChange>, area: string) {
  if (
    (area === 'session' && changes.agentControlEnabled) ||
    (area === 'local' &&
      (changes.agentCursorMode ||
        changes.agentWindowMode ||
        changes.agentPausePersistent ||
        changes.agentSitePolicy))
  ) {
    void readPreferences();
  }
}

function resolveReleaseUrl(candidate?: string): string {
  if (typeof candidate === 'string' && candidate.startsWith(`${GITHUB_REPO_URL}/releases/`)) {
    return candidate;
  }
  return DEFAULT_RELEASE_URL;
}

async function checkForUpdate() {
  if (__BROWSERPAW_CWS_BUILD__ || chrome.runtime.getManifest().update_url) {
    hasUpdate.value = false;
    releaseUrl.value = DEFAULT_RELEASE_URL;
    return;
  }
  try {
    const result = await checkExtensionVersionUpdate();
    hasUpdate.value = result.hasUpdate;
    releaseUrl.value = result.hasUpdate
      ? resolveReleaseUrl(result.releaseUrl)
      : DEFAULT_RELEASE_URL;
  } catch {
    hasUpdate.value = false;
    releaseUrl.value = DEFAULT_RELEASE_URL;
  }
}

onMounted(() => {
  settleTimer = setTimeout(() => {
    settleTimer = undefined;
    settled.value = true;
  }, 80);
  chrome.storage.onChanged.addListener(handleStorageChange);
  void readPreferences();
  void checkForUpdate();
});

onUnmounted(() => {
  chrome.storage.onChanged.removeListener(handleStorageChange);
  if (settleTimer !== undefined) {
    clearTimeout(settleTimer);
    settleTimer = undefined;
  }
  if (copyResetTimer !== undefined) {
    clearTimeout(copyResetTimer);
    copyResetTimer = undefined;
  }
});
</script>

<template>
  <main class="popup-shell" :class="{ settled }" :data-build-id="buildId">
    <header class="header">
      <h1>{{ t('appName') }}</h1>
      <span class="connection" :class="status" role="status">{{ statusLabels[status] }}</span>
    </header>

    <section v-if="reason" class="connection-help" :aria-label="t('connectionHelp')">
      <p role="status">{{ reason }}</p>
      <code>{{ repairCommand }}</code>
      <div class="help-actions">
        <button
          type="button"
          class="copy-btn"
          :class="{ copied: Boolean(copyMessage) }"
          aria-live="polite"
          @click="copyRepairCommand"
        >
          {{ copyMessage || t('copyCommand') }}
        </button>
        <a href="/options.html" target="_blank" rel="noopener noreferrer">{{ t('setupGuide') }}</a>
      </div>
    </section>

    <fieldset
      class="controls"
      :aria-label="t('browserSettings')"
      :class="{ pending: !preferences }"
      :disabled="controlsDisabled"
    >
      <div class="row">
        <span id="agent-control" class="label">{{ t('agentControl') }}</span>
        <button
          type="button"
          class="switch"
          :class="{ active: preferences?.agentControlEnabled }"
          role="switch"
          aria-labelledby="agent-control"
          :aria-checked="preferences?.agentControlEnabled"
          :aria-describedby="
            preferences?.agentControlEnabled === false ? 'pause-status' : undefined
          "
          :disabled="preferences?.persistentPaused"
          @click="savePreference('agentControlEnabled', !preferences?.agentControlEnabled)"
        >
          <span class="knob"></span>
        </button>
      </div>

      <div
        v-if="preferences?.agentControlEnabled === false"
        id="pause-status"
        class="pause-note"
        role="status"
      >
        <template v-if="preferences.persistentPaused">
          {{ t('pausePersistent') }}
          <a href="/options.html#agent-control-settings" target="_blank" rel="noopener noreferrer">
            {{ t('managePause') }}
          </a>
        </template>
        <template v-else>{{ t('pausedSession') }}</template>
      </div>

      <div class="mode-row">
        <div class="mode-header">
          <span id="cursor-mode" class="label">{{ t('agentCursor') }}</span>
          <img class="cursor-hint" :src="cursorIconUrl" alt="" :title="t('cursorHint')" />
        </div>
        <div class="segments" role="group" :aria-labelledby="'cursor-mode'">
          <span
            class="indicator three"
            :class="preferences?.agentCursorMode ?? 'always'"
            aria-hidden="true"
          ></span>
          <button
            v-for="option in cursorOptions"
            :key="option.value"
            type="button"
            :aria-pressed="preferences?.agentCursorMode === option.value"
            @click="savePreference('agentCursorMode', option.value)"
          >
            {{ option.label }}
          </button>
        </div>
      </div>

      <div class="mode-row">
        <div class="mode-header">
          <span id="window-mode" class="label">{{ t('windowMode') }}</span>
          <span class="info" :title="t('windowHint')">i</span>
        </div>
        <div class="segments" role="group" :aria-labelledby="'window-mode'">
          <span
            class="indicator two"
            :class="preferences?.agentWindowMode ?? 'tab'"
            aria-hidden="true"
          ></span>
          <button
            v-for="option in windowOptions"
            :key="option.value"
            type="button"
            :aria-pressed="preferences?.agentWindowMode === option.value"
            @click="savePreference('agentWindowMode', option.value)"
          >
            {{ option.label }}
          </button>
        </div>
      </div>
    </fieldset>

    <p v-if="saveFailed || preferences === null" class="error" role="alert">
      {{ saveFailed ? t('saveFailed') : t('settingsUnavailable') }}
    </p>

    <footer class="footer">
      <a
        class="repo"
        :href="GITHUB_REPO_URL"
        target="_blank"
        rel="noopener noreferrer"
        :title="t('starGithub')"
        :aria-label="t('starGithub')"
      >
        <i-lucide-github aria-hidden="true" />
        <i-lucide-star class="star" aria-hidden="true" />
      </a>
      <a
        v-if="hasUpdate"
        class="version update"
        :href="releaseUrl"
        target="_blank"
        rel="noopener noreferrer"
        :title="t('updateAvailable')"
        :aria-label="'v' + version + ' · ' + t('updateAvailable')"
        >v{{ version }}</a
      >
      <span v-else class="version">v{{ version }}</span>
      <a
        class="settings-btn"
        href="/options.html"
        target="_blank"
        rel="noopener noreferrer"
        :aria-label="t('settings')"
        :title="t('settings')"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M4 7h10M18 7h2M4 17h2M10 17h10" />
          <circle cx="16" cy="7" r="2.2" />
          <circle cx="8" cy="17" r="2.2" />
        </svg>
      </a>
    </footer>
  </main>
</template>
