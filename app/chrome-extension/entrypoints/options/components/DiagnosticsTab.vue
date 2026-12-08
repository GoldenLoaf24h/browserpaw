<script setup lang="ts">
import { useOptionsCenterContext } from '../composables/useOptionsCenter';

const {
  t,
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
</script>

<template>
  <section class="card-stack">
    <section class="surface-card">
      <div class="card-heading">
        <div>
          <h2>{{ t('hostStatus') }}</h2>
        </div>
        <div class="inline-actions">
          <button
            class="primary-button small"
            type="button"
            :disabled="doctorLoading || diagnosticsLoading || cleaningCache"
            @click="runDoctor"
          >
            <i-lucide-stethoscope aria-hidden="true" />
            {{ doctorLoading ? t('doctorRunning') : t('runDoctor') }}
          </button>
          <button
            class="secondary-button small"
            type="button"
            :disabled="doctorLoading || diagnosticsLoading || cleaningCache"
            @click="loadDiagnostics"
          >
            <i-lucide-refresh-cw aria-hidden="true" />
            {{ t('refreshDiagnostics') }}
          </button>
        </div>
      </div>
      <div class="kv-grid" :aria-busy="diagnosticsLoading || doctorLoading">
        <div
          ><span>{{ t('cliVersion') }}</span
          ><strong>{{ diagnostics?.cliVersion ?? '—' }}</strong></div
        >
        <div
          ><span>{{ t('port') }}</span
          ><strong>{{ diagnostics?.port || '—' }}</strong></div
        >
        <div
          ><span>{{ t('pid') }}</span
          ><strong>{{ diagnostics?.pid || '—' }}</strong></div
        >
        <div
          ><span>{{ t('instanceId') }}</span
          ><strong>{{ diagnostics?.instanceId ?? '—' }}</strong></div
        >
        <div
          ><span>{{ t('buildId') }}</span
          ><strong>{{ diagnostics?.extensionBuildId ?? '—' }}</strong></div
        >
        <div
          ><span>{{ t('extensionVersion') }}</span
          ><strong>{{ diagnostics?.extensionVersion ?? '—' }}</strong></div
        >
        <div>
          <span>{{ t('hostRunning') }}</span>
          <strong class="diag-state" :class="diagnostics?.hostRunning ? 'ok' : 'off'">
            <i></i>{{ diagnostics?.hostRunning ? t('on') : t('off') }}
          </strong>
        </div>
        <div>
          <span>{{ t('extensionConnected') }}</span>
          <strong class="diag-state" :class="diagnostics?.extensionConnected ? 'ok' : 'off'">
            <i></i>{{ diagnostics?.extensionConnected ? t('on') : t('off') }}
          </strong>
        </div>
      </div>
      <p
        v-if="diagnosticsNotice"
        :class="diagnosticsFailed ? 'form-error' : 'form-success'"
        :role="diagnosticsFailed ? 'alert' : 'status'"
        >{{ diagnosticsNotice }}</p
      >
      <div
        v-if="doctorLoading || doctorData"
        class="doctor-scan"
        :class="{ scanning: doctorLoading }"
      >
        <p v-if="doctorLoading" class="muted-copy" role="status">{{ t('doctorScanRunning') }}</p>
        <details v-if="doctorData" class="doctor-report reveal-details">
          <summary>
            <i-lucide-chevron-right aria-hidden="true" />
            {{ t('doctorReportTitle') }}
          </summary>
          <pre class="doctor-output">{{ JSON.stringify(doctorData, null, 2) }}</pre>
        </details>
      </div>
    </section>

    <div class="diagnostic-columns">
      <section class="surface-card">
        <div class="card-heading">
          <div>
            <h2>{{ t('recentEvents') }}</h2>
          </div>
          <span v-if="diagnostics?.events.length" class="panel-chip">
            {{ t('eventsShown', { count: Math.min(12, diagnostics.events.length) }) }}
          </span>
        </div>
        <div v-if="diagnostics?.events.length" class="event-list">
          <div
            v-for="event in diagnostics.events.slice(-12).reverse()"
            :key="event.ts + event.type"
            class="event-row"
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
              event.ok ? t('successes') : t('status')
            }}</span>
          </div>
        </div>
        <p v-else class="muted-copy">{{ t('noEvents') }}</p>
      </section>

      <section class="surface-card">
        <div class="card-heading">
          <div>
            <h2>{{ t('outCache') }}</h2>
          </div>
          <strong class="cache-size-badge">{{
            formatBytes(diagnostics?.outCache.totalBytes ?? 0)
          }}</strong>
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
    </div>
  </section>
</template>
