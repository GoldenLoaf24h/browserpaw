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
  claimLearningBatch,
  takeLearningNotice,
  previewLearningEvidence,
  setLearningPermission,
  readClaimedEvidence,
  clearLearning,
  configureLearning,
  getLearningStatus,
  learningCliEnabled,
  listLearningSuggestions,
  releaseLearningBatch,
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
        sites: ['example.com'],
        outcomes: { successful: 3, failed: 0, unknown: 0 },
        risk: 'interactive',
        observedEnds: 3,
        finishedTasks: 0,
      },
    ]);

    const serialized = fs.readFileSync(storeFile(), 'utf8');
    for (const raw of ['11111111-', 'secret', 'https://example.com', '/private', 'key=raw']) {
      expect(serialized).not.toContain(raw);
    }
  });

  it('preserves long patterns, exposes branch counts and drops invalidated evidence immediately', () => {
    configureLearning({ cliEnabled: true, hosts: ['example.com'] }, home, 1_000);
    const tasks = ['task-1', 'task-2', 'task-3', 'task-4'];
    for (const task of tasks) {
      const pattern = [openStep, ...Array.from({ length: 9 }, () => fillStep)];
      if (task !== 'task-4') pattern.push(textStep);
      for (const step of pattern) {
        appendLearningStep(task, 'example.com', step, { homeDir: home, now: 1_500 });
      }
    }
    runLearning({ homeDir: home, now: 2_000 });
    const suggestions = listLearningSuggestions(home, 2_000);
    expect(suggestions.map((item) => [item.count, item.steps.length])).toEqual([
      [4, 10],
      [3, 11],
    ]);
    expect(suggestions[0].evidence).toMatchObject({
      observedEnds: 1,
      eligibleTasks: 4,
      continuations: [{ command: 'text', tasks: 3 }],
    });
    appendLearningStep('task-2', 'example.com', undefined, { homeDir: home, now: 2_100 });
    expect(listLearningSuggestions(home, 2_200)).toMatchObject([
      { count: 3, evidence: { interruptedTraces: 1, eligibleTasks: 3 } },
    ]);
    appendLearningStep('task-3', 'example.com', undefined, { homeDir: home, now: 2_300 });
    expect(listLearningSuggestions(home, 2_400)).toEqual([]);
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

  it('drops incoherent task history and never copies representative effects into the pattern', () => {
    configureLearning(
      (current: LearningSettings) => ({ ...current, cliEnabled: true, hosts: ['example.com'] }),
      home,
      1_000,
    );
    for (const index of [1, 2, 3]) {
      const task = `11111111-1111-4111-8111-11111111111${index}`;
      for (const step of [openStep, fillStep, textStep]) {
        appendLearningStep(task, 'example.com', step, {
          homeDir: home,
          now: 1_200,
          startedAt: 1_100,
        });
      }
    }
    runLearning({ homeDir: home, now: 1_300 });
    const store = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
    store.suggestions[0].steps[1].verified = true;
    fs.writeFileSync(storeFile(), JSON.stringify(store));
    const suggestion = listLearningSuggestions(home, 1_400)[0];
    expect(suggestion).toBeDefined();
    expect(suggestion.steps[1]).not.toHaveProperty('verified');
    const first = store.traces[Object.keys(store.traces)[0]];
    first.startedAtMs = first.updatedAtMs + 1;
    fs.writeFileSync(storeFile(), JSON.stringify(store));
    expect(listLearningSuggestions(home, 1_400)).toHaveLength(0);
    first.startedAtMs = 1_200;
    first.broken = 'false';
    fs.writeFileSync(storeFile(), JSON.stringify(store));
    expect(listLearningSuggestions(home, 1_400)).toHaveLength(0);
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

  it('keeps ordered cross-site evidence, filters failed branches and revokes the entire scope', () => {
    configureLearning({ cliEnabled: true, hosts: ['alpha.test', 'beta.test'] }, home, 1000);
    for (const task of ['first', 'second', 'third', 'counter']) {
      appendLearningStep(task, 'alpha.test', openStep, { homeDir: home, now: 1010 });
      appendLearningStep(task, 'alpha.test', textStep, { homeDir: home, now: 1020 });
      appendLearningStep(task, 'beta.test', openStep, {
        homeDir: home,
        now: 1030,
        previousHost: 'alpha.test',
      });
      appendLearningStep(task, 'beta.test', task === 'counter' ? undefined : textStep, {
        homeDir: home,
        now: 1040,
        failedCommand: 'text',
      });
      appendLearningStep(task, undefined, undefined, { homeDir: home, now: 1050, finished: true });
    }
    const [item] = listLearningSuggestions(home, 1060);
    const { id } = item;
    const preview = previewLearningEvidence(id, home, 1070);
    expect(preview).toMatchObject({
      sites: ['alpha.test', 'beta.test'],
      distinctTasks: 4,
      steps: [
        { site: 'alpha.test' },
        { site: 'alpha.test' },
        { site: 'beta.test', dependsOn: [2] },
        { site: 'beta.test' },
      ],
      outcomes: { successful: 3, failed: 1, unknown: 0 },
      failures: [{ step: 4, command: 'text', tasks: 1 }],
    });
    const grant = { agentId: 'agent-a', id, revision: preview.revision };
    expect(() => setLearningPermission({ ...grant, revision: 'stale' }, home, 1080)).toThrow(
      /changed/,
    );
    setLearningPermission(grant, home, 1080);
    const input = { agentId: grant.agentId, suggestionIds: [id], homeDir: home, now: 1090 };
    expect(claimLearningBatch(input)).toMatchObject({ claimed: true, evidence: preview });
    expect(() => readClaimedEvidence(id, 'agent-b', home, 1100)).toThrow();
    configureLearning({ excludedHosts: ['beta.test'] }, home, 1110);
    expect(getLearningStatus(home, 1120).suggestionCount).toBe(0);
    expect(() => readClaimedEvidence(id, grant.agentId, home, 1120)).toThrow();
    expect(JSON.parse(fs.readFileSync(storeFile(), 'utf8')).traces).toEqual({});
  });

  it('binds manual consent to one revision and invalidates released, completed, or paused reads', () => {
    configureLearning(
      { cliEnabled: true, handoffMode: 'manual', hosts: ['example.com'] },
      home,
      1000,
    );
    for (const task of ['first', 'second', 'third']) {
      for (const step of [openStep, fillStep])
        appendLearningStep(task, 'example.com', step, { homeDir: home, now: 1010 });
      appendLearningStep(task, undefined, undefined, { homeDir: home, now: 1020, finished: true });
    }
    const id = listLearningSuggestions(home, 1021)[0].id;
    const packet = previewLearningEvidence(id, home, 1021);
    expect(packet.outcomes).toEqual({ successful: 0, unknown: 3, failed: 0 });
    const options = { agentId: 'agent', homeDir: home, now: 1025 };
    expect(claimLearningBatch(options).claimed).toBe(false);
    const permission = { id, agentId: options.agentId, revision: packet.revision };
    setLearningPermission(permission, home, 1022);
    const first = claimLearningBatch(options);
    expect(first.claimed).toBe(true);
    expect(releaseLearningBatch({ ...options, batchId: first.batchId! }).released).toBe(true);
    expect(() => readClaimedEvidence(id, 'agent', home, 1026)).toThrow();
    const second = claimLearningBatch(options);
    expect(
      releaseLearningBatch({ ...options, batchId: second.batchId!, outcome: 'completed' }).released,
    ).toBe(true);
    setLearningPermission(permission, home, 1027);
    expect(claimLearningBatch({ ...options, now: 1028 }).claimed).toBe(false);
    configureLearning({ cliEnabled: false }, home, 1029);
    expect(claimLearningBatch({ ...options, now: 1030 }).claimed).toBe(false);
  });

  it('hands off only new finished samples after each automatic completion', () => {
    configureLearning(
      { cliEnabled: true, hosts: ['example.com'], handoffMode: 'idle_auto' },
      home,
      1000,
    );
    function record(label: string) {
      for (const step of [openStep, textStep])
        appendLearningStep(label, 'example.com', step, { homeDir: home, now: 1010 });
      appendLearningStep(label, undefined, undefined, { finished: true, homeDir: home, now: 1020 });
    }
    for (const label of ['one', 'two', 'three']) record(label);
    const id = listLearningSuggestions(home, 1030)[0].id;
    const args = {
      agentId: 'cataloger',
      suggestionIds: [id],
      homeDir: home,
      now: 1050,
      idle: true,
    };
    setLearningPermission(
      {
        id,
        agentId: args.agentId,
        auto: true,
        revision: previewLearningEvidence(id, home, 1030).revision,
      },
      home,
      1040,
    );
    expect(getLearningStatus(home, 1050).claimSummary?.autoScope).toEqual({
      agentId: args.agentId,
      sites: ['example.com'],
    });
    for (const label of ['four', 'five', 'six']) record(label);
    const first = claimLearningBatch(args);
    if (!first.claimed) throw new Error('Expected first batch');
    expect(
      releaseLearningBatch({ ...args, batchId: first.batchId, outcome: 'completed' }).released,
    ).toBe(true);
    expect(getLearningStatus(home, 1050).suggestions?.[0].handoff).toBe('completed');
    record('seven');
    expect(claimLearningBatch(args).claimed).toBe(false);
    for (const label of ['eight', 'nine']) record(label);
    const packet = previewLearningEvidence(id, home, 1050);
    expect(packet.distinctTasks).toBe(3);
    expect(packet.revision).not.toBe(first.evidence.revision);
    expect(claimLearningBatch(args)).toMatchObject({ claimed: true, evidence: packet });
  });

  it('keeps manual approvals independent of automatic scope and prompts only for new finished evidence', () => {
    configureLearning({ cliEnabled: true, hosts: ['example.com', 'other.example'] }, home, 1000);
    function finish(site: string, label: string) {
      for (const step of [openStep, textStep])
        appendLearningStep(label, site, step, { homeDir: home, now: 1010 });
      appendLearningStep(label, undefined, undefined, { finished: true, homeDir: home, now: 1020 });
    }
    for (const label of ['one', 'two']) finish('example.com', label);
    expect(takeLearningNotice(home, 1030)).toBe(false);
    finish('example.com', 'three');
    expect(takeLearningNotice(home, 1030)).toBe(true);
    expect(takeLearningNotice(home, 1030)).toBe(false);
    configureLearning({ handoffMode: 'idle_auto' }, home, 1030);
    for (const label of ['red', 'green', 'blue']) {
      const options = { homeDir: home, now: 1040 };
      for (const step of [openStep, textStep])
        appendLearningStep(label, 'other.example', step, options);
      appendLearningStep(label, undefined, undefined, { ...options, finished: true });
    }
    expect(takeLearningNotice(home, 1050)).toBe(false);
    const patterns = listLearningSuggestions(home, 1050);
    function approve(host: string, auto: boolean) {
      const id = patterns.find((item) => item.host === host)!.id;
      setLearningPermission(
        {
          id,
          agentId: 'reviewer',
          auto,
          revision: previewLearningEvidence(id, home, 1050).revision,
        },
        home,
        1050,
      );
      return id;
    }
    const auto = approve('example.com', true);
    const manual = approve('other.example', false);
    expect(() => setLearningPermission({ id: auto, revoke: true }, home, 1060)).toThrow(/scope/);
    setLearningPermission({ id: manual, revoke: true }, home, 1060);
    expect(getLearningStatus(home, 1060).claimSummary?.idleAutoAuthorized).toBe(true);
    approve('other.example', false);
    setLearningPermission({ revoke: true, auto: true }, home, 1060);
    expect(getLearningStatus(home, 1060).claimSummary?.idleAutoAuthorized).toBeFalsy();
    expect(
      claimLearningBatch({
        suggestionIds: [manual],
        agentId: 'reviewer',
        homeDir: home,
        now: 1060,
      }),
    ).toMatchObject({ claimed: true });
  });

  it('allows a fresh review after an approved packet has changed', () => {
    configureLearning({ cliEnabled: true, hosts: ['example.com'] }, home, 1000);
    const capture = (label: string) => {
      for (const step of [openStep, textStep])
        appendLearningStep(label, 'example.com', step, { homeDir: home, now: 1010 });
      appendLearningStep(label, undefined, undefined, { finished: true, homeDir: home, now: 1020 });
    };
    for (const label of ['one', 'two', 'three']) capture(label);
    const id = listLearningSuggestions(home, 1030)[0].id;
    const agentId = 'reviewer';
    const approve = () =>
      setLearningPermission(
        { id, agentId, revision: previewLearningEvidence(id, home, 1040).revision },
        home,
        1040,
      );
    approve();
    const args = { agentId, homeDir: home, now: 1050 };
    const first = claimLearningBatch(args);
    if (!first.claimed) throw new Error('Expected first batch');
    capture('four');
    expect(() => readClaimedEvidence(id, agentId, home, 1050)).toThrow();
    approve();
    expect(claimLearningBatch(args)).toMatchObject({
      claimed: true,
      evidence: { distinctTasks: 4 },
    });
    expect(
      releaseLearningBatch({ ...args, batchId: first.batchId, outcome: 'completed' }).released,
    ).toBe(false);
  });

  it('persists handoffMode, never migrates legacy schedules to idle_auto, and locks claims', () => {
    expect(getLearningStatus(home, 1_000).settings.handoffMode).toBe('confirm');

    configureLearning(
      { cliEnabled: true, hosts: ['example.com'], schedule: 'nightly' },
      home,
      1_000,
    );
    const legacyRaw = JSON.parse(fs.readFileSync(storeFile(), 'utf8')) as Record<string, unknown>;
    delete (legacyRaw.settings as Record<string, unknown>).handoffMode;
    legacyRaw.idleAutoAuthorizedAt = 1_000;
    fs.writeFileSync(storeFile(), JSON.stringify(legacyRaw));

    const migrated = getLearningStatus(home, 1_100);
    expect(migrated.settings.schedule).toBe('nightly');
    expect(migrated.settings.handoffMode).toBe('confirm');
    expect(migrated.claimSummary?.idleAutoAuthorized ?? false).toBe(false);

    expect(() => configureLearning({ handoffMode: 'auto' }, home, 1_200)).toThrow(/handoffMode/);

    for (const index of [1, 2, 3]) {
      const task = `22222222-2222-4222-8222-22222222222${index}`;
      for (const step of [openStep, fillStep, textStep]) {
        appendLearningStep(task, 'example.com', step, {
          homeDir: home,
          now: 1_300,
          startedAt: 1_250,
        });
      }
    }
    runLearning({ homeDir: home, now: 1_400 });

    expect(
      claimLearningBatch({ agentId: 'codex-1', mode: 'idle_auto', homeDir: home, now: 1_500 }),
    ).toMatchObject({ claimed: false, reason: 'idle_auto_not_authorized' });

    expect(configureLearning({ handoffMode: 'manual' }, home, 1_600).handoffMode).toBe('manual');
    expect(getLearningStatus(home, 1_650).settings.handoffMode).toBe('manual');

    expect(configureLearning({ handoffMode: 'idle_auto' }, home, 1_700).handoffMode).toBe(
      'idle_auto',
    );
    const id = listLearningSuggestions(home, 1700)[0].id;
    expect(getLearningStatus(home, 1700).claimSummary?.idleAutoAuthorized ?? false).toBe(false);
    const input = { agentId: 'codex-1', homeDir: home, now: 1701, idle: true };
    expect(claimLearningBatch(input).claimed).toBe(false);
    setLearningPermission(
      {
        id,
        agentId: input.agentId,
        auto: true,
        revision: previewLearningEvidence(id, home, 1701).revision,
      },
      home,
      1701,
    );
    expect(claimLearningBatch(input).claimed).toBe(false);
    for (const task of ['future-a', 'future-b', 'future-c']) {
      for (const step of [openStep, fillStep, textStep])
        appendLearningStep(task, 'example.com', step, { homeDir: home, now: 1710 });
      appendLearningStep(task, undefined, undefined, { finished: true, homeDir: home, now: 1720 });
    }
    expect(claimLearningBatch({ ...input, now: 1730, idle: false })).toMatchObject({
      claimed: false,
      reason: 'agent_not_idle',
    });
    expect(claimLearningBatch({ ...input, now: 1730, agentId: 'codex-2' }).claimed).toBe(false);
    const firstClaim = claimLearningBatch({
      agentId: 'codex-1',
      idle: true,
      homeDir: home,
      now: 1_750,
    });
    expect(firstClaim).toMatchObject({
      claimed: true,
      mode: 'idle_auto',
      evidence: { distinctTasks: 3, finishedTasks: 3 },
      agentId: 'codex-1',
    });
    expect(
      claimLearningBatch({
        agentId: 'codex-2',
        homeDir: home,
        now: 1_760,
        batchId: 'unrelated',
      }),
    ).toMatchObject({ claimed: false, reason: 'batch_already_claimed' });

    expect(
      releaseLearningBatch({
        batchId: firstClaim.batchId!,
        agentId: 'codex-2',
        homeDir: home,
        now: 1_770,
      }),
    ).toMatchObject({ released: false, reason: 'batch_owner_mismatch' });

    // Revoking idle_auto releases active auto-claims and blocks future idle_auto claims
    configureLearning({ handoffMode: 'confirm' }, home, 1_800);
    expect(getLearningStatus(home, 1_850).claimSummary?.activeCount ?? 0).toBe(0);
    expect(
      claimLearningBatch({ agentId: 'codex-1', mode: 'idle_auto', homeDir: home, now: 1_900 }),
    ).toMatchObject({ claimed: false, reason: 'idle_auto_not_authorized' });
  });
});
