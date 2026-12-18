import { describe, expect, it } from 'vitest';
import {
  axisScale,
  comparisonScales,
  plotPointIndex,
  selectedRange,
  successRate,
} from '../entrypoints/options/chart-model';

const sample = [{ date: '2026-12-01', commands: 40, successes: 10, secondsSaved: 235, tasks: 0 }];

describe('Options chart geometry', () => {
  it('uses a common scale for comparable counts and separates seconds from counts', () => {
    const counts = comparisonScales(sample, 'commands', 'successes', true);
    expect(counts.separateUnits).toBe(false);
    expect(counts.primaryScale).toBe(counts.secondaryScale);
    expect(counts.primaryScale.ticks).toEqual([0, 10, 20, 30, 40]);

    const seconds = comparisonScales(sample, 'successes', 'saved', true);
    expect(seconds.separateUnits).toBe(true);
    expect(seconds.primaryScale.max).toBe(10);
    expect(seconds.secondaryScale.max).toBeGreaterThanOrEqual(235);
    expect(comparisonScales(sample, 'successes', 'saved', false).separateUnits).toBe(false);
  });

  it('keeps a nonzero scale without activity and clamps pointer bins at both plot edges', () => {
    expect(axisScale([]).ticks).toEqual([0, 1, 2, 3, 4]);
    expect(axisScale([104]).max).toBe(120);
    expect(plotPointIndex(0, 50, 600, 0)).toBeNull();
    expect(plotPointIndex(0, 50, 600, 3)).toBe(0);
    expect(plotPointIndex(250, 50, 600, 3)).toBe(1);
    expect(plotPointIndex(650, 50, 600, 3)).toBe(2);
    expect(plotPointIndex(500, 50, 600, 1)).toBe(0);
  });

  it('normalizes reverse brushes and distinguishes no attempts from a 0% success rate', () => {
    expect(selectedRange(5, 2, 7)).toEqual([2, 5]);
    expect(selectedRange(5, 5, 7)).toBeNull();
    expect(selectedRange(5, 7, 7)).toBeNull();
    expect(successRate(0, 0)).toBeNull();
    expect(successRate(12, 0)).toBe(0);
    expect(successRate(12, 5)).toBe(42);
    expect(successRate(0, 1, 2)).toBe(50);
    expect(successRate(12, 15, 3)).toBe(100);
  });
});
