<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import type {
  LearnedCapabilityView,
  LearningSettings,
  LearningStatus,
  MarketplaceStatePayload,
} from 'chrome-mcp-shared';
import { MAX_LEARNING_HOSTS, normalizeLearningHost } from 'chrome-mcp-shared';
import { callManagement } from '@/common/management-client';
import { useOptionsI18n } from '../i18n';
import AnimatedNumber from './AnimatedNumber.vue';
import SettingsSelect from './SettingsSelect.vue';

const emit = defineEmits<{
  'marketplace-updated': [state: MarketplaceStatePayload];
}>();

const { t, language } = useOptionsI18n();

const status = ref<LearningStatus | null>(null);
const pending = ref<'load' | 'save' | 'run' | 'clear' | 'activate' | 'rollback' | 'delete' | null>(
  null,
);
const busy = computed(() => pending.value !== null);
const loading = computed(() => pending.value === 'load');
const clearArmed = ref(false);
const deleteArmedId = ref('');
const error = ref('');
const notice = ref('');
const resultArea = ref<'settings' | 'schedule' | 'activity' | 'capabilities' | 'clear'>('activity');
const cliEnabled = ref(false);
const clicksEnabled = ref(false);
const hosts = ref<string[]>([]);
const scoped = ref(false);
const hostInput = ref('');
const schedule = ref<LearningSettings['schedule']>('off');
const customTime = ref('02:00');
const retention = ref<LearningSettings['retention']>('week');

function responseError(response: { error?: string }, fallback: string): string {
  return response.error || fallback;
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(language.value === 'zh-CN' ? 'zh-CN' : 'en', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function applyStatus(next: LearningStatus, syncForm = true) {
  status.value = next;
  if (!syncForm) return;
  cliEnabled.value = next.settings.cliEnabled;
  clicksEnabled.value = next.settings.clicksEnabled;
  scoped.value = !next.settings.excludedHosts && next.settings.hosts.length > 0;
  hosts.value = [...(next.settings.excludedHosts ?? [])];
  schedule.value = next.settings.schedule;
  customTime.value = next.settings.customTime || '02:00';
  retention.value = next.settings.retention;
}

async function load() {
  if (busy.value) return;
  pending.value = 'load';
  error.value = '';
  try {
    const response = await callManagement<LearningStatus>('learning.status');
    if (response.ok && response.data) applyStatus(response.data);
    else error.value = responseError(response, t('managementFailed'));
  } finally {
    pending.value = null;
  }
}

function addHost() {
  if (busy.value) return;
  resultArea.value = 'settings';
  notice.value = '';
  const host = normalizeLearningHost(hostInput.value);
  if (!host) {
    error.value = t('learningHostInvalid');
    return;
  }
  error.value = '';
  if (!hosts.value.includes(host)) {
    if (hosts.value.length >= MAX_LEARNING_HOSTS) {
      error.value = t('learningHostsHelp');
      return;
    }
    hosts.value = [...hosts.value, host];
    void save();
  }
  hostInput.value = '';
}

function removeHost(host: string) {
  if (busy.value) return;
  hosts.value = hosts.value.filter((value) => value !== host);
  void save();
}

function isValidTime(value: string): boolean {
  const match = /^(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return false;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59;
}

async function save(area: 'settings' | 'schedule' = 'settings') {
  if (busy.value) return;
  resultArea.value = area;
  error.value = '';
  notice.value = '';
  if (schedule.value === 'custom' && !isValidTime(customTime.value)) {
    error.value = t('learningCustomTimeHelp');
    if (status.value) applyStatus(status.value);
    return;
  }
  pending.value = 'save';
  const payload: LearningSettings = {
    cliEnabled: cliEnabled.value,
    clicksEnabled: clicksEnabled.value,
    hosts: scoped.value ? status.value!.settings.hosts : [],
    ...(!scoped.value && { excludedHosts: hosts.value }),
    schedule: schedule.value,
    customTime: isValidTime(customTime.value) ? customTime.value : '02:00',
    retention: retention.value,
  };
  try {
    const response = await callManagement<LearningStatus>(
      'learning.configure',
      payload as unknown as Record<string, unknown>,
    );
    if (response.ok && response.data && (scoped.value || response.data.settings.excludedHosts)) {
      applyStatus(response.data);
    } else {
      if (status.value) applyStatus(status.value);
      error.value = responseError(response, response.ok ? t('updateHost') : t('settingSaveFailed'));
    }
  } finally {
    pending.value = null;
  }
}

async function runNow() {
  if (busy.value) return;
  resultArea.value = 'activity';
  pending.value = 'run';
  notice.value = '';
  error.value = '';
  try {
    const response = await callManagement<LearningStatus>('learning.run');
    if (response.ok && response.data) {
      applyStatus(response.data, false);
      notice.value = t('learningRunDone');
    } else {
      error.value = responseError(response, t('managementFailed'));
    }
  } finally {
    pending.value = null;
  }
}

async function clearAll() {
  if (busy.value) return;
  resultArea.value = 'clear';
  pending.value = 'clear';
  notice.value = '';
  error.value = '';
  try {
    const response = await callManagement<LearningStatus>('learning.clear', { confirm: true });
    if (response.ok && response.data) {
      applyStatus(response.data, false);
      notice.value = t('learningCleared');
    } else {
      error.value = responseError(response, t('managementFailed'));
    }
  } finally {
    clearArmed.value = false;
    pending.value = null;
  }
}

function capabilityKey(item: LearnedCapabilityView): string {
  return `${item.kind}:${item.id}`;
}

async function activateCapability(item: LearnedCapabilityView) {
  if (busy.value) return;
  resultArea.value = 'capabilities';
  pending.value = 'activate';
  notice.value = '';
  error.value = '';
  try {
    const response = await callManagement<{
      status?: LearningStatus;
      state?: MarketplaceStatePayload;
    }>('learning.activate', {
      id: item.id,
      kind: item.kind,
      ...(item.candidateVersion !== undefined ? { version: item.candidateVersion } : {}),
    });
    if (response.ok && response.data?.status) {
      applyStatus(response.data.status, false);
      if (response.data.state) emit('marketplace-updated', response.data.state);
      notice.value = t('learningActivatedNotice', { id: item.id });
    } else {
      error.value = responseError(response, t('managementFailed'));
    }
  } finally {
    pending.value = null;
  }
}

async function rollbackCapability(item: LearnedCapabilityView) {
  if (busy.value) return;
  resultArea.value = 'capabilities';
  pending.value = 'rollback';
  notice.value = '';
  error.value = '';
  try {
    const response = await callManagement<{
      status?: LearningStatus;
      state?: MarketplaceStatePayload;
    }>('learning.rollback', {
      id: item.id,
      kind: item.kind,
      ...(item.previousVersion !== undefined ? { version: item.previousVersion } : {}),
    });
    if (response.ok && response.data?.status) {
      applyStatus(response.data.status, false);
      if (response.data.state) emit('marketplace-updated', response.data.state);
      notice.value = t('learningRolledBackNotice', { id: item.id });
    } else {
      error.value = responseError(response, t('managementFailed'));
    }
  } finally {
    pending.value = null;
  }
}

async function deleteCapability(item: LearnedCapabilityView) {
  if (busy.value) return;
  resultArea.value = 'capabilities';
  pending.value = 'delete';
  notice.value = '';
  error.value = '';
  try {
    const response = await callManagement<{
      status?: LearningStatus;
      state?: MarketplaceStatePayload;
    }>('learning.delete', { id: item.id, kind: item.kind });
    if (response.ok && response.data?.status) {
      applyStatus(response.data.status, false);
      if (response.data.state) emit('marketplace-updated', response.data.state);
      notice.value = t('learningDeletedNotice', { id: item.id });
    } else {
      error.value = responseError(response, t('managementFailed'));
    }
  } finally {
    deleteArmedId.value = '';
    pending.value = null;
  }
}

function verificationLabel(state: LearnedCapabilityView['verificationState']): string {
  if (state === 'verified') return t('verificationStateVerified');
  if (state === 'candidate') return t('verificationStateCandidate');
  return t('verificationStateUnverified');
}

function candidateCapabilityBadge(item: LearnedCapabilityView): string {
  if (item.candidateVerified) {
    return item.candidateVersion !== undefined
      ? t('learningCandidateVersionVerified', { version: item.candidateVersion })
      : t('learningCandidateVerified');
  }
  return item.candidateVersion !== undefined
    ? t('learningCandidateVersionPending', { version: item.candidateVersion })
    : t('learningCandidatePending');
}

function primaryCapabilityBadge(item: LearnedCapabilityView): string {
  if (item.status === 'active' && item.verificationState === 'verified') {
    return item.activeVersion !== undefined
      ? t('learningActiveVersionVerified', { version: item.activeVersion })
      : verificationLabel(item.verificationState);
  }
  if (item.status !== 'active' && item.hasCandidate) {
    return candidateCapabilityBadge(item);
  }
  return verificationLabel(item.verificationState);
}

function lastRunLabel(): string {
  return status.value?.lastRunAt ? formatTime(status.value.lastRunAt) : t('never');
}

const scheduleChoices = computed<readonly { value: LearningSettings['schedule']; label: string }[]>(
  () => [
    { value: 'off', label: t('learningScheduleOff') },
    { value: 'nightly', label: t('learningScheduleNightly') },
    { value: 'custom', label: t('learningScheduleCustom') },
  ],
);

const retentionChoices = computed<
  readonly { value: LearningSettings['retention']; label: string }[]
>(() => [
  { value: 'day', label: t('learningRetentionDay') },
  { value: 'week', label: t('learningRetentionWeek') },
  { value: 'month', label: t('learningRetentionMonth') },
  { value: 'year', label: t('learningRetentionYear') },
  { value: 'forever', label: t('learningRetentionForever') },
]);

function roleLabel(role: string) {
  switch (role) {
    case 'button':
      return t('learningRoleButton');
    case 'link':
      return t('learningRoleLink');
    case 'tab':
      return t('learningRoleTab');
    case 'menuitem':
      return t('learningRoleMenuItem');
    case 'summary':
      return t('learningRoleSummary');
    default:
      return role;
  }
}

onMounted(() => void load());
</script>

<template>
  <div class="workbench learning-workbench">
    <div class="card-stack">
      <section class="surface-card">
        <div class="card-heading">
          <div>
            <h2>{{ t('learningTitle') }}</h2>
          </div>
          <span class="status-pill" :class="cliEnabled || clicksEnabled ? 'online' : 'muted'">
            <i></i>{{ cliEnabled || clicksEnabled ? t('learningEnabled') : t('learningDisabled') }}
          </span>
        </div>
        <p class="muted-copy">{{ t('learningDisclosure') }}</p>
        <p class="muted-copy learning-note">{{ t('learningChromeNote') }}</p>
        <div class="setting-row">
          <div class="setting-copy">
            <strong>{{ t('learningCliToggle') }}</strong>
            <p>{{ t('learningCliToggleDesc') }}</p>
          </div>
          <button
            type="button"
            class="toggle"
            :class="{ on: cliEnabled }"
            role="switch"
            :aria-checked="cliEnabled"
            :aria-label="t('learningCliToggle')"
            :disabled="busy"
            @click="
              cliEnabled = !cliEnabled;
              save();
            "
          >
            <span></span>
          </button>
        </div>
        <div class="setting-row">
          <div class="setting-copy">
            <strong>{{ t('learningClicksToggle') }}</strong>
            <p>{{ t('learningClicksToggleDesc') }}</p>
          </div>
          <button
            type="button"
            class="toggle"
            :class="{ on: clicksEnabled }"
            role="switch"
            :aria-checked="clicksEnabled"
            :aria-label="t('learningClicksToggle')"
            :disabled="busy"
            @click="
              clicksEnabled = !clicksEnabled;
              save();
            "
          >
            <span></span>
          </button>
        </div>
        <div class="setting-row note-only">
          <div class="setting-copy">
            <strong>{{ t('learningHostsTitle') }}</strong>
            <p>{{ t('learningHostsDesc') }}</p>
          </div>
        </div>
        <div v-if="scoped" class="host-chip-builder">
          <p>{{ t('legacyScope') }} {{ status?.settings.hosts.join(', ') }}</p>
          <button
            class="secondary-button"
            type="button"
            :disabled="busy"
            @click="
              scoped = false;
              save();
            "
          >
            {{ t('useExclusions') }}
          </button>
        </div>
        <div v-else class="host-chip-builder">
          <div class="inline-field">
            <input
              v-model="hostInput"
              type="text"
              spellcheck="false"
              :disabled="busy"
              :aria-label="t('learningHostsTitle')"
              :placeholder="t('learningHostsPlaceholder')"
              @keydown.enter.prevent="addHost"
            />
            <button
              class="secondary-button"
              type="button"
              :disabled="busy || !hostInput.trim()"
              @click="addHost"
            >
              <i-lucide-plus aria-hidden="true" />
              {{ t('learningHostsTitle') }}
            </button>
          </div>
          <TransitionGroup v-if="hosts.length" name="chip" tag="div" class="host-chips">
            <span v-for="host in hosts" :key="host" class="host-chip">
              <i-lucide-globe aria-hidden="true" />
              <span>{{ host }}</span>
              <button
                type="button"
                class="chip-remove"
                :aria-label="t('removeHost', { host })"
                :disabled="busy"
                @click="removeHost(host)"
              >
                <i-lucide-x aria-hidden="true" />
              </button>
            </span>
          </TransitionGroup>
          <small>{{ t('learningHostsHelp') }}</small>
        </div>
        <template v-if="resultArea === 'settings'">
          <p v-if="notice" class="form-success" role="status">{{ notice }}</p>
          <p v-if="error" class="form-error" role="alert">{{ error }}</p>
        </template>
      </section>

      <section class="surface-card">
        <div class="card-heading">
          <div>
            <h2>{{ t('learningCapabilitiesTitle') }}</h2>
            <p>{{ t('learningCapabilitiesDesc') }}</p>
          </div>
          <span v-if="status?.capabilities?.length" class="status-pill muted">
            {{ status.capabilities.length }}
          </span>
        </div>
        <ul v-if="status?.capabilities?.length" class="learning-sites">
          <li
            v-for="item in status.capabilities"
            :key="`${item.kind}-${item.id}`"
            class="learning-capability-row"
          >
            <div class="learning-capability-top">
              <div class="learning-capability-head">
                <strong class="learning-capability-name">{{ item.name }}</strong>
                <small class="learning-capability-meta">
                  <code>{{ item.id }}</code>
                  <template v-if="item.domains.length"> · {{ item.domains.join(', ') }}</template>
                </small>
              </div>
              <div class="learning-capability-badges">
                <span
                  class="plugin-status"
                  :class="{
                    active:
                      (item.status === 'active' && item.verificationState === 'verified') ||
                      (item.status !== 'active' && item.hasCandidate && item.candidateVerified),
                    warning:
                      item.status !== 'active' && item.hasCandidate && !item.candidateVerified,
                  }"
                >
                  {{ primaryCapabilityBadge(item) }}
                </span>
                <span
                  v-if="item.hasCandidate && item.status === 'active'"
                  class="plugin-status"
                  :class="item.candidateVerified ? 'active' : 'warning'"
                >
                  {{ candidateCapabilityBadge(item) }}
                </span>
              </div>
            </div>
            <div class="learning-capability-actions">
              <div class="inline-actions">
                <button
                  v-if="item.hasCandidate"
                  type="button"
                  class="primary-button small"
                  :disabled="busy || !item.candidateVerified"
                  @click="activateCapability(item)"
                >
                  {{ t('learningActivateButton') }}
                </button>
                <button
                  v-if="item.canRollback"
                  type="button"
                  class="secondary-button small"
                  :disabled="busy"
                  @click="rollbackCapability(item)"
                >
                  {{ t('learningRollbackButton') }}
                </button>
                <button
                  type="button"
                  class="secondary-button small"
                  :disabled="busy || deleteArmedId === capabilityKey(item)"
                  @click="deleteArmedId = capabilityKey(item)"
                >
                  <i-lucide-trash-2 aria-hidden="true" />
                  {{ t('learningDeleteButton') }}
                </button>
              </div>
              <div
                v-if="deleteArmedId === capabilityKey(item)"
                class="inline-actions learning-delete-confirm"
                role="alert"
              >
                <span class="form-error">{{ t('learningDeleteConfirm') }}</span>
                <button
                  type="button"
                  class="danger-button small"
                  :disabled="busy"
                  @click="deleteCapability(item)"
                >
                  {{ pending === 'delete' ? t('loading') : t('learningDeleteConfirmButton') }}
                </button>
                <button
                  type="button"
                  class="secondary-button small"
                  :disabled="busy"
                  @click="deleteArmedId = ''"
                >
                  {{ t('cancel') }}
                </button>
              </div>
            </div>
            <p v-if="item.verifyCommand" class="learning-capability-hint">
              {{ t('learningVerificationRequiredHint') }}: <code>{{ item.verifyCommand }}</code>
            </p>
          </li>
        </ul>
        <p v-else class="muted-copy">{{ t('learningCapabilitiesEmpty') }}</p>
        <template v-if="resultArea === 'capabilities'">
          <p v-if="notice" class="form-success" role="status">{{ notice }}</p>
          <p v-if="error" class="form-error" role="alert">{{ error }}</p>
        </template>
      </section>
    </div>

    <aside class="workbench-aside">
      <section class="surface-card learning-plan-card">
        <div class="card-heading">
          <div>
            <h2>{{ t('learningScheduleTitle') }}</h2>
            <p>{{ t('learningScheduleDesc') }}</p>
          </div>
        </div>
        <div class="setting-row">
          <SettingsSelect
            id="learning-schedule"
            :label="t('learningScheduleTitle')"
            :model-value="schedule"
            :options="scheduleChoices"
            :disabled="busy"
            @update:model-value="
              (value) => {
                schedule = value;
                save('schedule');
              }
            "
          />
        </div>
        <div
          class="card-resize-disclosure"
          :data-open="schedule === 'custom'"
          :inert="schedule !== 'custom'"
        >
          <div class="card-resize-inner">
            <div class="setting-row">
              <div class="setting-copy">
                <strong>{{ t('learningCustomTime') }}</strong>
                <p>{{ t('learningCustomTimeHelp') }}</p>
              </div>
              <input
                v-model="customTime"
                class="learning-time setting-control"
                type="time"
                @change="save('schedule')"
                :disabled="busy || schedule !== 'custom'"
                :aria-label="t('learningCustomTime')"
              />
            </div>
          </div>
        </div>
        <div class="setting-row">
          <div class="setting-copy">
            <strong>{{ t('learningRetentionTitle') }}</strong>
            <p>{{ t('learningRetentionDesc') }}</p>
          </div>
          <SettingsSelect
            id="learning-retention"
            :label="t('learningRetentionTitle')"
            :model-value="retention"
            :options="retentionChoices"
            :disabled="busy"
            @update:model-value="
              (value) => {
                retention = value;
                save('schedule');
              }
            "
          />
        </div>
        <template v-if="resultArea === 'schedule'">
          <p v-if="notice" class="form-success" role="status">{{ notice }}</p>
          <p v-if="error" class="form-error" role="alert">{{ error }}</p>
        </template>
      </section>

      <section class="surface-card">
        <div class="card-heading">
          <div>
            <h2>{{ t('learningStatsTitle') }}</h2>
          </div>
          <button class="secondary-button" type="button" :disabled="busy" @click="runNow">
            <i-lucide-refresh-cw aria-hidden="true" />
            {{ pending === 'run' ? t('learningRunning') : t('learningRunNow') }}
          </button>
        </div>
        <div class="learning-metrics" :aria-busy="loading || pending === 'run'">
          <div class="learning-metric">
            <strong>
              <AnimatedNumber :value="status?.eventCount ?? 0" :locale="language" />
            </strong>
            <small>{{ t('learningStatEvents') }}</small>
          </div>
          <div class="learning-metric">
            <strong>
              <AnimatedNumber :value="status?.suggestionCount ?? 0" :locale="language" />
            </strong>
            <small>{{ t('learningStatSuggestions') }}</small>
          </div>
          <div class="learning-metric">
            <strong :key="lastRunLabel()" class="pop-in-text">{{ lastRunLabel() }}</strong>
            <small>{{ t('learningStatLastRun') }}</small>
          </div>
        </div>
        <div class="learning-scan" :class="{ scanning: pending === 'run' }">
          <p v-if="pending === 'run'" class="muted-copy" role="status">{{
            t('learningScanRunning')
          }}</p>
          <p v-if="loading" class="muted-copy" role="status">{{ t('loading') }}</p>
          <ul v-else-if="status?.sites.length" class="learning-sites">
            <li v-for="site in status.sites" :key="site.host" class="learning-site-row">
              <span class="learning-site-host">{{ site.host }}</span>
              <span class="learning-site-meta">
                {{ t('learningSiteClicks', { count: site.clickCount }) }} ·
                {{ t('learningSiteCli', { count: site.cliCount }) }}
              </span>
              <span v-if="site.topClicks.length" class="learning-site-top">
                {{ t('learningTopRole', { role: roleLabel(site.topClicks[0].role) }) }}
              </span>
            </li>
          </ul>
          <p v-else-if="pending !== 'run'" class="muted-copy">{{ t('learningStatsEmpty') }}</p>
        </div>
        <template v-if="resultArea === 'activity'">
          <p v-if="notice" class="form-success" role="status">{{ notice }}</p>
          <p v-if="error" class="form-error" role="alert">{{ error }}</p>
        </template>
      </section>

      <section v-if="status?.suggestions?.length" class="surface-card">
        <h2>{{ t('learningStatSuggestions') }}</h2>
        <p class="muted-copy">{{ t('learningReuse') }}</p>
        <ul class="learning-sites">
          <li v-for="item in status.suggestions" :key="item.id" class="learning-site-row">
            <strong class="learning-site-host">{{ item.host }}</strong>
            <small>{{ t('learningRepeats', { count: item.count }) }}</small>
            <details class="learning-site-top reveal-details">
              <summary>
                <i-lucide-chevron-right aria-hidden="true" />
                <span>{{ item.commands.join(' → ') }}</span>
              </summary>
              <p class="learning-capability-hint">{{ t('learningAgentSuggestHint') }}</p>
              <code>browserpaw context learn suggest</code>
            </details>
          </li>
        </ul>
      </section>

      <section class="surface-card learning-danger">
        <div class="card-heading">
          <div>
            <h2>{{ t('learningClearTitle') }}</h2>
            <p>{{ t('learningClearDesc') }}</p>
          </div>
        </div>
        <div class="inline-actions">
          <button
            class="secondary-button"
            type="button"
            :disabled="busy || clearArmed"
            :aria-expanded="clearArmed"
            aria-controls="learning-clear-confirm"
            @click="clearArmed = true"
          >
            <i-lucide-trash-2 aria-hidden="true" />
            {{ t('learningClearButton') }}
          </button>
          <div
            id="learning-clear-confirm"
            class="disclosure clear-confirm"
            :data-open="clearArmed"
            :inert="!clearArmed"
          >
            <div class="disclosure-inner">
              <div class="inline-actions">
                <span class="form-error" role="alert">{{ t('learningClearConfirm') }}</span>
                <button class="danger-button" type="button" :disabled="busy" @click="clearAll">
                  {{ pending === 'clear' ? t('loading') : t('learningClearConfirmButton') }}
                </button>
                <button
                  class="secondary-button"
                  type="button"
                  :disabled="busy"
                  @click="clearArmed = false"
                >
                  {{ t('cancel') }}
                </button>
              </div>
            </div>
          </div>
        </div>
        <template v-if="resultArea === 'clear'">
          <p v-if="notice" class="form-success" role="status">{{ notice }}</p>
          <p v-if="error" class="form-error" role="alert">{{ error }}</p>
        </template>
      </section>
    </aside>
  </div>
</template>
