<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { AchievementBadgeView, HeatmapCell, InsightsPayload } from 'chrome-mcp-shared';
import {
  comparisonScales,
  metricValue,
  plotPointIndex,
  selectedRange,
  successRate,
  type ChartMetric,
} from '../chart-model';
import { useOptionsI18n } from '../i18n';

const props = defineProps<{
  insights: InsightsPayload | null;
  loading?: boolean;
}>();

const { t, language } = useOptionsI18n();

type ChartShape = 'line' | 'area' | 'bar' | 'step';
type ChartOverlay = 'none' | 'compare' | 'trend';

/* ─── Chart geometry ─────────────────────────────────────────────── */

const chartWidth = 760;
const chartHeight = 240;
const chartPadding = { top: 20, right: 56, bottom: 32, left: 56 };
const baseline = chartHeight - chartPadding.bottom;
const plotLeft = chartPadding.left;
const plotRight = chartWidth - chartPadding.right;
const plotWidth = plotRight - plotLeft;
const plotTop = chartPadding.top;
const plotHeight = baseline - plotTop;

/* ─── State ──────────────────────────────────────────────────────── */

const pulseMetric = ref<ChartMetric>('commands');
const chartShape = ref<ChartShape>('area');
const chartOverlay = ref<ChartOverlay>('none');
const compareMetric = ref<ChartMetric>('successes');
const hoverPoint = ref<number | null>(null);
const hoverCell = ref<HeatmapCell | null>(null);
const hoverCategory = ref<string | null>(null);
const selectedCategory = ref<string | null>(null);
const focusOpen = ref(false);
const focusClosing = ref(false);
const pulseCard = ref<HTMLElement>();
const restingCardHeight = ref<number>();
let cardResizeObserver: ResizeObserver | undefined;
const brushStart = ref<number | null>(null);
const brushEnd = ref<number | null>(null);
const dragRange = ref<{ pointerId: number; start: number; end: number }>();
const plotRef = ref<SVGSVGElement>();
const heatmapRef = ref<SVGSVGElement>();
const heatKey = ref<number>();
const focusDialog = ref<HTMLDialogElement>();
const focusTrigger = ref<HTMLButtonElement>();

const metricOptions = computed<Array<{ value: ChartMetric; label: string }>>(() => [
  { value: 'commands', label: t('commands') },
  { value: 'successes', label: t('successes') },
  { value: 'saved', label: t('savedShort') },
]);

const shapeOptions = computed<Array<{ value: ChartShape; label: string }>>(() => [
  { value: 'line', label: t('chartShapeLine') },
  { value: 'area', label: t('chartShapeArea') },
  { value: 'bar', label: t('chartShapeBar') },
  { value: 'step', label: t('chartShapeStep') },
]);

const overlayOptions = computed<Array<{ value: ChartOverlay; label: string }>>(() => [
  { value: 'none', label: t('chartOverlayNone') },
  { value: 'compare', label: t('chartOverlayCompare') },
  { value: 'trend', label: t('chartOverlayTrend') },
]);

const metricIndex = computed(() =>
  metricOptions.value.findIndex((m) => m.value === pulseMetric.value),
);
const shapeIndex = computed(() =>
  shapeOptions.value.findIndex((s) => s.value === chartShape.value),
);
const overlayIndex = computed(() =>
  overlayOptions.value.findIndex((o) => o.value === chartOverlay.value),
);

/* ─── Data ───────────────────────────────────────────────────────── */

const daily = computed(() => props.insights?.daily14 ?? []);
const hasActivity = computed(() =>
  daily.value.some((point) => point.commands || point.successes || point.secondsSaved),
);
const waitingForActivity = computed(() => props.loading && !props.insights);
const scales = computed(() =>
  comparisonScales(
    daily.value,
    pulseMetric.value,
    compareMetric.value,
    chartOverlay.value === 'compare',
  ),
);
const secondaryLabel = computed(
  () => metricOptions.value.find((option) => option.value === compareMetric.value)?.label,
);

function selectMetric(metric: ChartMetric) {
  if (metric === compareMetric.value) compareMetric.value = pulseMetric.value;
  pulseMetric.value = metric;
}

function selectOverlay(overlay: ChartOverlay) {
  if (overlay === chartOverlay.value) return;
  if (overlay === 'compare') chartShape.value = 'bar';
  chartOverlay.value = overlay;
}

function xFor(index: number, count: number): number {
  return plotLeft + ((index + 0.5) / count) * plotWidth;
}

function yFor(value: number, max: number): number {
  return baseline - (Math.max(0, value) / max) * plotHeight;
}

const points = computed(() => {
  const count = Math.max(daily.value.length, 1);
  return daily.value.map((point, index) => ({
    x: xFor(index, count),
    y: yFor(metricValue(point, pulseMetric.value), scales.value.primaryScale.max),
    point,
    index,
  }));
});

const comparePoints = computed(() => {
  const count = Math.max(daily.value.length, 1);
  return daily.value.map((point, index) => ({
    x: xFor(index, count),
    y: yFor(metricValue(point, compareMetric.value), scales.value.secondaryScale.max),
    point,
    index,
  }));
});

const barWidth = computed(() => {
  const count = Math.max(daily.value.length, 1);
  return Math.min(34, (plotWidth / count) * 0.62);
});

function smoothPath(vertices: Array<{ x: number; y: number }>): string {
  if (!vertices.length) return '';
  if (vertices.length === 1) return `M ${vertices[0].x} ${vertices[0].y}`;
  let path = `M ${vertices[0].x} ${vertices[0].y}`;
  for (let index = 0; index < vertices.length - 1; index += 1) {
    const current = vertices[index];
    const next = vertices[index + 1];
    const advance = (next.x - current.x) / 3;
    path += ` C ${current.x + advance} ${current.y}, ${next.x - advance} ${next.y}, ${next.x} ${next.y}`;
  }
  return path;
}

function stepPath(vertices: Array<{ x: number; y: number }>): string {
  if (!vertices.length) return '';
  let path = `M ${vertices[0].x} ${vertices[0].y}`;
  for (let index = 1; index < vertices.length; index += 1) {
    path += ` L ${vertices[index].x} ${vertices[index - 1].y} L ${vertices[index].x} ${vertices[index].y}`;
  }
  return path;
}

const linePath = computed(() => {
  const vertices = points.value.map(({ x, y }) => ({ x, y }));
  return chartShape.value === 'step' ? stepPath(vertices) : smoothPath(vertices);
});

const areaPath = computed(() => {
  if (!linePath.value || !points.value.length) return '';
  const first = points.value[0];
  const last = points.value[points.value.length - 1];
  return `${linePath.value} L ${last.x} ${baseline} L ${first.x} ${baseline} Z`;
});

const comparePath = computed(() => smoothPath(comparePoints.value.map(({ x, y }) => ({ x, y }))));

const averagePath = computed(() => {
  const list = daily.value;
  if (list.length < 2) return '';
  const days = 7;
  const metric = pulseMetric.value;
  let sum = 0;
  const vertices = list.map((point, index) => {
    sum += metricValue(point, metric);
    if (index >= days) sum -= metricValue(list[index - days], metric);
    const mean = sum / Math.min(index + 1, days);
    return { x: xFor(index, list.length), y: yFor(mean, scales.value.primaryScale.max) };
  });
  return smoothPath(vertices);
});

const hovered = computed(() =>
  hoverPoint.value === null ? null : (points.value[hoverPoint.value] ?? null),
);
const hoveredDelta = computed(() => {
  const index = hoverPoint.value;
  if (!hovered.value || index === null || index <= 0) return null;
  const current = metricValue(hovered.value.point, pulseMetric.value);
  const previous = metricValue(daily.value[index - 1], pulseMetric.value);
  if (previous <= 0) return null;
  const percent = Math.round(((current - previous) / previous) * 100);
  if (percent === 0) return { dir: 'flat' as const, value: 0 };
  return { dir: percent > 0 ? ('up' as const) : ('down' as const), value: Math.abs(percent) };
});

const tooltipAnchor = computed(() => ((hovered.value?.x ?? 0) / chartWidth) * 100);

const dateFormatter = computed(
  () =>
    new Intl.DateTimeFormat(language.value === 'zh-CN' ? 'zh-CN' : 'en', {
      month: 'short',
      day: 'numeric',
    }),
);
const axisFormatter = computed(
  () => new Intl.NumberFormat(language.value, { notation: 'compact', maximumFractionDigits: 1 }),
);

function formatDate(value: string): string {
  if (!value) return t('notAvailable');
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime()) ? value : dateFormatter.value.format(date);
}

const axisTicks = computed(() => {
  const count = daily.value.length;
  if (!count) return [];
  const last = count - 1;
  const step = count > 9 ? 3 : 2;
  const ticks: number[] = [];
  for (let index = 0; index < count; index += 1) {
    if (index === 0 || index === last) {
      if (ticks.length && index - ticks[ticks.length - 1] < 2 && ticks.length > 1) ticks.pop();
      ticks.push(index);
    } else if (index % step === 0 && last - index >= 2) {
      ticks.push(index);
    }
  }
  return ticks;
});

/* ─── Brush selection ────────────────────────────────────────────── */

const brushRange = computed(() =>
  selectedRange(
    dragRange.value?.start ?? brushStart.value,
    dragRange.value?.end ?? brushEnd.value,
    daily.value.length,
  ),
);

const brushRect = computed(() => {
  const range = brushRange.value;
  if (!range) return null;
  const column = plotWidth / daily.value.length;
  return { x: plotLeft + range[0] * column, width: (range[1] - range[0] + 1) * column };
});

const brushSummary = computed(() => {
  const range = brushRange.value;
  if (!range) return null;
  const slice = daily.value.slice(range[0], range[1] + 1);
  if (!slice.length) return null;
  const commands = slice.reduce((sum, item) => sum + item.commands, 0);
  const successes = slice.reduce((sum, item) => sum + item.successes, 0);
  return {
    from: slice[0].date,
    to: slice[slice.length - 1].date,
    days: slice.length,
    commands,
    average: Math.round(commands / slice.length),
    rate: successRate(commands, successes),
  };
});

function pointIndexFromEvent(event: PointerEvent): number | null {
  const svg = plotRef.value;
  if (!svg || !daily.value.length) return null;
  const rect = svg.getBoundingClientRect();
  if (!rect.width) return null;
  return plotPointIndex(
    ((event.clientX - rect.left) / rect.width) * chartWidth,
    plotLeft,
    plotWidth,
    daily.value.length,
  );
}

function onPlotPointerDown(event: PointerEvent) {
  if (event.button !== 0 || !event.isPrimary || dragRange.value) return;
  const index = pointIndexFromEvent(event);
  if (index === null) return;
  dragRange.value = { pointerId: event.pointerId, start: index, end: index };
  hoverPoint.value = index;
  plotRef.value?.setPointerCapture(event.pointerId);
}

function onPlotPointerMove(event: PointerEvent) {
  if (dragRange.value && dragRange.value.pointerId !== event.pointerId) return;
  const index = pointIndexFromEvent(event);
  if (index === null) return;
  hoverPoint.value = index;
  if (dragRange.value) dragRange.value.end = index;
}

function onPlotPointerUp(event: PointerEvent) {
  const drag = dragRange.value;
  if (!drag || drag.pointerId !== event.pointerId) return;
  brushStart.value = drag.start;
  brushEnd.value = pointIndexFromEvent(event) ?? drag.end;
  dragRange.value = undefined;
}

function onPlotPointerCancel(event: PointerEvent) {
  if (dragRange.value?.pointerId === event.pointerId) dragRange.value = undefined;
}

function onPlotPointerLeave() {
  if (!dragRange.value) hoverPoint.value = null;
}

function clearBrush() {
  brushStart.value = null;
  brushEnd.value = null;
}

/* ─── Keyboard navigation on the plot ────────────────────────────── */

function onPlotKeydown(event: KeyboardEvent) {
  const count = daily.value.length;
  if (!count) return;
  const current = hoverPoint.value ?? 0;
  let next: number;
  if (event.key === 'ArrowRight') next = Math.min(count - 1, current + 1);
  else if (event.key === 'ArrowLeft') next = Math.max(0, current - 1);
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = count - 1;
  else if (event.key === 'Escape' && brushRange.value) {
    clearBrush();
    event.preventDefault();
    return;
  } else return;
  event.preventDefault();
  if (event.shiftKey) {
    if (brushStart.value === null) brushStart.value = current;
    brushEnd.value = next;
  } else if (!brushRange.value) {
    clearBrush();
  }
  hoverPoint.value = next;
}

/* ─── Heatmap ────────────────────────────────────────────────────── */

const heatCells = computed<HeatmapCell[]>(() =>
  Array.from({ length: 56 }, (_, index) => {
    const cell = props.insights?.heatmap56?.[index];
    return cell ?? { date: '', count: 0, level: 0 };
  }),
);
const activeHeatDays = computed(() => heatCells.value.filter((cell) => cell.count > 0).length);
const heatColumns = computed(() =>
  Array.from({ length: 8 }, (_, week) => heatCells.value.slice(week * 7, week * 7 + 7)),
);
const heatCellSize = 18;
const heatGap = 5;
const heatWidth = 8 * (heatCellSize + heatGap);
const heatHeight = 7 * (heatCellSize + heatGap);
const latestHeatKey = computed(() => heatCells.value.findLastIndex((cell) => cell.date));

function heatX(week: number): number {
  return week * (heatCellSize + heatGap);
}

function heatY(day: number): number {
  return day * (heatCellSize + heatGap);
}

function heatCellLabel(cell: HeatmapCell): string {
  return `${formatDate(cell.date)} · ${cell.count} ${t('commands')}`;
}

function highlightHeatCell(cell: HeatmapCell | null) {
  hoverCell.value = cell;
  const index = daily.value.findIndex((point) => point.date === cell?.date);
  hoverPoint.value = index < 0 ? null : index;
}

function onHeatKeydown(event: KeyboardEvent) {
  const target = event.target;
  if (!(target instanceof Element) || !target.hasAttribute('data-heat-index')) return;
  const index = Number(target.getAttribute('data-heat-index'));
  const offsets: Record<string, number | undefined> = {
    ArrowUp: -1,
    ArrowDown: 1,
    ArrowLeft: -7,
    ArrowRight: 7,
  };
  const offset = offsets[event.key];
  if (offset === undefined) return;
  const next = Math.min(heatCells.value.length - 1, Math.max(0, index + offset));
  event.preventDefault();
  heatmapRef.value?.querySelector<SVGElement>(`[data-heat-index="${next}"]`)?.focus();
}

function isCellInBrush(cell: HeatmapCell): boolean {
  const range = brushRange.value;
  if (!range || !cell.date) return false;
  const from = daily.value[range[0]]?.date;
  const to = daily.value[range[1]]?.date;
  if (!from || !to) return false;
  return cell.date >= from && cell.date <= to;
}

/* ─── Donut ──────────────────────────────────────────────────────── */

const categoryColors: Record<string, string> = {
  observe: 'var(--accent)',
  interact: 'var(--success-fill)',
  recipes: 'var(--violet)',
  tasks: 'var(--warning-fill)',
};
const categoryTotal = computed(
  () => props.insights?.categories.reduce((sum, item) => sum + item.count, 0) ?? 0,
);
const donutRadius = 54;
const donutCircumference = 2 * Math.PI * donutRadius;
const donutSegments = computed(() => {
  let offset = 0;
  return (props.insights?.categories ?? []).map((item) => {
    const length = item.share * donutCircumference;
    const segment = {
      ...item,
      color: categoryColors[item.key] ?? 'var(--ink-tertiary)',
      length,
      offset,
      label: t(item.key),
    };
    offset += length;
    return segment;
  });
});
const donutTotal = computed(() => (categoryTotal.value > 0 ? categoryTotal.value : 0));
const activeCategory = computed(() =>
  donutSegments.value.find((item) => item.key === (hoverCategory.value ?? selectedCategory.value)),
);

/* ─── Badges & ranks ─────────────────────────────────────────────── */

const topWorkflows = computed(() => props.insights?.topWorkflows.slice(0, 5) ?? []);
const topDomains = computed(() => props.insights?.topDomains.slice(0, 5) ?? []);
const workflowMax = computed(() =>
  Math.max(1, ...topWorkflows.value.map((workflow) => workflow.count)),
);
const domainMax = computed(() => Math.max(1, ...topDomains.value.map((domain) => domain.count)));
const badges = computed<AchievementBadgeView[]>(() => props.insights?.badges ?? []);
const unlockedCount = computed(() => badges.value.filter((item) => item.unlocked).length);
const badgeRingCircumference = 2 * Math.PI * 25;

const badgeMeta = computed<
  Record<AchievementBadgeView['id'], { label: string; description: string }>
>(() => ({
  'first-link': { label: t('badgeFirstLink'), description: t('badgeFirstLinkDesc') },
  centurion: { label: t('badgeCenturion'), description: t('badgeCenturionDesc') },
  curator: { label: t('badgeCurator'), description: t('badgeCuratorDesc') },
}));

function badgePercent(badge: AchievementBadgeView): number {
  return badge.target > 0 ? Math.min(100, Math.round((badge.progress / badge.target) * 100)) : 0;
}

function badgeRingOffset(badge: AchievementBadgeView): number {
  return badgeRingCircumference * (1 - badgePercent(badge) / 100);
}

function rankFill(count: number, max: number): string {
  return Math.max(0, Math.min(1, count / max)).toFixed(3);
}

/* ─── Focus comparison view ──────────────────────────────────────── */

const focusRows = computed(() =>
  daily.value.map((point, index) => ({
    index,
    date: point.date,
    commands: point.commands,
    successes: point.successes,
    saved: point.secondsSaved,
    rate: successRate(point.commands, point.successes),
  })),
);

function openFocus() {
  if (!focusDialog.value || focusDialog.value.open) return;
  restingCardHeight.value = pulseCard.value?.offsetHeight;
  focusDialog.value.showModal();
  focusOpen.value = true;
}

async function closeFocus() {
  const dialog = focusDialog.value;
  if (!dialog?.open || focusClosing.value) return;
  focusClosing.value = true;
  dialog.setAttribute('data-closing', 'true');
  await nextTick();
  await Promise.allSettled(dialog.getAnimations().map(({ finished }) => finished));
  if (focusDialog.value !== dialog) return;
  dialog.close();
  dialog.removeAttribute('data-closing');
  focusTrigger.value?.focus({ preventScroll: true });
  focusOpen.value = false;
  focusClosing.value = false;
  hoverPoint.value = null;
}

watch(
  () => daily.value.at(-1)?.date,
  () => {
    hoverPoint.value = null;
    dragRange.value = undefined;
    clearBrush();
  },
);

onMounted(() => {
  if (typeof ResizeObserver === 'undefined') return;
  cardResizeObserver = new ResizeObserver(([entry]) => {
    if (focusOpen.value || !entry) return;
    restingCardHeight.value = Math.round(
      entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height,
    );
  });
  if (pulseCard.value) cardResizeObserver.observe(pulseCard.value);
});

onBeforeUnmount(() => cardResizeObserver?.disconnect());
</script>

<template>
  <div class="bento">
    <!-- ── Activity pulse: four shapes, two overlays, brush ── -->
    <section
      ref="pulseCard"
      class="surface-card bento-activity chart-card"
      aria-labelledby="insight-pulse-title"
      :style="{
        minBlockSize: focusOpen && restingCardHeight ? `${restingCardHeight}px` : undefined,
      }"
    >
      <header class="panel-heading compact">
        <div>
          <h2 id="insight-pulse-title">{{ t('last14Days') }}</h2>
          <p>{{ t('chartActivityHint') }}</p>
        </div>
        <button
          ref="focusTrigger"
          class="secondary-button small"
          type="button"
          :disabled="!hasActivity"
          aria-haspopup="dialog"
          :aria-label="t('chartFocusOpen')"
          @click="openFocus"
        >
          <i-lucide-maximize-2 aria-hidden="true" />
          {{ t('chartFocusOpen') }}
        </button>
      </header>

      <Teleport to="#chart-focus-target" defer :disabled="!focusOpen">
        <div
          class="activity-surface"
          :data-metric="pulseMetric"
          :data-shape="chartShape"
          :aria-busy="waitingForActivity"
        >
          <div v-if="waitingForActivity" class="activity-placeholder" role="status">
            <span class="skeleton"></span>
            <span>{{ t('chartSkeletonLoading') }}</span>
          </div>
          <div v-else-if="!hasActivity" class="activity-placeholder" role="status">
            <span class="icon-tile lg accent" aria-hidden="true"
              ><i-lucide-chart-no-axes-combined
            /></span>
            <span>{{ t('noData') }}</span>
          </div>
          <template v-else>
            <div class="chart-controls">
              <div class="chart-toolbar">
                <div class="chart-toolbar-group">
                  <div class="mini-segmented" role="group" :aria-label="t('chartSeriesPrimary')">
                    <span
                      class="mini-thumb"
                      :style="{ '--thumb-index': metricIndex }"
                      aria-hidden="true"
                    />
                    <button
                      v-for="option in metricOptions"
                      :key="option.value"
                      type="button"
                      :aria-pressed="pulseMetric === option.value"
                      @click="selectMetric(option.value)"
                    >
                      {{ option.label }}
                    </button>
                  </div>
                  <div class="mini-segmented four" role="group" :aria-label="t('chartShapeLabel')">
                    <span
                      class="mini-thumb"
                      :style="{ '--thumb-index': shapeIndex }"
                      aria-hidden="true"
                    />
                    <button
                      v-for="option in shapeOptions"
                      :key="option.value"
                      type="button"
                      :aria-pressed="chartShape === option.value"
                      @click="chartShape = option.value"
                    >
                      {{ option.label }}
                    </button>
                  </div>
                </div>
                <div class="chart-toolbar-group">
                  <div class="mini-segmented" role="group" :aria-label="t('chartOverlayLabel')">
                    <span
                      class="mini-thumb"
                      :style="{ '--thumb-index': overlayIndex }"
                      aria-hidden="true"
                    />
                    <button
                      v-for="option in overlayOptions"
                      :key="option.value"
                      type="button"
                      :aria-pressed="chartOverlay === option.value"
                      @click="selectOverlay(option.value)"
                    >
                      {{ option.label }}
                    </button>
                  </div>
                </div>
              </div>

              <div
                class="disclosure"
                :data-open="chartOverlay === 'compare'"
                :inert="chartOverlay !== 'compare'"
              >
                <div class="disclosure-inner">
                  <div class="chart-toolbar chart-compare-controls">
                    <span>{{ t('chartSeriesSecondary') }}</span>
                    <div
                      class="mini-segmented compare-metric"
                      role="group"
                      :aria-label="t('chartSeriesSecondary')"
                    >
                      <button
                        v-for="option in metricOptions"
                        :key="option.value"
                        type="button"
                        :aria-pressed="compareMetric === option.value"
                        :disabled="option.value === pulseMetric"
                        @click="compareMetric = option.value"
                      >
                        {{ option.label }}
                      </button>
                    </div>
                    <span class="scale-note">{{
                      t(scales.separateUnits ? 'chartSeparateScale' : 'chartSharedScale')
                    }}</span>
                  </div>
                </div>
              </div>
            </div>

            <div class="chart-legend">
              <span class="legend-item">
                <i
                  class="legend-swatch"
                  :style="{ '--swatch': 'var(--series-a)' }"
                  aria-hidden="true"
                />
                {{ metricOptions[metricIndex]?.label }}
              </span>
              <span v-if="chartOverlay === 'compare'" class="legend-item">
                <i
                  class="legend-swatch line"
                  :style="{ '--swatch': 'var(--series-b)' }"
                  aria-hidden="true"
                />
                {{ secondaryLabel }}
              </span>
              <span v-if="chartOverlay === 'trend'" class="legend-item">
                <i class="legend-swatch dashed" aria-hidden="true" />
                {{ t('chartSeriesAverage') }}
              </span>
            </div>

            <div class="pulse-chart">
              <svg
                ref="plotRef"
                :viewBox="`0 0 ${chartWidth} ${chartHeight}`"
                role="img"
                tabindex="0"
                :aria-label="`${t('last14Days')} · ${metricOptions[metricIndex]?.label}`"
                :aria-description="t('chartKeyboardHint')"
                @pointerdown="onPlotPointerDown"
                @pointermove="onPlotPointerMove"
                @pointerup="onPlotPointerUp"
                @pointercancel="onPlotPointerCancel"
                @lostpointercapture="onPlotPointerCancel"
                @pointerleave="onPlotPointerLeave"
                @focus="hoverPoint ??= 0"
                @blur="onPlotPointerLeave"
                @keydown="onPlotKeydown"
              >
                <g
                  v-for="(tick, index) in scales.primaryScale.ticks"
                  :key="index"
                  class="chart-grid"
                >
                  <line
                    :x1="plotLeft"
                    :x2="plotRight"
                    :y1="yFor(tick, scales.primaryScale.max)"
                    :y2="yFor(tick, scales.primaryScale.max)"
                  />
                  <text
                    :x="plotLeft - 8"
                    :y="yFor(tick, scales.primaryScale.max)"
                    class="axis-label"
                    :class="{ primary: scales.separateUnits }"
                    text-anchor="end"
                    dominant-baseline="middle"
                  >
                    {{ axisFormatter.format(tick) }}
                  </text>
                  <text
                    v-if="scales.separateUnits"
                    :x="plotRight + 8"
                    :y="yFor(tick, scales.primaryScale.max)"
                    class="axis-label secondary"
                    dominant-baseline="middle"
                  >
                    {{ axisFormatter.format(scales.secondaryScale.ticks[index]) }}
                  </text>
                </g>

                <rect
                  v-if="brushRect"
                  class="brush-window"
                  :x="brushRect.x"
                  :y="plotTop"
                  :width="brushRect.width"
                  :height="plotHeight"
                />

                <line
                  v-if="hovered"
                  :x1="hovered.x"
                  :x2="hovered.x"
                  :y1="plotTop"
                  :y2="baseline"
                  class="pulse-crosshair visible"
                />

                <Transition name="series">
                  <g
                    :key="`${chartShape}-${pulseMetric}`"
                    class="pulse-series"
                    :data-shape="chartShape"
                    :data-metric="pulseMetric"
                  >
                    <template v-if="chartShape === 'bar'">
                      <rect
                        v-for="entry in points.filter((entry) => entry.y < baseline)"
                        :key="`bar-${entry.index}`"
                        class="pulse-bar grow"
                        :class="{ dimmed: hoverPoint !== null && hoverPoint !== entry.index }"
                        :x="entry.x - barWidth / 2"
                        :y="entry.y"
                        :width="barWidth"
                        :height="baseline - entry.y"
                        rx="4"
                        :style="{ '--bar-order': Math.min(entry.index, 7) }"
                      />
                    </template>
                    <template v-else>
                      <path
                        v-if="chartShape === 'area' && areaPath"
                        :d="areaPath"
                        class="pulse-area"
                      />
                      <path :d="linePath" class="pulse-line draw-on" pathLength="1" />
                      <g v-for="entry in points" :key="`dot-${entry.index}`">
                        <circle
                          :cx="entry.x"
                          :cy="entry.y"
                          r="9"
                          class="pulse-halo"
                          :class="{ visible: hoverPoint === entry.index }"
                        />
                        <circle
                          :cx="entry.x"
                          :cy="entry.y"
                          r="3"
                          class="pulse-dot"
                          :class="{ active: hoverPoint === entry.index }"
                        />
                      </g>
                    </template>
                  </g>
                </Transition>

                <Transition name="series">
                  <g v-if="chartOverlay === 'compare'" :key="compareMetric">
                    <path :d="comparePath" class="overlay-line draw-on" pathLength="1" />
                    <circle
                      v-for="entry in comparePoints"
                      :key="`cmp-${entry.index}`"
                      :cx="entry.x"
                      :cy="entry.y"
                      r="2.6"
                      class="pulse-dot overlay"
                      :class="{ active: hoverPoint === entry.index }"
                    />
                  </g>
                  <path
                    v-else-if="chartOverlay === 'trend' && averagePath"
                    :d="averagePath"
                    class="reference-line"
                  />
                </Transition>

                <g class="chart-date-ticks">
                  <text
                    v-for="index in axisTicks"
                    :key="index"
                    :x="points[index]?.x ?? 0"
                    :y="chartHeight - 8"
                    class="axis-label"
                    text-anchor="middle"
                  >
                    {{ formatDate(daily[index]?.date ?? '') }}
                  </text>
                </g>
              </svg>

              <div
                class="chart-tooltip pulse-tooltip"
                :data-state="hovered ? 'in' : 'out'"
                :data-align="tooltipAnchor >= 50 ? 'end' : 'start'"
                :style="{ '--tip-anchor': `${tooltipAnchor}%` }"
                role="status"
              >
                <template v-if="hovered">
                  <strong>{{ formatDate(hovered.point.date) }}</strong>
                  <span class="tip-row">
                    {{ t('commands') }} <b>{{ hovered.point.commands }}</b>
                  </span>
                  <span class="tip-row">
                    {{ t('successes') }} <b>{{ hovered.point.successes }}</b>
                  </span>
                  <span class="tip-row">
                    {{ t('secondsSaved') }} <b>{{ hovered.point.secondsSaved }}</b>
                  </span>
                  <span v-if="hoveredDelta" class="tip-delta" :class="hoveredDelta.dir">
                    {{
                      hoveredDelta.dir === 'flat'
                        ? t('chartDeltaFlat')
                        : t(hoveredDelta.dir === 'up' ? 'chartDeltaUp' : 'chartDeltaDown', {
                            value: hoveredDelta.value,
                          })
                    }}
                  </span>
                </template>
              </div>
            </div>

            <div v-if="brushSummary" class="brush-summary">
              <dl>
                <div>
                  <dt>{{
                    t('chartBrushRange', {
                      from: formatDate(brushSummary.from),
                      to: formatDate(brushSummary.to),
                    })
                  }}</dt>
                  <dd>{{ t('chartBrushDays', { count: brushSummary.days }) }}</dd>
                </div>
                <div>
                  <dt>{{ t('chartBrushTotal') }}</dt>
                  <dd>{{ brushSummary.commands }}</dd>
                </div>
                <div>
                  <dt>{{ t('chartBrushAverage') }}</dt>
                  <dd>{{ brushSummary.average }}</dd>
                </div>
                <div>
                  <dt>{{ t('chartBrushSuccessRate') }}</dt>
                  <dd>{{ brushSummary.rate === null ? '—' : `${brushSummary.rate}%` }}</dd>
                </div>
              </dl>
              <button class="text-button small" type="button" @click="clearBrush">
                {{ t('chartBrushClear') }}
              </button>
            </div>
            <p v-else class="muted-copy">{{ t('chartBrushHint') }}</p>
          </template>
        </div>
      </Teleport>
    </section>

    <!-- ── Heatmap ── -->
    <section class="surface-card bento-heatmap chart-card" aria-labelledby="insight-heatmap-title">
      <header class="panel-heading compact">
        <h2 id="insight-heatmap-title">{{ t('heatmap') }}</h2>
        <span class="panel-chip">{{ t('activeDays', { count: activeHeatDays }) }}</span>
      </header>
      <div class="heatmap-wrap">
        <svg
          ref="heatmapRef"
          :viewBox="`-6 -6 ${heatWidth + 12} ${heatHeight + 12}`"
          role="group"
          :aria-label="t('heatmap')"
          @keydown="onHeatKeydown"
        >
          <g v-for="(column, week) in heatColumns" :key="week">
            <rect
              v-for="(cell, day) in column"
              :key="cell.date || `${week}-${day}`"
              :x="heatX(week)"
              :y="heatY(day)"
              :width="heatCellSize"
              :height="heatCellSize"
              rx="5"
              class="heat-cell"
              :class="[
                `level-${cell.level}`,
                {
                  'in-range': isCellInBrush(cell),
                  'out-of-range': brushRange && !isCellInBrush(cell),
                  linked: !!cell.date && cell.date === hovered?.point.date,
                },
              ]"
              role="img"
              :data-heat-index="cell.date ? week * 7 + day : undefined"
              :tabindex="
                cell.date ? ((heatKey ?? latestHeatKey) === week * 7 + day ? 0 : -1) : undefined
              "
              :aria-label="cell.date ? heatCellLabel(cell) : undefined"
              :aria-hidden="cell.date ? undefined : true"
              @mouseenter="cell.date && highlightHeatCell(cell)"
              @mouseleave="highlightHeatCell(null)"
              @focus="
                heatKey = week * 7 + day;
                highlightHeatCell(cell);
              "
              @blur="highlightHeatCell(null)"
            />
          </g>
        </svg>
        <div
          class="chart-tooltip heat-tooltip"
          :data-state="hoverCell ? 'in' : 'out'"
          role="status"
        >
          <template v-if="hoverCell">
            <strong>{{ formatDate(hoverCell.date) }}</strong>
            <span class="tip-row"
              >{{ t('commands') }} <b>{{ hoverCell.count }}</b></span
            >
          </template>
        </div>
      </div>
      <div class="heatmap-scale" aria-hidden="true">
        <span>{{ t('less') }}</span>
        <i class="heat-cell level-0"></i>
        <i v-for="level in 4" :key="level" :class="`heat-cell level-${level}`"></i>
        <span>{{ t('more') }}</span>
      </div>
    </section>

    <!-- ── Capability donut ── -->
    <section class="surface-card bento-donut chart-card" aria-labelledby="insight-donut-title">
      <header class="panel-heading compact">
        <h2 id="insight-donut-title">{{ t('capability') }}</h2>
      </header>
      <div class="donut-layout">
        <svg viewBox="0 0 160 160" role="img" :aria-label="t('capability')">
          <circle cx="80" cy="80" :r="donutRadius" class="donut-track" />
          <g transform="rotate(-90 80 80)">
            <circle
              v-for="segment in donutSegments"
              :key="segment.key"
              cx="80"
              cy="80"
              :r="donutRadius"
              fill="none"
              :stroke="segment.color"
              :stroke-width="activeCategory?.key === segment.key ? 19 : 15"
              :stroke-dasharray="`${segment.length} ${donutCircumference}`"
              :stroke-dashoffset="-segment.offset"
              class="donut-segment"
              :class="{ dimmed: activeCategory && activeCategory.key !== segment.key }"
              @mouseenter="hoverCategory = segment.key"
              @mouseleave="hoverCategory = null"
            />
          </g>
          <text x="80" y="78" text-anchor="middle" class="donut-value">
            {{ activeCategory ? activeCategory.count : donutTotal }}
          </text>
          <text x="80" y="97" text-anchor="middle" class="donut-caption">
            {{ activeCategory ? activeCategory.label : t('commands') }}
          </text>
        </svg>
        <ul class="donut-legend">
          <li
            v-for="segment in donutSegments"
            :key="segment.key"
            :class="{ active: activeCategory?.key === segment.key }"
            @mouseenter="hoverCategory = segment.key"
            @mouseleave="hoverCategory = null"
          >
            <button
              type="button"
              :aria-pressed="selectedCategory === segment.key"
              @focus="hoverCategory = segment.key"
              @blur="hoverCategory = null"
              @click="selectedCategory = selectedCategory === segment.key ? null : segment.key"
            >
              <i
                class="legend-swatch"
                :style="{ '--swatch': segment.color }"
                aria-hidden="true"
              ></i>
              <span>{{ segment.label }}</span>
              <strong>{{ Math.round(segment.share * 100) }}%</strong>
            </button>
          </li>
        </ul>
      </div>
    </section>

    <!-- ── Badges (flat, tonal) ── -->
    <section
      class="surface-card bento-badges chart-card"
      aria-labelledby="insight-achievements-title"
    >
      <header class="panel-heading compact">
        <h2 id="insight-achievements-title">{{ t('badges') }}</h2>
        <span class="panel-chip">{{ unlockedCount }} / {{ badges.length }}</span>
      </header>

      <div class="badge-row">
        <article
          v-for="badge in badges"
          :key="badge.id"
          class="badge-card"
          :class="{ unlocked: badge.unlocked }"
          :title="badgeMeta[badge.id].description"
        >
          <div class="badge-ring-wrap">
            <svg class="badge-ring" viewBox="0 0 56 56" role="img" :aria-label="t('progress')">
              <circle cx="28" cy="28" r="25" class="badge-ring-track" />
              <circle
                cx="28"
                cy="28"
                r="25"
                class="badge-ring-fill"
                :stroke-dasharray="badgeRingCircumference"
                :stroke-dashoffset="badgeRingOffset(badge)"
              />
            </svg>
            <span class="badge-glyph" aria-hidden="true">
              <i-lucide-link-2 v-if="badge.id === 'first-link'" />
              <i-lucide-award v-else-if="badge.id === 'centurion'" />
              <i-lucide-layers v-else />
            </span>
          </div>
          <div class="badge-copy">
            <div class="badge-title-line">
              <strong>{{ badgeMeta[badge.id].label }}</strong>
            </div>
            <div class="badge-meta">
              <small>{{ badge.progress }} / {{ badge.target }}</small>
              <span class="badge-state" :class="{ unlocked: badge.unlocked }">
                <i-lucide-check v-if="badge.unlocked" aria-hidden="true" />
                {{ badge.unlocked ? t('unlocked') : `${badgePercent(badge)}%` }}
              </span>
            </div>
          </div>
        </article>
      </div>
    </section>

    <!-- ── Rank bars ── -->
    <section class="surface-card bento-rank chart-card" aria-labelledby="insight-workflows-title">
      <header class="panel-heading compact">
        <h2 id="insight-workflows-title">{{ t('topWorkflows') }}</h2>
      </header>
      <div v-if="topWorkflows.length" class="rank-list">
        <div v-for="workflow in topWorkflows" :key="workflow.id" class="rank-row">
          <span class="rank-label" :title="workflow.name">{{ workflow.name }}</span>
          <span class="rank-track">
            <i class="rank-fill" :style="{ '--fill': rankFill(workflow.count, workflowMax) }" />
          </span>
          <span class="rank-value">{{ workflow.count }}</span>
        </div>
      </div>
      <p v-else class="empty-chart">{{ t('noData') }}</p>
    </section>

    <section class="surface-card bento-rank chart-card" aria-labelledby="insight-domains-title">
      <header class="panel-heading compact">
        <h2 id="insight-domains-title">{{ t('topDomains') }}</h2>
      </header>
      <div v-if="topDomains.length" class="rank-list">
        <div v-for="domain in topDomains" :key="domain.domain" class="rank-row">
          <span class="rank-label" :title="domain.domain">{{ domain.domain }}</span>
          <span class="rank-track">
            <i class="rank-fill domain" :style="{ '--fill': rankFill(domain.count, domainMax) }" />
          </span>
          <span class="rank-value">{{ domain.count }}</span>
        </div>
      </div>
      <p v-else class="empty-chart">{{ t('noData') }}</p>
    </section>

    <!-- ── Focus comparison modal ── -->
    <dialog
      ref="focusDialog"
      class="chart-focus"
      aria-labelledby="chart-focus-title"
      :data-closing="focusClosing"
      @cancel.prevent="closeFocus"
      @click.self="closeFocus"
    >
      <div class="chart-focus-sheet">
        <header class="chart-focus-head">
          <div>
            <h2 id="chart-focus-title">{{ t('chartFocusTitle') }}</h2>
            <p class="muted-copy">{{ t('chartActivityHint') }}</p>
          </div>
          <button
            class="icon-button"
            type="button"
            autofocus
            :aria-label="t('chartFocusClose')"
            @click="closeFocus"
          >
            <i-lucide-x aria-hidden="true" />
          </button>
        </header>
        <div class="chart-focus-scroller">
          <div id="chart-focus-target"></div>
          <div v-if="focusOpen" class="chart-focus-breakdown">
            <table class="chart-focus-table">
              <caption>{{ t('chartFocusTable') }}</caption>
              <thead>
                <tr>
                  <th scope="col">{{ t('chartColumnDate') }}</th>
                  <th scope="col">{{ t('chartColumnCommands') }}</th>
                  <th scope="col">{{ t('chartColumnSuccesses') }}</th>
                  <th scope="col">{{ t('chartColumnSaved') }}</th>
                  <th scope="col">{{ t('chartColumnSuccessRate') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="row in focusRows"
                  :key="row.date"
                  :class="{ active: hoverPoint === row.index }"
                  @mouseenter="hoverPoint = row.index"
                  @mouseleave="hoverPoint = null"
                >
                  <th scope="row">{{ formatDate(row.date) }}</th>
                  <td>{{ row.commands }}</td>
                  <td>{{ row.successes }}</td>
                  <td>{{ row.saved }}</td>
                  <td>{{ row.rate === null ? '—' : `${row.rate}%` }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </dialog>
  </div>
</template>
