<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import SettingsSelect from './SettingsSelect.vue';
import { useOptionsCenterContext } from '../composables/useOptionsCenter';

const {
  t,
  agentControlEnabled,
  storageUnavailable,
  reading,
  saving,
  readSettings,
  persistentPaused,
  sessionPaused,
  invalidPause,
  toggleAgentControl,
  togglePersistentPause,
  cursorMode,
  saveSegmentedSetting,
  windowMode,
  sitePolicyDrawerRequested,
  policyMode,
  policyChoices,
  hostCount,
  hostCapacityPercent,
  policyEditor,
  editPolicyAs,
  newHostInput,
  addHostChip,
  parsedHosts,
  removeHostChip,
  policyHosts,
  savedPolicy,
  invalidPolicy,
  statusMessage,
  settingsError,
  policyDirty,
  saveSitePolicy,
  clearSitePolicy,
} = useOptionsCenterContext();

const cursorReplayKey = ref(0);
const windowReplayKey = ref(0);

function replayCursorPreview() {
  cursorReplayKey.value += 1;
}

function replayWindowPreview() {
  windowReplayKey.value += 1;
}

function selectCursorMode(option: 'off' | 'auto' | 'always') {
  cursorReplayKey.value += 1;
  void saveSegmentedSetting('agentCursorMode', option);
}

function selectWindowMode(option: 'tab' | 'window') {
  windowReplayKey.value += 1;
  void saveSegmentedSetting('agentWindowMode', option);
}

const cursorModeCaption = computed(() =>
  cursorMode.value === 'off'
    ? t('cursorPreviewOff')
    : cursorMode.value === 'auto'
      ? t('cursorPreviewAuto')
      : t('cursorPreviewAlways'),
);

const windowModeCaption = computed(() =>
  windowMode.value === 'tab' ? t('windowPreviewTab') : t('windowPreviewWindow'),
);

const policyDrawerOpen = ref(
  typeof window !== 'undefined' && window.location.hash === '#site-policy',
);
const policyToggleRef = ref<HTMLButtonElement>();

watch(sitePolicyDrawerRequested, () => {
  policyDrawerOpen.value = true;
});

function togglePolicyDrawer() {
  policyDrawerOpen.value = !policyDrawerOpen.value;
}

function handlePolicyDrawerEscape(event: KeyboardEvent) {
  if (!policyDrawerOpen.value || event.defaultPrevented) return;
  const target = event.target;
  if (target instanceof Element && target.closest('.select-field[data-open="true"]')) return;
  event.preventDefault();
  policyDrawerOpen.value = false;
  policyToggleRef.value?.focus({ preventScroll: true });
}

type PolicySummaryTone = 'muted' | 'danger' | 'warning' | 'accent' | 'neutral';

const policySummary = computed<{ text: string; tone: PolicySummaryTone }>(() => {
  if (reading.value) {
    return { text: t('sitePolicySummaryLoading'), tone: 'muted' };
  }
  if (storageUnavailable.value) {
    return { text: t('sitePolicySummaryUnavailable'), tone: 'danger' };
  }
  if (invalidPolicy.value) {
    return { text: t('sitePolicySummaryInvalid'), tone: 'danger' };
  }
  if (!savedPolicy.value) {
    return { text: t('sitePolicySummaryAll'), tone: 'neutral' };
  }
  const count = savedPolicy.value.hosts.length;
  if (savedPolicy.value.mode === 'blocklist') {
    return count > 0
      ? { text: t('sitePolicySummaryBlock', { count }), tone: 'accent' }
      : { text: t('sitePolicySummaryAll'), tone: 'neutral' };
  }
  return count === 0
    ? { text: t('sitePolicySummaryEmptyAllow'), tone: 'warning' }
    : { text: t('sitePolicySummaryAllow', { count }), tone: 'accent' };
});
</script>

<template>
  <div class="card-stack control-page">
    <section id="agent-control-settings" class="surface-card">
      <div class="card-heading">
        <div>
          <h2>{{ t('agentControl') }}</h2>
        </div>
        <span class="status-pill" :class="agentControlEnabled ? 'online' : 'offline'">
          <i></i>{{ agentControlEnabled ? t('runningBadge') : t('pausedBadge') }}
        </span>
      </div>
      <p v-if="storageUnavailable" class="form-error" role="alert">
        {{ t('storageUnavailable') }}
        <button
          class="text-button"
          type="button"
          :disabled="reading || saving"
          @click="readSettings()"
        >
          {{ t('retry') }}
        </button>
      </p>
      <div class="setting-row">
        <span class="icon-tile lg" :class="{ accent: agentControlEnabled }" aria-hidden="true">
          <i-lucide-shield-check />
        </span>
        <div class="setting-copy">
          <strong>{{ t('agentControl') }}</strong>
          <p>
            {{
              persistentPaused
                ? t('pausePersistent')
                : sessionPaused
                  ? t('pausedSession')
                  : t('sessionControlDesc')
            }}
          </p>
        </div>
        <button
          id="agent-control-toggle"
          type="button"
          class="toggle"
          :class="{ on: agentControlEnabled }"
          role="switch"
          :aria-label="t('agentControl')"
          :aria-checked="agentControlEnabled"
          :disabled="reading || saving || storageUnavailable || persistentPaused"
          @click="toggleAgentControl"
        >
          <span></span>
        </button>
      </div>
      <div class="setting-row">
        <span class="icon-tile lg" :class="{ warning: persistentPaused }" aria-hidden="true">
          <i-lucide-pause />
        </span>
        <div class="setting-copy">
          <strong>{{ t('persistentPauseTitle') }}</strong>
          <p>{{ t('persistentPauseDesc') }}</p>
          <p v-if="invalidPause" class="form-error" role="alert">{{ t('invalidPause') }}</p>
        </div>
        <button
          id="persistent-pause-toggle"
          type="button"
          class="toggle"
          :class="{ on: persistentPaused }"
          role="switch"
          :aria-label="t('persistentPauseTitle')"
          :aria-checked="persistentPaused"
          :disabled="reading || saving || storageUnavailable"
          @click="togglePersistentPause"
        >
          <span></span>
        </button>
      </div>
    </section>

    <section class="control-visual-grid" :aria-label="t('agentControl')">
      <article class="surface-card visual-preview-card">
        <div class="preview-card-head">
          <h2>{{ t('agentCursorTitle') }}</h2>
          <span class="meta-chip">{{ cursorModeCaption }}</span>
        </div>
        <p class="preview-card-desc">{{ t('agentCursorDesc') }}</p>
        <button
          type="button"
          class="preview-stage preview-stage-cursor"
          :data-mode="cursorMode"
          :aria-label="t('cursorPreviewStageLabel')"
          :title="t('previewReplayHint')"
          @click="replayCursorPreview"
        >
          <span
            :key="`${cursorMode}-${cursorReplayKey}`"
            class="preview-scene preview-scene-cursor"
            :data-mode="cursorMode"
            :data-replay="cursorReplayKey > 0 ? 'true' : 'false'"
            aria-hidden="true"
          >
            <span class="preview-mini-page">
              <span class="preview-tinybar"></span>
              <span class="preview-page-grid">
                <span class="preview-grid-hero"></span>
                <span class="preview-grid-line"></span>
                <span class="preview-grid-line short"></span>
              </span>
            </span>
            <span class="preview-pointer">
              <svg class="preview-pointer-svg" viewBox="0 0 24 24">
                <path d="M3.3 2.4 21 10.5l-7.9 2.6-3 8.1Z" />
              </svg>
              <span class="preview-pointer-badge">{{ t('appName') }}</span>
            </span>
          </span>
          <span class="preview-replay-hint" aria-hidden="true">
            <i-lucide-rotate-ccw />
            <span>{{ t('previewReplay') }}</span>
          </span>
        </button>
        <div class="segmented" role="group" :aria-label="t('agentCursorTitle')">
          <span class="segment-label" :data-position="cursorMode" aria-hidden="true"></span>
          <button
            v-for="option in ['off', 'auto', 'always'] as const"
            :key="option"
            type="button"
            :aria-pressed="cursorMode === option"
            :disabled="reading || saving || storageUnavailable"
            @click="selectCursorMode(option)"
          >
            {{
              option === 'off'
                ? t('cursorOff')
                : option === 'auto'
                  ? t('cursorAuto')
                  : t('cursorAlways')
            }}
          </button>
        </div>
      </article>

      <article class="surface-card visual-preview-card">
        <div class="preview-card-head">
          <h2>{{ t('windowModeTitle') }}</h2>
          <span class="meta-chip">{{ windowModeCaption }}</span>
        </div>
        <p class="preview-card-desc">{{ t('windowModeDesc') }}</p>
        <button
          type="button"
          class="preview-stage preview-stage-window"
          :data-mode="windowMode"
          :aria-label="t('windowPreviewStageLabel')"
          :title="t('previewReplayHint')"
          @click="replayWindowPreview"
        >
          <span
            :key="`${windowMode}-${windowReplayKey}`"
            class="preview-scene preview-scene-window"
            :data-mode="windowMode"
            :data-replay="windowReplayKey > 0 ? 'true' : 'false'"
            aria-hidden="true"
          >
            <span class="preview-mini-page preview-win-back">
              <span class="preview-tinybar"></span>
              <span class="preview-tabs"></span>
            </span>
            <span class="preview-mini-page preview-win-front">
              <span class="preview-tinybar"></span>
              <span class="preview-pane"></span>
            </span>
          </span>
          <span class="preview-replay-hint" aria-hidden="true">
            <i-lucide-rotate-ccw />
            <span>{{ t('previewReplay') }}</span>
          </span>
        </button>
        <div class="segmented two" role="group" :aria-label="t('windowModeTitle')">
          <span class="segment-label" :data-position="windowMode" aria-hidden="true"></span>
          <button
            v-for="option in ['tab', 'window'] as const"
            :key="option"
            type="button"
            :aria-pressed="windowMode === option"
            :disabled="reading || saving || storageUnavailable"
            @click="selectWindowMode(option)"
          >
            {{ option === 'tab' ? t('windowTab') : t('windowWindow') }}
          </button>
        </div>
      </article>
    </section>

    <form id="site-policy" class="surface-card policy-card" @submit.prevent="saveSitePolicy">
      <div class="policy-summary-bar">
        <span
          class="icon-tile lg"
          :class="{
            accent: policySummary.tone === 'accent' || policyDrawerOpen,
            warning: policySummary.tone === 'warning' && !policyDrawerOpen,
            danger: policySummary.tone === 'danger',
          }"
          aria-hidden="true"
        >
          <i-lucide-globe />
        </span>
        <div class="policy-summary-copy">
          <h2>{{ t('sitePolicyTitle') }}</h2>
          <div class="policy-summary-line">
            <p class="policy-summary-text" :data-tone="policySummary.tone">
              {{ policySummary.text }}
            </p>
            <button
              v-if="!reading && storageUnavailable"
              type="button"
              class="text-button small"
              :disabled="saving"
              @click="readSettings()"
            >
              {{ t('retry') }}
            </button>
          </div>
        </div>
        <div class="policy-summary-actions">
          <span v-if="policyDirty && !policyDrawerOpen" class="panel-chip policy-dirty-pill">
            {{ t('summaryPendingChanges') }}
          </span>
          <button
            ref="policyToggleRef"
            type="button"
            class="secondary-button small policy-toggle-btn"
            :aria-expanded="policyDrawerOpen"
            aria-controls="site-policy-drawer"
            @click="togglePolicyDrawer"
          >
            <span>{{ policyDrawerOpen ? t('sitePolicyCollapse') : t('sitePolicyEdit') }}</span>
            <i-lucide-chevron-right
              class="policy-toggle-chevron"
              :class="{ open: policyDrawerOpen }"
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      <div
        id="site-policy-drawer"
        class="policy-drawer-disclosure"
        :data-open="policyDrawerOpen"
        :inert="!policyDrawerOpen"
        @keydown.esc="handlePolicyDrawerEscape"
      >
        <div class="policy-drawer-inner">
          <div class="policy-drawer-body">
            <fieldset :disabled="reading || saving || storageUnavailable">
              <p id="site-policy-help" class="policy-lead">{{ t('sitePolicyHelp') }}</p>
              <p v-if="invalidPolicy" class="form-error" role="alert">{{ t('invalidPolicy') }}</p>
              <div class="site-fields">
                <div class="policy-top-bar">
                  <SettingsSelect
                    id="site-policy-mode"
                    v-model="policyMode"
                    :label="t('policyModeLabel')"
                    :options="policyChoices"
                    described-by="site-policy-help"
                    :disabled="reading || saving || storageUnavailable"
                  />
                  <div class="capacity-meter">
                    <div class="capacity-head">
                      <span>{{ t('hosts') }}</span>
                      <small class="host-count">{{ t('hostsCount', { count: hostCount }) }}</small>
                    </div>
                    <div class="meter-bar" aria-hidden="true">
                      <i
                        class="meter-fill"
                        :class="{ warn: hostCount >= 52 }"
                        :style="{ width: `${hostCapacityPercent}%` }"
                      ></i>
                    </div>
                  </div>
                </div>

                <div class="editor-tabs" role="group" :aria-label="t('hosts')">
                  <button
                    type="button"
                    :aria-pressed="policyEditor === 'chips'"
                    @click="editPolicyAs('chips')"
                  >
                    {{ t('policyEditorChips') }}
                  </button>
                  <button
                    type="button"
                    :aria-pressed="policyEditor === 'bulk'"
                    @click="editPolicyAs('bulk')"
                  >
                    {{ t('policyEditorBulk') }}
                  </button>
                </div>
                <div v-if="policyEditor === 'chips'" class="host-chip-builder">
                  <div class="inline-field">
                    <input
                      v-model="newHostInput"
                      type="text"
                      spellcheck="false"
                      :aria-label="t('addHostPlaceholder')"
                      :placeholder="t('addHostPlaceholder')"
                      @keydown.enter.prevent="addHostChip"
                    />
                    <button
                      class="secondary-button"
                      type="button"
                      :disabled="!newHostInput.trim()"
                      @click="addHostChip"
                    >
                      <i-lucide-plus aria-hidden="true" />
                      {{ t('addHost') }}
                    </button>
                  </div>
                  <TransitionGroup
                    v-if="parsedHosts.length"
                    name="chip"
                    tag="div"
                    class="host-chips"
                  >
                    <span v-for="host in new Set(parsedHosts)" :key="host" class="host-chip">
                      <i-lucide-globe aria-hidden="true" />
                      <span>{{ host }}</span>
                      <button
                        type="button"
                        class="chip-remove"
                        :aria-label="t('removeHost', { host })"
                        @click="removeHostChip(host)"
                      >
                        <i-lucide-x aria-hidden="true" />
                      </button>
                    </span>
                  </TransitionGroup>
                </div>

                <template v-else>
                  <label for="site-policy-hosts">{{ t('rawHostList') }}</label>
                  <textarea
                    id="site-policy-hosts"
                    v-model="policyHosts"
                    aria-describedby="site-hosts-help"
                    rows="5"
                    maxlength="16384"
                    spellcheck="false"
                  ></textarea>
                </template>
                <small id="site-hosts-help">{{ t('hostsHelp') }}</small>
              </div>
            </fieldset>

            <div class="policy-drawer-footer" role="group" :aria-label="t('summaryRailActions')">
              <div class="policy-footer-row">
                <div class="site-actions">
                  <button
                    class="primary-button"
                    type="submit"
                    :disabled="reading || saving || storageUnavailable"
                  >
                    {{ t('savePolicy') }}
                  </button>
                  <button
                    id="site-policy-clear"
                    class="secondary-button"
                    type="button"
                    :disabled="
                      reading || saving || storageUnavailable || (!savedPolicy && !invalidPolicy)
                    "
                    @click="clearSitePolicy"
                  >
                    {{ t('turnOffPolicy') }}
                  </button>
                </div>
                <p
                  v-if="
                    !storageUnavailable &&
                    !reading &&
                    !invalidPolicy &&
                    !statusMessage &&
                    !settingsError
                  "
                  class="muted-copy policy-save-state"
                >
                  {{ policyDirty ? t('summaryPendingChanges') : t('summaryAllSaved') }}
                </p>
              </div>
              <p v-if="statusMessage" class="form-success" role="status">{{ statusMessage }}</p>
              <p v-if="settingsError" class="form-error" role="alert">{{ settingsError }}</p>
            </div>
          </div>
        </div>
      </div>
    </form>
  </div>
</template>
