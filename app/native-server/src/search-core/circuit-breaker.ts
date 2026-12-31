import type { SearchCoreErrorCode, SearchCoreProviderName } from './types';

const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_BASE_OPEN_MS = 30_000;
const CIRCUIT_MAX_OPEN_MS = 120_000;

const CIRCUITABLE_CODES = new Set<SearchCoreErrorCode>([
  'RATE_LIMITED',
  'ANTI_BOT',
  'TIMEOUT',
  'HTTP_ERROR',
  'NETWORK_ERROR',
]);

interface ProviderCircuitState {
  failures: number;
  openUntil?: number;
}

export class SearchCircuitBreaker {
  private readonly states = new Map<SearchCoreProviderName, ProviderCircuitState>();

  clear(): void {
    this.states.clear();
  }

  openRemainingMs(provider: SearchCoreProviderName, nowMs: number): number {
    const state = this.states.get(provider);
    if (!state?.openUntil) return 0;
    const remaining = state.openUntil - nowMs;
    return remaining > 0 ? remaining : 0;
  }

  status(provider: SearchCoreProviderName, nowMs: number): { open: boolean; openUntil?: number } {
    const remaining = this.openRemainingMs(provider, nowMs);
    if (remaining <= 0) return { open: false };
    return { open: true, openUntil: this.states.get(provider)?.openUntil };
  }

  healthFactor(provider: SearchCoreProviderName, nowMs: number): number {
    if (this.openRemainingMs(provider, nowMs) > 0) return 0.5;
    const failures = this.states.get(provider)?.failures ?? 0;
    return Math.max(0.65, 1 - failures * 0.1);
  }

  recordSuccess(provider: SearchCoreProviderName): void {
    this.states.delete(provider);
  }

  recordFailure(
    provider: SearchCoreProviderName,
    code: SearchCoreErrorCode,
    nowMs: number,
    retryAfterMs?: number,
    serviceWide = false,
  ): void {
    if (!CIRCUITABLE_CODES.has(code)) return;
    const state = this.states.get(provider) ?? { failures: 0 };
    state.failures += 1;
    if (serviceWide && code === 'RATE_LIMITED') {
      state.openUntil = Math.max(
        state.openUntil ?? 0,
        nowMs + (retryAfterMs ?? CIRCUIT_BASE_OPEN_MS),
      );
    } else if (state.failures >= CIRCUIT_FAILURE_THRESHOLD) {
      const requested = retryAfterMs ?? CIRCUIT_BASE_OPEN_MS;
      const openMs = Math.max(CIRCUIT_BASE_OPEN_MS, Math.min(CIRCUIT_MAX_OPEN_MS, requested));
      state.openUntil = nowMs + openMs;
    }
    this.states.set(provider, state);
  }
}
