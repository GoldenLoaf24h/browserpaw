<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import OverviewCanvas from './OverviewCanvas.vue';
import WorkflowHeroCard from './WorkflowHeroCard.vue';
import SearchCorePanel from './SearchCorePanel.vue';
import GatewayAccessCard from './GatewayAccessCard.vue';
import AnimatedNumber from './AnimatedNumber.vue';
import { useOptionsCenterContext } from '../composables/useOptionsCenter';

const {
  t,
  language,
  insights,
  insightsLoading,
  activePluginCount,
  selectMarketplaceView,
  overviewPanel,
  openOverviewPanel,
} = useOptionsCenterContext();

const tokens = computed(() => insights.value?.estimatedTokensSaved);
const tokenTotal = computed(() =>
  tokens.value == null
    ? undefined
    : new Intl.NumberFormat(language.value).format(tokens.value) + ' Tokens',
);
const tokenPrecision = computed(() => {
  const count = tokens.value ?? 0;
  if (count < 1000) return 6;
  if (count < 10_000) return 5;
  if (count < 100_000) return 4;
  return count < 1_000_000 ? 3 : 2;
});
const metrics = computed(() => [
  {
    label: t('metricTokens'),
    value: tokens.value == null ? undefined : tokens.value / 1_000_000,
    unit: 'M',
    exact: tokenTotal.value,
    hint: [tokenTotal.value, t('metricTokenHint')].filter(Boolean).join(' · '),
  },
  { label: t('metricCommands'), value: insights.value?.totalCommands },
  { label: t('metricUsageDays'), value: insights.value?.usageDays, hint: t('metricDaysHint') },
  { label: t('metricActivePlugins'), value: activePluginCount.value, link: true },
]);
const stage = ref<HTMLElement>();

watch(overviewPanel, async (panel) => {
  if (!panel) return;
  await nextTick();
  const target = stage.value?.querySelector<HTMLElement>(`[data-type="${panel}"] .bp-x`);
  target?.focus({ preventScroll: true });
});

function onGlobalKey(event: KeyboardEvent) {
  if (event.key === 'Escape' && overviewPanel.value !== null) {
    event.preventDefault();
    openOverviewPanel(null, null, true);
  }
}

onMounted(() => window.addEventListener('keydown', onGlobalKey));
onUnmounted(() => window.removeEventListener('keydown', onGlobalKey));
</script>

<template>
  <section class="overview overview-desk">
    <section class="kpi-strip" :aria-label="t('observability')" :aria-busy="insightsLoading">
      <component
        :is="metric.link ? 'button' : 'div'"
        v-for="metric in metrics"
        :key="metric.label"
        :type="metric.link ? 'button' : undefined"
        class="kpi-card"
        :title="metric.hint"
        @click="metric.link && selectMarketplaceView('installed')"
      >
        <span class="kpi-value" :class="{ 'is-long': (metric.value ?? 0) >= 100000000 }"
          ><AnimatedNumber
            :value="metric.value ?? '—'"
            :aria-label="metric.exact"
            :suffix="metric.value != null ? metric.unit : undefined"
            :maximum-fraction-digits="metric.unit ? tokenPrecision : undefined"
            :locale="language"
        /></span>
        <small
          >{{ metric.label }} <i-lucide-arrow-up-right v-if="metric.link" aria-hidden="true"
        /></small>
        <span v-if="metric.hint" class="sr-only">{{ metric.hint }}</span>
      </component>
    </section>
    <div ref="stage" class="overview-stage">
      <div
        class="overview-stage-canvas"
        :class="{ 'is-dimmed': overviewPanel !== null }"
        :inert="overviewPanel !== null"
      >
        <OverviewCanvas />
      </div>

      <Transition name="overview-panel-swap">
        <SearchCorePanel
          v-if="overviewPanel === 'sources'"
          key="sources"
          mode="panel"
          class="overview-stage-panel"
        />
        <GatewayAccessCard
          v-else-if="overviewPanel === 'gateway'"
          key="gateway"
          mode="panel"
          class="overview-stage-panel"
        />
        <WorkflowHeroCard
          v-else-if="overviewPanel === 'work'"
          key="work"
          mode="panel"
          class="overview-stage-panel"
        />
      </Transition>
    </div>

    <div class="overview-hub">
      <WorkflowHeroCard mode="card" />
      <SearchCorePanel mode="card" />
      <GatewayAccessCard mode="card" />
    </div>
  </section>
</template>

<style scoped>
.overview-desk {
  --hub-gap: clamp(9px, 1.55dvh, 14px);
  --slab-h: clamp(132px, 20.5dvh, 170px);
  container: desk / size;
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr) var(--slab-h);
  gap: var(--hub-gap);
  height: 100%;
  min-width: 0;
  min-height: 0;
}
.overview-stage {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  min-width: 0;
  min-height: 0;
  position: relative;
}

.overview-stage-canvas {
  grid-area: 1 / 1;
  min-width: 0;
  display: grid;
  min-height: 0;
  grid-template-rows: minmax(0, 1fr);
  transition:
    opacity 260ms var(--ease-out),
    transform 420ms var(--ease-out);
}

.overview-stage-canvas.is-dimmed {
  opacity: 0;
  transform: scale(0.96);
  pointer-events: none;
}

.overview-stage-panel {
  grid-area: 1 / 1;
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: auto;
  overscroll-behavior: contain;
  z-index: 2;
}

.overview-panel-swap-enter-active,
.overview-panel-swap-leave-active {
  transition:
    opacity 240ms var(--ease-out),
    transform 340ms var(--ease-out);
}

.overview-panel-swap-enter-from,
.overview-panel-swap-leave-to {
  opacity: 0;
  transform: translateY(8px) scale(0.988);
}

.overview-hub {
  display: grid;
  min-width: 0;
  align-items: stretch;
  gap: var(--hub-gap);
  grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr);
  grid-template-rows: repeat(2, minmax(0, 1fr));
  min-height: 0;
  container: hub / size;
}
.overview-hub > * {
  min-height: 0;
}
@media (max-width: 760px) {
  .overview-desk {
    --hub-gap: 9px;
    --slab-h: clamp(127px, 19dvh, 159px);
  }
}
@media (max-width: 575px) {
  .overview-desk {
    --hub-gap: 8px;
    --slab-h: clamp(116px, 20dvh, 149px);
  }
}
@media (max-height: 540px) {
  .overview-desk {
    --hub-gap: 6px;
    --slab-h: 94px;
  }
}
@media (max-height: 470px) {
  .overview-desk {
    --slab-h: clamp(56px, 16dvh, 72px);
  }
  .overview-desk:has(.overview-stage-canvas.is-dimmed) {
    grid-template-rows: minmax(0, 1fr) var(--slab-h);
  }
  .overview-desk:has(.overview-stage-canvas.is-dimmed) .kpi-strip {
    display: none;
  }
}
@media (max-height: 550px), (max-width: 690px) and (max-height: 800px) {
  .overview-hub {
    grid-row: -2;
  }
  .overview-stage:has(.bp-canvas.is-zoom):not(:has(.is-dimmed)) {
    position: absolute;
    inset: 0;
    z-index: 3;
  }
  .overview-desk:has(.bp-canvas.is-zoom):not(:has(.is-dimmed)) > :is(.overview-hub, .kpi-strip) {
    visibility: hidden;
  }
}
@container desk (max-width:620px) {
  .overview-hub {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.02fr);
  }
}
@container desk (max-width:539px) {
  .overview-hub {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    grid-template-rows: minmax(0, 1.35fr) minmax(0, 1fr);
    gap: 7px;
  }
}
@container desk (max-height:365px) or ((max-height:430px) and (min-width:500px)) {
  .overview-hub {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    grid-template-rows: minmax(0, 1fr);
  }
}

@media (prefers-reduced-motion: reduce) {
  .overview-stage-canvas,
  .overview-panel-swap-enter-active,
  .overview-panel-swap-leave-active {
    transition: none;
  }
}
</style>
