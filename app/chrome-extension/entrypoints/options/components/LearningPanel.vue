<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type {
  LearnedCapabilityView,
  LearningEvidence,
  LearningHandoffMode,
  LearningSettings,
  LearningStatus,
  MarketplaceStatePayload,
} from 'chrome-mcp-shared';
import { MAX_LEARNING_HOSTS, normalizeLearningHost } from 'chrome-mcp-shared';
import { callManagement } from '@/common/management-client';
import { useOptionsI18n } from '../i18n';
import { useOptionsCenterContext } from '../composables/useOptionsCenter';
import AnimatedNumber from './AnimatedNumber.vue';
import SettingsSelect from './SettingsSelect.vue';

const emit = defineEmits<{
  'marketplace-updated': [state: MarketplaceStatePayload];
}>();

const { t, language } = useOptionsI18n();
const {
  copyCliCommand,
  copiedCommand,
  syncLearningSummary,
  workflows,
  loadWorkflows,
  selectTab,
  openOverviewPanel,
  connectionStatus,
} = useOptionsCenterContext();
const status = ref<LearningStatus | null>(null);
const outputFilter = ref<'all' | 'recipe' | 'skill'>('all');
const selected = ref('');
const view = ref<'main' | 'preview' | 'grant'>('main');
const evidence = ref<LearningEvidence | null>(null);
const agentId = ref('');
const settings = ref<HTMLDetailsElement>();
const back = ref<HTMLButtonElement>();
const agentField = ref<HTMLInputElement>();
const eraseRecords = ref(false);
const opener = ref<'preview' | 'grant'>('preview');
const hero = ref<HTMLElement>();
const offline = computed(
  () => connectionStatus.value === 'offline' || connectionStatus.value === 'unavailable',
);
const patterns = computed(() =>
  [...(status.value?.suggestions ?? [])].sort(
    (left, right) =>
      Number(!!left.reviews?.length || left.handoff === 'completed') -
        Number(!!right.reviews?.length || right.handoff === 'completed') ||
      Number(!!left.navigationOnly) - Number(!!right.navigationOnly),
  ),
);
const patternIndex = computed(() =>
  Math.max(
    0,
    patterns.value.findIndex((pattern) => pattern.id === selected.value),
  ),
);
const pattern = computed(() => patterns.value[patternIndex.value]);
const hasWorkflow = computed(
  () => (pattern.value?.sites?.length ?? 0) > 1 || pattern.value?.risk === 'interactive',
);
const autoScope = computed(() => status.value?.claimSummary?.autoScope);
const autoGrant = computed(() => handoffMode.value === 'idle_auto' && !autoScope.value);
const autoCoversPattern = computed(() => {
  const item = pattern.value;
  const scope = autoScope.value;
  return (
    !!item &&
    !!scope &&
    (item.sites?.length ? item.sites : [item.host]).every((site) => scope.sites.includes(site))
  );
});
const phase = computed(() => {
  const item = pattern.value;
  if (!item) return t('learningHandoffTitle');
  if (item.handoff === 'claimed') return t('learningProcessing');
  if (item.handoff === 'authorized') return t('learningConsent');
  if (item.reviews?.some((entry) => entry.status === 'candidate'))
    return t('learningPendingReview');
  if (item.reviews?.some((entry) => entry.status === 'active')) return t('learningEnabledResult');
  return t(item.handoff === 'completed' ? 'learningComplete' : 'learningReady');
});
const taskTitle = computed(() => {
  const item = pattern.value;
  if (!item)
    return t(
      !cliEnabled.value
        ? status.value?.eventCount
          ? 'learningHeroPaused'
          : 'learningHeroOff'
        : 'learningHeroEmpty',
    );
  return t(
    (item.sites?.length ?? 0) > 1
      ? 'learningFlowTitle'
      : item.navigationOnly
        ? 'learningGuideTitle'
        : item.risk === 'interactive'
          ? 'learningActionTitle'
          : 'learningReadingTitle',
  );
});
const learningWorkflows = computed(() =>
  workflows.value.filter((item) => item.origin !== 'official'),
);
const visibleWorkflows = computed(() =>
  outputFilter.value === 'skill' ? [] : learningWorkflows.value,
);
const totalOutputs = computed(() => allCapabilities.value.length + learningWorkflows.value.length);
const materialsCommand = computed(() => {
  const item = pattern.value;
  if (!item || !/^[a-z0-9-]{1,32}-[a-f0-9]{12}$/.test(item.id))
    return 'browserpaw context learn status --json';
  return item.handoff === 'claimed'
    ? `browserpaw context learn suggest --id ${item.id} --json`
    : `browserpaw context learn claim ${item.id} --json`;
});
const stepsLabel = computed(() => pattern.value?.commands.join(' → '));
const validAgent = computed(() => /^[a-zA-Z0-9._:@-]{1,64}$/.test(agentId.value.trim()));

function openSettings() {
  if (!settings.value) return;
  settings.value.open = true;
  settings.value.querySelector('summary')?.focus();
}
async function inspectWorkflow(id: string) {
  selectTab('overview');
  await nextTick();
  openOverviewPanel('work', null, false, id);
}
function move(direction: number) {
  const items = patterns.value;
  if (items.length < 2 || busy.value) return;
  selected.value = items[(patternIndex.value + direction + items.length) % items.length].id;
  notice.value = '';
  error.value = '';
}
let revision = 0;
function dismiss(returnFocus = true) {
  revision++;
  view.value = 'main';
  evidence.value = null;
  agentId.value = '';
  if (returnFocus)
    void nextTick(() => {
      const target =
        opener.value === 'grant'
          ? hero.value?.querySelector<HTMLButtonElement>('.grant-packet')
          : null;
      (target ?? hero.value?.querySelector<HTMLButtonElement>('.inspect-packet'))?.focus();
    });
}
async function showPacket(next: 'preview' | 'grant') {
  const item = pattern.value;
  if (!item || busy.value || offline.value) return;
  if (view.value === 'main') opener.value = next;
  const seq = ++revision;
  pending.value = 'preview';
  resultArea.value = 'handoff';
  error.value = '';
  notice.value = '';
  try {
    const response = await callManagement<LearningEvidence>('learning.preview', { id: item.id });
    if (seq !== revision || offline.value || pattern.value?.id !== item.id) return;
    if (!response.ok || !response.data?.revision || response.data.id !== item.id) {
      error.value = responseError(response, t('updateHost'));
      return;
    }
    selected.value = item.id;
    evidence.value = response.data;
    view.value = next;
  } finally {
    pending.value = null;
  }
  await nextTick();
  if (seq === revision) (agentField.value ?? back.value)?.focus();
}
async function permission(action: 'learning.authorize' | 'learning.revoke', scope = false) {
  if (busy.value || offline.value) return;
  if (
    action === 'learning.authorize' &&
    (!validAgent.value || !evidence.value || evidence.value.id !== pattern.value?.id)
  )
    return;
  const params =
    action === 'learning.authorize'
      ? {
          id: pattern.value!.id,
          agentId: agentId.value.trim(),
          auto: autoGrant.value,
          revision: evidence.value!.revision,
        }
      : scope
        ? { auto: true }
        : { id: pattern.value?.id };
  const seq = ++revision;
  pending.value = 'consent';
  resultArea.value = 'handoff';
  error.value = '';
  notice.value = '';
  try {
    const response = await callManagement<LearningStatus>(action, params);
    if (seq !== revision || offline.value) return;
    if (response.ok && response.data) {
      applyStatus(response.data);
      pending.value = null;
      dismiss();
      notice.value = t('settingsSaved');
    } else error.value = responseError(response, t('managementFailed'));
  } finally {
    pending.value = null;
  }
}

watch(offline, (disconnected) => {
  dismiss(false);
  if (!disconnected) void load();
});
let refreshing = false;
let refreshTimer: ReturnType<typeof setInterval> | undefined;
function refreshVisible() {
  if (
    document.visibilityState === 'visible' &&
    !busy.value &&
    !offline.value &&
    view.value === 'main' &&
    !deleteArmedId.value &&
    !clearArmed.value &&
    !settings.value?.open
  )
    void load(true);
}
const tiles = computed(() => {
  const points = hasWorkflow.value
    ? [
        [18, 26, -11],
        [15, 74, 9],
        [41, 52, -5],
      ]
    : [
        [22, 26, -10],
        [14, 72, 9],
        [42, 52, 6],
      ];
  return points.map(([left, top, angle], index) => {
    const color = ['var(--accent-text)', 'var(--green)', 'var(--learn)'][index];
    const path =
      index === 2
        ? 'M122 104 C158 103 168 94 202 94'
        : `M${left * 3} ${top * 2} C110 ${top * 2} 90 104 133 104`;
    return {
      color,
      path,
      style: {
        '--signal': color,
        '--left': left + '%',
        '--top': top + '%',
        '--rotate': angle + 'deg',
        '--wait': -index * 1.45 + 's',
      },
    };
  });
});
const allCapabilities = computed(() => status.value?.capabilities ?? []);
const filteredCapabilities = computed(() => {
  if (outputFilter.value === 'all') return allCapabilities.value;
  return allCapabilities.value.filter((item) => item.kind === outputFilter.value);
});

const pending = ref<
  | 'preview'
  | 'consent'
  | 'load'
  | 'save'
  | 'run'
  | 'clear'
  | 'activate'
  | 'rollback'
  | 'delete'
  | null
>(null);
const busy = computed(() => pending.value !== null);
const loading = computed(() => pending.value === 'load');
const clearArmed = ref(false);
const deleteArmedId = ref('');
const error = ref('');
const notice = ref('');
const resultArea = ref<'handoff' | 'settings' | 'capabilities' | 'clear'>('handoff');
const cliEnabled = ref(false);
const clicksEnabled = ref(false);
const hosts = ref<string[]>([]);
const scoped = ref(false);
const hostInput = ref('');
const handoffMode = ref<LearningHandoffMode>('confirm');
const retention = ref<LearningSettings['retention']>('week');

const handoffChoices = computed<
  readonly { value: LearningHandoffMode; label: string; desc: string }[]
>(() => [
  {
    value: 'confirm',
    label: t('learningHandoffConfirm'),
    desc: t('learningHandoffConfirmDesc'),
  },
  {
    value: 'manual',
    label: t('learningHandoffManual'),
    desc: t('learningHandoffManualDesc'),
  },
  {
    value: 'idle_auto',
    label: t('learningHandoffIdle'),
    desc: t('learningHandoffIdleDesc'),
  },
]);

const retentionChoices = computed<
  readonly { value: LearningSettings['retention']; label: string }[]
>(() => [
  { value: 'day', label: t('learningRetentionDay') },
  { value: 'week', label: t('learningRetentionWeek') },
  { value: 'month', label: t('learningRetentionMonth') },
  { value: 'year', label: t('learningRetentionYear') },
  { value: 'forever', label: t('learningRetentionForever') },
]);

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
  syncLearningSummary(next);
  if (!syncForm) return;
  cliEnabled.value = next.settings.cliEnabled;
  clicksEnabled.value = next.settings.clicksEnabled;
  scoped.value = !next.settings.excludedHosts && next.settings.hosts.length > 0;
  hosts.value = [...(next.settings.excludedHosts ?? [])];
  handoffMode.value = next.settings.handoffMode ?? 'confirm';
  retention.value = next.settings.retention;
}

async function load(silent = false) {
  if (busy.value || offline.value || (silent && refreshing)) return;
  if (silent) refreshing = true;
  const seq = ++revision;
  if (!silent) {
    pending.value = 'load';
    error.value = '';
  }
  try {
    const response = await callManagement<LearningStatus>('learning.status');
    if (seq !== revision || offline.value || (silent && (busy.value || settings.value?.open)))
      return;
    if (response.ok && response.data) applyStatus(response.data);
    else if (!silent) error.value = responseError(response, t('managementFailed'));
  } finally {
    if (!silent) pending.value = null;
    else refreshing = false;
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
    void save('settings');
  }
  hostInput.value = '';
}

function removeHost(host: string) {
  if (busy.value) return;
  hosts.value = hosts.value.filter((value) => value !== host);
  void save('settings');
}

async function save(area: 'handoff' | 'settings' = 'settings') {
  if (busy.value || offline.value || !status.value) return;
  dismiss(false);
  resultArea.value = area;
  error.value = '';
  notice.value = '';
  pending.value = 'save';
  const payload: LearningSettings = {
    cliEnabled: cliEnabled.value,
    clicksEnabled: clicksEnabled.value,
    hosts: scoped.value ? status.value!.settings.hosts : [],
    ...(!scoped.value && { excludedHosts: hosts.value }),
    schedule: status.value?.settings.schedule ?? 'off',
    customTime: status.value?.settings.customTime || '02:00',
    handoffMode: handoffMode.value,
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

function selectHandoffMode(mode: LearningHandoffMode) {
  if (busy.value || handoffMode.value === mode) return;
  handoffMode.value = mode;
  void save('handoff');
}

async function runNow() {
  if (busy.value) return;
  resultArea.value = 'handoff';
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
      dismiss(false);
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
    }>('learning.delete', {
      id: item.id,
      kind: item.kind,
      clearLearnedRecords: eraseRecords.value,
    });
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

onMounted(() => {
  void load();
  void loadWorkflows();
  refreshTimer = setInterval(() => {
    if (
      autoScope.value ||
      patterns.value.some((item) => item.handoff === 'authorized' || item.handoff === 'claimed')
    )
      refreshVisible();
  }, 8000);
  window.addEventListener('focus', refreshVisible);
  document.addEventListener('visibilitychange', refreshVisible);
});
onBeforeUnmount(() => {
  revision++;
  clearInterval(refreshTimer);
  window.removeEventListener('focus', refreshVisible);
  document.removeEventListener('visibilitychange', refreshVisible);
});
</script>

<template>
  <div class="learning-workbench card-stack" :class="{ 'is-offline': offline }">
    <section
      ref="hero"
      class="surface-card bp-learn-hero"
      :class="{
        'is-extractor': pattern && !hasWorkflow,
        'is-result': pattern?.reviews?.some((item) => item.status === 'active'),
      }"
      @keydown.esc.stop="view !== 'main' && dismiss()"
    >
      <template v-if="view === 'main'">
        <div class="bp-hero-top">
          <span class="bp-hero-phase"><i-lucide-layers class="bp-icon" />{{ phase }}</span>
          <div v-if="patterns.length" class="bp-hero-ctrl">
            <button
              class="bp-x"
              type="button"
              :aria-label="t('learningPrevious')"
              :disabled="patterns.length === 1 || busy"
              @click="move(-1)"
              ><i-lucide-chevron-left
            /></button>
            <span class="bp-count"
              ><b>{{ patternIndex + 1 }}</b> / {{ patterns.length }}</span
            >
            <button
              class="bp-x"
              type="button"
              :aria-label="t('learningNext')"
              :disabled="patterns.length === 1 || busy"
              @click="move(1)"
              ><i-lucide-chevron-right
            /></button>
          </div>
        </div>
        <div :key="pattern?.id ?? 'empty'" class="bp-hero-body" aria-live="polite">
          <div class="bp-hero-copy">
            <h2>{{ loading ? t('loading') : taskTitle }}</h2>
            <template v-if="pattern">
              <p
                ><strong>{{ (pattern.sites ?? [pattern.host]).join(' → ') }}</strong
                ><br />{{
                  t('learningEvidenceCount', {
                    count: pattern.count + (pattern.outcomes?.failed ?? 0),
                    steps: pattern.commands.length,
                  })
                }}</p
              >
              <div class="bp-evidence">
                <span
                  v-if="pattern.outcomes"
                  :class="{ 'is-caution': !pattern.outcomes.successful }"
                  ><i-lucide-circle-check class="bp-icon" />{{
                    t('learningOutcomes', {
                      successful: pattern.outcomes.successful,
                      unknown: pattern.outcomes.unknown,
                    })
                  }}</span
                >
                <span v-if="pattern.failures?.length" class="is-caution"
                  ><i-lucide-lock-keyhole class="bp-icon" />{{
                    t('learningFailedAt', {
                      failed: pattern.outcomes?.failed ?? 0,
                      step: pattern.failures[0].step,
                    })
                  }}</span
                >
                <span v-else-if="pattern.risk === 'interactive'"
                  ><i-lucide-shield-check class="bp-icon" />{{ t('learningNeedsEffect') }}</span
                >
              </div>
              <div class="bp-operation">
                <button
                  class="secondary-button inspect-packet"
                  type="button"
                  :disabled="busy || offline"
                  @click="showPacket('preview')"
                  >{{ t('learningPreview') }}</button
                >
                <button
                  v-if="pattern.handoff === 'authorized' || pattern.handoff === 'claimed'"
                  class="secondary-button"
                  type="button"
                  :disabled="busy || offline"
                  @click="permission('learning.revoke', pattern.automatic === true)"
                  >{{ t('learningRevoke') }}</button
                >
                <button
                  v-else-if="pattern.handoff !== 'completed' && !autoCoversPattern"
                  class="primary-button grant-packet"
                  type="button"
                  :disabled="busy || offline || !cliEnabled"
                  @click="showPacket('grant')"
                  ><i-lucide-sparkles />{{ t('learningHandOff') }}</button
                >
              </div>
              <div
                v-if="pattern.handoff === 'authorized' || pattern.handoff === 'claimed'"
                class="claim-code"
                ><code>{{ materialsCommand }}</code
                ><button
                  type="button"
                  class="secondary-button small"
                  @click="copyCliCommand(materialsCommand)"
                  >{{
                    copiedCommand === materialsCommand ? t('copied') : t('learningCopyBrief')
                  }}</button
                ></div
              >
            </template>
            <template v-else-if="!loading">
              <p>{{
                cliEnabled
                  ? t('learningProgress', {
                      count: status?.coverage?.eligibleTasks ?? 0,
                      minimum: status?.coverage?.minimumTasks ?? 3,
                    })
                  : t('learningNoEvidence')
              }}</p>
              <button
                type="button"
                class="secondary-button"
                :disabled="offline || !status"
                @click="openSettings"
                ><i-lucide-sliders-horizontal />{{ t('learningOpenSettings') }}</button
              >
            </template>
          </div>
          <div class="bp-stage-art" aria-hidden="true">
            <svg viewBox="0 0 300 200" preserveAspectRatio="none" class="bp-ink-lines">
              <g
                v-for="(tile, index) in tiles"
                :key="tile.path"
                :style="{ '--signal': tile.color, '--wait': '-' + [1, 3.6, 0.4][index] + 's' }"
              >
                <path :d="tile.path" />
                <path :d="tile.path" class="bp-light" pathLength="155" />
              </g>
            </svg>
            <span
              v-for="(tile, index) in tiles"
              :key="tile.path"
              class="bp-art-tile"
              :style="tile.style"
            >
              <i-lucide-book-open v-if="index === 0" class="bp-icon" /><i-lucide-file-text
                v-else-if="index === 1"
                class="bp-icon"
              /><i-lucide-link v-else class="bp-icon" />
            </span>
            <span class="bp-art-stack"
              ><span class="bp-art-back"></span><span class="bp-art-back"></span
              ><span class="bp-art-page"
                ><i-lucide-layers class="bp-icon" /><i v-for="line in 5" :key="line" /></span
            ></span>
            <span class="bp-art-shine"><i-lucide-sparkles class="bp-icon" /></span>
            <span v-if="pattern && !offline" class="bp-art-cursor"
              ><svg class="bp-pointer" viewBox="0 0 28 28">
                <path
                  stroke="var(--surface-raised)"
                  stroke-linejoin="round"
                  stroke-width="1.8"
                  fill="var(--art-color)"
                  d="M2.4 3.5C2.1 2.2 3.1 1.6 4 2.2L25 14.1c.9.6.8 1.9-.4 2.1l-9.6 1.2c-.8.2-1.1.5-1.5 1.1L9 25.6c-.5.9-1.7.7-2-.5Z"
                />
                <path
                  stroke="#ffffff"
                  stroke-linecap="round"
                  stroke-width="1.1"
                  opacity=".37"
                  d="m5.2 5.3 12 6.8"
                /></svg
              ><span class="dots"><i /><i /><i /></span
            ></span>
          </div>
        </div>
      </template>
      <template v-else-if="evidence">
        <div class="bp-hero-top"
          ><h2>{{ t(view === 'grant' ? 'learningHandOff' : 'learningPreviewTitle') }}</h2>
          <button ref="back" type="button" class="secondary-button small" @click="dismiss()"
            ><i-lucide-chevron-left />{{ t('learningReturn') }}</button
          >
        </div>
        <div class="packet-summary">
          <p
            >{{ evidence.sites.join(' → ') }} ·
            {{
              t('learningEvidenceCount', {
                count: evidence.distinctTasks,
                steps: evidence.steps.length,
              })
            }}</p
          >
          <p
            >{{
              t('learningOutcomes', {
                successful: evidence.outcomes.successful,
                unknown: evidence.outcomes.unknown,
              })
            }}<template v-if="evidence.failures.length">
              ·
              {{
                t('learningFailedAt', {
                  failed: evidence.outcomes.failed,
                  step: evidence.failures[0].step,
                })
              }}</template
            ></p
          >
          <p>{{ stepsLabel }}</p>
          <p v-if="evidence.sameSite.length"
            >{{ t('learningReviewReuse') }} ·
            {{ evidence.sameSite.map((entry) => entry.id).join(' · ') }}</p
          >
          <details class="reveal-details packet-json"
            ><summary>{{ t('learningPreviewData') }}</summary
            ><pre tabindex="0">{{ JSON.stringify(evidence, null, 2) }}</pre>
          </details>
          <small>{{ t('learningDetailsHint') }}</small>
        </div>
        <form
          v-if="view === 'grant'"
          class="grant-form"
          @submit.prevent="permission('learning.authorize')"
        >
          <label for="receiving-agent">{{ t('learningAgentId') }}</label>
          <p>{{ t('learningAgentIdHelp') }} <code>browserpaw context learn status --json</code></p>
          <p v-if="autoGrant">{{ t('learningAutoNote') }}</p>
          <div class="agent-confirm">
            <input
              id="receiving-agent"
              ref="agentField"
              v-model.trim="agentId"
              class="setting-control"
              maxlength="64"
              autocomplete="off"
              required
              :disabled="busy"
            />
            <button
              type="submit"
              class="primary-button"
              :disabled="!validAgent || offline || busy"
              >{{ t(autoGrant ? 'learningAutoGrant' : 'learningGrant') }}</button
            >
          </div>
        </form>
        <div v-else-if="pattern && !pattern.handoff && !autoCoversPattern" class="bp-operation">
          <button
            type="button"
            class="primary-button"
            :disabled="busy || offline || !cliEnabled"
            @click="showPacket('grant')"
            ><i-lucide-sparkles />{{ t('learningHandOff') }}</button
          >
        </div>
      </template>
      <div v-if="autoScope" class="auto-scope">
        <span
          >{{ t('learningAgentScope') }} · {{ autoScope.agentId }} ·
          {{ autoScope.sites.join(', ') }}</span
        >
        <button
          type="button"
          class="secondary-button small"
          :disabled="busy || offline"
          @click="permission('learning.revoke', true)"
          >{{ t('learningRevoke') }}</button
        >
      </div>
      <template v-if="resultArea === 'handoff'">
        <p v-if="notice" class="form-success" role="status">{{ notice }}</p>
        <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      </template>
    </section>

    <section class="surface-card">
      <div class="card-heading">
        <div>
          <h2>{{ t('learningOutputsTitle') }}</h2>
          <p>{{ t('learningOutputsDesc') }}</p>
        </div>
        <span v-if="totalOutputs" class="status-pill muted">
          {{ totalOutputs }}
        </span>
      </div>

      <div class="learning-output-tabs" role="group" :aria-label="t('learningOutputsTitle')">
        <button
          type="button"
          class="learning-output-tab"
          :aria-pressed="outputFilter === 'all'"
          @click="outputFilter = 'all'"
        >
          {{ t('learningOutputAll') }}
        </button>
        <button
          type="button"
          class="learning-output-tab"
          :aria-pressed="outputFilter === 'recipe'"
          @click="outputFilter = 'recipe'"
        >
          {{ t('learningOutputWorkflows') }}
        </button>
        <button
          type="button"
          class="learning-output-tab"
          :aria-pressed="outputFilter === 'skill'"
          @click="outputFilter = 'skill'"
        >
          {{ t('learningOutputPlugins') }}
        </button>
      </div>

      <button
        v-for="flow in visibleWorkflows"
        :key="flow.id"
        class="workflow-link"
        type="button"
        :disabled="offline"
        @click="inspectWorkflow(flow.id)"
      >
        <span><i-lucide-workflow />{{ flow.name }}</span
        ><small>{{ t('learningWorkflowSteps', { steps: flow.steps.length }) }}</small
        ><i-lucide-chevron-right />
      </button>
      <ul v-if="filteredCapabilities.length" class="learning-sites">
        <li
          v-for="item in filteredCapabilities"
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
              <span class="plugin-status">
                {{
                  item.kind === 'skill'
                    ? t('learningOutputKindPlugin')
                    : t('learningOutputKindWorkflow')
                }}
              </span>
              <span
                class="plugin-status"
                :class="{
                  active:
                    (item.status === 'active' && item.verificationState === 'verified') ||
                    (item.status !== 'active' && item.hasCandidate && item.candidateVerified),
                  warning: item.status !== 'active' && item.hasCandidate && !item.candidateVerified,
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
                @click="
                  eraseRecords = false;
                  deleteArmedId = capabilityKey(item);
                "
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
              <label
                ><input v-model="eraseRecords" type="checkbox" class="paw-checkbox" />
                {{ t('learningRemoveRecords') }}</label
              >
              <small v-if="item.affectedWorkflows?.length" class="learning-capability-meta">
                {{
                  t('learningDeleteAffectedWorkflows', {
                    titles: item.affectedWorkflows.map((wf) => wf.title).join(', '),
                  })
                }}
              </small>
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
            <p
              v-if="item.hasCandidate && !item.candidateVerified && item.verifyCommand"
              class="learning-capability-hint"
            >
              {{ t('learningVerify') }}: <code>{{ item.verifyCommand }}</code>
            </p>
          </div>
        </li>
      </ul>
      <p v-else-if="!loading && !visibleWorkflows.length" class="muted-copy">{{
        t('learningCapabilitiesEmpty')
      }}</p>
      <template v-if="resultArea === 'capabilities'">
        <p v-if="notice" class="form-success" role="status">{{ notice }}</p>
        <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      </template>
    </section>
    <details ref="settings" class="surface-card learning-settings reveal-details">
      <summary
        ><span><i-lucide-sliders-horizontal />{{ t('learningSettings') }}</span
        ><i-lucide-chevron-down
      /></summary>
      <aside class="workbench-aside">
        <section>
          <div class="card-heading">
            <div>
              <h2>{{ t('learningHandoffTitle') }}</h2>
              <p>{{ t('learningHandoffDesc') }}</p>
            </div>
            <button class="secondary-button small" type="button" :disabled="busy" @click="runNow">
              <i-lucide-refresh-cw aria-hidden="true" />
              {{ pending === 'run' ? t('learningRunning') : t('learningRunNow') }}
            </button>
          </div>
          <div
            class="learning-handoff-grid"
            role="group"
            :aria-label="t('learningHandoffModeLabel')"
          >
            <button
              v-for="choice in handoffChoices"
              :key="choice.value"
              type="button"
              class="learning-handoff-option"
              :aria-pressed="handoffMode === choice.value"
              :disabled="busy"
              @click="selectHandoffMode(choice.value)"
            >
              <strong>{{ choice.label }}</strong>
              <small>{{ choice.desc }}</small>
            </button>
          </div>

          <p class="learning-cron-note">
            <i-lucide-sparkles aria-hidden="true" />
            <span>{{ t('learningAgentCronNote') }}</span>
          </p>

          <div v-if="status?.coverage" class="learning-coverage">
            <span>{{ t('learningEligible', { count: status.coverage.eligibleTasks }) }}</span>
            <span v-if="status.coverage.interruptedTraces">
              {{ t('learningInterrupted', { count: status.coverage.interruptedTraces }) }}
            </span>
          </div>
        </section>
        <section class="surface-card">
          <div class="card-heading">
            <div>
              <h2>{{ t('learningCapturePrivacyTitle') }}</h2>
            </div>
            <span class="status-pill" :class="cliEnabled || clicksEnabled ? 'online' : 'muted'">
              <i aria-hidden="true"></i>
              {{ cliEnabled || clicksEnabled ? t('learningEnabled') : t('learningDisabled') }}
            </span>
          </div>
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
                save('settings');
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
                save('settings');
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
                save('settings');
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
                  save('settings');
                }
              "
            />
          </div>
          <details class="reveal-details learning-privacy">
            <summary
              ><i-lucide-chevron-right aria-hidden="true" />{{ t('learningPrivacy') }}</summary
            >
            <p class="muted-copy">{{ t('learningDisclosure') }}</p>
          </details>
          <template v-if="resultArea === 'settings'">
            <p v-if="notice" class="form-success" role="status">{{ notice }}</p>
            <p v-if="error" class="form-error" role="alert">{{ error }}</p>
          </template>
        </section>

        <section class="surface-card">
          <div class="card-heading">
            <div>
              <h2>{{ t('learningStatsTitle') }}</h2>
            </div>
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
    </details>
  </div>
</template>

<style scoped>
.learning-workbench {
  container: desk/inline-size;
  --grid: var(--line-strong);
  --paper: var(--surface-raised);
  --low: var(--line);
  --high: var(--line-strong);
  --hair: var(--line);
  --muted: var(--ink-secondary);
  --green: var(--success-text);
  --warm: var(--warning-text);
  --ease: var(--ease-in-out);
  min-width: 0;
}
.bp-learn-hero {
  position: relative;
  isolation: isolate;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 299px;
  padding: 19px 25px 22px;
  gap: 13px;
  overflow: hidden;
  --learn: light-dark(#6751e6, #ac97ff);
  --art-color: light-dark(#796bfe, #9e8eff);
}
.bp-learn-hero.is-extractor {
  --learn: light-dark(#117b72, #6bddc0);
  --art-color: light-dark(#1ec39b, #48d6b7);
}
.bp-learn-hero.is-result {
  --learn: var(--green);
  --art-color: light-dark(#2bb88e, #48d6b7);
}
.bp-learn-hero::before {
  content: '';
  position: absolute;
  inset: 0;
  z-index: -2;
  pointer-events: none;
  background: radial-gradient(circle at center, var(--grid) 0.9px, transparent 1.2px)
    center/var(--pitch, 15px) var(--pitch, 15px);
  mask-image: linear-gradient(91deg, transparent 29%, #0008 65%, #000b);
}
.bp-learn-hero::after {
  content: '';
  pointer-events: none;
  position: absolute;
  inset: 0;
  z-index: -1;
  background: radial-gradient(
    ellipse 31% 55% at 78% 57%,
    color-mix(in srgb, var(--art-color) 15%, transparent),
    transparent 98%
  );
}
.bp-hero-top,
.bp-hero-ctrl,
.bp-hero-phase,
.bp-evidence,
.bp-operation {
  display: flex;
  align-items: center;
}
.bp-hero-top {
  justify-content: space-between;
  gap: 10px;
}
.bp-hero-ctrl {
  gap: 7px;
  flex: none;
}
.bp-hero-ctrl .bp-x {
  width: 29px;
  height: 29px;
  border: 1px solid var(--line);
  border-radius: 9px;
  box-shadow: 0 1px 2px var(--low);
  background: var(--paper);
  color: var(--ink);
}
.bp-hero-ctrl .bp-x svg {
  width: 14px;
  height: 14px;
}
.bp-hero-ctrl .bp-count {
  min-width: 31px;
  text-align: center;
  color: var(--muted);
  font-size: 12px;
}
.bp-hero-ctrl .bp-count b {
  color: var(--ink);
}
.bp-hero-phase {
  gap: 7px;
  color: var(--learn);
  font-size: 12px;
  line-height: 1.4;
  letter-spacing: 0.14px;
  font-weight: 590;
}
.bp-hero-phase .bp-icon {
  font-size: 17px;
}
.bp-hero-body {
  display: grid;
  grid-template-columns: 1.12fr 0.98fr;
  align-items: center;
  gap: 10px;
  flex: 1;
}
.bp-hero-copy {
  display: grid;
  justify-items: start;
  align-content: center;
  gap: 11px;
  min-width: 0;
  z-index: 1;
}
.bp-hero-copy h2 {
  font-size: clamp(21px, 3.15cqi, 27px);
  font-weight: 690;
  line-height: 1.25;
  letter-spacing: -0.65px;
  overflow-wrap: anywhere;
}
.bp-hero-copy p {
  color: var(--muted);
  font-weight: 420;
  font-size: 13.5px;
  line-height: 1.68;
  max-width: 28em;
}
.bp-evidence {
  column-gap: 13px;
  row-gap: 6px;
  flex-wrap: wrap;
  color: var(--muted);
  font-size: 12px;
  font-weight: 480;
}
.bp-evidence span {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.bp-evidence .bp-icon {
  font-size: 14px;
}
.bp-evidence span:first-child {
  color: var(--green);
}
.bp-evidence span.is-caution {
  color: var(--warm);
}
.bp-operation {
  gap: 9px;
  flex-wrap: wrap;
  margin-top: 10px;
}
.bp-stage-art {
  position: relative;
  isolation: isolate;
  height: 100%;
  min-width: 0;
  min-height: 192px;
  max-width: 367px;
  width: 100%;
  justify-self: center;
  container: picture / inline-size;
}
.bp-stage-art .bp-ink-lines {
  width: 100%;
  height: 100%;
  position: absolute;
  inset: 0;
  overflow: visible;
}
.bp-ink-lines path {
  fill: none;
  stroke: var(--signal);
  stroke-width: 1.6;
  stroke-linecap: round;
  vector-effect: non-scaling-stroke;
  opacity: 0.32;
}
.bp-ink-lines .bp-light {
  stroke-width: 2.3;
  stroke-dasharray: 14 170;
  animation: bp-stream 3.5s cubic-bezier(0.43, 0, 0.22, 0.99) infinite;
  animation-delay: var(--wait, 0s);
  opacity: 0.94;
}
.bp-stage-art .bp-art-tile {
  position: absolute;
  display: grid;
  place-items: center;
  border-radius: 30%;
  width: clamp(40px, 15cqi, 52px);
  aspect-ratio: 1;
  top: var(--top);
  left: var(--left);
  box-shadow:
    0 1px 3px var(--high),
    0 12px 25px -5px color-mix(in srgb, var(--signal) 18%, transparent),
    0 0 0 1px var(--hair);
  background: var(--paper);
  color: var(--signal);
  transform: translate(-50%, -50%) rotate(var(--rotate));
  animation: bp-hover-tile 5.4s ease-in-out infinite;
  animation-delay: var(--wait, 0s);
}
.bp-art-tile > .bp-icon {
  width: 50%;
  height: 50%;
}
.bp-art-stack {
  position: absolute;
  left: 72%;
  top: 47%;
  width: clamp(85px, 34cqi, 123px);
  aspect-ratio: 0.92;
  transform: translate(-50%, -50%) rotate(6deg);
  animation: bp-hover-file 5.7s ease-in-out -1.8s infinite;
}
.bp-art-back,
.bp-art-page {
  position: absolute;
  inset: 0;
  border-radius: 14px;
  box-shadow: 0 4px 12px -2px var(--high);
  border: 1px solid var(--line);
  background: var(--paper);
}
.bp-art-back {
  transform: translate(-6px, -4px) rotate(-13deg);
  background: color-mix(in srgb, var(--art-color) 26%, var(--paper));
  border-color: color-mix(in srgb, var(--art-color) 34%, var(--paper));
}
.bp-art-back:first-child {
  transform: translate(-14px, -4px) rotate(-25deg);
  background: color-mix(in srgb, var(--art-color) 65%, var(--paper));
  border-color: color-mix(in srgb, var(--art-color) 57%, var(--paper));
  box-shadow: 0 12px 24px -3px color-mix(in srgb, var(--art-color) 34%, transparent);
}
.bp-art-page {
  padding: 11% 12%;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8%;
  transform-origin: bottom center;
}
.bp-art-page .bp-icon {
  width: 28%;
  height: auto;
  color: var(--learn);
  stroke-width: 1.7;
}
.bp-art-page i {
  display: block;
  height: 5%;
  min-height: 3px;
  background: var(--hair);
  border-radius: 4px;
  width: var(--len, 100%);
  position: relative;
}
.bp-art-page i:first-of-type {
  background: var(--ink);
  height: 6%;
  width: 63%;
}
.bp-art-page i:nth-of-type(3) {
  background: color-mix(in srgb, var(--learn) 34%, var(--paper));
  width: 80%;
  transform-origin: left;
  animation: bp-scan 5.2s var(--ease) infinite;
}
.bp-art-page i:nth-of-type(4) {
  width: 90%;
}
.bp-art-page i:last-of-type {
  width: 54%;
}
.bp-art-cursor {
  position: absolute;
  right: max(27px, 7%);
  top: 69%;
  rotate: -2deg;
  transform-origin: top left;
  animation: bp-reader-cursor 5.8s cubic-bezier(0.22, 0.66, 0.26, 1) infinite;
}
.bp-art-cursor .bp-pointer {
  width: 32px;
  height: 32px;
}
.bp-art-shine {
  position: absolute;
  right: 5%;
  top: 7%;
  color: var(--learn);
}
.bp-art-shine .bp-icon {
  width: 20px;
  height: 20px;
  animation: bp-twinkle 4.5s ease-in-out infinite;
}
@keyframes bp-scan {
  0%,
  18%,
  100% {
    transform: scaleX(0.72);
  }
  61%,
  80% {
    transform: scaleX(1.1);
  }
}
@keyframes bp-hover-tile {
  0%,
  100% {
    transform: translate(-50%, -50%) rotate(var(--rotate));
  }
  53% {
    transform: translate(-50%, calc(-50% - 5px)) rotate(calc(var(--rotate) + 3deg));
  }
}
@keyframes bp-reader-cursor {
  0%,
  5%,
  100% {
    transform: translate(-5px, 1px) rotate(4deg);
  }
  30%,
  42% {
    transform: translate(-24px, -13px) rotate(-5deg);
  }
  64%,
  74% {
    transform: translate(-9px, -21px) rotate(0deg);
  }
}
@keyframes bp-stream {
  from {
    stroke-dashoffset: 40;
  }
  to {
    stroke-dashoffset: -146;
  }
}
@keyframes bp-hover-file {
  0%,
  100% {
    transform: translate(-50%, -50%) rotate(5deg) translateY(1px);
  }
  50% {
    transform: translate(-50%, -50%) rotate(2.5deg) translateY(-4px);
  }
}
@keyframes bp-twinkle {
  0%,
  100% {
    opacity: 0.45;
    transform: rotate(-7deg) scale(0.77);
  }
  50% {
    opacity: 1;
    transform: rotate(12deg) scale(1.05);
  }
}
.bp-hero-top {
  flex-wrap: wrap;
}
.bp-x {
  display: grid;
  place-items: center;
  transition: background 160ms var(--ease-out);
}
.bp-x:hover:enabled {
  background: var(--surface-sunken);
}
.bp-hero-copy,
.bp-hero-copy h2,
.bp-hero-copy p,
.auto-scope,
.claim-code,
.packet-summary,
.grant-form {
  overflow-wrap: anywhere;
  max-width: 100%;
  min-width: 0;
}
.bp-art-cursor {
  filter: drop-shadow(0 3px 5px color-mix(in srgb, var(--art-color) 28%, transparent));
}
.dots {
  position: absolute;
  display: flex;
  gap: 3px;
  bottom: 90%;
  left: 56%;
}
.dots i {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--art-color);
  animation: dot-hop 1.32s ease-in-out infinite;
}
.dots i:nth-child(2) {
  animation-delay: 120ms;
}
.dots i:nth-child(3) {
  animation-delay: 240ms;
}
@keyframes dot-hop {
  0%,
  45%,
  100% {
    transform: translateY(0);
  }
  20% {
    transform: translateY(-4px);
  }
}
.bp-hero-body {
  animation: packet-in 0.28s var(--ease-out);
}
@keyframes packet-in {
  from {
    opacity: 0.3;
    transform: translateY(5px);
  }
}
.bp-art-tile > .bp-icon {
  height: 50%;
  stroke-width: 1.7;
}
.bp-hero-phase svg {
  width: 17px;
  height: 17px;
}
.bp-evidence svg {
  width: 14px;
  height: 14px;
}
.bp-operation .primary-button {
  background: var(--accent);
}
.learning-settings > summary,
.workflow-link,
.auto-scope,
.claim-code,
.agent-confirm {
  display: flex;
  align-items: center;
  gap: 12px;
  justify-content: space-between;
  flex-wrap: wrap;
}
.learning-settings > summary,
.packet-json summary {
  cursor: pointer;
  font-weight: var(--weight-medium);
  font-size: var(--text-sm);
}
.learning-settings > summary::-webkit-details-marker {
  display: none;
}
.learning-settings > summary span,
.workflow-link span {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.learning-settings > summary > svg {
  transition: transform 200ms var(--ease-out);
}
.learning-settings[open] > summary > svg {
  transform: rotate(180deg);
}
.learning-settings .workbench-aside {
  display: grid;
  gap: 16px;
  padding-top: 16px;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
}
.learning-settings .workbench-aside > section {
  border-top: 1px solid var(--line);
  padding-top: 16px;
  min-width: 0;
}
.learning-settings .workbench-aside .surface-card {
  box-shadow: none;
  background: none;
  border-radius: 0;
  border-width: 1px 0 0;
  padding-inline: 0;
  padding-bottom: 0;
}
.packet-summary,
.grant-form,
.claim-code,
.auto-scope {
  color: var(--ink-secondary);
  font-size: var(--text-sm);
}
.packet-summary,
.grant-form {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
}
.packet-json pre {
  font-size: var(--text-xs);
  white-space: pre-wrap;
  overflow: auto;
  max-height: 280px;
  background: var(--surface-sunken);
  border-radius: var(--r-control);
  padding: 12px;
}
.agent-confirm input {
  min-width: 0;
  flex: 1 1 200px;
}
.grant-form,
.auto-scope {
  border-top: 1px solid var(--line);
  padding-top: 14px;
}
.claim-code {
  font-size: var(--text-xs);
}
.claim-code code {
  white-space: normal;
}
.workflow-link {
  width: 100%;
  padding: 12px 4px;
  border-bottom: 1px solid var(--line);
  text-align: start;
  overflow-wrap: anywhere;
}
.workflow-link span {
  flex: 1 1 200px;
}
.workflow-link:hover {
  color: var(--accent-text);
}
.workflow-link small {
  color: var(--ink-secondary);
}
.is-offline .bp-learn-hero * {
  animation: none !important;
}
@container desk (max-width:650px) {
  .bp-learn-hero {
    padding-inline: 18px;
  }
  .bp-hero-body {
    grid-template-columns: minmax(280px, 1.15fr) minmax(0, 1fr);
  }
  .bp-stage-art {
    min-height: 177px;
  }
}
@container desk (max-width:579px) {
  .bp-hero-body {
    display: flex;
    flex-direction: column-reverse;
    gap: 10px;
    align-items: stretch;
  }
  .bp-hero-copy {
    gap: 10px;
  }
  .bp-learn-hero {
    gap: 5px;
    padding: 15px 18px 18px;
  }
  .bp-learn-hero::before {
    mask-image: linear-gradient(0deg, transparent 43%, #0008 73%, transparent 103%);
  }
  .bp-learn-hero::after {
    background: radial-gradient(
      ellipse 51% 37% at 50% 30%,
      color-mix(in srgb, var(--art-color) 14%, transparent),
      transparent
    );
  }
  .bp-stage-art {
    align-self: center;
    max-width: 275px;
    min-height: 150px;
    height: 150px;
  }
  .bp-hero-copy h2 {
    font-size: 21px;
  }
  .bp-art-stack {
    width: clamp(78px, 31cqi, 85px);
    left: 69%;
  }
  .bp-art-cursor {
    right: 7%;
    top: 72%;
  }
  .bp-art-cursor .bp-pointer {
    width: 28px;
    height: 28px;
  }
  .bp-hero-copy p {
    max-width: 34em;
  }
  .bp-operation {
    margin-top: 5px;
  }
}
@container desk (max-width:360px) {
  .bp-learn-hero {
    padding-inline: 14px;
  }
  .bp-hero-copy h2 {
    font-size: 20px;
  }
  .bp-stage-art {
    height: 137px;
    min-height: 137px;
    max-width: 218px;
  }
  .bp-operation {
    gap: 6px;
  }
  .bp-operation button {
    padding-inline: 9px;
    font-size: 12px;
  }
  .bp-evidence {
    gap: 8px;
  }
  .bp-hero-ctrl {
    gap: 4px;
  }
  .learning-output-tabs {
    flex-wrap: wrap;
  }
}
@media (prefers-reduced-motion: reduce) {
  .bp-learn-hero * {
    animation: none !important;
    transition: none !important;
  }
}
</style>
