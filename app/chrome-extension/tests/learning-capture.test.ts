import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LearningSettings } from 'chrome-mcp-shared';

import {
  applyLearningSettings,
  beginAgentActivity,
  decideCapture,
  endAgentActivity,
  handleClickCandidate,
  initLearningCapture,
  LEARNING_INTERNALS,
  noteAgentActivity,
  onNativeHandshake,
  sanitizeLearningSettings,
  type CaptureDecisionInput,
} from '../entrypoints/background/learning-capture';

const FP = 'a'.repeat(64);

function settings(overrides: Partial<LearningSettings> = {}): LearningSettings {
  return {
    cliEnabled: false,
    clicksEnabled: true,
    hosts: ['example.com'],
    schedule: 'off',
    customTime: '03:00',
    retention: 'forever',
    ...overrides,
  };
}

function baseInput(overrides: Partial<CaptureDecisionInput> = {}): CaptureDecisionInput {
  return {
    settings: settings(),
    host: 'example.com',
    role: 'button',
    fingerprint: FP,
    observedAt: 1_000,
    now: 1_000,
    agentActiveUntil: 0,
    incognito: false,
    frameId: 0,
    scheme: 'https:',
    ...overrides,
  };
}

function sender(overrides: Record<string, unknown> = {}): chrome.runtime.MessageSender {
  return {
    id: chrome.runtime.id,
    frameId: 0,
    url: 'https://example.com/page',
    origin: 'https://example.com',
    tab: { id: 7, incognito: false },
    ...overrides,
  } as unknown as chrome.runtime.MessageSender;
}

afterEach(() => {
  LEARNING_INTERNALS.setSettings(null);
  LEARNING_INTERNALS.setRequester(null);
  LEARNING_INTERNALS.resetAgentActivity();
});

describe('decideCapture', () => {
  it('supports exclusions without reinterpreting previous opt-ins', () => {
    const policy = sanitizeLearningSettings({
      clicksEnabled: true,
      excludedHosts: ['Example.com'],
    })!;
    expect(decideCapture(baseInput({ settings: policy, host: 'sub.example.com' }))).toBeNull();
    expect(decideCapture(baseInput({ settings: policy, host: 'notexample.com' }))).not.toBeNull();
    expect(decideCapture(baseInput({ settings: settings({ hosts: [] }) }))).toBeNull();
  });

  it('accepts a clean allow-listed human click', () => {
    expect(decideCapture(baseInput())).toEqual({
      host: 'example.com',
      role: 'button',
      fingerprint: FP,
      observedAt: 1_000,
    });
  });

  it('rejects when clicks are disabled', () => {
    expect(decideCapture(baseInput({ settings: settings({ clicksEnabled: false }) }))).toBeNull();
  });

  it('rejects null settings', () => {
    expect(decideCapture(baseInput({ settings: null }))).toBeNull();
  });

  it('rejects incognito and non-main frames', () => {
    expect(decideCapture(baseInput({ incognito: true }))).toBeNull();
    expect(decideCapture(baseInput({ frameId: 3 }))).toBeNull();
  });

  it('rejects non-http(s) schemes', () => {
    expect(decideCapture(baseInput({ scheme: 'ftp:' }))).toBeNull();
    expect(decideCapture(baseInput({ scheme: 'chrome:' }))).toBeNull();
  });

  it('requires an exact host allow-list match (no subdomain suffix)', () => {
    expect(decideCapture(baseInput({ host: 'www.example.com' }))).toBeNull();
    expect(decideCapture(baseInput({ host: undefined }))).toBeNull();
  });

  it('rejects roles outside the supported set', () => {
    expect(decideCapture(baseInput({ role: 'div' }))).toBeNull();
    expect(decideCapture(baseInput({ role: 42 }))).toBeNull();
  });

  it('rejects malformed fingerprints', () => {
    expect(decideCapture(baseInput({ fingerprint: 'abc' }))).toBeNull();
    expect(decideCapture(baseInput({ fingerprint: 'A'.repeat(64) }))).toBeNull();
    expect(decideCapture(baseInput({ fingerprint: 123 }))).toBeNull();
  });

  it('rejects stale or non-numeric timestamps', () => {
    expect(decideCapture(baseInput({ observedAt: 1_000, now: 12_000 }))).toBeNull();
    expect(decideCapture(baseInput({ observedAt: '1000' }))).toBeNull();
  });

  it('suppresses clicks during agent activity', () => {
    expect(decideCapture(baseInput({ agentActiveUntil: 5_000 }))).toBeNull();
  });
});

describe('sanitizeLearningSettings', () => {
  it('rejects non-object input', () => {
    expect(sanitizeLearningSettings(null)).toBeUndefined();
    expect(sanitizeLearningSettings([])).toBeUndefined();
    expect(sanitizeLearningSettings('x')).toBeUndefined();
  });

  it('applies safe defaults', () => {
    expect(sanitizeLearningSettings({})).toEqual({
      cliEnabled: false,
      clicksEnabled: false,
      hosts: [],
      schedule: 'off',
      customTime: '02:00',
      retention: 'week',
    });
  });

  it('normalizes, lowercases, dedupes and trims hosts', () => {
    const result = sanitizeLearningSettings({
      hosts: ['Example.COM.', 'example.com', ' example.com ', 'sub.example.com'],
    });
    expect(result?.hosts).toEqual(['example.com', 'sub.example.com']);
  });

  it('drops hosts with ports, schemes and IPv6', () => {
    const result = sanitizeLearningSettings({
      hosts: ['example.com:8080', 'https://example.com', '::1', '[::1]', 'localhost'],
    });
    expect(result?.hosts).toEqual(['localhost']);
  });

  it('caps the allow-list at MAX_LEARNING_HOSTS (64)', () => {
    const many = Array.from({ length: 70 }, (_, i) => `h${i}.com`);
    expect(sanitizeLearningSettings({ hosts: many })?.hosts).toHaveLength(64);
  });

  it('keeps valid schedule, retention and custom time', () => {
    const result = sanitizeLearningSettings({
      schedule: 'custom',
      retention: 'day',
      customTime: '23:59',
      clicksEnabled: true,
      cliEnabled: true,
    });
    expect(result).toMatchObject({
      schedule: 'custom',
      retention: 'day',
      customTime: '23:59',
      clicksEnabled: true,
      cliEnabled: true,
    });
  });

  it('falls back on invalid schedule/retention/time', () => {
    const result = sanitizeLearningSettings({
      schedule: 'weekly',
      retention: 'decade',
      customTime: '99:99',
    });
    expect(result).toMatchObject({ schedule: 'off', retention: 'week', customTime: '02:00' });
  });
});

describe('handleClickCandidate', () => {
  let requester: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    LEARNING_INTERNALS.resetAgentActivity();
    requester = vi.fn().mockResolvedValue({ ok: true, data: {} });
    LEARNING_INTERNALS.setRequester(requester as unknown as never);
    LEARNING_INTERNALS.setSettings(settings());
  });

  it('derives the host from sender.url and forwards to native', () => {
    handleClickCandidate(sender(), { role: 'button', fingerprint: FP, observedAt: Date.now() });
    expect(requester).toHaveBeenCalledTimes(1);
    const [action, payload] = requester.mock.calls[0];
    expect(action).toBe('learning.capture');
    expect(payload).toMatchObject({ host: 'example.com', role: 'button', fingerprint: FP });
    expect(payload).not.toHaveProperty('url');
  });

  it('rejects when the sender id is not this extension', () => {
    handleClickCandidate(sender({ id: 'other' }), {
      role: 'button',
      fingerprint: FP,
      observedAt: Date.now(),
    });
    expect(requester).not.toHaveBeenCalled();
  });

  it('rejects a frame URL whose origin does not match sender.origin', () => {
    handleClickCandidate(sender({ origin: 'https://evil.example' }), {
      role: 'button',
      fingerprint: FP,
      observedAt: Date.now(),
    });
    expect(requester).not.toHaveBeenCalled();
  });

  it('fails closed when tab.incognito is unknown', () => {
    handleClickCandidate(sender({ tab: { id: 7 } }), {
      role: 'button',
      fingerprint: FP,
      observedAt: Date.now(),
    });
    expect(requester).not.toHaveBeenCalled();
  });

  it('does not forward for a non-allow-listed host', () => {
    handleClickCandidate(sender({ url: 'https://other.test/page', origin: 'https://other.test' }), {
      role: 'button',
      fingerprint: FP,
      observedAt: Date.now(),
    });
    expect(requester).not.toHaveBeenCalled();
  });

  it('does not forward for a subdomain of an allow-listed host', () => {
    handleClickCandidate(
      sender({ url: 'https://www.example.com/page', origin: 'https://www.example.com' }),
      { role: 'button', fingerprint: FP, observedAt: Date.now() },
    );
    expect(requester).not.toHaveBeenCalled();
  });
});

describe('agent activity lifetime', () => {
  let requester: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    requester = vi.fn().mockResolvedValue({ ok: true, data: {} });
    LEARNING_INTERNALS.setRequester(requester as unknown as never);
    LEARNING_INTERNALS.setSettings(settings());
  });

  it('suppresses clicks for the whole call, not a fixed window', () => {
    beginAgentActivity();
    for (let i = 0; i < 20; i += 1) {
      handleClickCandidate(sender(), { role: 'button', fingerprint: FP, observedAt: Date.now() });
    }
    expect(requester).not.toHaveBeenCalled();
    endAgentActivity();
  });

  it('keeps a grace after the call and then allows human clicks', () => {
    beginAgentActivity();
    endAgentActivity(1_500);
    // Immediately after release: still within grace -> suppressed.
    handleClickCandidate(sender(), { role: 'button', fingerprint: FP, observedAt: Date.now() });
    expect(requester).not.toHaveBeenCalled();

    // A zero-grace release clears the barrier immediately.
    beginAgentActivity();
    endAgentActivity(0);
    handleClickCandidate(sender(), { role: 'button', fingerprint: FP, observedAt: Date.now() });
    expect(requester).toHaveBeenCalledTimes(1);
  });

  it('is inert when learning is disabled by default', () => {
    LEARNING_INTERNALS.setSettings(null);
    beginAgentActivity();
    noteAgentActivity();
    endAgentActivity();
    handleClickCandidate(sender(), { role: 'button', fingerprint: FP, observedAt: Date.now() });
    expect(requester).not.toHaveBeenCalled();
  });

  it('suppresses clicks when agent activity starts before cold-start settings hydrate', () => {
    LEARNING_INTERNALS.setSettings(null);
    beginAgentActivity();
    applyLearningSettings(settings());
    handleClickCandidate(sender(), { role: 'button', fingerprint: FP, observedAt: Date.now() });
    expect(requester).not.toHaveBeenCalled();

    endAgentActivity(0);
    handleClickCandidate(sender(), { role: 'button', fingerprint: FP, observedAt: Date.now() });
    expect(requester).toHaveBeenCalledTimes(1);
  });
});

describe('periodic tick and handshake', () => {
  let alarmsCreate: ReturnType<typeof vi.fn>;
  let alarmsClear: ReturnType<typeof vi.fn>;
  let alarmsGet: ReturnType<typeof vi.fn>;
  let requester: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    alarmsCreate = vi.fn().mockResolvedValue(undefined);
    alarmsClear = vi.fn().mockResolvedValue(undefined);
    alarmsGet = vi.fn().mockResolvedValue(undefined);
    (globalThis.chrome as unknown as { alarms: unknown }).alarms = {
      create: alarmsCreate,
      clear: alarmsClear,
      get: alarmsGet,
      onAlarm: { addListener: vi.fn(), removeListener: vi.fn() },
    };
    requester = vi.fn();
  });

  afterEach(() => {
    delete (globalThis.chrome as unknown as { alarms?: unknown }).alarms;
  });

  it('keeps ticking for finite retention even when both captures are disabled', async () => {
    requester.mockResolvedValue({
      ok: true,
      data: {
        settings: settings({ clicksEnabled: false, cliEnabled: false, retention: 'week' }),
      },
    });
    initLearningCapture(requester as unknown as never);
    await onNativeHandshake();
    expect(requester).toHaveBeenCalledWith('learning.status', {}, 15_000);
    expect(requester).toHaveBeenCalledWith('learning.tick', {}, 20_000);
    expect(alarmsCreate).toHaveBeenCalled();
  });

  it('does not tick when schedule off and retention forever', async () => {
    requester.mockResolvedValue({
      ok: true,
      data: {
        settings: settings({
          clicksEnabled: false,
          cliEnabled: false,
          schedule: 'off',
          retention: 'forever',
        }),
      },
    });
    initLearningCapture(requester as unknown as never);
    await onNativeHandshake();
    expect(requester).toHaveBeenCalledWith('learning.status', {}, 15_000);
    expect(requester).not.toHaveBeenCalledWith('learning.tick', {}, 20_000);
    expect(alarmsClear).toHaveBeenCalled();
  });
});
