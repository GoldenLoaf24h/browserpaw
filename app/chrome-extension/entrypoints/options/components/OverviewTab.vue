<script setup lang="ts">
import InsightCharts from './InsightCharts.vue';
import { useOptionsCenterContext } from '../composables/useOptionsCenter';

const {
  t,
  insights,
  insightsLoading,
  savedDurationParts,
  installGuide,
  commands,
  copiedCommand,
  copyCliCommand,
} = useOptionsCenterContext();
</script>

<template>
  <section class="card-stack">
    <section :aria-label="t('observability')">
      <div class="kpi-strip">
        <div class="kpi-card">
          <span class="icon-tile lg accent" aria-hidden="true"><i-lucide-calendar /></span>
          <div class="kpi-body">
            <span class="kpi-value">{{ insights?.companionDays ?? 0 }}</span>
            <small>{{ t('metricCompanionDays') }}</small>
          </div>
        </div>
        <div class="kpi-card">
          <span class="icon-tile lg success" aria-hidden="true"><i-lucide-flame /></span>
          <div class="kpi-body">
            <span class="kpi-value">{{ insights?.streakDays ?? 0 }}</span>
            <small>{{ t('metricStreak') }}</small>
          </div>
        </div>
        <div class="kpi-card">
          <span class="icon-tile lg violet" aria-hidden="true"><i-lucide-clock /></span>
          <div class="kpi-body">
            <span class="kpi-value">
              {{ savedDurationParts.value }}
              <em v-if="savedDurationParts.unit" class="kpi-unit">{{ savedDurationParts.unit }}</em>
            </span>
            <small>{{ t('metricTimeSaved') }}</small>
          </div>
        </div>
        <div class="kpi-card">
          <span class="icon-tile lg warning" aria-hidden="true"><i-lucide-box /></span>
          <div class="kpi-body">
            <span class="kpi-value">{{ insights?.activePluginsCount ?? 0 }}</span>
            <small>{{ t('metricActivePlugins') }}</small>
          </div>
        </div>
      </div>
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
