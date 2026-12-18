<script setup lang="ts">
import { computed } from 'vue';
import InsightCharts from './InsightCharts.vue';
import { successRate } from '../chart-model';
import { useOptionsCenterContext } from '../composables/useOptionsCenter';

const {
  t,
  language,
  insights,
  insightsLoading,
  savedDurationParts,
  installGuide,
  commands,
  copiedCommand,
  copyCliCommand,
  selectMarketplaceView,
} = useOptionsCenterContext();

const completion = computed(() => {
  const totals = insights.value;
  return totals
    ? successRate(totals.totalCommands, totals.successfulCommands, totals.totalTasks)
    : null;
});
const number = computed(() => new Intl.NumberFormat(language.value));
</script>

<template>
  <section class="card-stack overview">
    <section
      class="kpi-strip surface-card"
      :aria-label="t('observability')"
      :aria-busy="insightsLoading"
    >
      <div class="kpi-card saved-time">
        <svg viewBox="0 0 180 90" preserveAspectRatio="none" aria-hidden="true">
          <path
            v-for="row in 13"
            :key="row"
            :d="`M0 ${66 + row * 3} C78 ${72 - row * 4} 102 ${-48 + row * 9} 184 ${36 + row * 5}`"
          />
        </svg>
        <small><i-lucide-clock aria-hidden="true" />{{ t('metricTimeSaved') }}</small>
        <span :key="savedDurationParts.value" class="kpi-value pop-in-text">
          {{ insights ? savedDurationParts.value : '—' }}
          <em v-if="insights && savedDurationParts.unit" class="kpi-unit">{{
            savedDurationParts.unit
          }}</em>
        </span>
      </div>
      <div class="kpi-card">
        <small><i-lucide-terminal aria-hidden="true" />{{ t('metricCommands') }}</small>
        <span :key="insights?.totalCommands" class="kpi-value pop-in-text">{{
          insights ? number.format(insights.totalCommands) : '—'
        }}</span>
      </div>
      <div class="kpi-card">
        <small><i-lucide-circle-check aria-hidden="true" />{{ t('chartBrushSuccessRate') }}</small>
        <span :key="completion ?? 'empty'" class="kpi-value pop-in-text">{{
          completion === null ? '—' : `${completion}%`
        }}</span>
      </div>
      <button type="button" class="kpi-card" @click="selectMarketplaceView('installed')">
        <small><i-lucide-box aria-hidden="true" />{{ t('metricActivePlugins') }}</small>
        <span :key="insights?.activePluginsCount" class="kpi-value pop-in-text">{{
          insights?.activePluginsCount ?? '—'
        }}</span>
        <i-lucide-arrow-up-right class="kpi-link" aria-hidden="true" />
      </button>
    </section>

    <InsightCharts :insights="insights" :loading="insightsLoading" />

    <section class="surface-card quick-card">
      <div class="card-heading">
        <div>
          <h2>{{ t('cliSetup') }}</h2>
        </div>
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
              <i-lucide-check v-if="copiedCommand === entry.command" key="ok" aria-hidden="true" />
              <i-lucide-copy v-else key="cp" aria-hidden="true" />
            </Transition>
          </button>
        </li>
      </ul>
    </section>
  </section>
</template>
