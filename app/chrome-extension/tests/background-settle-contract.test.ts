import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computeBackgroundStepSettle } from '../entrypoints/background/tools/browser/batch-actions';
import { computeBackgroundFillSettle } from '../entrypoints/background/tools/browser/fill-index';
import { computeReadinessSettle } from '../entrypoints/background/tools/browser/interact-index';
import { waitForReadiness } from '@/utils/action-readiness';

vi.mock('@/utils/action-readiness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/action-readiness')>();
  return { ...actual, waitForReadiness: vi.fn() };
});

const readyOutcome = {
  ready: true,
  tier: 'stable' as const,
  durationMs: 42,
  mutations: 3,
  timedOut: false,
};

describe('background readiness settle contract', () => {
  beforeEach(() => {
    vi.mocked(waitForReadiness).mockReset();
    vi.mocked(waitForReadiness).mockResolvedValue(readyOutcome);
  });

  it('batch background step settle reports skipped network checks, not quiescence', async () => {
    const settle = await computeBackgroundStepSettle(101, 1200);

    expect(settle).toMatchObject({
      settled: true,
      durationMs: 42,
      mutationsObserved: 3,
      networkCheckSkipped: true,
    });
    expect(settle).not.toHaveProperty('networkSettled');
    expect(waitForReadiness).toHaveBeenCalledWith(
      101,
      expect.objectContaining({ tier: 'stable', isBackground: true, skipNetworkCheck: true }),
    );
  });

  it('background fill settle reports skipped network checks, not quiescence', async () => {
    const settle = await computeBackgroundFillSettle(202, 1200);

    expect(settle).toMatchObject({
      settled: true,
      durationMs: 42,
      mutationsObserved: 3,
      networkCheckSkipped: true,
    });
    expect(settle).not.toHaveProperty('networkSettled');
    expect(waitForReadiness).toHaveBeenCalledWith(
      202,
      expect.objectContaining({ tier: 'stable', isBackground: true, skipNetworkCheck: true }),
    );
  });

  it('interaction readiness settle reports skipped network checks, not quiescence', async () => {
    const settle = await computeReadinessSettle(303, {
      timeoutMs: 1200,
      isBackground: true,
    });

    expect(settle).toMatchObject({
      settled: true,
      durationMs: 42,
      mutationsObserved: 3,
      networkCheckSkipped: true,
    });
    expect(settle).not.toHaveProperty('networkSettled');
    expect(waitForReadiness).toHaveBeenCalledWith(
      303,
      expect.objectContaining({ tier: 'stable', isBackground: true, skipNetworkCheck: true }),
    );
  });

  it('interaction readiness fallback keeps the skipped-network marker and stays unknown', async () => {
    vi.mocked(waitForReadiness).mockRejectedValue(new Error('probe unavailable'));

    const settle = await computeReadinessSettle(404, {
      timeoutMs: 1200,
      isBackground: true,
    });

    expect(settle).toMatchObject({
      settled: false,
      durationMs: 0,
      mutationsObserved: 0,
      networkCheckSkipped: true,
      unknown: true,
    });
    expect(settle).not.toHaveProperty('networkSettled');
  });

  it('skipped readiness outcomes preserve unknown while still not claiming quiescence', async () => {
    vi.mocked(waitForReadiness).mockResolvedValue({
      ...readyOutcome,
      skipped: true,
    });

    const settle = await computeBackgroundStepSettle(505);

    expect(settle).toMatchObject({
      settled: true,
      networkCheckSkipped: true,
      unknown: true,
    });
    expect(settle).not.toHaveProperty('networkSettled');
  });
});
