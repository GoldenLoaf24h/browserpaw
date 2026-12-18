import type { DailyInsightPoint } from 'chrome-mcp-shared';

export type ChartMetric = 'commands' | 'successes' | 'saved';

export function metricValue(point: DailyInsightPoint, metric: ChartMetric): number {
  return metric === 'saved' ? point.secondsSaved : point[metric];
}

export function axisScale(data: number[]) {
  const step = Math.max(1, Math.max(0, ...data) / 4);
  const magnitude = 10 ** Math.floor(Math.log10(step));
  const unit =
    ([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((value) => value * magnitude >= step) ?? 10) *
    magnitude;
  const ticks = Array.from({ length: 5 }, (_, index) => index * unit);
  return { max: ticks[4], ticks };
}

export function comparisonScales(
  points: DailyInsightPoint[],
  primary: ChartMetric,
  comparison: ChartMetric,
  comparing: boolean,
) {
  const main = points.map((point) => metricValue(point, primary));
  const other = comparing ? points.map((point) => metricValue(point, comparison)) : [];
  const separateUnits = comparing && (primary === 'saved') !== (comparison === 'saved');
  const primaryScale = axisScale(separateUnits ? main : main.concat(other));
  const secondaryScale = separateUnits ? axisScale(other) : primaryScale;
  return { primaryScale, secondaryScale, separateUnits };
}

export function plotPointIndex(x: number, plotLeft: number, plotWidth: number, count: number) {
  if (!count || plotWidth <= 0 || !Number.isFinite(x)) return null;
  return Math.min(count - 1, Math.max(0, Math.floor(((x - plotLeft) / plotWidth) * count)));
}

export function selectedRange(start: number | null, end: number | null, days: number) {
  if (start === null || end === null || start === end || Math.min(start, end) < 0) return null;
  if (Math.max(start, end) >= days) return null;
  return [Math.min(start, end), Math.max(start, end)] as const;
}

export function successRate(commands: number, successes: number, tasks = 0): number | null {
  const attempts = commands + tasks;
  return attempts > 0 ? Math.round((successes / attempts) * 100) : null;
}
