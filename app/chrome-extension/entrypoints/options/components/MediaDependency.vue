<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from '@/common/i18n';
import { callManagement } from '@/common/management-client';

const props = defineProps<{ id: string; prompt?: boolean }>();
const { t } = useI18n();
const phase = ref<'idle' | 'busy' | 'done'>('idle');
const error = ref('');

async function install() {
  if (phase.value !== 'idle') return;
  phase.value = 'busy';
  error.value = '';
  const response = await callManagement<{ installed: boolean }>('marketplace_install_media', {
    id: props.id,
    confirm: true,
  });
  if (response.ok && response.data?.installed) phase.value = 'done';
  else {
    phase.value = 'idle';
    error.value = response.error || t('installFailed');
  }
}
</script>

<template>
  <div class="media-tools" :class="{ prompt }">
    <p :role="prompt ? 'status' : undefined">{{ t('mediaExport') }}</p>
    <button
      type="button"
      class="tool-pill"
      :data-phase="phase"
      :disabled="phase !== 'idle'"
      @click="install"
    >
      <span v-if="phase === 'busy'" role="progressbar" :aria-label="t('mediaInstalling')"></span>
      <template v-else>
        <i-lucide-check v-if="phase === 'done'" aria-hidden="true" />
        {{ t(phase === 'done' ? 'mediaReady' : 'mediaInstall') }}
      </template>
    </button>
    <code v-if="phase === 'done'" role="status"
      >python -m yt_dlp --skip-download --write-subs "URL"</code
    >
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.media-tools {
  display: grid;
  gap: var(--space-2);
  align-items: center;
  grid-template-rows: auto 32px;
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
  width: min(150px, 100%);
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
