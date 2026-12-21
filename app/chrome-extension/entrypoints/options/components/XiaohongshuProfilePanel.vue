<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import SettingsSelect from './SettingsSelect.vue';
import { useOptionsCenterContext } from '../composables/useOptionsCenter';

const {
  t,
  chromeProfiles,
  selectedProfiles,
  profilesLoading,
  profilesSaving,
  profilesError,
  xhsHandoff,
  xhsHandoffLoading,
  localManagementStatus,
  loadChromeProfiles,
  savePluginProfile,
  loadXhsHandoff,
  dismissXhsHandoff,
} = useOptionsCenterContext();

const draftProfile = ref('');
const savedSelection = computed(() => selectedProfiles.value.xiaohongshu ?? null);

watch(
  savedSelection,
  (next) => {
    draftProfile.value = next?.profileDirectory ?? '';
  },
  { immediate: true },
);

const profileChoices = computed(() => {
  const base: Array<{ value: string; label: string; badge?: string }> = [
    { value: '', label: t('xhsProfileUnset') },
  ];
  for (const profile of chromeProfiles.value) {
    if (!profile.exists) continue;
    base.push({
      value: profile.directory,
      label: `${profile.displayName} (${profile.directory})`,
      ...(profile.emailHint ? { badge: profile.emailHint } : {}),
    });
  }
  return base;
});

const hasChanges = computed(
  () => draftProfile.value !== (savedSelection.value?.profileDirectory ?? ''),
);

async function refreshAll() {
  await Promise.all([loadChromeProfiles(), loadXhsHandoff()]);
}

async function handleSave() {
  await savePluginProfile('xiaohongshu', draftProfile.value || null);
}

async function handleClear() {
  draftProfile.value = '';
  await savePluginProfile('xiaohongshu', null);
}

function safeHttpUrl(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function openLocalManageUrl(event: MouseEvent, raw?: string | null) {
  const safe = safeHttpUrl(raw);
  if (!safe) {
    event.preventDefault();
    return;
  }
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }
  if (typeof chrome !== 'undefined' && typeof chrome.tabs?.create === 'function') {
    event.preventDefault();
    void chrome.tabs.create({ url: safe });
  }
}

onMounted(() => {
  void refreshAll();
});
</script>

<template>
  <section class="xhs-profile-panel" aria-labelledby="xhs-profile-panel-title">
    <div class="xhs-profile-head">
      <div>
        <h3 id="xhs-profile-panel-title">{{ t('xhsProfileHeading') }}</h3>
        <p class="muted-copy">{{ t('xhsProfileHint') }}</p>
      </div>
      <button
        type="button"
        class="secondary-button small"
        :disabled="profilesLoading || xhsHandoffLoading"
        @click="refreshAll"
      >
        {{ t('xhsProfileRefresh') }}
      </button>
    </div>

    <div class="xhs-profile-controls">
      <SettingsSelect
        id="xhs-chrome-profile-select"
        v-model="draftProfile"
        :label="t('xhsProfileSelectLabel')"
        :options="profileChoices"
        :disabled="profilesLoading || profilesSaving"
      />
      <div class="xhs-profile-actions">
        <button
          type="button"
          class="primary-button small"
          :disabled="profilesSaving || !hasChanges"
          @click="handleSave"
        >
          {{ t('xhsProfileSave') }}
        </button>
        <button
          v-if="savedSelection"
          type="button"
          class="secondary-button small"
          :disabled="profilesSaving"
          @click="handleClear"
        >
          {{ t('xhsProfileClear') }}
        </button>
        <a
          v-if="safeHttpUrl(localManagementStatus?.manageUrl)"
          class="secondary-button small"
          :href="safeHttpUrl(localManagementStatus?.manageUrl)"
          target="_blank"
          rel="noopener noreferrer"
          @click="openLocalManageUrl($event, localManagementStatus?.manageUrl)"
        >
          {{ t('xhsHandoffOpenLocal') }}
        </a>
      </div>
    </div>

    <p v-if="!profilesLoading && chromeProfiles.length === 0" class="muted-copy">
      {{ t('xhsProfileEmptyList') }}
    </p>
    <p v-if="profilesError" class="form-error" role="alert">{{ profilesError }}</p>

    <div v-if="xhsHandoff" class="xhs-handoff-box">
      <div class="xhs-handoff-meta">
        <strong>{{ t('xhsHandoffTitle') }}</strong>
        <span class="trust-pill" data-tone="accent">{{ xhsHandoff.state }}</span>
        <span class="trust-pill" data-tone="neutral">
          {{ xhsHandoff.profileName }} ({{ xhsHandoff.profileDirectory }})
        </span>
      </div>
      <p class="muted-copy">{{ xhsHandoff.recoveryMessage }}</p>
      <p class="muted-copy xhs-privacy-note">{{ t('xhsHandoffPrivacyNote') }}</p>
      <img
        v-if="xhsHandoff.qrImageDataUrl && xhsHandoff.qrImageDataUrl.startsWith('data:image/')"
        class="xhs-qr-image"
        :src="xhsHandoff.qrImageDataUrl"
        alt="Xiaohongshu login QR crop"
      />
      <div class="xhs-profile-actions">
        <button
          type="button"
          class="text-button danger small"
          @click="dismissXhsHandoff(xhsHandoff.handoffId)"
        >
          {{ t('xhsHandoffDismiss') }}
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.xhs-profile-panel {
  display: grid;
  gap: 12px;
  padding: 14px 16px;
  border-radius: var(--r-control);
  border: 1px solid var(--line);
  background: var(--surface-sunken);
}

.xhs-profile-panel .secondary-button {
  background: var(--surface-raised);
  border-color: var(--line);
}

@media (hover: hover) and (pointer: fine) {
  .xhs-profile-panel .secondary-button:hover:not(:disabled) {
    border-color: var(--line-strong);
  }
}

.xhs-profile-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.xhs-profile-head h3 {
  margin: 0 0 4px;
  font-size: 14px;
}

.xhs-profile-controls {
  display: grid;
  gap: 10px;
}

.xhs-profile-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.xhs-handoff-box {
  display: grid;
  gap: 8px;
  padding: 12px;
  border-radius: var(--r-chip);
  border: 1px solid var(--line);
  background: var(--surface-raised);
}

.xhs-handoff-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.xhs-privacy-note {
  font-size: 12px;
}

.xhs-qr-image {
  width: 184px;
  height: 184px;
  object-fit: contain;
  border-radius: var(--r-chip);
  border: 1px solid var(--line);
  background: #ffffff;
  padding: 8px;
}

@media (prefers-reduced-motion: reduce) {
  .xhs-profile-panel,
  .xhs-handoff-box {
    transition: none;
  }
}
</style>
