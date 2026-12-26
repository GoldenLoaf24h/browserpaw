<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  MEDIA_TOOL_DESCRIPTORS,
  NativeMessageType,
  type MediaDependencyTool,
  type MediaInstallProgress,
  type MediaToolStatusItem,
  type MediaToolsStatusPayload,
} from 'chrome-mcp-shared';
import { useI18n } from '@/common/i18n';
import { callManagement } from '@/common/management-client';

const props = defineProps<{
  id: string;
  prompt?: boolean;
  tools?: MediaDependencyTool[];
}>();
const { t, language } = useI18n();
const availableTools = computed<MediaDependencyTool[]>(() =>
  props.tools?.length ? props.tools : ['yt-dlp'],
);
const selectedTools = ref<MediaDependencyTool[]>([]);
const installedTools = ref<Partial<Record<MediaDependencyTool, MediaToolStatusItem>>>({});
const phase = ref<'idle' | 'busy' | 'done'>('idle');
const activeInstallTool = ref<MediaDependencyTool | ''>('');
const showDetails = ref(false);
const progress = ref<MediaInstallProgress>();
const queuePosition = ref('');
const progressLabel = computed(() => {
  const current = progress.value;
  if (!current) return '';
  const stages = {
    checking: t('mediaChecking'),
    resolving: t('mediaResolving'),
    downloading: t('mediaDownloading'),
    installing: t('mediaInstalling'),
    verifying: t('mediaVerifying'),
  };
  return [
    queuePosition.value,
    MEDIA_TOOL_DESCRIPTORS[current.tool].label,
    current.installer,
    stages[current.stage],
  ]
    .filter(Boolean)
    .join(' · ');
});
const error = ref('');
const uninstallingTool = ref<MediaDependencyTool | ''>('');
const manualTool = ref<MediaDependencyTool | ''>('');
const manualCopied = ref(false);

function receiveProgress(
  message: { type?: string; payload?: MediaInstallProgress },
  sender: chrome.runtime.MessageSender,
) {
  if (
    sender.tab ||
    sender.id !== chrome.runtime.id ||
    message?.type !== NativeMessageType.MEDIA_INSTALL_PROGRESS
  )
    return;
  const state = message.payload;
  if (state && phase.value === 'busy' && state.tool === activeInstallTool.value)
    progress.value = state;
}

async function refreshMediaStatus() {
  const response = await callManagement<MediaToolsStatusPayload>('marketplace_media_status');
  if (response.ok && response.data?.tools && phase.value === 'idle') {
    const next: Partial<Record<MediaDependencyTool, MediaToolStatusItem>> = {};
    for (const item of response.data.tools) {
      next[item.tool] = item;
    }
    installedTools.value = next;
    selectedTools.value = selectedTools.value.filter((tool) => !next[tool]?.installed);
  }
}

onMounted(() => {
  chrome.runtime.onMessage.addListener(receiveProgress);
  void refreshMediaStatus();
});
onUnmounted(() => chrome.runtime.onMessage.removeListener(receiveProgress));

watch(
  availableTools,
  (next) => {
    selectedTools.value = selectedTools.value.filter((tool) => next.includes(tool));
    error.value = '';
    if (phase.value === 'done') phase.value = 'idle';
  },
  { immediate: true },
);

const uninstalledTools = computed(() =>
  availableTools.value.filter((tool) => !installedTools.value[tool]?.installed),
);
const allReady = computed(
  () => availableTools.value.length > 0 && uninstalledTools.value.length === 0,
);
const allSelected = computed(
  () =>
    uninstalledTools.value.length > 0 &&
    uninstalledTools.value.every((tool) => selectedTools.value.includes(tool)),
);

const descriptorList = computed(() =>
  availableTools.value.map((tool) => {
    const desc = MEDIA_TOOL_DESCRIPTORS[tool];
    const isZh = language.value === 'zh-CN';
    return {
      tool,
      label: desc.label,
      summary: isZh ? desc.summaryZh : desc.summary,
      whenNeeded: isZh ? desc.whenNeededZh : desc.whenNeeded,
      installed: installedTools.value[tool]?.installed === true,
    };
  }),
);

function toggleTool(tool: MediaDependencyTool) {
  if (phase.value === 'busy' || uninstallingTool.value) return;
  if (installedTools.value[tool]?.installed) {
    void uninstallTool(tool);
    return;
  }
  if (selectedTools.value.includes(tool)) {
    selectedTools.value = selectedTools.value.filter((item) => item !== tool);
  } else {
    selectedTools.value = [...selectedTools.value, tool];
  }
  if (phase.value === 'done') phase.value = 'idle';
}

const manualCommand = computed(() => {
  const tool = manualTool.value;
  if (!tool) return '';
  const status = installedTools.value[tool];
  if (tool === 'ffmpeg' && status?.source === 'winget')
    return 'winget uninstall --id Gyan.FFmpeg -e';
  if (tool === 'ffmpeg' && status?.source === 'python')
    return 'python -m pip uninstall -y imageio-ffmpeg';
  const moduleName = tool === 'gallery-dl' ? 'gallery_dl' : 'yt_dlp';
  return `python -m pip uninstall -y ${moduleName}`;
});
const uninstallingLabel = computed(() =>
  uninstallingTool.value ? MEDIA_TOOL_DESCRIPTORS[uninstallingTool.value].label : '',
);

async function copyManualCommand() {
  if (!manualCommand.value) return;
  try {
    await navigator.clipboard.writeText(manualCommand.value);
    manualCopied.value = true;
    window.setTimeout(() => {
      manualCopied.value = false;
    }, 1400);
  } catch {
    // The command remains visible for manual selection when clipboard access is unavailable.
  }
}

async function uninstallTool(tool: MediaDependencyTool) {
  if (uninstallingTool.value || phase.value === 'busy') return;
  if (!window.confirm(t('mediaUninstallConfirm', { tool: MEDIA_TOOL_DESCRIPTORS[tool].label })))
    return;
  uninstallingTool.value = tool;
  manualTool.value = '';
  manualCopied.value = false;
  error.value = '';
  const response = await callManagement<{
    installed: boolean;
    status?: MediaToolStatusItem;
  }>('marketplace_uninstall_media', {
    id: props.id,
    tool,
    confirm: true,
  });
  if (response.ok && response.data?.installed === false) {
    installedTools.value = {
      ...installedTools.value,
      [tool]: response.data.status ?? { tool, installed: false, source: 'missing' },
    };
    selectedTools.value = [...selectedTools.value, tool].filter(
      (item, index, list) => !installedTools.value[item]?.installed && list.indexOf(item) === index,
    );
  } else {
    manualTool.value = tool;
    error.value =
      response.error || t('mediaUninstallFailed', { tool: MEDIA_TOOL_DESCRIPTORS[tool].label });
  }
  uninstallingTool.value = '';
}

function toggleSelectAll() {
  if (phase.value === 'busy') return;
  selectedTools.value = allSelected.value ? [] : [...uninstalledTools.value];
  if (phase.value === 'done') phase.value = 'idle';
}

const installButtonLabel = computed(() => {
  if (phase.value === 'done' || allReady.value) return t('mediaReady');
  if (selectedTools.value.length === 1) {
    return t('mediaInstallTool', { tool: MEDIA_TOOL_DESCRIPTORS[selectedTools.value[0]].label });
  }
  return t('mediaInstallSelected', { count: selectedTools.value.length });
});

async function installSelected() {
  const queue = selectedTools.value.filter((tool) => !installedTools.value[tool]?.installed);
  if (!queue.length || phase.value === 'busy') return;
  phase.value = 'busy';
  error.value = '';
  manualTool.value = '';
  for (const [index, tool] of queue.entries()) {
    activeInstallTool.value = tool;
    queuePosition.value = queue.length > 1 ? `${index + 1}/${queue.length}` : '';
    progress.value = { tool, stage: 'checking' };
    const response = await callManagement<{
      installed: boolean;
      status?: MediaToolStatusItem;
    }>('marketplace_install_media', {
      id: props.id,
      tool,
      confirm: true,
    });
    if (response.ok && response.data?.installed && response.data.status?.installed) {
      installedTools.value = {
        ...installedTools.value,
        [tool]: response.data.status,
      };
      selectedTools.value = selectedTools.value.filter((item) => item !== tool);
    } else {
      phase.value = 'idle';
      activeInstallTool.value = '';
      error.value =
        response.code === 'media_install_failed'
          ? t('mediaVerifyFailed', { tool })
          : response.error || t('installFailed');
      return;
    }
  }

  activeInstallTool.value = '';
  phase.value = 'done';
}
</script>

<template>
  <div class="media-tools" :class="{ prompt }">
    <div class="media-head">
      <p :role="prompt ? 'status' : undefined">{{ t('mediaSelectOptional') }}</p>
      <button
        type="button"
        class="media-learn-btn learn-hover-btn"
        :aria-expanded="showDetails"
        @click="showDetails = !showDetails"
      >
        <span>{{ showDetails ? t('mediaHideDetails') : t('mediaLearnMore') }}</span>
        <span class="learn-arrow" aria-hidden="true">
          <svg
            viewBox="0 0 14 14"
            width="12"
            height="12"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path class="learn-arrow-shaft" d="M2.5 7h8.5" />
            <path class="learn-arrow-top" d="M7.5 3.5L11 7" />
            <path class="learn-arrow-bottom" d="M7.5 10.5L11 7" />
          </svg>
        </span>
      </button>
    </div>

    <div class="card-resize-disclosure" :data-open="showDetails" :inert="!showDetails">
      <div class="card-resize-inner">
        <ul class="media-compare-list">
          <li v-for="item in descriptorList" :key="item.tool" class="media-compare-item">
            <div class="media-compare-head">
              <strong>{{ item.label }}</strong>
              <span class="media-compare-summary">{{ item.summary }}</span>
            </div>
            <small>{{ item.whenNeeded }}</small>
          </li>
        </ul>
      </div>
    </div>

    <div class="tool-selector" role="group" :aria-label="t('mediaSelectOptional')">
      <button
        v-for="item in descriptorList"
        :key="item.tool"
        type="button"
        class="tool-chip"
        :class="{
          active: selectedTools.includes(item.tool),
          ready: item.installed,
        }"
        :aria-pressed="item.installed || selectedTools.includes(item.tool)"
        :aria-label="
          item.installed
            ? `${item.label} · ${t('mediaUninstall')}`
            : `${item.label} · ${t('mediaSelectOptional')}`
        "
        :title="item.installed ? t('mediaUninstall') : undefined"
        :disabled="phase === 'busy' || Boolean(uninstallingTool)"
        @click="toggleTool(item.tool)"
      >
        <i-lucide-check
          v-if="item.installed || selectedTools.includes(item.tool)"
          aria-hidden="true"
        />
        <span>{{ item.label }}</span>
        <em v-if="item.installed" class="tool-installed-tag">
          {{ t('mediaInstalledBadge') }}
        </em>
      </button>
      <button
        v-if="uninstalledTools.length > 1"
        type="button"
        class="tool-select-all"
        :disabled="phase === 'busy'"
        @click="toggleSelectAll"
      >
        {{ allSelected ? t('mediaClearSelection') : t('mediaSelectAll') }}
      </button>
    </div>

    <div
      v-if="
        (allReady && phase !== 'done' && !uninstallingTool) ||
        selectedTools.length > 0 ||
        phase !== 'idle' ||
        uninstallingTool
      "
      class="media-footer"
    >
      <span
        v-if="allReady && phase !== 'done' && !uninstallingTool"
        class="media-ready-pill pop-in-text"
        role="status"
      >
        <i-lucide-check aria-hidden="true" />
        {{ t('mediaAllReady') }}
      </span>
      <button
        v-else-if="selectedTools.length > 0 || phase !== 'idle' || uninstallingTool"
        type="button"
        class="tool-pill"
        :data-phase="phase"
        :disabled="phase !== 'idle' || selectedTools.length === 0 || Boolean(uninstallingTool)"
        @click="installSelected"
      >
        <template v-if="uninstallingTool">
          <span class="tool-stage" role="status">
            {{ t('mediaUninstalling', { tool: uninstallingLabel }) }}
          </span>
        </template>
        <template v-else-if="phase === 'busy'">
          <span
            v-if="progress?.percent !== undefined"
            class="tool-progress"
            role="progressbar"
            :aria-label="progressLabel"
            :aria-valuenow="progress.percent"
            :style="{ transform: `scaleX(${progress.percent / 100})` }"
          ></span>
          <span class="tool-stage" role="status">{{ progressLabel }}</span>
          <span v-if="progress?.percent !== undefined" class="tool-percent"
            >{{ progress.percent }}%</span
          >
        </template>
        <template v-else>
          <i-lucide-check v-if="phase === 'done'" aria-hidden="true" />
          <span class="pop-in-text" :key="installButtonLabel">{{ installButtonLabel }}</span>
        </template>
      </button>
    </div>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <div v-if="manualTool && manualCommand" class="media-recovery" role="region">
      <p>{{ t('mediaUninstallGuide') }}</p>
      <div class="media-recovery-command">
        <code>{{ manualCommand }}</code>
        <button type="button" class="secondary-button small" @click="copyManualCommand">
          <Transition name="icon-swap" mode="out-in">
            <i-lucide-check v-if="manualCopied" key="ok" aria-hidden="true" />
            <i-lucide-copy v-else key="cp" aria-hidden="true" />
          </Transition>
          {{ manualCopied ? t('copied') : t('copyCommand') }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.media-tools {
  display: grid;
  gap: var(--space-2);
  align-items: center;
  color: var(--ink-secondary);
  padding: var(--space-3);
  border: 1px solid var(--line);
  border-radius: var(--r-control);
  background: var(--surface-sunken);
  font-size: var(--text-xs);
  transition: background-color var(--duration-fast) var(--ease-out);
}
.prompt {
  background: var(--accent-tint);
}
.media-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-2);
}
.media-head p {
  line-height: 1.45;
}
.media-learn-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--r-pill);
  background: var(--surface-raised);
  color: var(--accent-text);
  font-size: 11px;
  font-weight: var(--weight-semibold);
  cursor: pointer;
}
.media-compare-list {
  list-style: none;
  margin: 2px 0 4px;
  padding: var(--space-2) var(--space-3);
  display: grid;
  gap: var(--space-2);
  border-radius: var(--r-chip);
  background: var(--surface-raised);
  border: 1px solid var(--line);
}
.media-compare-item {
  display: grid;
  gap: 2px;
}
.media-compare-item + .media-compare-item {
  padding-top: var(--space-2);
  border-top: 1px solid var(--line);
}
.media-compare-head {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
}
.media-compare-head strong {
  color: var(--ink);
  font-size: 11px;
}
.media-compare-summary {
  color: var(--ink-secondary);
  font-size: 11px;
}
.media-compare-item small {
  color: var(--ink-tertiary);
  font-size: 11px;
  line-height: 1.4;
}
.tool-selector {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.tool-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 10px;
  border-radius: var(--r-pill);
  border: 1px solid var(--line-strong);
  background: var(--surface-raised);
  color: var(--ink-secondary);
  font-size: 11px;
  font-weight: var(--weight-medium);
  cursor: pointer;
  transition:
    border-color var(--duration-fast) var(--ease-out),
    background-color var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out),
    transform var(--duration-press, 110ms) var(--ease-smooth-out);
}
.tool-chip:active:not(:disabled) {
  transform: scale(0.96);
}
.tool-chip.active {
  border-color: var(--accent);
  background: var(--accent-tint);
  color: var(--accent-text);
  font-weight: var(--weight-semibold);
}
.tool-chip.ready {
  border-color: color-mix(in srgb, var(--success-fill) 35%, transparent);
  background: var(--success-tint);
  color: var(--success-text);
  cursor: pointer;
}
.tool-chip.ready:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--danger-fill) 42%, var(--line));
  background: var(--danger-tint);
  color: var(--danger-text);
}
.tool-installed-tag {
  font-style: normal;
  font-size: 10px;
  opacity: 0.85;
}
.tool-select-all {
  border: 0;
  background: transparent;
  color: var(--accent-text);
  font-size: 11px;
  font-weight: var(--weight-medium);
  padding: 2px 6px;
  border-radius: var(--r-chip);
  cursor: pointer;
}
.tool-select-all:hover:not(:disabled) {
  background: var(--accent-tint);
}
.media-footer {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 28px;
}
.media-ready-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border-radius: var(--r-pill);
  background: var(--success-tint);
  color: var(--success-text);
  font-size: 11px;
  font-weight: var(--weight-semibold);
}
.tool-pill {
  border: 0;
  padding: 0 14px;
  display: flex;
  justify-content: center;
  align-items: center;
  gap: var(--space-1);
  background: var(--accent);
  color: white;
  overflow: hidden;
  width: min(192px, 100%);
  height: 32px;
  font-weight: var(--weight-semibold);
  border-radius: var(--r-pill);
  transition:
    width var(--duration-medium) var(--ease-bounce),
    height var(--duration-fast) var(--ease-bounce),
    background-color var(--duration-fast) var(--ease-out);
}
.tool-pill:disabled {
  opacity: 1;
}
[data-phase='busy'] {
  position: relative;
  width: 100%;
  justify-content: space-between;
  color: var(--accent-text);
  background: var(--accent-tint-strong);
}
.tool-stage,
.tool-percent {
  position: relative;
  font-variant-numeric: tabular-nums;
  font-size: var(--text-xs);
}
.tool-progress {
  position: absolute;
  inset: 0;
  transform-origin: left;
  opacity: 0.16;
  background: var(--accent);
}
.media-recovery {
  display: grid;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid color-mix(in srgb, var(--warning-fill) 35%, var(--line));
  border-radius: var(--r-control);
  background: var(--warning-tint);
  color: var(--warning-text);
}
.media-recovery-command {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}
.media-recovery-command code {
  min-width: 0;
  flex: 1;
  overflow-x: auto;
  padding: 5px 7px;
  border-radius: var(--r-chip);
  background: var(--surface-raised);
  color: var(--ink);
  font-size: 11px;
  white-space: nowrap;
}
[data-phase='done'] {
  width: 116px;
  color: var(--success-text);
  background: var(--success-tint);
}
@media (prefers-reduced-motion: no-preference) {
  .tool-progress {
    transition: transform 120ms linear;
  }
}
</style>
