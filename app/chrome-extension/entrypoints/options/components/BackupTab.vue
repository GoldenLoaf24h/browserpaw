<script setup lang="ts">
import { ref } from 'vue';
import type { CapabilityStableSource } from 'chrome-mcp-shared';
import { useOptionsCenterContext } from '../composables/useOptionsCenter';

const {
  t,
  backupBusy,
  exportBackup,
  dragActive,
  handleDrop,
  backupInput,
  handleFileInput,
  backupFileName,
  backupText,
  previewBackup,
  backupPreview,
  confirmBackupImport,
  formatEventTime,
  backupNotice,
  backupResult,
} = useOptionsCenterContext();

const dragDepth = ref(0);

function sourceLabelFor(source: CapabilityStableSource): string {
  if (source === 'official') return t('sourceLabelOfficial');
  if (source === 'learned') return t('sourceLabelLearned');
  if (source === 'reviewed-third-party') return t('sourceLabelReviewedThirdParty');
  if (source === 'imported-third-party') return t('sourceLabelImportedThirdParty');
  return t('sourceLabelCustom');
}

function onDragEnter() {
  dragDepth.value += 1;
  dragActive.value = true;
}

function onDragOver() {
  if (!dragActive.value) dragActive.value = true;
}

function onDragLeave() {
  dragDepth.value = Math.max(0, dragDepth.value - 1);
  if (dragDepth.value === 0) dragActive.value = false;
}

function onDrop(event: DragEvent) {
  dragDepth.value = 0;
  handleDrop(event);
}
</script>

<template>
  <section class="backup-grid">
    <section class="surface-card">
      <div class="card-heading">
        <div>
          <h2>{{ t('backupExportTitle') }}</h2>
        </div>
        <span class="visual-chip accented">{{ t('backupFormatVersion', { version: 2 }) }}</span>
      </div>
      <div class="snapshot-manifest" aria-hidden="true">
        <div class="manifest-item"
          ><i-lucide-sliders-horizontal /><span>{{ t('snapshotSettings') }}</span></div
        >
        <div class="manifest-item"
          ><i-lucide-shield-check /><span>{{ t('snapshotPolicy') }}</span></div
        >
        <div class="manifest-item"
          ><i-lucide-box /><span>{{ t('snapshotSkills') }}</span></div
        >
        <div class="manifest-item"
          ><i-lucide-layers /><span>{{ t('snapshotRecipes') }}</span></div
        >
      </div>
      <div class="backup-shield-note">
        <i-lucide-shield aria-hidden="true" />
        <span>{{ t('snapshotSanitized') }}</span>
      </div>
      <button class="primary-button" type="button" :disabled="backupBusy" @click="exportBackup">
        <i-lucide-download aria-hidden="true" />
        {{ backupBusy ? t('loading') : t('exportSnapshot') }}
      </button>
    </section>

    <section class="surface-card">
      <div class="card-heading">
        <div>
          <h2>{{ t('backupImportTitle') }}</h2>
        </div>
      </div>
      <div
        class="file-drop"
        :class="{ active: dragActive }"
        @dragenter.prevent="onDragEnter"
        @dragover.prevent="onDragOver"
        @dragleave.prevent="onDragLeave"
        @drop.prevent="onDrop"
        @click="backupInput?.click()"
      >
        <span class="drop-icon-circle" aria-hidden="true">
          <i-lucide-upload />
        </span>
        <strong>{{ t('dropFile') }}</strong>
        <span>{{ t('dropFileHint') }}</span>
        <button class="secondary-button small" type="button" @click.stop="backupInput?.click()">{{
          t('chooseFile')
        }}</button>
        <input
          ref="backupInput"
          type="file"
          accept=".json,application/json"
          hidden
          @change="handleFileInput"
        />
      </div>
      <p v-if="backupFileName" class="selected-file">{{ backupFileName }}</p>
      <div class="site-actions">
        <button
          class="secondary-button"
          type="button"
          :disabled="backupBusy || !backupText"
          @click="previewBackup"
        >
          {{ t('previewBackup') }}
        </button>
        <button
          class="primary-button"
          type="button"
          :disabled="backupBusy || !backupPreview?.valid"
          @click="confirmBackupImport"
        >
          {{ t('confirmImport') }}
        </button>
      </div>
      <Transition name="disclosure">
        <div v-if="backupPreview" class="disclosure">
          <div class="disclosure-inner">
            <div class="kv-grid preview-grid">
              <div
                ><span>{{ t('backupFormat') }}</span
                ><strong
                  >{{ t('backupFormatVersion', { version: backupPreview.schemaVersion ?? 1 }) }} ·
                  {{ backupPreview.appVersion }}</strong
                ></div
              >
              <div
                ><span>{{ t('exportedAt') }}</span
                ><strong>{{ formatEventTime(backupPreview.exportedAt) }}</strong></div
              >
              <div
                ><span>{{ t('settingsCount') }}</span
                ><strong>{{ backupPreview.settingsCount }}</strong></div
              >
              <div
                ><span>{{ t('backupUserChoicesCount') }}</span
                ><strong>{{ backupPreview.userChoicesCount ?? 0 }}</strong></div
              >
              <div
                ><span>{{ t('customSkills') }}</span
                ><strong>{{ backupPreview.customSkillIds.length }}</strong></div
              >
              <div
                ><span>{{ t('customRecipes') }}</span
                ><strong>{{ backupPreview.customRecipeIds.length }}</strong></div
              >
              <div
                ><span>{{ t('hasSitePolicy') }}</span
                ><strong>{{ backupPreview.hasSitePolicy ? t('on') : t('off') }}</strong></div
              >
            </div>
            <div v-if="backupPreview.conflicts?.length" class="backup-conflicts" role="note">
              <strong>{{
                t('backupConflictsTitle', { count: backupPreview.conflicts.length })
              }}</strong>
              <p class="muted-copy">{{ t('backupConflictsHint') }}</p>
              <ul class="warning-list">
                <li
                  v-for="conflict in backupPreview.conflicts"
                  :key="`${conflict.source}:${conflict.capabilityId}:${conflict.backupAction}`"
                >
                  {{ sourceLabelFor(conflict.source) }} · {{ conflict.capabilityId }} —
                  {{
                    conflict.localChoice === 'disabled'
                      ? t('backupConflictLocalDisabled')
                      : t('backupConflictLocalUninstalled')
                  }}
                </li>
              </ul>
            </div>
          </div>
        </div>
      </Transition>
      <p v-if="backupNotice" class="muted-copy" role="status">{{ backupNotice }}</p>
      <div v-if="backupResult?.skippedConflicts?.length" class="backup-conflicts" role="status">
        <strong>{{
          t('backupSkippedSummary', { count: backupResult.skippedConflicts.length })
        }}</strong>
        <ul class="warning-list">
          <li
            v-for="conflict in backupResult.skippedConflicts"
            :key="`skipped:${conflict.source}:${conflict.capabilityId}:${conflict.backupAction}`"
          >
            {{ sourceLabelFor(conflict.source) }} · {{ conflict.capabilityId }} —
            {{
              conflict.localChoice === 'disabled'
                ? t('backupConflictLocalDisabled')
                : t('backupConflictLocalUninstalled')
            }}
          </li>
        </ul>
      </div>
      <ul v-if="backupResult?.warnings.length" class="warning-list">
        <li v-for="warning in backupResult.warnings" :key="warning">{{ warning }}</li>
      </ul>
    </section>
  </section>
</template>
