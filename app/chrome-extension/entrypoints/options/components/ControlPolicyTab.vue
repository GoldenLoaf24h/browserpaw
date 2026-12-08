<script setup lang="ts">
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
  pureCore,
  savingPureCore,
  marketplaceLoading,
  togglePureCore,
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
</script>

<template>
  <div class="workbench">
    <div class="card-stack">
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
        <div class="setting-row">
          <div class="setting-copy">
            <div class="setting-title-row">
              <strong>{{ t('agentCursorTitle') }}</strong>
              <span class="visual-chip cursor-preview" :data-mode="cursorMode" aria-hidden="true">
                <i class="cursor-beacon"></i>
                {{
                  cursorMode === 'off'
                    ? t('cursorPreviewOff')
                    : cursorMode === 'auto'
                      ? t('cursorPreviewAuto')
                      : t('cursorPreviewAlways')
                }}
              </span>
            </div>
            <p>{{ t('agentCursorDesc') }}</p>
          </div>
          <div class="segmented" role="group" :aria-label="t('agentCursorTitle')">
            <span class="segment-label" :data-position="cursorMode" aria-hidden="true"></span>
            <button
              v-for="option in ['off', 'auto', 'always'] as const"
              :key="option"
              type="button"
              :aria-pressed="cursorMode === option"
              :disabled="reading || saving || storageUnavailable"
              @click="saveSegmentedSetting('agentCursorMode', option)"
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
        </div>
        <div class="setting-row">
          <div class="setting-copy">
            <div class="setting-title-row">
              <strong>{{ t('windowModeTitle') }}</strong>
              <span class="visual-chip window-preview" :data-mode="windowMode" aria-hidden="true">
                <span class="mini-chrome">
                  <i class="mini-pane a"></i>
                  <i class="mini-pane b"></i>
                </span>
                {{ windowMode === 'tab' ? t('windowPreviewTab') : t('windowPreviewWindow') }}
              </span>
            </div>
            <p>{{ t('windowModeDesc') }}</p>
          </div>
          <div class="segmented two" role="group" :aria-label="t('windowModeTitle')">
            <span class="segment-label" :data-position="windowMode" aria-hidden="true"></span>
            <button
              v-for="option in ['tab', 'window'] as const"
              :key="option"
              type="button"
              :aria-pressed="windowMode === option"
              :disabled="reading || saving || storageUnavailable"
              @click="saveSegmentedSetting('agentWindowMode', option)"
            >
              {{ option === 'tab' ? t('windowTab') : t('windowWindow') }}
            </button>
          </div>
        </div>
        <div class="setting-row">
          <div class="setting-copy">
            <div class="setting-title-row">
              <strong>{{ t('pureCoreTitle') }}</strong>
              <span class="visual-chip" :class="{ accented: pureCore }">
                {{ pureCore ? t('coreOnly') : t('fullSuite') }}
              </span>
            </div>
            <p>{{ t('pureCoreDesc') }}</p>
          </div>
          <button
            type="button"
            class="toggle"
            :class="{ on: pureCore }"
            role="switch"
            :aria-label="t('pureCoreTitle')"
            :aria-checked="pureCore"
            :disabled="savingPureCore || marketplaceLoading"
            @click="togglePureCore"
          >
            <span></span>
          </button>
        </div>
      </section>

      <form id="site-policy" class="surface-card" @submit.prevent="saveSitePolicy">
        <div class="card-heading">
          <div>
            <h2>{{ t('sitePolicyTitle') }}</h2>
          </div>
          <span class="status-pill" :class="savedPolicy ? 'online' : 'muted'">
            <i></i>
            {{
              savedPolicy
                ? savedPolicy.mode === 'allowlist'
                  ? t('policyAllowShort')
                  : t('policyBlockShort')
                : t('off')
            }}
          </span>
        </div>
        <fieldset :disabled="reading || saving || storageUnavailable">
          <p id="site-policy-help" class="policy-lead">{{ t('sitePolicyHelp') }}</p>
          <p v-if="invalidPolicy" class="form-error" role="alert">{{ t('invalidPolicy') }}</p>
          <p v-else-if="!reading && !storageUnavailable" class="muted-copy">
            {{
              savedPolicy
                ? t('policyActive', {
                    mode:
                      savedPolicy.mode === 'allowlist' ? t('modeAllowlist') : t('modeBlocklist'),
                    count: savedPolicy.hosts.length,
                  })
                : t('policyOff')
            }}
          </p>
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
              <TransitionGroup v-if="parsedHosts.length" name="chip" tag="div" class="host-chips">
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
      </form>
    </div>
    <aside class="workbench-aside">
      <section class="surface-card control-summary" aria-labelledby="control-summary-title">
        <div class="card-heading">
          <div class="section-label">
            <span class="icon-tile accent" aria-hidden="true"><i-lucide-shield-check /></span>
            <h2 id="control-summary-title">{{ t('summaryRailTitle') }}</h2>
          </div>
        </div>
        <dl class="aside-list">
          <div class="aside-row">
            <dt>{{ t('agentControl') }}</dt>
            <dd>{{
              reading || storageUnavailable
                ? '—'
                : agentControlEnabled
                  ? t('runningBadge')
                  : t('pausedBadge')
            }}</dd>
          </div>
          <div class="aside-row">
            <dt>{{ t('sitePolicyTitle') }}</dt>
            <dd>{{
              savedPolicy
                ? t(savedPolicy.mode === 'allowlist' ? 'policyAllowShort' : 'policyBlockShort')
                : invalidPolicy || storageUnavailable || reading
                  ? '—'
                  : t('off')
            }}</dd>
          </div>
          <div class="aside-row">
            <dt>{{ t('hosts') }}</dt>
            <dd>{{
              reading || storageUnavailable || invalidPolicy
                ? '—'
                : (savedPolicy?.hosts.length ?? 0)
            }}</dd>
          </div>
        </dl>
        <div class="summary-actions" role="group" :aria-label="t('summaryRailActions')">
          <p
            class="muted-copy"
            v-if="
              !storageUnavailable && !reading && !invalidPolicy && !statusMessage && !settingsError
            "
          >
            {{ policyDirty ? t('summaryPendingChanges') : t('summaryAllSaved') }}
          </p>
          <div class="site-actions">
            <button
              class="primary-button"
              type="submit"
              form="site-policy"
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
          <p v-if="statusMessage" class="form-success" role="status">{{ statusMessage }}</p>
          <p v-if="settingsError" class="form-error" role="alert">{{ settingsError }}</p>
        </div>
      </section>
    </aside>
  </div>
</template>
