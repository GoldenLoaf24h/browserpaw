import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { MAX_LEARNING_HOSTS, type LearningSettings } from 'chrome-mcp-shared';
import {
  ACTIVITY_LEARNING_FILENAME,
  activityLearningPath,
  addLearningClick,
  appendLearningStep,
  clearLearning,
  configureLearning,
  getLearningStatus,
  learningCliEnabled,
  listLearningSuggestions,
  runLearning,
} from './activity-learning';

const openStep = { argv: ['open', '--', '{{url}}'], inputs: [{ name: 'url' }] };
const fillStep = {
  argv: ['fill', '--', '{{target}}', '{{input}}'],
  inputs: [{ name: 'target' }, { name: 'input' }],
};
const textStep = { argv: ['text'], inputs: [] };
const fingerprint = 'a'.repeat(64);

describe('activity learning store', () => {
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-activity-'));
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  const storeFile = () => activityLearningPath(home);
  const exists = () => fs.lstatSync(storeFile(), { throwIfNoEntry: false }) !== undefined;

  it('is fully off by default and never writes on the default-off path', () => {
    expect(learningCliEnabled(home)).toBe(false);
    const status = getLearningStatus(home);
    expect(status.settings).toMatchObject({
      cliEnabled: false,
      clicksEnabled: false,
      hosts: [],
      schedule: 'off',
      retention: 'week',
    });
    expect(status.eventCount).toBe(0);
    expect(status.sites).toEqual([]);
    expect(
      addLearningClick(
        { host: 'example.com', role: 'button', fingerprint, observedAt: Date.now() },
        home,
      ),
    ).toBe(false);
    appendLearningStep('task-1', 'example.com', openStep, { homeDir: home });
    expect(exists()).toBe(false);
  });

  it('normalizes configured hosts, merges partial settings, and enforces bounds', () => {
    const settings = configureLearning(
      (current: LearningSettings) => ({
        ...current,
        cliEnabled: true,
        hosts: ['Example.COM', 'example.com'],
      }),
      home,
      1_000,
    );
    expect(settings).toMatchObject({ cliEnabled: true, hosts: ['example.com'] });
    expect(learningCliEnabled(home)).toBe(true);
    expect(exists()).toBe(true);

    const merged = configureLearning({ schedule: 'nightly' }, home, 2_000);
    expect(merged.cliEnabled).toBe(true);
    expect(merged.schedule).toBe('nightly');

    expect(() => configureLearning({ hosts: ['http://bad/path'] }, home, 3_000)).toThrow();
    expect(() => configureLearning({ customTime: '25:00' }, home, 3_000)).toThrow();
    const tooMany = Array.from({ length: MAX_LEARNING_HOSTS + 1 }, (_, i) => `h${i}.example.com`);
    expect(() => configureLearning({ hosts: tooMany }, home, 3_000)).toThrow('At most');
  });

  it('records per-task CLI prefixes and mines >=3 distinct tasks into one suggestion', () => {
    configureLearning(
      (current: LearningSettings) => ({ ...current, cliEnabled: true, hosts: ['example.com'] }),
      home,
      1_000,
    );
    for (const index of [1, 2, 3]) {
      const task = `11111111-1111-4111-8111-11111111111${index}`;
      appendLearningStep(task, 'example.com', openStep, {
        homeDir: home,
        now: 1_100,
        startedAt: 1_050,
      });
      appendLearningStep(task, 'example.com', fillStep, {
        homeDir: home,
        now: 1_200,
        startedAt: 1_050,
      });
      appendLearningStep(task, 'example.com', textStep, {
        homeDir: home,
        now: 1_300,
        startedAt: 1_050,
      });
    }

    const status = getLearningStatus(home, 2_000);
    expect(status.eventCount).toBe(9);
    expect(status.sites).toEqual([
      { host: 'example.com', clickCount: 0, cliCount: 9, topClicks: [] },
    ]);

    const result = runLearning({ homeDir: home, now: 2_000 });
    expect(result).toMatchObject({ ran: true, traces: 3, suggestions: 1 });
    const suggestions = listLearningSuggestions(home, 2_000);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]!.steps.map((step) => step.argv[0])).toEqual(['open', 'fill', 'text']);
    expect(getLearningStatus(home, 2_000).suggestions).toEqual([
      {
        id: suggestions[0]!.id,
        host: 'example.com',
        count: 3,
        commands: ['open', 'fill', 'text'],
      },
    ]);

    const serialized = fs.readFileSync(storeFile(), 'utf8');
    for (const raw of ['11111111-', 'secret', 'https://example.com', '/private', 'key=raw']) {
      expect(serialized).not.toContain(raw);
    }
  });

  it('does not mine suggestions from broken traces that retain a repeated prefix', () => {
    configureLearning(
      (current: LearningSettings) => ({
        ...current,
        cliEnabled: true,
        hosts: ['example.com'],
        retention: 'week',
      }),
      home,
      1_000,
    );
    for (const index of [1, 2, 3]) {
      const task = `broken-failed-${index}`;
      appendLearningStep(task, 'example.com', openStep, {
        homeDir: home,
        now: 2_000,
        startedAt: 1_900,
      });
      appendLearningStep(task, 'example.com', fillStep, {
        homeDir: home,
        now: 2_100,
        startedAt: 1_900,
      });
      appendLearningStep(task, 'example.com', undefined, {
        homeDir: home,
        now: 2_200,
        startedAt: 1_900,
      });
    }
    for (const index of [4, 5, 6]) {
      const task = `broken-host-${index}`;
      appendLearningStep(task, 'example.com', openStep, {
        homeDir: home,
        now: 3_000,
        startedAt: 2_900,
      });
      appendLearningStep(task, 'example.com', fillStep, {
        homeDir: home,
        now: 3_100,
        startedAt: 2_900,
      });
      appendLearningStep(task, 'other.com', textStep, {
        homeDir: home,
        now: 3_200,
        startedAt: 2_900,
      });
    }

    const result = runLearning({ homeDir: home, now: 5_000 });
    expect(result).toMatchObject({ ran: true, traces: 6, suggestions: 0 });
    expect(listLearningSuggestions(home, 5_000)).toEqual([]);
  });

  it('anchors suggestion freshness to matching activity instead of rerun time', () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const activityAt = 2_100;
    configureLearning(
      (current: LearningSettings) => ({
        ...current,
        cliEnabled: true,
        hosts: ['example.com'],
        retention: 'day',
      }),
      home,
      1_000,
    );
    for (const index of [1, 2, 3]) {
      const task = `retention-${index}`;
      appendLearningStep(task, 'example.com', openStep, {
        homeDir: home,
        now: 2_000,
        startedAt: 1_900,
      });
      appendLearningStep(task, 'example.com', fillStep, {
        homeDir: home,
        now: activityAt,
        startedAt: 1_900,
      });
    }

    expect(runLearning({ homeDir: home, now: 5_000 })).toMatchObject({ suggestions: 1 });
    const storedSuggestions = () =>
      (
        JSON.parse(fs.readFileSync(storeFile(), 'utf8')) as {
          suggestions: Array<{ createdAtMs: number }>;
        }
      ).suggestions;
    expect(storedSuggestions()[0]?.createdAtMs).toBe(activityAt);

    expect(runLearning({ homeDir: home, now: activityAt + dayMs - 1_000 })).toMatchObject({
      suggestions: 1,
    });
    expect(storedSuggestions()[0]?.createdAtMs).toBe(activityAt);
    expect(listLearningSuggestions(home, activityAt + dayMs + 1)).toEqual([]);
  });

  it('drops whole cohorts that began before consent was granted or data was cleared', () => {
    configureLearning(
      (current: LearningSettings) => ({ ...current, cliEnabled: true, hosts: ['example.com'] }),
      home,
      5_000,
    );
    appendLearningStep('before-consent', 'example.com', openStep, {
      homeDir: home,
      now: 4_000,
      startedAt: 4_000,
    });
    expect(getLearningStatus(home, 6_000).eventCount).toBe(0);

    appendLearningStep('after-consent', 'example.com', openStep, {
      homeDir: home,
      now: 5_100,
      startedAt: 5_100,
    });
    clearLearning(home, 6_000);
    appendLearningStep('after-clear-with-old-start', 'example.com', openStep, {
      homeDir: home,
      now: 6_100,
      startedAt: 5_200,
    });
    expect(getLearningStatus(home, 7_000).eventCount).toBe(0);
  });

  it('breaks a trace on interruption or a host change but retains the valid prefix', () => {
    configureLearning(
      (current: LearningSettings) => ({ ...current, cliEnabled: true, hosts: ['example.com'] }),
      home,
      1_000,
    );
    appendLearningStep('task-a', 'example.com', openStep, {
      homeDir: home,
      now: 1_100,
      startedAt: 1_050,
    });
    appendLearningStep('task-a', undefined, undefined, {
      homeDir: home,
      now: 1_150,
      startedAt: 1_050,
    });
    appendLearningStep('task-a', 'example.com', fillStep, {
      homeDir: home,
      now: 1_200,
      startedAt: 1_050,
    });
    expect(getLearningStatus(home, 2_000).eventCount).toBe(1);

    appendLearningStep('task-b', 'example.com', openStep, {
      homeDir: home,
      now: 1_300,
      startedAt: 1_250,
    });
    appendLearningStep('task-b', 'other.com', fillStep, {
      homeDir: home,
      now: 1_350,
      startedAt: 1_250,
    });
    appendLearningStep('task-b', 'example.com', textStep, {
      homeDir: home,
      now: 1_400,
      startedAt: 1_250,
    });
    expect(getLearningStatus(home, 2_000).eventCount).toBe(2);
  });

  it('applies exclusions to subdomains, prunes history and keeps unrelated sites', () => {
    configureLearning({ clicksEnabled: true, excludedHosts: [] }, home, 1000);
    const click = (host: string, observedAt: number) =>
      addLearningClick({ host, role: 'button', fingerprint, observedAt }, home, observedAt + 1);
    expect(click('app.example.com', 1200)).toBe(true);
    configureLearning({ excludedHosts: ['EXAMPLE.com'] }, home, 1500);
    expect(getLearningStatus(home, 1600).eventCount).toBe(0);
    expect(click('example.com', 1700)).toBe(false);
    expect(click('new.app.example.com', 1800)).toBe(false);
    expect(click('notexample.com', 1900)).toBe(true);
  });

  it('records sanitized human clicks only for consenting hosts and rejects stale data', () => {
    configureLearning(
      (current: LearningSettings) => ({ ...current, clicksEnabled: true, hosts: ['example.com'] }),
      home,
      10_000,
    );
    expect(
      addLearningClick(
        { host: 'example.com', role: 'button', fingerprint, observedAt: 10_100 },
        home,
        10_200,
      ),
    ).toBe(true);
    expect(
      addLearningClick(
        { host: 'example.com', role: 'link', fingerprint: 'b'.repeat(64), observedAt: 10_150 },
        home,
        10_200,
      ),
    ).toBe(true);
    expect(
      addLearningClick(
        { host: 'evil.test', role: 'button', fingerprint, observedAt: 10_100 },
        home,
        10_200,
      ),
    ).toBe(false);
    expect(
      addLearningClick(
        { host: 'example.com', role: 'invalid-role', fingerprint, observedAt: 10_100 },
        home,
        10_200,
      ),
    ).toBe(false);
    expect(
      addLearningClick(
        { host: 'example.com', role: 'button', fingerprint: 'zz', observedAt: 10_100 },
        home,
        10_200,
      ),
    ).toBe(false);
    expect(
      addLearningClick(
        { host: 'example.com', role: 'button', fingerprint, observedAt: 9_000 },
        home,
        10_200,
      ),
    ).toBe(false);

    const status = getLearningStatus(home, 10_300);
    expect(status.sites).toHaveLength(1);
    expect(status.sites[0]).toMatchObject({ host: 'example.com', clickCount: 2 });
    expect(status.sites[0]!.topClicks).toEqual([
      { role: 'button', count: 1 },
      { role: 'link', count: 1 },
    ]);
    const serialized = fs.readFileSync(storeFile(), 'utf8');
    expect(serialized).not.toContain('evil.test');
  });

  it('applies retention windows to visible status and analysis', () => {
    configureLearning(
      (current: LearningSettings) => ({
        ...current,
        cliEnabled: true,
        hosts: ['example.com'],
        retention: 'day',
      }),
      home,
      1_000,
    );
    appendLearningStep('task-old', 'example.com', openStep, {
      homeDir: home,
      now: 2_000,
      startedAt: 1_500,
    });
    const twoDaysLater = 2_000 + 2 * 24 * 60 * 60 * 1000;
    expect(getLearningStatus(home, 2_500).eventCount).toBe(1);
    expect(getLearningStatus(home, twoDaysLater).eventCount).toBe(0);
  });

  it('clears data while keeping settings, and quarantines a corrupt store without trusting it', () => {
    configureLearning(
      (current: LearningSettings) => ({ ...current, cliEnabled: true, hosts: ['example.com'] }),
      home,
      1_000,
    );
    appendLearningStep('task-a', 'example.com', openStep, {
      homeDir: home,
      now: 1_100,
      startedAt: 1_050,
    });
    const cleared = clearLearning(home, 1_500);
    expect(cleared.clearedTraces).toBe(1);
    const afterClear = getLearningStatus(home, 1_600);
    expect(afterClear.eventCount).toBe(0);
    expect(afterClear.settings.cliEnabled).toBe(true);
    expect(listLearningSuggestions(home, 1_600)).toEqual([]);

    fs.writeFileSync(storeFile(), '{ not valid json', 'utf8');
    expect(() => getLearningStatus(home, 2_000)).not.toThrow();
    expect(getLearningStatus(home, 2_000).settings.cliEnabled).toBe(false);
    expect(learningCliEnabled(home)).toBe(false);
    const ran = runLearning({ homeDir: home, now: 2_100 });
    expect(ran.ran).toBe(true);
    const quarantined = fs
      .readdirSync(home)
      .some((name) => name.startsWith(`${ACTIVITY_LEARNING_FILENAME}.corrupt.`));
    expect(quarantined).toBe(true);
  });

  it('gates scheduled nightly and custom runs by local time with once-per-slot catch-up', () => {
    const localMs = (year: number, month: number, day: number, hour: number, minute: number) =>
      new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
    const day1Afternoon = localMs(2026, 12, 1, 14, 0);

    configureLearning(
      {
        cliEnabled: true,
        hosts: ['example.com'],
        schedule: 'nightly',
      },
      home,
      day1Afternoon,
    );
    for (const index of [1, 2, 3]) {
      appendLearningStep(`t-${index}`, 'example.com', openStep, {
        homeDir: home,
        now: day1Afternoon + 100,
        startedAt: day1Afternoon + 50,
      });
      appendLearningStep(`t-${index}`, 'example.com', textStep, {
        homeDir: home,
        now: day1Afternoon + 200,
        startedAt: day1Afternoon + 50,
      });
    }

    // Same day after configuring nightly (02:00 already passed before configuration): not due.
    expect(
      runLearning({ homeDir: home, scheduled: true, now: localMs(2026, 12, 1, 14, 15) }),
    ).toMatchObject({ ran: false, reason: 'not-due' });
    // Before next 02:00: still not due.
    expect(
      runLearning({ homeDir: home, scheduled: true, now: localMs(2026, 12, 2, 1, 45) }),
    ).toMatchObject({ ran: false, reason: 'not-due' });
    // After 02:00: runs once.
    expect(
      runLearning({ homeDir: home, scheduled: true, now: localMs(2026, 12, 2, 2, 5) }),
    ).toMatchObject({ ran: true, suggestions: 1 });
    // Next 15-min tick on same day: already ran for today's slot.
    expect(
      runLearning({ homeDir: home, scheduled: true, now: localMs(2026, 12, 2, 2, 20) }),
    ).toMatchObject({ ran: false, reason: 'not-due' });
    // Missed 02:00 overnight, wakes at 09:00 next day: catches up once.
    expect(
      runLearning({ homeDir: home, scheduled: true, now: localMs(2026, 12, 3, 9, 0) }),
    ).toMatchObject({ ran: true, suggestions: 1 });

    // Custom schedule 23:30: wakes next morning 08:00 catches up yesterday's 23:30 slot once.
    configureLearning(
      { schedule: 'custom', customTime: '23:30' },
      home,
      localMs(2026, 12, 3, 14, 0),
    );
    expect(
      runLearning({ homeDir: home, scheduled: true, now: localMs(2026, 12, 3, 23, 15) }),
    ).toMatchObject({ ran: false, reason: 'not-due' });
    expect(
      runLearning({ homeDir: home, scheduled: true, now: localMs(2026, 12, 4, 8, 0) }),
    ).toMatchObject({ ran: true, suggestions: 1 });
    expect(
      runLearning({ homeDir: home, scheduled: true, now: localMs(2026, 12, 4, 8, 15) }),
    ).toMatchObject({ ran: false, reason: 'not-due' });
  });

  it('expires old click buckets on disk and prunes via scheduled tick even when schedule is off', () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const t0 = 1_700_000_000_000;
    const fpOld = '1'.repeat(64);
    const fpNew = '2'.repeat(64);

    configureLearning(
      { clicksEnabled: true, hosts: ['example.com'], retention: 'week', schedule: 'off' },
      home,
      t0,
    );
    expect(
      addLearningClick(
        { host: 'example.com', role: 'button', fingerprint: fpOld, observedAt: t0 + 100 },
        home,
        t0 + 200,
      ),
    ).toBe(true);
    // Reject clicks older than the 10s freshness window even if observedAt >= configuredAt.
    expect(
      addLearningClick(
        { host: 'example.com', role: 'button', fingerprint: fpOld, observedAt: t0 + 100 },
        home,
        t0 + 30_000,
      ),
    ).toBe(false);

    const t10 = t0 + 10 * dayMs;
    expect(
      addLearningClick(
        { host: 'example.com', role: 'link', fingerprint: fpNew, observedAt: t10 },
        home,
        t10 + 100,
      ),
    ).toBe(true);

    const status = getLearningStatus(home, t10 + 200);
    expect(status.eventCount).toBe(1);
    expect(status.sites).toEqual([
      {
        host: 'example.com',
        clickCount: 1,
        cliCount: 0,
        topClicks: [{ role: 'link', count: 1 }],
      },
    ]);
    expect(fs.readFileSync(storeFile(), 'utf8')).not.toContain(fpOld);

    // Turn both captures off with schedule=off and retention=day; scheduled tick must still prune disk.
    configureLearning(
      { clicksEnabled: false, cliEnabled: false, schedule: 'off', retention: 'day' },
      home,
      t10 + 300,
    );
    const tickResult = runLearning({ homeDir: home, scheduled: true, now: t10 + 3 * dayMs });
    expect(tickResult).toMatchObject({ ran: false, reason: 'schedule-off' });
    expect(fs.readFileSync(storeFile(), 'utf8')).not.toContain(fpNew);
    expect(getLearningStatus(home, t10 + 3 * dayMs).eventCount).toBe(0);
  });

  it('prunes host data on allowlist removal and closes prior trace on second open', () => {
    const t0 = 1_700_000_000_000;
    configureLearning(
      { cliEnabled: true, clicksEnabled: true, hosts: ['remove.example.com', 'keep.example.com'] },
      home,
      t0,
    );
    addLearningClick(
      { host: 'remove.example.com', role: 'button', fingerprint, observedAt: t0 + 100 },
      home,
      t0 + 200,
    );
    addLearningClick(
      { host: 'keep.example.com', role: 'link', fingerprint: 'b'.repeat(64), observedAt: t0 + 100 },
      home,
      t0 + 200,
    );

    // Second open to a disallowed host must close the active trace so later steps do not append to it.
    appendLearningStep('task-reopen', 'keep.example.com', openStep, {
      homeDir: home,
      now: t0 + 300,
      startedAt: t0 + 250,
    });
    appendLearningStep('task-reopen', 'keep.example.com', fillStep, {
      homeDir: home,
      now: t0 + 350,
      startedAt: t0 + 250,
    });
    appendLearningStep('task-reopen', 'unlisted.example.com', openStep, {
      homeDir: home,
      now: t0 + 400,
      startedAt: t0 + 250,
    });
    appendLearningStep('task-reopen', 'keep.example.com', textStep, {
      homeDir: home,
      now: t0 + 450,
      startedAt: t0 + 250,
    });

    configureLearning({ hosts: ['keep.example.com'] }, home, t0 + 500);
    const status = getLearningStatus(home, t0 + 600);
    expect(status.sites).toEqual([
      {
        host: 'keep.example.com',
        clickCount: 1,
        cliCount: 2,
        topClicks: [{ role: 'link', count: 1 }],
      },
    ]);
    expect(fs.readFileSync(storeFile(), 'utf8')).not.toContain('remove.example.com');
  });
});
