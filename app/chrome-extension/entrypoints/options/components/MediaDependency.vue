<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { MediaDependencyTool } from 'chrome-mcp-shared';
import { useI18n } from '@/common/i18n';
import { callManagement } from '@/common/management-client';

const props = defineProps<{
  id: string;
  prompt?: boolean;
  tools?: MediaDependencyTool[];
}>();
const { t } = useI18n();
const availableTools = computed<MediaDependencyTool[]>(() =>
  props.tools?.length ? props.tools : ['yt-dlp'],
);
const selectedTool = ref<MediaDependencyTool>(availableTools.value[0]);
const phases = ref<Partial<Record<MediaDependencyTool, 'idle' | 'busy' | 'done'>>>({});
const commands = ref<Partial<Record<MediaDependencyTool, string>>>({});
const error = ref('');

watch(
  availableTools,
  (next) => {
    if (!next.includes(selectedTool.value)) selectedTool.value = next[0];
  },
  { immediate: true },
);

const phase = computed(() => phases.value[selectedTool.value] ?? 'idle');
const commandHint = computed(() => {
  if (commands.value[selectedTool.value]) return commands.value[selectedTool.value]!;
  if (selectedTool.value === 'ffmpeg') return 'ffmpeg -i "STREAM_URL" -c copy output.mp4';
  if (selectedTool.value === 'gallery-dl') return 'python -m gallery_dl "URL"';
  return 'python -m yt_dlp --skip-download --write-subs "URL"';
});

async function install() {
  const tool = selectedTool.value;
  if ((phases.value[tool] ?? 'idle') !== 'idle') return;
  phases.value = { ...phases.value, [tool]: 'busy' };
  error.value = '';
  const response = await callManagement<{ installed: boolean; command?: string }>(
    'marketplace_install_media',
    {
      id: props.id,
      tool,
      confirm: true,
    },
  );
  if (response.ok && response.data?.installed) {
    phases.value = { ...phases.value, [tool]: 'done' };
    if (response.data.command) {
      commands.value = { ...commands.value, [tool]: response.data.command };
    }
  } else {
    phases.value = { ...phases.value, [tool]: 'idle' };
    error.value = response.error || t('installFailed');
  }
}
</script>

<template>
  <div class="media-tools" :class="{ prompt }">
    <p :role="prompt ? 'status' : undefined">{{ t('mediaExport') }}</p>
    <div v-if="availableTools.length > 1" class="tool-selector" role="tablist">
      <button
        v-for="tool in availableTools"
        :key="tool"
        type="button"
        role="tab"
        class="tool-chip"
        :class="{ active: selectedTool === tool, ready: phases[tool] === 'done' }"
        :aria-selected="selectedTool === tool"
        @click="selectedTool = tool"
      >
        <i-lucide-check v-if="phases[tool] === 'done'" aria-hidden="true" />
        {{ tool }}
      </button>
    </div>
    <button
      type="button"
      class="tool-pill"
      :data-phase="phase"
      :disabled="phase !== 'idle'"
      @click="install"
    >
      <span
        v-if="phase === 'busy'"
        role="progressbar"
        :aria-label="t('mediaInstallingTool', { tool: selectedTool })"
      ></span>
      <template v-else>
        <i-lucide-check v-if="phase === 'done'" aria-hidden="true" />
        {{ phase === 'done' ? t('mediaReady') : t('mediaInstallTool', { tool: selectedTool }) }}
      </template>
    </button>
    <code v-if="phase === 'done'" role="status">{{ commandHint }}</code>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.media-tools {
  display: grid;
  gap: var(--space-2);
  align-items: center;
  color: var(--ink-secondary);
  padding: var(--space-3);
  border-radius: var(--r-control);
  background: var(--surface-sunken);
  font-size: var(--text-xs);
  transition: background-color var(--duration-fast) var(--ease-out);
}
.prompt {
  background: var(--accent-tint);
}
.tool-selector {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.tool-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 9px;
  border-radius: var(--r-pill);
  border: 1px solid var(--line-soft);
  background: var(--surface-raised);
  color: var(--ink-secondary);
  font-size: 11px;
  font-weight: var(--weight-medium);
  cursor: pointer;
  transition:
    border-color var(--duration-fast) var(--ease-out),
    background-color var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out);
}
.tool-chip.active {
  border-color: var(--accent);
  background: var(--accent-tint);
  color: var(--accent-text);
}
.tool-chip.ready {
  color: var(--success-text);
}
.tool-pill {
  border: 0;
  padding: 0;
  display: flex;
  justify-content: center;
  align-items: center;
  gap: var(--space-1);
  background: var(--accent);
  color: white;
  overflow: hidden;
  width: min(168px, 100%);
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
  height: 8px;
  width: 100%;
  background: var(--accent-tint-strong);
}
[data-phase='busy'] span {
  width: 44%;
  height: 100%;
  background: var(--accent);
  border-radius: inherit;
}
[data-phase='done'] {
  width: 108px;
  color: var(--success-text);
  background: var(--success-tint);
}
@media (prefers-reduced-motion: no-preference) {
  [data-phase='busy'] span {
    animation: progress var(--duration-scan) var(--ease-in-out) infinite alternate;
  }
}
@keyframes progress {
  from {
    transform: translateX(-65%);
  }
  to {
    transform: translateX(65%);
  }
}
</style>
