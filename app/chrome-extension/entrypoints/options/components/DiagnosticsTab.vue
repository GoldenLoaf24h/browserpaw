<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import AnimatedNumber from './AnimatedNumber.vue';
import ViewStack from './ViewStack.vue';
import { useOptionsCenterContext } from '../composables/useOptionsCenter';

const {
  t,
  language,
  doctorLoading,
  diagnosticsLoading,
  cleaningCache,
  runDoctor,
  loadDiagnostics,
  diagnostics,
  diagnosticsNotice,
  diagnosticsFailed,
  doctorData,
  formatEventTime,
  formatBytes,
  cacheFillPercent,
  cleanOutCache,
} = useOptionsCenterContext();

const subView = ref<'summary' | 'events'>('summary');
const eventSearch = ref('');
const eventFilter = ref<'all' | 'ok' | 'fail'>('all');
const expandedEventKey = ref<string | null>(null);
const eventsCopied = ref(false);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

const allEvents = computed(() => [...(diagnostics.value?.events ?? [])].reverse());
const passedEventCount = computed(() => allEvents.value.filter((event) => event.ok).length);
const failedEventCount = computed(() => allEvents.value.length - passedEventCount.value);
const passRatePercent = computed(() =>
  allEvents.value.length
    ? Math.round((passedEventCount.value / allEvents.value.length) * 100)
    : 100,
);
const latestEvent = computed(() => allEvents.value[0] ?? null);

const filteredEvents = computed(() => {
  const query = eventSearch.value.trim().toLowerCase();
  return allEvents.value.filter((event) => {
    if (eventFilter.value === 'ok' && !event.ok) return false;
    if (eventFilter.value === 'fail' && event.ok) return false;
    if (!query) return true;
    const haystack = [event.command, event.type, event.status, event.code, event.domain]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(query);
  });
});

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

const hasDoctorDrawer = computed(() =>
  Boolean(doctorLoading.value || doctorData.value || diagnosticsNotice.value),
);

function eventKey(event: { ts: string; type: string; command?: string }, index: number): string {
  return `${event.ts}-${event.type}-${event.command ?? ''}-${index}`;
}

function toggleEventDetail(key: string) {
  expandedEventKey.value = expandedEventKey.value === key ? null : key;
}

async function copyEventsJson() {
  try {
    await navigator.clipboard.writeText(JSON.stringify(filteredEvents.value, null, 2));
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

onUnmounted(() => {
  if (copiedTimer !== undefined) clearTimeout(copiedTimer);
});
</script>

<template>
  <ViewStack :backward="subView === 'summary'">
    <section v-if="subView === 'summary'" key="diag-summary" class="card-stack">
      <section class="surface-card diag-hero-card">
        <div class="card-heading diag-hero-head">
          <div class="diag-title-group">
            <h2>{{ t('hostStatus') }}</h2>
            <span
              class="status-pill"
              :class="
                diagnostics?.hostRunning && diagnostics?.extensionConnected ? 'online' : 'offline'
              "
            >
              <i></i>
              {{
                diagnostics?.hostRunning && diagnostics?.extensionConnected
                  ? t('popupStatusOnline')
                  : t('popupStatusOffline')
              }}
            </span>
          </div>
          <div class="inline-actions">
            <button
              class="primary-button small diag-doctor-btn"
              type="button"
              :disabled="doctorLoading || diagnosticsLoading || cleaningCache"
              @click="runDoctor"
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
              :disabled="doctorLoading || diagnosticsLoading || cleaningCache"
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

        <div class="diag-groups" :aria-busy="diagnosticsLoading || doctorLoading">
          <div class="diag-group-panel">
            <h3 class="diag-group-title">{{ t('diagRuntimeGroup') }}</h3>
            <dl class="diag-kv-list">
              <div class="diag-kv-row">
                <dt>{{ t('hostRunning') }}</dt>
                <dd>
                  <strong class="diag-state" :class="diagnostics?.hostRunning ? 'ok' : 'off'">
                    <i></i>{{ diagnostics?.hostRunning ? t('on') : t('off') }}
                  </strong>
                </dd>
              </div>
              <div class="diag-kv-row">
                <dt>{{ t('extensionConnected') }}</dt>
                <dd>
                  <strong
                    class="diag-state"
                    :class="diagnostics?.extensionConnected ? 'ok' : 'off'"
                  >
                    <i></i>{{ diagnostics?.extensionConnected ? t('on') : t('off') }}
                  </strong>
                </dd>
              </div>
              <div class="diag-kv-row">
                <dt>{{ t('port') }}</dt>
                <dd>
                  <code class="diag-mono">{{ diagnostics?.port || '—' }}</code>
                </dd>
              </div>
              <div class="diag-kv-row">
                <dt>{{ t('pid') }}</dt>
                <dd>
                  <code class="diag-mono">{{ diagnostics?.pid || '—' }}</code>
                </dd>
              </div>
            </dl>
          </div>

          <div class="diag-group-panel">
            <h3 class="diag-group-title">{{ t('diagIdentityGroup') }}</h3>
            <dl class="diag-kv-list">
              <div class="diag-kv-row">
                <dt>{{ t('cliVersion') }}</dt>
                <dd>
                  <code class="diag-mono">{{ diagnostics?.cliVersion ?? '—' }}</code>
                </dd>
              </div>
              <div class="diag-kv-row">
                <dt>{{ t('extensionVersion') }}</dt>
                <dd>
                  <code class="diag-mono">{{ diagnostics?.extensionVersion ?? '—' }}</code>
                </dd>
              </div>
              <div class="diag-kv-row">
                <dt>{{ t('buildId') }}</dt>
                <dd>
                  <code class="diag-mono" :title="diagnostics?.extensionBuildId ?? ''">{{
                    diagnostics?.extensionBuildId ?? '—'
                  }}</code>
                </dd>
              </div>
              <div class="diag-kv-row">
                <dt>{{ t('instanceId') }}</dt>
                <dd>
                  <code class="diag-mono" :title="diagnostics?.instanceId ?? ''">{{
                    diagnostics?.instanceId ?? '—'
                  }}</code>
                </dd>
              </div>
            </dl>
          </div>
        </div>

        <div class="card-resize-disclosure" :data-open="hasDoctorDrawer" :inert="!hasDoctorDrawer">
          <div class="card-resize-inner">
            <div class="doctor-scan" :class="{ scanning: doctorLoading }">
              <div class="doctor-scan-head">
                <p v-if="doctorLoading" class="muted-copy" role="status">
                  {{ t('doctorScanRunning') }}
                </p>
                <p
                  v-else-if="diagnosticsNotice"
                  :class="diagnosticsFailed ? 'form-error' : 'form-success'"
                  :role="diagnosticsFailed ? 'alert' : 'status'"
                >
                  {{ diagnosticsNotice }}
                </p>
              </div>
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
      </section>

      <div class="diagnostic-columns">
        <section class="surface-card">
          <div class="card-heading">
            <div>
              <h2>{{ t('outCache') }}</h2>
            </div>
            <strong
              class="cache-size-badge pop-in-text"
              :key="diagnostics?.outCache.totalBytes ?? 0"
              >{{ formatBytes(diagnostics?.outCache.totalBytes ?? 0) }}</strong
            >
          </div>
          <div class="meter-bar cache-meter" role="progressbar" aria-hidden="true">
            <i class="meter-fill" :style="{ width: `${cacheFillPercent}%` }"></i>
          </div>
          <div class="kv-grid cache-card">
            <div
              ><span>{{ t('cacheLocation') }}</span
              ><code>{{ diagnostics?.outCache.directory ?? '~/.browserpaw/out' }}</code></div
            >
            <div
              ><span>{{ t('cacheBuckets') }}</span
              ><strong>{{ diagnostics?.outCache.bucketCount ?? 0 }}</strong></div
            >
            <div
              ><span>{{ t('activeBuckets') }}</span
              ><strong>{{ diagnostics?.outCache.activeTaskBuckets ?? 0 }}</strong></div
            >
          </div>
          <button
            class="secondary-button"
            type="button"
            :disabled="cleaningCache || doctorLoading || diagnosticsLoading"
            @click="cleanOutCache"
          >
            <i-lucide-trash-2 aria-hidden="true" />
            {{ cleaningCache ? t('loading') : t('cleanCache') }}
          </button>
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
            <span class="event-dot" :class="{ ok: latestEvent.ok }" aria-hidden="true"></span>
            <div class="diag-latest-copy">
              <strong>{{ latestEvent.command || latestEvent.type }}</strong>
              <small>{{
                latestEvent.status || latestEvent.code || latestEvent.domain || latestEvent.type
              }}</small>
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
      </div>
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
              {{ eventsCopied ? t('diagEventsCopied') : t('diagEventsCopyJson') }}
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
            <strong><AnimatedNumber :value="passRatePercent" suffix="%" /></strong>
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
                <span class="event-dot" :class="{ ok: event.ok }" aria-hidden="true"></span>
                <div class="event-body">
                  <div class="event-main">
                    <strong>{{ event.command || event.type }}</strong>
                    <span class="event-time">{{ formatEventTime(event.ts) }}</span>
                  </div>
                  <small>{{ event.status || event.code || event.domain || event.type }}</small>
                </div>
                <span class="event-result" :class="{ ok: event.ok }">{{
                  event.ok ? t('successes') : t('diagEventsFilterFail')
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
