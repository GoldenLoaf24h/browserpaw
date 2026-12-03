<script setup lang="ts">
import { computed, ref } from 'vue';
import type { AchievementBadgeView, HeatmapCell, InsightsPayload } from 'chrome-mcp-shared';
import { useI18n } from '@/common/i18n';

const props = defineProps<{
  insights: InsightsPayload | null;
  loading?: boolean;
}>();

const { t, language } = useI18n();
type PulseMetric = 'commands' | 'successes' | 'saved';
const pulseMetric = ref<PulseMetric>('commands');
const hoverPoint = ref<number | null>(null);
const hoverCell = ref<HeatmapCell | null>(null);
const hoverCategory = ref<string | null>(null);
const badgeTilt = ref<Record<string, '' | 'tl' | 'tr' | 'bl' | 'br' | 'center'>>({});

const chartWidth = 720;
const chartHeight = 210;
const chartPadding = { top: 18, right: 20, bottom: 28, left: 26 };
const baseline = chartHeight - chartPadding.bottom;

const daily = computed(() => props.insights?.daily14 ?? []);
function metricValue(point: { commands: number; successes: number; secondsSaved: number }): number {
  if (pulseMetric.value === 'successes') return point.successes;
  if (pulseMetric.value === 'saved') return point.secondsSaved;
  return point.commands;
}
const dailyMax = computed(() => Math.max(1, ...daily.value.map((point) => metricValue(point))));
const points = computed(() => {
  const count = Math.max(daily.value.length, 1);
  const usableWidth = chartWidth - chartPadding.left - chartPadding.right;
  return daily.value.map((point, index) => {
    const x =
      chartPadding.left + (count === 1 ? usableWidth / 2 : (index / (count - 1)) * usableWidth);
    const y = baseline - (metricValue(point) / dailyMax.value) * (baseline - chartPadding.top);
    return { x, y, point };
  });
});
const linePath = computed(() => smoothPath(points.value.map(({ x, y }) => ({ x, y }))));
const areaPath = computed(() => {
  if (!linePath.value) return '';
  const first = points.value[0];
  const last = points.value[points.value.length - 1];
  return `${linePath.value} L ${last.x} ${baseline} L ${first.x} ${baseline} Z`;
});
const hovered = computed(() =>
  hoverPoint.value === null ? null : (points.value[hoverPoint.value] ?? null),
);
const tooltipZone = computed<'left' | 'right'>(() => {
  if (hoverPoint.value === null || daily.value.length <= 1) return 'right';
  return hoverPoint.value >= daily.value.length * 0.62 ? 'left' : 'right';
});
const dateFormatter = computed(
  () =>
    new Intl.DateTimeFormat(language.value === 'zh-CN' ? 'zh-CN' : 'en', {
      month: 'short',
      day: 'numeric',
    }),
);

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
const heatCellSize = 16;
const heatGap = 5;
const heatWidth = 8 * (heatCellSize + heatGap);
const heatHeight = 7 * (heatCellSize + heatGap);

const categoryColors: Record<string, string> = {
  observe: '#007aff',
  interact: '#34c759',
  recipes: '#af52de',
  tasks: '#ff9500',
};
const categoryTotal = computed(
  () => props.insights?.categories.reduce((sum, item) => sum + item.count, 0) ?? 0,
);
const donutSegments = computed(() => {
  const radius = 54;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  return (props.insights?.categories ?? []).map((item) => {
    const length = item.share * circumference;
    const segment = {
      ...item,
      color: categoryColors[item.key] ?? '#8b9bb4',
      length,
      offset,
      monthLabel: t(item.key),
    };
    offset += length;
    return segment;
  });
});
const donutTotal = computed(() => (categoryTotal.value > 0 ? categoryTotal.value : 0));
const activeCategory = computed(
  () => donutSegments.value.find((item) => item.key === hoverCategory.value) ?? null,
);

const topWorkflows = computed(() => props.insights?.topWorkflows.slice(0, 5) ?? []);
const topDomains = computed(() => props.insights?.topDomains.slice(0, 5) ?? []);
const workflowMax = computed(() =>
  Math.max(1, ...topWorkflows.value.map((workflow) => workflow.count)),
);
const domainMax = computed(() => Math.max(1, ...topDomains.value.map((domain) => domain.count)));
const badges = computed<AchievementBadgeView[]>(() => props.insights?.badges ?? []);
const badgeRingCircumference = 2 * Math.PI * 25;

const badgeMeta = computed<
  Record<AchievementBadgeView['id'], { label: string; description: string; image: string }>
>(() => ({
  'first-link': {
    label: t('badgeFirstLink'),
    description: t('badgeFirstLinkDesc'),
    image: chrome.runtime.getURL('images/ui/badge-first-link.png'),
  },
  centurion: {
    label: t('badgeCenturion'),
    description: t('badgeCenturionDesc'),
    image: chrome.runtime.getURL('images/ui/badge-centurion.png'),
  },
  curator: {
    label: t('badgeCurator'),
    description: t('badgeCuratorDesc'),
    image: chrome.runtime.getURL('images/ui/badge-curator.png'),
  },
}));

function smoothPath(vertices: Array<{ x: number; y: number }>): string {
  if (!vertices.length) return '';
  if (vertices.length === 1) return `M ${vertices[0].x} ${vertices[0].y}`;
  let path = `M ${vertices[0].x} ${vertices[0].y}`;
  for (let index = 0; index < vertices.length - 1; index += 1) {
    const previous = vertices[index - 1] ?? vertices[index];
    const current = vertices[index];
    const next = vertices[index + 1];
    const after = vertices[index + 2] ?? next;
    const cp1x = current.x + (next.x - previous.x) / 6;
    const cp1y = current.y + (next.y - previous.y) / 6;
    const cp2x = next.x - (after.x - current.x) / 6;
    const cp2y = next.y - (after.y - current.y) / 6;
    path += ` C ${cp1x} ${cp1y}, ${cp2x} ${cp2y}, ${next.x} ${next.y}`;
  }
  return path;
}

function formatDate(value: string): string {
  if (!value) return t('notAvailable');
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime()) ? value : dateFormatter.value.format(date);
}

function heatX(week: number): number {
  return week * (heatCellSize + heatGap);
}

function heatY(day: number): number {
  return day * (heatCellSize + heatGap);
}

function shorten(value: string, max = 20): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function badgePercent(badge: AchievementBadgeView): number {
  return badge.target > 0 ? Math.min(100, Math.round((badge.progress / badge.target) * 100)) : 0;
}

function badgeRingOffset(badge: AchievementBadgeView): number {
  return badgeRingCircumference * (1 - badgePercent(badge) / 100);
}

const fineHoverMedia =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(hover: hover) and (pointer: fine)')
    : null;

function handleBadgeMove(badge: AchievementBadgeView, event: MouseEvent) {
  if (!badge.unlocked || (fineHoverMedia && !fineHoverMedia.matches)) return;
  const el = event.currentTarget;
  if (!(el instanceof HTMLElement)) return;
  const rect = el.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const relX = (event.clientX - rect.left) / rect.width;
  const relY = (event.clientY - rect.top) / rect.height;
  if (relX > 0.36 && relX < 0.64 && relY > 0.36 && relY < 0.64) {
    badgeTilt.value = { ...badgeTilt.value, [badge.id]: 'center' };
    return;
  }
  const vert = relY < 0.5 ? 't' : 'b';
  const horiz = relX < 0.5 ? 'l' : 'r';
  badgeTilt.value = {
    ...badgeTilt.value,
    [badge.id]: `${vert}${horiz}` as 'tl' | 'tr' | 'bl' | 'br',
  };
}

function resetBadgeTilt(id: string) {
  if (!badgeTilt.value[id]) return;
  badgeTilt.value = { ...badgeTilt.value, [id]: '' };
}
</script>

<template>
  <div class="insight-grid" :class="{ loading }">
    <section class="insight-panel insight-activity" aria-labelledby="insight-pulse-title">
      <header class="panel-heading compact">
        <h2 id="insight-pulse-title">{{ t('last14Days') }}</h2>
        <div class="mini-segmented" role="group" :aria-label="t('last14Days')">
          <span class="mini-thumb" :data-metric="pulseMetric" aria-hidden="true"></span>
          <button
            type="button"
            :aria-pressed="pulseMetric === 'commands'"
            @click="pulseMetric = 'commands'"
          >
            {{ t('commands') }}
          </button>
          <button
            type="button"
            :aria-pressed="pulseMetric === 'successes'"
            @click="pulseMetric = 'successes'"
          >
            {{ t('successes') }}
          </button>
          <button
            type="button"
            :aria-pressed="pulseMetric === 'saved'"
            @click="pulseMetric = 'saved'"
          >
            {{ t('savedShort') }}
          </button>
        </div>
      </header>

      <div class="pulse-chart" :data-metric="pulseMetric">
        <svg :viewBox="`0 0 ${chartWidth} ${chartHeight}`" role="img" :aria-label="t('last14Days')">
          <defs>
            <linearGradient id="pulse-grad-commands" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#007aff" stop-opacity="0.22" />
              <stop offset="100%" stop-color="#007aff" stop-opacity="0.0" />
            </linearGradient>
            <linearGradient id="pulse-grad-successes" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#34c759" stop-opacity="0.22" />
              <stop offset="100%" stop-color="#34c759" stop-opacity="0.0" />
            </linearGradient>
            <linearGradient id="pulse-grad-saved" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#af52de" stop-opacity="0.22" />
              <stop offset="100%" stop-color="#af52de" stop-opacity="0.0" />
            </linearGradient>
          </defs>
          <g class="chart-grid">
            <line
              v-for="step in 4"
              :key="step"
              :x1="chartPadding.left"
              :x2="chartWidth - chartPadding.right"
              :y1="chartPadding.top + ((baseline - chartPadding.top) / 4) * (step - 1)"
              :y2="chartPadding.top + ((baseline - chartPadding.top) / 4) * (step - 1)"
            />
          </g>
          <line
            v-if="hovered"
            :x1="hovered.x"
            :x2="hovered.x"
            :y1="chartPadding.top"
            :y2="baseline"
            class="pulse-crosshair"
          />
          <path
            v-if="areaPath"
            :d="areaPath"
            :fill="`url(#pulse-grad-${pulseMetric})`"
            class="pulse-area"
          />
          <path v-if="linePath" :d="linePath" fill="none" class="pulse-line" />
          <g v-for="(point, index) in points" :key="point.point.date">
            <circle
              :cx="point.x"
              :cy="point.y"
              :r="hoverPoint === index ? 9 : 0"
              class="pulse-halo"
            />
            <circle
              :cx="point.x"
              :cy="point.y"
              :r="hoverPoint === index ? 4.5 : 3"
              class="pulse-dot"
              :class="{ active: hoverPoint === index }"
            />
            <rect
              :x="point.x - chartWidth / Math.max(daily.length, 1) / 2"
              :y="chartPadding.top"
              :width="chartWidth / Math.max(daily.length, 1)"
              :height="baseline - chartPadding.top"
              fill="transparent"
              @mouseenter="hoverPoint = index"
              @mouseleave="hoverPoint = null"
              @focus="hoverPoint = index"
              @blur="hoverPoint = null"
              tabindex="0"
            />
            <text
              v-if="index === 0 || index === daily.length - 1 || index % 3 === 0"
              :x="point.x"
              :y="chartHeight - 8"
              class="axis-label"
              text-anchor="middle"
            >
              {{ formatDate(point.point.date) }}
            </text>
          </g>
        </svg>
        <Transition name="tooltip">
          <div v-if="hovered" class="chart-tooltip" :data-zone="tooltipZone">
            <strong>{{ formatDate(hovered.point.date) }}</strong>
            <span>{{ t('commands') }} {{ hovered.point.commands }}</span>
            <span>{{ t('successes') }} {{ hovered.point.successes }}</span>
            <span>{{ t('secondsSaved') }} {{ hovered.point.secondsSaved }}</span>
          </div>
        </Transition>
        <p v-if="!daily.length" class="empty-chart">{{ t('noData') }}</p>
      </div>
    </section>

    <section class="insight-panel insight-heatmap" aria-labelledby="insight-heatmap-title">
      <header class="panel-heading compact">
        <h2 id="insight-heatmap-title">{{ t('heatmap') }}</h2>
        <span class="panel-chip">{{ t('activeDays', { count: activeHeatDays }) }}</span>
      </header>
      <div class="heatmap-wrap">
        <svg
          :viewBox="`-6 -6 ${heatWidth + 12} ${heatHeight + 12}`"
          role="img"
          :aria-label="t('heatmap')"
        >
          <g v-for="(column, week) in heatColumns" :key="week">
            <rect
              v-for="(cell, day) in column"
              :key="cell.date || `${week}-${day}`"
              :x="heatX(week)"
              :y="heatY(day)"
              :width="heatCellSize"
              :height="heatCellSize"
              :rx="5"
              :class="`heat-cell level-${cell.level}`"
              @mouseenter="hoverCell = cell"
              @mouseleave="hoverCell = null"
              @focus="hoverCell = cell"
              @blur="hoverCell = null"
              tabindex="0"
            />
          </g>
        </svg>
        <div class="heatmap-tooltip" :class="{ visible: hoverCell }">
          <strong>{{ hoverCell ? formatDate(hoverCell.date) : t('today') }}</strong>
          <span>{{ hoverCell?.count ?? 0 }} {{ t('commands') }}</span>
        </div>
      </div>
      <div class="heatmap-scale" aria-hidden="true">
        <span>{{ t('less') }}</span>
        <i class="heat-cell level-0"></i>
        <i v-for="level in 4" :key="level" :class="`heat-cell level-${level}`"></i>
        <span>{{ t('more') }}</span>
      </div>
    </section>

    <section class="insight-panel insight-donut" aria-labelledby="insight-donut-title">
      <header class="panel-heading compact">
        <h2 id="insight-donut-title">{{ t('capability') }}</h2>
      </header>
      <div class="donut-layout">
        <svg viewBox="0 0 160 160" role="img" :aria-label="t('capability')">
          <circle cx="80" cy="80" r="54" class="donut-track" />
          <g transform="rotate(-90 80 80)">
            <circle
              v-for="segment in donutSegments"
              :key="segment.key"
              cx="80"
              cy="80"
              r="54"
              fill="none"
              :stroke="segment.color"
              :stroke-width="hoverCategory === segment.key ? 20 : 15"
              :stroke-dasharray="`${segment.length} ${2 * Math.PI * 54}`"
              :stroke-dashoffset="-segment.offset"
              class="donut-segment"
              :class="{ dimmed: hoverCategory !== null && hoverCategory !== segment.key }"
              @mouseenter="hoverCategory = segment.key"
              @mouseleave="hoverCategory = null"
              @focus="hoverCategory = segment.key"
              @blur="hoverCategory = null"
              tabindex="0"
            />
          </g>
          <text x="80" y="76" text-anchor="middle" class="donut-value">
            {{ activeCategory ? activeCategory.count : donutTotal }}
          </text>
          <text x="80" y="95" text-anchor="middle" class="donut-caption">
            {{ activeCategory ? activeCategory.monthLabel : t('commands') }}
          </text>
        </svg>
        <ul class="donut-legend">
          <li
            v-for="segment in donutSegments"
            :key="segment.key"
            :class="{ active: hoverCategory === segment.key }"
            @mouseenter="hoverCategory = segment.key"
            @mouseleave="hoverCategory = null"
          >
            <i class="legend-swatch" :class="`cat-${segment.key}`"></i>
            <span>{{ segment.monthLabel }}</span>
            <strong>{{ Math.round(segment.share * 100) }}%</strong>
          </li>
        </ul>
      </div>
    </section>

    <section
      class="insight-panel insight-achievements"
      aria-labelledby="insight-achievements-title"
    >
      <header class="panel-heading compact">
        <h2 id="insight-achievements-title">{{ t('badges') }}</h2>
        <span class="panel-chip"
          >{{ badges.filter((item) => item.unlocked).length }} / {{ badges.length }}</span
        >
      </header>

      <div class="badge-row">
        <article
          v-for="badge in badges"
          :key="badge.id"
          class="badge-card"
          :class="{ unlocked: badge.unlocked }"
          :data-tilt="badgeTilt[badge.id] || undefined"
          :title="badgeMeta[badge.id].description"
          @mousemove="handleBadgeMove(badge, $event)"
          @mouseleave="resetBadgeTilt(badge.id)"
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
            <div class="badge-medal-stage">
              <img class="badge-medal-img" :src="badgeMeta[badge.id].image" alt="" />
              <span class="badge-medal-sheen" aria-hidden="true"></span>
            </div>
          </div>
          <div class="badge-copy">
            <div class="badge-title-line">
              <strong>{{ badgeMeta[badge.id].label }}</strong>
              <i-lucide-link-2
                v-if="badge.id === 'first-link'"
                class="badge-icon"
                aria-hidden="true"
              />
              <i-lucide-award
                v-else-if="badge.id === 'centurion'"
                class="badge-icon"
                aria-hidden="true"
              />
              <i-lucide-layers v-else class="badge-icon" aria-hidden="true" />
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

      <div class="leaderboard-grid">
        <div class="mini-chart-card">
          <h3>{{ t('topWorkflows') }}</h3>
          <svg
            v-if="topWorkflows.length"
            viewBox="0 0 280 150"
            role="img"
            :aria-label="t('topWorkflows')"
          >
            <g v-for="(workflow, index) in topWorkflows" :key="workflow.id">
              <text x="0" :y="index * 28 + 15" class="bar-label">{{ shorten(workflow.name) }}</text>
              <rect x="120" :y="index * 28 + 3" width="122" height="14" rx="7" class="bar-track" />
              <rect
                x="120"
                :y="index * 28 + 3"
                :width="Math.max(8, (workflow.count / workflowMax) * 122)"
                height="14"
                rx="7"
                class="bar-fill workflow"
              />
              <text x="272" :y="index * 28 + 15" text-anchor="end" class="bar-value">
                {{ workflow.count }}
              </text>
            </g>
          </svg>
          <p v-else class="empty-chart">{{ t('noData') }}</p>
        </div>
        <div class="mini-chart-card">
          <h3>{{ t('topDomains') }}</h3>
          <svg
            v-if="topDomains.length"
            viewBox="0 0 280 150"
            role="img"
            :aria-label="t('topDomains')"
          >
            <g v-for="(domain, index) in topDomains" :key="domain.domain">
              <text x="0" :y="index * 28 + 15" class="bar-label">
                {{ shorten(domain.domain, 22) }}
              </text>
              <rect x="120" :y="index * 28 + 3" width="122" height="14" rx="7" class="bar-track" />
              <rect
                x="120"
                :y="index * 28 + 3"
                :width="Math.max(8, (domain.count / domainMax) * 122)"
                height="14"
                rx="7"
                class="bar-fill domain"
              />
              <text x="272" :y="index * 28 + 15" text-anchor="end" class="bar-value">
                {{ domain.count }}
              </text>
            </g>
          </svg>
          <p v-else class="empty-chart">{{ t('noData') }}</p>
        </div>
      </div>
    </section>
  </div>
</template>
