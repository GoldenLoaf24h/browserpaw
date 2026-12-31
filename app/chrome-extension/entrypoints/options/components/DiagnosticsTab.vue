<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import AnimatedNumber from './AnimatedNumber.vue';
import ViewStack from './ViewStack.vue';
import { useOptionsCenterContext } from '../composables/useOptionsCenter';

const {
  t,
  language,
  installGuide,
  commands,
  copiedCommand,
  copyCliCommand,
  doctorLoading,
  diagnosticsLoading,
  runDoctor,
  loadDiagnostics,
  diagnostics,
  diagnosticsNotice,
  diagnosticsFailed,
  doctorData,
  doctorResult,
  derivedDiagnostics,
  formatEventTime,
  formatBytes,
  cachePreview,
  cacheClearing,
  cacheError,
  cacheClearResult,
  storageHostUpgradeNeeded,
  taskFilesPreview,
  taskFilesLoading,
  taskFilesDeleting,
  taskFilesError,
  taskFilesDeleteResult,
  selectedTaskFileIds,
  memoryIconCacheEntries,
  clearRebuildableCache,
  loadTaskFilesPreview,
  resetTaskFilesSelection,
  deleteSelectedTaskFiles,
} = useOptionsCenterContext();

type CacheCategory = NonNullable<(typeof cachePreview)['value']>['categories'][number];
type CacheCategoryId = CacheCategory['id'];
type TaskItem = NonNullable<(typeof taskFilesPreview)['value']>['items'][number];
type RawEvent = NonNullable<(typeof diagnostics)['value']>['events'][number];

const NODE_NAME_KEY = {
  extension: 'diagNodeExtension',
  nativeHost: 'diagNodeNativeHost',
  cli: 'diagNodeCli',
} as const;
const NODE_STATUS_KEY = {
  ok: 'diagStatusHealthy',
  degraded: 'diagStatusDegraded',
  failed: 'diagStatusFailed',
  unchecked: 'diagStatusUnchecked',
} as const;
const CONFIRM_GUARD_MS = 350;
const DASH = '—';

// ─── Fault-first top card ──────────────────────────────────────────────

const panel = ref<'' | 'recover' | 'tech'>('');
const techToggle = ref<HTMLButtonElement>();
const recoverToggle = ref<HTMLButtonElement>();

const issue = computed(() => derivedDiagnostics.value.primaryIssue);
const recoverOpen = computed(() => panel.value === 'recover' && issue.value.needsRepair);
const techOpen = computed(() => panel.value === 'tech');
const showIssueFacts = computed(
  () => issue.value.severity === 'degraded' || issue.value.severity === 'failed',
);
const nextStepIsCommand = computed(() => /^browserpaw\s/.test(issue.value.nextStep));

function togglePanel(next: 'recover' | 'tech') {
  panel.value = panel.value === next ? '' : next;
}

function closePanel() {
  const previous = panel.value;
  panel.value = '';
  (previous === 'tech' ? techToggle : recoverToggle).value?.focus();
}

function onTopEscape(event: KeyboardEvent) {
  if (!recoverOpen.value && !techOpen.value) return;
  event.preventDefault();
  closePanel();
}

watch(
  () => issue.value.needsRepair,
  (needsRepair) => {
    if (!needsRepair && panel.value === 'recover') panel.value = '';
  },
);

async function onRunDoctor() {
  await runDoctor();
  if (doctorData.value) panel.value = 'tech';
}

function linkStatus(index: number) {
  return derivedDiagnostics.value.nodes[index]?.status ?? 'unchecked';
}

interface DoctorCheckItem {
  name: string;
  status: string;
  detail?: string;
}

const doctorChecks = computed<DoctorCheckItem[]>(() => {
  const raw = doctorData.value as Record<string, unknown> | null;
  if (!raw) return [];
  const nested =
    (raw.checks as unknown) ??
    ((raw.extension as Record<string, unknown> | undefined)?.checks as unknown);
  if (!Array.isArray(nested)) return [];
  return nested.filter(
    (item): item is DoctorCheckItem =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as Record<string, unknown>).name === 'string',
  );
});

const techRows = computed(() => {
  const summary = diagnostics.value;
  const doctor = doctorResult.value;
  const text = (value: string | number | null | undefined) =>
    value === undefined || value === null || value === '' ? DASH : String(value);
  const flag = (value: boolean | undefined) =>
    value === undefined ? DASH : value ? t('on') : t('off');
  return [
    { key: 'hostRunning', label: t('hostRunning'), value: flag(summary?.hostRunning) },
    {
      key: 'extensionConnected',
      label: t('extensionConnected'),
      value: flag(summary?.extensionConnected),
    },
    { key: 'port', label: t('port'), value: text(summary?.port || undefined) },
    { key: 'pid', label: t('pid'), value: text(summary?.pid || undefined) },
    { key: 'instanceId', label: t('instanceId'), value: text(summary?.instanceId) },
    { key: 'cliVersion', label: t('cliVersion'), value: text(summary?.cliVersion) },
    {
      key: 'extensionVersion',
      label: t('extensionVersion'),
      value: text(summary?.extensionVersion),
    },
    { key: 'extensionBuildId', label: t('buildId'), value: text(summary?.extensionBuildId) },
    {
      key: 'expectedBuildId',
      label: 'Expected build',
      value: text(doctor?.expectedBuildId ?? summary?.expectedBuildId),
    },
    {
      key: 'buildComparison',
      label: 'Build comparison',
      value: text(doctor?.buildComparison ?? summary?.buildComparison),
    },
    { key: 'protocol', label: 'Protocol', value: text(summary?.protocol) },
    { key: 'hostFingerprint', label: 'Host fingerprint', value: text(summary?.hostFingerprint) },
    {
      key: 'latencyMs',
      label: 'Doctor latency',
      value: doctor?.latencyMs === undefined ? DASH : `${doctor.latencyMs} ms`,
    },
  ];
});

// ─── Recent events (redacted projection only) ──────────────────────────

const subView = ref<'summary' | 'events'>('summary');
const eventSearch = ref('');
const eventFilter = ref<'all' | 'ok' | 'fail'>('all');
const expandedEventKey = ref<string | null>(null);
const eventsCopied = ref(false);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

interface RedactedEvent {
  ts: string;
  type: string;
  command?: string;
  ok?: boolean;
  status?: string;
  code?: string;
}

// Keeps only short identifier-like tokens without dots; arguments, domains, URLs, and free text are dropped.
function safeToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const token = value.trim().split(/\s+/)[0] ?? '';
  return /^[\w:-]{1,64}$/.test(token) ? token : undefined;
}

function safeCommand(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const token = value.trim().split(/\s+/)[0] ?? '';
  return /^[a-z][a-z0-9_:-]{0,63}$/i.test(token) ? token : undefined;
}

function safeTimestamp(value: unknown): string {
  if (typeof value !== 'string' || value.length > 40) return '';
  const trimmed = value.trim();
  if (
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(
      trimmed,
    )
  ) {
    return trimmed;
  }
  return /^\d{10,16}$/.test(trimmed) ? trimmed : '';
}

function redactEvent(event: RawEvent): RedactedEvent {
  const redacted: RedactedEvent = {
    ts: safeTimestamp(event.ts),
    type: safeToken(event.type) ?? 'event',
  };
  const command = safeCommand(event.command);
  const status = safeToken(event.status);
  const code = safeToken(event.code);
  if (command) redacted.command = command;
  if (typeof event.ok === 'boolean') redacted.ok = event.ok;
  if (status) redacted.status = status;
  if (code) redacted.code = code;
  return redacted;
}

function eventResult(event: RedactedEvent): 'ok' | 'fail' | 'unknown' {
  return event.ok === true ? 'ok' : event.ok === false ? 'fail' : 'unknown';
}

const allEvents = computed(() => [...(diagnostics.value?.events ?? [])].reverse().map(redactEvent));
const passedEventCount = computed(
  () => allEvents.value.filter((event) => event.ok === true).length,
);
const failedEventCount = computed(
  () => allEvents.value.filter((event) => event.ok === false).length,
);
const passRatePercent = computed<number | null>(() => {
  const known = passedEventCount.value + failedEventCount.value;
  return known ? Math.round((passedEventCount.value / known) * 100) : null;
});
const latestEvent = computed(() => allEvents.value[0] ?? null);

const filteredEvents = computed(() => {
  const query = eventSearch.value.trim().toLowerCase();
  return allEvents.value.filter((event) => {
    if (eventFilter.value === 'ok' && event.ok !== true) return false;
    if (eventFilter.value === 'fail' && event.ok !== false) return false;
    if (!query) return true;
    return [event.command, event.type, event.status, event.code]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(query);
  });
});

function eventKey(event: RedactedEvent, index: number): string {
  return `${event.ts}-${event.type}-${event.command ?? ''}-${index}`;
}

function eventResultLabel(event: RedactedEvent): string {
  const result = eventResult(event);
  return result === 'ok'
    ? t('successes')
    : result === 'fail'
      ? t('diagEventsFilterFail')
      : t('diagEventsUnknownRate');
}

function toggleEventDetail(key: string) {
  expandedEventKey.value = expandedEventKey.value === key ? null : key;
}

async function copyEventsJson() {
  try {
    // filteredEvents is already the allowlisted projection; nothing else can reach the clipboard.
    await navigator.clipboard.writeText(
      JSON.stringify(filteredEvents.value.map(redactCopy), null, 2),
    );
    eventsCopied.value = true;
    if (copiedTimer !== undefined) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      eventsCopied.value = false;
      copiedTimer = undefined;
    }, 1600);
  } catch {
    eventsCopied.value = false;
  }
}

function redactCopy(event: RedactedEvent): RedactedEvent {
  const { ts, type, command, ok, status, code } = event;
  return { ts, type, command, ok, status, code };
}

// ─── Split storage management ──────────────────────────────────────────

const storageCard = ref<HTMLElement>();
const cacheToggle = ref<HTMLButtonElement>();
const taskToggle = ref<HTMLButtonElement>();
const reviewButton = ref<HTMLButtonElement>();
const confirmBack = ref<HTMLButtonElement>();

const cacheOpen = ref(false);
const selectedCache = ref<CacheCategoryId[]>([]);
const taskOpen = ref(false);
const confirmStep = ref(false);
const confirmReady = ref(false);
let confirmTimer: ReturnType<typeof setTimeout> | undefined;

const cacheCategories = computed(() => cachePreview.value?.categories ?? []);
const isClearable = (category: CacheCategory) =>
  category.clearable && (category.count > 0 || category.diskBytes > 0);
const clearableIds = computed(() => cacheCategories.value.filter(isClearable).map((c) => c.id));
const cacheBytes = computed(() => cachePreview.value?.totalDiskBytes ?? 0);
const taskBytes = computed(() => taskFilesPreview.value?.deletableBytes ?? 0);
const keptBytes = computed(() => taskFilesPreview.value?.protectedBytes ?? 0);
const totalMeasuredBytes = computed(
  () =>
    cacheBytes.value +
    (taskFilesPreview.value?.totalDiskBytes ?? taskBytes.value + keptBytes.value),
);
const meterLabel = computed(
  () =>
    `${t('diagCacheTitle')} ${formatBytes(cacheBytes.value)}, ${t('diagTaskFilesTitle')} ${formatBytes(taskBytes.value)}, ${t('diagTaskFilesProtected')} ${formatBytes(keptBytes.value)}`,
);

const cacheSummaryNames = computed(() =>
  cacheCategories.value
    .filter((category) => category.count > 0 || category.diskBytes > 0)
    .map((category) => categoryName(category.id))
    .join(' · '),
);
const cacheEstimateBytes = computed(() =>
  cacheCategories.value
    .filter((category) => selectedCache.value.includes(category.id))
    .reduce((sum, category) => sum + category.diskBytes, 0),
);
const cacheResultNotes = computed(() =>
  (cacheClearResult.value?.categories ?? []).filter(
    (outcome) => outcome.skippedReason || outcome.error,
  ),
);

const taskItems = computed(() => taskFilesPreview.value?.items ?? []);
const selectedTaskBytes = computed(() =>
  taskItems.value
    .filter((item) => item.deletable && selectedTaskFileIds.value.includes(item.opaqueId))
    .reduce((sum, item) => sum + item.bytes, 0),
);
const taskDeleteNotes = computed(() => [
  ...(taskFilesDeleteResult.value?.skipped ?? []),
  ...(taskFilesDeleteResult.value?.failed ?? []),
]);

function categoryName(id: CacheCategoryId): string {
  return id === 'site_icons' ? t('diagCacheSiteIcons') : t('diagCacheMarketplaceCatalog');
}

function categoryCount(category: CacheCategory): string {
  return category.countUnit === 'entries'
    ? t('diagCacheEntriesUnit', { count: category.count })
    : t('diagCacheFilesUnit', { count: category.count });
}

function protectLabel(item: TaskItem): string {
  const probe = `${item.status} ${item.protectedReason ?? ''}`.toLowerCase();
  if (/active|running/.test(probe)) return t('diagTaskFilesProtectActive');
  if (/paused/.test(probe)) return t('diagTaskFilesProtectPaused');
  if (/workflow|referenc/.test(probe)) return t('diagTaskFilesProtectReferenced');
  return t('diagTaskFilesProtectUnknown');
}

function protectTone(item: TaskItem): 'good' | 'warn' | 'neutral' {
  const probe = `${item.status} ${item.protectedReason ?? ''}`.toLowerCase();
  if (/active|running|workflow|referenc/.test(probe)) return 'good';
  if (/paused/.test(probe)) return 'warn';
  return 'neutral';
}

function shortId(value: string | undefined): string {
  return value ? value.slice(0, 8) : DASH;
}

function taskTime(item: TaskItem): string {
  const stamp = item.updatedAt ?? item.createdAt;
  return stamp ? formatEventTime(stamp) : '';
}

function toggleCache() {
  if (cacheOpen.value) {
    cancelCache();
    return;
  }
  if (taskOpen.value) closeTaskFiles(false);
  cacheOpen.value = true;
  selectedCache.value = [...clearableIds.value];
}

function cancelCache(restoreFocus = true) {
  cacheOpen.value = false;
  selectedCache.value = [];
  if (restoreFocus) void nextTick(() => cacheToggle.value?.focus());
}

async function confirmCache() {
  if (!selectedCache.value.length || cacheClearing.value || storageHostUpgradeNeeded.value) return;
  await clearRebuildableCache([...selectedCache.value]);
  if (!cacheError.value) cancelCache();
}

function resetConfirm() {
  confirmStep.value = false;
  confirmReady.value = false;
  if (confirmTimer !== undefined) clearTimeout(confirmTimer);
  confirmTimer = undefined;
}

function toggleTaskFiles() {
  if (taskOpen.value) {
    closeTaskFiles();
    return;
  }
  if (cacheOpen.value) cancelCache(false);
  taskOpen.value = true;
  void loadTaskFilesPreview();
}

function closeTaskFiles(restoreFocus = true) {
  taskOpen.value = false;
  resetConfirm();
  resetTaskFilesSelection();
  if (restoreFocus) void nextTick(() => taskToggle.value?.focus());
}

function refreshTaskFiles() {
  resetConfirm();
  void loadTaskFilesPreview();
}

function onTaskSelectionChange() {
  resetConfirm();
}

function reviewDelete(event: MouseEvent) {
  if (event.detail > 1 || taskFilesDeleting.value || !selectedTaskFileIds.value.length) return;
  confirmStep.value = true;
  confirmReady.value = false;
  if (confirmTimer !== undefined) clearTimeout(confirmTimer);
  confirmTimer = setTimeout(() => {
    confirmReady.value = true;
    confirmTimer = undefined;
  }, CONFIRM_GUARD_MS);
  void nextTick(() => confirmBack.value?.focus());
}

function backFromConfirm() {
  resetConfirm();
  void nextTick(() => reviewButton.value?.focus());
}

async function executeDelete(event: MouseEvent) {
  if (
    !confirmReady.value ||
    event.detail > 1 ||
    taskFilesDeleting.value ||
    storageHostUpgradeNeeded.value
  )
    return;
  resetConfirm();
  await deleteSelectedTaskFiles(true);
}

watch(
  () => selectedTaskFileIds.value.length,
  (count) => {
    if (!count && confirmStep.value) resetConfirm();
  },
);

function onStorageEscape(event: KeyboardEvent) {
  if (confirmStep.value) {
    event.preventDefault();
    backFromConfirm();
  } else if (taskOpen.value) {
    event.preventDefault();
    closeTaskFiles();
  } else if (cacheOpen.value) {
    event.preventDefault();
    cancelCache();
  }
}

onUnmounted(() => {
  if (copiedTimer !== undefined) clearTimeout(copiedTimer);
  if (confirmTimer !== undefined) clearTimeout(confirmTimer);
});
</script>

<template>
  <ViewStack :backward="subView === 'summary'">
    <section v-if="subView === 'summary'" key="diag-summary" class="card-stack">
      <section
        class="surface-card diag-top-card"
        :class="{ 'is-stale': derivedDiagnostics.diagnosticsStale }"
        :aria-busy="diagnosticsLoading || doctorLoading"
        @keydown.esc="onTopEscape"
      >
        <div class="card-heading diag-hero-head">
          <div class="diag-title-group">
            <h2>{{ t('hostStatus') }}</h2>
            <span v-if="derivedDiagnostics.checkedAtLabel" class="diag-checked" role="status">
              {{ t('diagCheckedAt', { time: derivedDiagnostics.checkedAtLabel }) }}
            </span>
          </div>
          <div class="inline-actions">
            <button
              ref="techToggle"
              class="secondary-button small"
              type="button"
              aria-controls="diag-tech-drawer"
              :aria-expanded="techOpen"
              @click="togglePanel('tech')"
            >
              {{ t('diagTechnicalDetails') }}
              <i-lucide-chevron-right class="diag-chevron" aria-hidden="true" />
            </button>
            <button
              class="primary-button small diag-doctor-btn"
              type="button"
              :disabled="doctorLoading || diagnosticsLoading"
              @click="onRunDoctor"
            >
              <span class="diag-btn-icon" aria-hidden="true">
                <i-lucide-loader-2 v-if="doctorLoading" class="diag-spin" />
                <i-lucide-stethoscope v-else />
              </span>
              <span>{{ doctorLoading ? t('doctorRunning') : t('runDoctor') }}</span>
            </button>
            <button
              class="secondary-button small"
              type="button"
              :disabled="doctorLoading || diagnosticsLoading"
              @click="loadDiagnostics"
            >
              <i-lucide-refresh-cw
                :class="{ 'diag-spin': diagnosticsLoading }"
                aria-hidden="true"
              />
              {{ t('diagRecheck') }}
            </button>
          </div>
        </div>

        <div class="diag-chain" role="group" :aria-label="t('hostStatus')">
          <template v-for="(node, index) in derivedDiagnostics.nodes" :key="node.id">
            <span
              v-if="index > 0"
              class="diag-chain-link"
              :data-status="linkStatus(index)"
              aria-hidden="true"
            >
              <i-lucide-chevron-right />
            </span>
            <div class="diag-node" :data-status="node.status">
              <strong>{{ t(NODE_NAME_KEY[node.id]) }}</strong>
              <span class="diag-node-badge"
                ><i aria-hidden="true"></i>{{ t(NODE_STATUS_KEY[node.status]) }}</span
              >
              <small v-if="node.detail">{{ node.detail }}</small>
            </div>
          </template>
        </div>

        <div
          class="diag-issue-banner"
          :data-severity="issue.severity"
          :role="issue.severity === 'failed' || issue.severity === 'degraded' ? 'alert' : 'status'"
        >
          <span class="diag-issue-mark" aria-hidden="true"><i></i></span>
          <div class="diag-issue-copy">
            <h3>{{ issue.title }}</h3>
            <dl v-if="showIssueFacts" class="diag-issue-facts">
              <div v-if="issue.locationNode">
                <dt>{{ t('diagIssueLocation') }}</dt>
                <dd>{{ t(NODE_NAME_KEY[issue.locationNode]) }}</dd>
              </div>
              <div v-if="issue.impact">
                <dt>{{ t('diagIssueImpact') }}</dt>
                <dd>{{ issue.impact }}</dd>
              </div>
              <div v-if="issue.nextStep">
                <dt>{{ t('diagIssueNextStep') }}</dt>
                <dd>
                  <code v-if="nextStepIsCommand">{{ issue.nextStep }}</code>
                  <template v-else>{{ issue.nextStep }}</template>
                </dd>
              </div>
            </dl>
            <p v-else-if="issue.impact">{{ issue.impact }}</p>
          </div>
          <button
            v-if="issue.needsRepair"
            ref="recoverToggle"
            class="secondary-button small"
            type="button"
            aria-controls="diag-recover-drawer"
            :aria-expanded="recoverOpen"
            @click="togglePanel('recover')"
          >
            {{ t('diagRecoverySteps') }}
            <i-lucide-chevron-right class="diag-chevron" aria-hidden="true" />
          </button>
        </div>

        <ul v-if="derivedDiagnostics.userNotes.length" class="diag-user-notes" role="status">
          <li v-for="note in derivedDiagnostics.userNotes" :key="note">{{ note }}</li>
        </ul>

        <p v-if="doctorLoading" class="muted-copy diag-doctor-line" role="status">
          {{ t('doctorScanRunning') }}
        </p>
        <p
          v-else-if="diagnosticsNotice"
          class="diag-doctor-line"
          :class="diagnosticsFailed ? 'form-error' : 'form-success'"
          :role="diagnosticsFailed ? 'alert' : 'status'"
        >
          {{ diagnosticsNotice }}
        </p>

        <div
          id="diag-recover-drawer"
          class="card-resize-disclosure"
          :data-open="recoverOpen"
          :inert="!recoverOpen"
        >
          <div class="card-resize-inner">
            <div class="diag-drawer-body">
              <ol v-if="issue.nextStep" class="diag-steps">
                <li>
                  <code v-if="nextStepIsCommand">{{ issue.nextStep }}</code>
                  <template v-else>{{ issue.nextStep }}</template>
                  <button
                    v-if="nextStepIsCommand"
                    class="icon-button"
                    :class="{ copied: copiedCommand === issue.nextStep }"
                    type="button"
                    :aria-label="t('copyCommand')"
                    @click="copyCliCommand(issue.nextStep)"
                  >
                    <i-lucide-check v-if="copiedCommand === issue.nextStep" aria-hidden="true" />
                    <i-lucide-copy v-else aria-hidden="true" />
                  </button>
                </li>
              </ol>
              <div class="diag-setup-head">
                <h3>{{ t('cliSetup') }}</h3>
                <a class="text-link" :href="installGuide" target="_blank" rel="noopener noreferrer">
                  INSTALL.md
                </a>
              </div>
              <ul class="command-list">
                <li v-for="entry in commands" :key="entry.command">
                  <div>
                    <span>{{ entry.name }}</span>
                    <code>{{ entry.command }}</code>
                  </div>
                  <button
                    class="icon-button"
                    :class="{ copied: copiedCommand === entry.command }"
                    type="button"
                    :aria-label="t('copyCommand')"
                    @click="copyCliCommand(entry.command)"
                  >
                    <Transition name="icon-swap" mode="out-in">
                      <i-lucide-check
                        v-if="copiedCommand === entry.command"
                        key="ok"
                        aria-hidden="true"
                      />
                      <i-lucide-copy v-else key="cp" aria-hidden="true" />
                    </Transition>
                  </button>
                </li>
              </ul>
            </div>
          </div>
        </div>

        <div
          id="diag-tech-drawer"
          class="card-resize-disclosure"
          :data-open="techOpen"
          :inert="!techOpen"
        >
          <div class="card-resize-inner">
            <div class="diag-drawer-body">
              <dl class="diag-kv-list">
                <div v-for="row in techRows" :key="row.key" class="diag-kv-row">
                  <dt>{{ row.label }}</dt>
                  <dd>
                    <code class="diag-mono" :title="row.value">{{ row.value }}</code>
                  </dd>
                </div>
              </dl>
              <div
                v-if="doctorLoading || doctorData"
                class="doctor-scan"
                :class="{ scanning: doctorLoading }"
              >
                <ul v-if="doctorChecks.length" class="doctor-check-list">
                  <li v-for="check in doctorChecks" :key="check.name" class="doctor-check-item">
                    <span
                      class="event-dot"
                      :class="{ ok: check.status === 'pass' || check.status === 'ok' }"
                      aria-hidden="true"
                    ></span>
                    <strong>{{ check.name }}</strong>
                    <small>{{ check.detail || check.status }}</small>
                  </li>
                </ul>
                <details v-if="doctorData" class="doctor-report reveal-details">
                  <summary>
                    <i-lucide-chevron-right aria-hidden="true" />
                    {{ t('diagRawReport') }}
                  </summary>
                  <pre class="doctor-output">{{ JSON.stringify(doctorData, null, 2) }}</pre>
                </details>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section
        ref="storageCard"
        class="surface-card diag-storage-card"
        @keydown.esc="onStorageEscape"
      >
        <div class="card-heading">
          <div>
            <h2>{{ t('diagStorageTitle') }}</h2>
          </div>
          <strong class="diag-storage-total">{{
            t('diagStorageMeasured', { size: formatBytes(totalMeasuredBytes) })
          }}</strong>
        </div>

        <div class="diag-meter-block">
          <div class="diag-meter" role="img" :aria-label="meterLabel">
            <span
              v-if="cacheBytes > 0"
              class="diag-seg cache"
              :style="{ flexGrow: cacheBytes }"
            ></span>
            <span
              v-if="taskBytes > 0"
              class="diag-seg task"
              :style="{ flexGrow: taskBytes }"
            ></span>
            <span
              v-if="keptBytes > 0"
              class="diag-seg kept"
              :style="{ flexGrow: keptBytes }"
            ></span>
          </div>
          <div class="diag-legend">
            <span
              ><i class="diag-dot cache" aria-hidden="true"></i>{{ t('diagCacheTitle') }}
              <strong>{{ formatBytes(cacheBytes) }}</strong></span
            >
            <span
              ><i class="diag-dot task" aria-hidden="true"></i>{{ t('diagTaskFilesTitle') }}
              <strong>{{ formatBytes(taskBytes) }}</strong></span
            >
            <span
              ><i class="diag-dot kept" aria-hidden="true"></i>{{ t('diagTaskFilesProtected') }}
              <strong>{{ formatBytes(keptBytes) }}</strong></span
            >
          </div>
        </div>

        <p v-if="storageHostUpgradeNeeded" class="diag-storage-notice" role="status">
          {{ t('diagStorageHostUpgrade') }}
        </p>

        <div class="diag-group">
          <div class="diag-group-row">
            <div class="diag-group-copy">
              <strong>{{ t('diagCacheTitle') }}</strong>
              <small>{{ cacheSummaryNames || t('diagCacheDesc') }}</small>
            </div>
            <div class="diag-group-end">
              <strong class="diag-group-size">{{ formatBytes(cacheBytes) }}</strong>
              <button
                ref="cacheToggle"
                class="primary-button small"
                type="button"
                aria-controls="diag-cache-drawer"
                :aria-expanded="cacheOpen"
                :disabled="
                  !cacheOpen && (storageHostUpgradeNeeded || cacheClearing || !clearableIds.length)
                "
                @click="toggleCache"
              >
                {{ t('diagCachePreviewToggle') }}
                <i-lucide-chevron-right class="diag-chevron" aria-hidden="true" />
              </button>
            </div>
          </div>
          <div
            id="diag-cache-drawer"
            class="card-resize-disclosure"
            :data-open="cacheOpen"
            :inert="!cacheOpen"
          >
            <div class="card-resize-inner">
              <ul class="diag-drawer-list">
                <li v-for="category in cacheCategories" :key="category.id" class="diag-item">
                  <label class="diag-item-check">
                    <input
                      v-model="selectedCache"
                      type="checkbox"
                      class="paw-checkbox"
                      :value="category.id"
                      :disabled="!isClearable(category) || cacheClearing"
                    />
                    <span class="diag-item-copy">
                      <span class="diag-item-title">
                        {{ categoryName(category.id) }}
                        <span class="diag-badge" data-tone="neutral">{{
                          category.scope === 'profile'
                            ? t('diagCacheScopeProfile')
                            : t('diagCacheScopeGlobal')
                        }}</span>
                      </span>
                      <small>{{ categoryCount(category) }}</small>
                    </span>
                  </label>
                  <span class="diag-item-size">{{ formatBytes(category.diskBytes) }}</span>
                </li>
              </ul>
              <div class="diag-drawer-foot">
                <span class="diag-foot-meta" aria-live="polite">{{
                  t('diagCacheEstimate', { size: formatBytes(cacheEstimateBytes) })
                }}</span>
                <div class="diag-foot-actions">
                  <button class="secondary-button small" type="button" @click="cancelCache()">
                    {{ t('cancel') }}
                  </button>
                  <button
                    class="primary-button small"
                    type="button"
                    :disabled="!selectedCache.length || cacheClearing || storageHostUpgradeNeeded"
                    @click="confirmCache"
                  >
                    {{ cacheClearing ? t('loading') : t('diagCacheClearAction') }}
                  </button>
                </div>
              </div>
            </div>
          </div>
          <div
            v-if="cacheClearResult && !cacheOpen && !cacheError"
            class="diag-result"
            role="status"
          >
            {{
              t('diagCacheResult', {
                size: formatBytes(cacheClearResult.freedBytes),
                files: cacheClearResult.removedFiles,
              })
            }}
            <ul v-if="cacheResultNotes.length">
              <li v-for="outcome in cacheResultNotes" :key="outcome.id">
                {{ categoryName(outcome.id) }} · {{ outcome.skippedReason || outcome.error }}
              </li>
            </ul>
          </div>
          <p v-if="cacheError" class="form-error diag-group-error" role="alert">
            {{ cacheError }}
          </p>
        </div>

        <div class="diag-group">
          <div class="diag-group-row">
            <div class="diag-group-copy">
              <strong>{{ t('diagTaskFilesTitle') }}</strong>
              <small>{{ t('diagTaskFilesDesc') }}</small>
            </div>
            <div class="diag-group-end">
              <strong v-if="taskFilesPreview" class="diag-group-size">{{
                formatBytes(taskFilesPreview.totalDiskBytes)
              }}</strong>
              <button
                ref="taskToggle"
                class="secondary-button small"
                type="button"
                aria-controls="diag-task-drawer"
                :aria-expanded="taskOpen"
                :disabled="!taskOpen && storageHostUpgradeNeeded"
                @click="toggleTaskFiles"
              >
                {{ t('diagTaskFilesToggle') }}
                <i-lucide-chevron-right class="diag-chevron" aria-hidden="true" />
              </button>
            </div>
          </div>
          <div
            id="diag-task-drawer"
            class="card-resize-disclosure"
            :data-open="taskOpen"
            :inert="!taskOpen"
          >
            <div class="card-resize-inner">
              <div class="diag-drawer-toolbar">
                <p
                  v-if="taskFilesPreview?.ledgerUnavailable"
                  class="diag-storage-notice warn"
                  role="status"
                >
                  {{ t('diagTaskFilesLedgerWarn') }}
                </p>
                <button
                  class="icon-button"
                  type="button"
                  :aria-label="t('diagRecheck')"
                  :disabled="taskFilesLoading || taskFilesDeleting"
                  @click="refreshTaskFiles"
                >
                  <i-lucide-refresh-cw
                    :class="{ 'diag-spin': taskFilesLoading }"
                    aria-hidden="true"
                  />
                </button>
              </div>
              <p
                v-if="taskFilesLoading && !taskItems.length"
                class="muted-copy diag-drawer-note"
                role="status"
              >
                {{ t('loading') }}
              </p>
              <p v-else-if="!taskItems.length" class="muted-copy diag-drawer-note">
                {{ t('diagTaskFilesEmpty') }}
              </p>
              <ul v-else class="diag-drawer-list" :aria-busy="taskFilesLoading">
                <li
                  v-for="item in taskItems"
                  :key="item.opaqueId"
                  class="diag-item"
                  :class="{ 'is-locked': !item.deletable }"
                >
                  <label class="diag-item-check">
                    <input
                      v-model="selectedTaskFileIds"
                      type="checkbox"
                      class="paw-checkbox"
                      :value="item.opaqueId"
                      :disabled="!item.deletable || taskFilesDeleting"
                      @change="onTaskSelectionChange"
                    />
                    <span class="diag-item-copy">
                      <span class="diag-item-title">
                        <code>{{ shortId(item.taskId ?? item.opaqueId) }}</code>
                        <span
                          v-if="!item.deletable"
                          class="diag-badge"
                          :data-tone="protectTone(item)"
                        >
                          <i-lucide-lock aria-hidden="true" />{{ protectLabel(item) }}
                        </span>
                      </span>
                      <small>
                        <template v-if="taskTime(item)">{{ taskTime(item) }} · </template
                        >{{ t('diagCacheFilesUnit', { count: item.fileCount }) }}
                      </small>
                      <span v-if="item.fileTypes.length" class="diag-chips">
                        <span v-for="type in item.fileTypes" :key="type" class="diag-chip">{{
                          type
                        }}</span>
                      </span>
                    </span>
                  </label>
                  <span class="diag-item-size">{{ formatBytes(item.bytes) }}</span>
                </li>
              </ul>

              <p v-if="taskFilesError" class="form-error diag-drawer-note" role="alert">
                {{ taskFilesError }}
              </p>

              <div v-if="taskFilesDeleteResult && !confirmStep" class="diag-result" role="status">
                {{
                  t('diagTaskFilesResult', {
                    size: formatBytes(taskFilesDeleteResult.freedBytes),
                    deleted: taskFilesDeleteResult.deleted.length,
                    skipped: taskFilesDeleteResult.skipped.length,
                    failed: taskFilesDeleteResult.failed.length,
                  })
                }}
                <ul v-if="taskDeleteNotes.length">
                  <li v-for="note in taskDeleteNotes" :key="note.opaqueId">
                    <code>{{ shortId(note.taskId ?? note.opaqueId) }}</code>
                    · {{ note.reason || note.error || DASH }}
                  </li>
                </ul>
              </div>

              <div class="diag-drawer-foot">
                <template v-if="!confirmStep">
                  <span class="diag-foot-meta" aria-live="polite">{{
                    selectedTaskFileIds.length ? formatBytes(selectedTaskBytes) : ''
                  }}</span>
                  <div class="diag-foot-actions">
                    <button class="secondary-button small" type="button" @click="closeTaskFiles()">
                      {{ t('close') }}
                    </button>
                    <button
                      ref="reviewButton"
                      class="danger-button small"
                      type="button"
                      :disabled="
                        selectedTaskFileIds.length === 0 ||
                        taskFilesDeleting ||
                        storageHostUpgradeNeeded
                      "
                      @click="reviewDelete"
                    >
                      <i-lucide-trash-2 aria-hidden="true" />
                      {{
                        t('diagTaskFilesReviewDelete', {
                          count: selectedTaskFileIds.length,
                          size: formatBytes(selectedTaskBytes),
                        })
                      }}
                    </button>
                  </div>
                </template>
                <template v-else>
                  <span class="diag-foot-meta warn" role="alert">{{
                    t('diagTaskFilesConfirmWarn', {
                      count: selectedTaskFileIds.length,
                      size: formatBytes(selectedTaskBytes),
                    })
                  }}</span>
                  <div class="diag-foot-actions">
                    <button
                      ref="confirmBack"
                      class="secondary-button small"
                      type="button"
                      @click="backFromConfirm"
                    >
                      {{ t('diagTaskFilesConfirmBack') }}
                    </button>
                    <button
                      class="danger-button small"
                      type="button"
                      :disabled="!confirmReady || taskFilesDeleting || storageHostUpgradeNeeded"
                      @click="executeDelete"
                    >
                      {{ taskFilesDeleting ? t('loading') : t('diagTaskFilesConfirmExecute') }}
                    </button>
                  </div>
                </template>
              </div>
            </div>
          </div>
        </div>

        <footer class="diag-storage-foot">
          <span class="diag-kept-note">
            <i-lucide-lock aria-hidden="true" />{{ t('diagStorageKeptNote') }}
          </span>
          <span class="diag-memory-note">{{
            t('diagStorageMemoryNote', { count: memoryIconCacheEntries })
          }}</span>
        </footer>
      </section>

      <section class="surface-card diag-events-summary-card">
        <div class="card-heading">
          <div>
            <h2>{{ t('diagEventsSummaryTitle') }}</h2>
          </div>
          <span class="panel-chip">
            <AnimatedNumber :value="allEvents.length" :locale="language" />
          </span>
        </div>
        <p class="muted-copy">{{ t('diagEventsSummaryDesc') }}</p>

        <div class="diag-events-pills">
          <span class="diag-stat-pill ok">
            <i></i>{{ t('diagEventsFilterOk') }} · {{ passedEventCount }}
          </span>
          <span class="diag-stat-pill" :class="{ fail: failedEventCount > 0 }">
            <i></i>{{ t('diagEventsFilterFail') }} · {{ failedEventCount }}
          </span>
        </div>

        <div v-if="latestEvent" class="diag-latest-preview">
          <span class="event-dot" :class="eventResult(latestEvent)" aria-hidden="true"></span>
          <div class="diag-latest-copy">
            <strong>{{ latestEvent.command || latestEvent.type }}</strong>
            <small>{{ latestEvent.status || latestEvent.code || latestEvent.type }}</small>
          </div>
          <span class="event-time">{{ formatEventTime(latestEvent.ts) }}</span>
        </div>
        <p v-else class="muted-copy">{{ t('noEvents') }}</p>

        <div class="diag-events-cta">
          <button
            type="button"
            class="secondary-button learn-hover-btn"
            @click="subView = 'events'"
          >
            <span>{{ t('diagOpenEventsPage') }}</span>
            <span class="learn-arrow" aria-hidden="true">
              <svg
                viewBox="0 0 16 16"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <line class="learn-arrow-shaft" x1="3" y1="8" x2="12.5" y2="8" />
                <line class="learn-arrow-top" x1="8.5" y1="4" x2="12.5" y2="8" />
                <line class="learn-arrow-bottom" x1="8.5" y1="12" x2="12.5" y2="8" />
              </svg>
            </span>
          </button>
        </div>
      </section>
    </section>

    <section v-else key="diag-events" class="card-stack">
      <section class="surface-card diag-analyzer-card">
        <div class="card-heading diag-analyzer-head">
          <div class="diag-title-group">
            <button type="button" class="secondary-button small" @click="subView = 'summary'">
              <i-lucide-arrow-left aria-hidden="true" />
              {{ t('diagBackToDiagnostics') }}
            </button>
            <h2>{{ t('recentEvents') }}</h2>
            <span class="panel-chip">
              <AnimatedNumber :value="filteredEvents.length" :locale="language" />
            </span>
          </div>
          <div class="inline-actions">
            <button
              type="button"
              class="secondary-button small"
              :disabled="!filteredEvents.length"
              @click="copyEventsJson"
            >
              <Transition name="icon-swap" mode="out-in">
                <i-lucide-check v-if="eventsCopied" key="ok" aria-hidden="true" />
                <i-lucide-copy v-else key="cp" aria-hidden="true" />
              </Transition>
              {{ eventsCopied ? t('diagEventsCopied') : t('diagEventsCopyRedacted') }}
            </button>
            <button
              type="button"
              class="secondary-button small"
              :disabled="diagnosticsLoading"
              @click="loadDiagnostics"
            >
              <i-lucide-refresh-cw
                :class="{ 'diag-spin': diagnosticsLoading }"
                aria-hidden="true"
              />
              {{ t('refreshDiagnostics') }}
            </button>
          </div>
        </div>

        <div class="diag-analyzer-stats">
          <div class="diag-mini-stat">
            <strong><AnimatedNumber :value="allEvents.length" :locale="language" /></strong>
            <small>{{ t('diagEventsTotal') }}</small>
          </div>
          <div class="diag-mini-stat">
            <strong>
              <AnimatedNumber v-if="passRatePercent !== null" :value="passRatePercent" suffix="%" />
              <template v-else>{{ t('diagEventsUnknownRate') }}</template>
            </strong>
            <small>{{ t('diagEventsPassRate') }}</small>
          </div>
          <div class="diag-mini-stat">
            <strong><AnimatedNumber :value="failedEventCount" :locale="language" /></strong>
            <small>{{ t('diagEventsErrors') }}</small>
          </div>
        </div>

        <div class="diag-analyzer-toolbar">
          <div class="search-field" role="search">
            <i-lucide-search aria-hidden="true" />
            <input
              v-model="eventSearch"
              type="search"
              :placeholder="t('diagEventsSearchPlaceholder')"
              :aria-label="t('diagEventsSearchPlaceholder')"
            />
          </div>
          <div class="source-filter-pills" role="group" :aria-label="t('status')">
            <button
              type="button"
              class="source-pill"
              :aria-pressed="eventFilter === 'all'"
              @click="eventFilter = 'all'"
            >
              {{ t('diagEventsFilterAll') }}
            </button>
            <button
              type="button"
              class="source-pill"
              :aria-pressed="eventFilter === 'ok'"
              @click="eventFilter = 'ok'"
            >
              {{ t('diagEventsFilterOk') }}
            </button>
            <button
              type="button"
              class="source-pill"
              :aria-pressed="eventFilter === 'fail'"
              @click="eventFilter = 'fail'"
            >
              {{ t('diagEventsFilterFail') }}
            </button>
          </div>
        </div>

        <ViewStack>
          <div
            v-if="filteredEvents.length"
            :key="eventFilter"
            class="event-list diag-analyzer-list"
          >
            <div
              v-for="(event, idx) in filteredEvents"
              :key="eventKey(event, idx)"
              class="diag-event-item"
            >
              <button
                type="button"
                class="event-row diag-event-trigger"
                :aria-expanded="expandedEventKey === eventKey(event, idx)"
                @click="toggleEventDetail(eventKey(event, idx))"
              >
                <span class="event-dot" :class="eventResult(event)" aria-hidden="true"></span>
                <div class="event-body">
                  <div class="event-main">
                    <strong>{{ event.command || event.type }}</strong>
                    <span class="event-time">{{ formatEventTime(event.ts) }}</span>
                  </div>
                  <small>{{ event.status || event.code || event.type }}</small>
                </div>
                <span class="event-result" :class="eventResult(event)">{{
                  eventResultLabel(event)
                }}</span>
              </button>
              <div
                class="card-resize-disclosure"
                :data-open="expandedEventKey === eventKey(event, idx)"
                :inert="expandedEventKey !== eventKey(event, idx)"
              >
                <div class="card-resize-inner">
                  <pre class="diag-event-json">{{ JSON.stringify(event, null, 2) }}</pre>
                </div>
              </div>
            </div>
          </div>
          <p v-else key="ev-empty" class="empty-state">{{ t('noEvents') }}</p>
        </ViewStack>
      </section>
    </section>
  </ViewStack>
</template>
