import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  assignCanvasSlots,
  buildOverviewCanvasSnapshot,
  inferCanvasCategory,
  type CanvasCandidateTask,
} from './overview-canvas';
import {
  canvasResultCount,
  canvasKey,
  clearCanvasSlots,
  profileHome,
  recordCanvasResult,
  recordClosedSite,
} from './canvas-state';
import type { NativeMessagingHost } from './native-messaging-host';
import {
  authenticateGatewayClient,
  buildGatewayStatusPayload,
  createGatewayClientRecord,
  gatewayClientsFilePath,
  revokeGatewayClientRecord,
  updateGatewayClientRecord,
} from './gateway-clients';
import {
  deleteWorkflowRecord,
  listWorkflowState,
  pinWorkflowRecord,
  resumeWorkflowRecord,
  selectHeroWorkflow,
  upsertWorkflow,
} from './workflow-store';
import { handleManagementOperation } from './management-service';
import { taskLedgerFile, writeTaskLedger } from './browser-task-ledger';

function makeCandidate(
  overrides: Partial<CanvasCandidateTask> & { taskId: string },
): CanvasCandidateTask {
  return {
    rootKind: 'task',
    title: overrides.taskId,
    category: 'general',
    status: 'completed',
    isLive: false,
    updatedAt: '2026-12-27T08:00:00.000Z',
    finishedAt: '2026-12-27T08:00:00.000Z',
    ...overrides,
  };
}

function withTempHome(fn: (home: string) => Promise<void> | void): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-overview-test-'));
  return Promise.resolve(fn(home)).finally(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });
}

describe('Overview 3-slot persistent task vignettes (T1-T4)', () => {
  it('groups genuine site tasks before deciding which history can fit, preserving a held member', () => {
    const task = (taskId: string, domain: string, seconds: number) =>
      makeCandidate({
        taskId,
        domain,
        finishedAt: new Date(1000 * seconds).toISOString(),
      });
    const options = { connected: true, groupSiteTasks: true };
    const earlier = [
      task('video', 'www.example.co.uk', 1),
      task('other', 'other.co.uk', 2),
      task('docs', 'mozilla.org', 3),
    ];
    const initial = assignCanvasSlots([], earlier, options);
    const tasks = [...earlier, task('news', 'news.example.co.uk', 4)];
    const result = assignCanvasSlots(initial.slots, tasks, options);
    expect(result.slots.map((slot) => slot.taskId)).toEqual(['docs', 'other', 'news']);
    expect(result.slots[2].stackedTasks?.map((slot) => slot.taskId)).toEqual(['video']);
    expect(result.extraTaskCount).toBe(0);
    const held = assignCanvasSlots(result.slots, [...tasks, task('fresh', 'npmjs.com', 5)], {
      ...options,
      protectedTaskIds: ['video'],
    });
    expect(held.slots[2].domain).toBe('news.example.co.uk');
    expect(held.slots[1].domain).toBe('npmjs.com');
    expect(
      assignCanvasSlots([], tasks, { connected: true }).slots.every((item) => !item.stackedTasks),
    ).toBe(true);
    const separate = ['a.github.io', 'b.github.io', '127.0.0.1'].map((domain) =>
      task(domain, domain, 1),
    );
    expect(assignCanvasSlots([], separate, options).slots.every((slot) => slot.taskId)).toBe(true);
  });

  it('keeps handoff and live documents independent even in an overflow stack', () => {
    const live = (taskId: string, domain: string, tabId: number) =>
      makeCandidate({
        taskId,
        domain,
        status: 'running',
        isLive: true,
        finishedAt: undefined,
        tabId,
        documentId: taskId,
      });
    const active = ['one.org', 'two.org', 'three.org'].map((host, index) =>
      live(host, host, index + 1),
    );
    const options = { connected: true, groupSiteTasks: true };
    const initial = assignCanvasSlots([], active, options);
    const group = [
      live('first', 'x.com', 4),
      { ...live('question', 'www.x.com', 5), status: 'needs_handoff' as const },
    ];
    const full = assignCanvasSlots(initial.slots, [...active, ...group], options);
    expect(full.extraTasks).toHaveLength(1);
    expect(full.extraTaskCount).toBe(2);
    expect(full.extraHandoffCount).toBe(1);
    expect(full.extraTasks[0]).toMatchObject({
      taskId: 'question',
      tabId: 5,
      stackedTasks: [{ taskId: 'first', tabId: 4 }],
    });
    const offline = assignCanvasSlots([], group, { ...options, connected: false });
    expect(offline.slots[0].stackedTasks?.[0]).toMatchObject({ isLive: false });
    expect(offline.slots[0].stackedTasks?.[0].documentId).toBeUndefined();
  });

  it('T1: keeps three fixed slots without duplicating a single task or fabricating data', () => {
    const empty = assignCanvasSlots([], [], { connected: true });
    expect(empty.slots).toHaveLength(3);
    expect(empty.slots.every((slot) => slot.kind === 'empty')).toBe(true);
    expect(empty.slots[0].emptyHint).toBe(true);
    expect(empty.slots[1].emptyHint).toBeUndefined();

    const one = assignCanvasSlots([], [makeCandidate({ taskId: 'task:A', title: 'Read X' })], {
      connected: true,
    });
    expect(one.slots.map((slot) => slot.taskId ?? 'empty')).toEqual(['task:A', 'empty', 'empty']);
    expect(one.slots[1].kind).toBe('empty');
    expect(one.slots[1].actorLabel).toBeUndefined();
    expect(one.slots[1].emptyHint).toBeUndefined();

    const three = assignCanvasSlots(
      one.slots,
      [
        makeCandidate({
          taskId: 'task:A',
          updatedAt: '2026-12-27T08:01:00.000Z',
          finishedAt: '2026-12-27T08:01:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:B',
          updatedAt: '2026-12-27T08:02:00.000Z',
          finishedAt: '2026-12-27T08:02:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:C',
          updatedAt: '2026-12-27T08:03:00.000Z',
          finishedAt: '2026-12-27T08:03:00.000Z',
        }),
      ],
      { connected: true },
    );
    // Empty slots fill newest-first while A stays locked at slot 0.
    expect(three.slots.map((slot) => slot.taskId)).toEqual(['task:A', 'task:C', 'task:B']);
  });

  it('T2: replaces only the oldest finished unfocused slot (A/B/C -> D/B/C -> D/E/C)', () => {
    const withA = assignCanvasSlots(
      [],
      [
        makeCandidate({
          taskId: 'task:A',
          finishedAt: '2026-12-27T08:01:00.000Z',
          updatedAt: '2026-12-27T08:01:00.000Z',
        }),
      ],
      { connected: true },
    );
    const withAB = assignCanvasSlots(
      withA.slots,
      [
        makeCandidate({
          taskId: 'task:A',
          finishedAt: '2026-12-27T08:01:00.000Z',
          updatedAt: '2026-12-27T08:01:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:B',
          finishedAt: '2026-12-27T08:02:00.000Z',
          updatedAt: '2026-12-27T08:02:00.000Z',
        }),
      ],
      { connected: true },
    );
    const initial = assignCanvasSlots(
      withAB.slots,
      [
        makeCandidate({
          taskId: 'task:A',
          finishedAt: '2026-12-27T08:01:00.000Z',
          updatedAt: '2026-12-27T08:01:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:B',
          finishedAt: '2026-12-27T08:02:00.000Z',
          updatedAt: '2026-12-27T08:02:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:C',
          finishedAt: '2026-12-27T08:03:00.000Z',
          updatedAt: '2026-12-27T08:03:00.000Z',
        }),
      ],
      { connected: true },
    );
    expect(initial.slots.map((slot) => slot.taskId)).toEqual(['task:A', 'task:B', 'task:C']);

    const stepD = assignCanvasSlots(
      initial.slots,
      [
        makeCandidate({
          taskId: 'task:A',
          finishedAt: '2026-12-27T08:01:00.000Z',
          updatedAt: '2026-12-27T08:01:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:B',
          finishedAt: '2026-12-27T08:02:00.000Z',
          updatedAt: '2026-12-27T08:02:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:C',
          finishedAt: '2026-12-27T08:03:00.000Z',
          updatedAt: '2026-12-27T08:03:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:D',
          status: 'running',
          isLive: true,
          finishedAt: undefined,
          updatedAt: '2026-12-27T08:04:00.000Z',
        }),
      ],
      { connected: true },
    );
    expect(stepD.slots.map((slot) => slot.taskId)).toEqual(['task:D', 'task:B', 'task:C']);
    expect(stepD.slots[0].isLive).toBe(true);
    expect(stepD.slots[1].isLive).toBe(false);

    // D updates in place without moving B or C.
    const stepDHandOff = assignCanvasSlots(
      stepD.slots,
      [
        makeCandidate({
          taskId: 'task:B',
          finishedAt: '2026-12-27T08:02:00.000Z',
          updatedAt: '2026-12-27T08:02:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:C',
          finishedAt: '2026-12-27T08:03:00.000Z',
          updatedAt: '2026-12-27T08:03:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:D',
          status: 'needs_handoff',
          isLive: true,
          finishedAt: undefined,
          updatedAt: '2026-12-27T08:05:00.000Z',
        }),
      ],
      { connected: true },
    );
    expect(stepDHandOff.slots.map((slot) => slot.taskId)).toEqual(['task:D', 'task:B', 'task:C']);
    expect(stepDHandOff.slots[0].status).toBe('needs_handoff');

    // Next task E replaces oldest history slot B, leaving D and C untouched.
    const stepE = assignCanvasSlots(
      stepDHandOff.slots,
      [
        makeCandidate({
          taskId: 'task:B',
          finishedAt: '2026-12-27T08:02:00.000Z',
          updatedAt: '2026-12-27T08:02:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:C',
          finishedAt: '2026-12-27T08:03:00.000Z',
          updatedAt: '2026-12-27T08:03:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:D',
          status: 'completed',
          isLive: false,
          finishedAt: '2026-12-27T08:06:00.000Z',
          updatedAt: '2026-12-27T08:06:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:E',
          status: 'running',
          isLive: true,
          finishedAt: undefined,
          updatedAt: '2026-12-27T08:07:00.000Z',
        }),
      ],
      { connected: true },
    );
    expect(stepE.slots.map((slot) => slot.taskId)).toEqual(['task:D', 'task:E', 'task:C']);
  });

  it('T3: preserves protected slots and keeps 4th active task in overflow without evicting live slots', () => {
    const seeded = assignCanvasSlots(
      [],
      [
        makeCandidate({
          taskId: 'task:1',
          status: 'running',
          isLive: true,
          finishedAt: undefined,
          updatedAt: '2026-12-27T08:01:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:2',
          status: 'running',
          isLive: true,
          finishedAt: undefined,
          updatedAt: '2026-12-27T08:02:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:3',
          status: 'needs_handoff',
          isLive: true,
          finishedAt: undefined,
          updatedAt: '2026-12-27T08:03:00.000Z',
        }),
      ],
      { connected: true },
    );
    const allActive = assignCanvasSlots(
      seeded.slots,
      [
        makeCandidate({
          taskId: 'task:1',
          status: 'running',
          isLive: true,
          finishedAt: undefined,
          updatedAt: '2026-12-27T08:01:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:2',
          status: 'running',
          isLive: true,
          finishedAt: undefined,
          updatedAt: '2026-12-27T08:02:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:3',
          status: 'needs_handoff',
          isLive: true,
          finishedAt: undefined,
          updatedAt: '2026-12-27T08:03:00.000Z',
        }),
        makeCandidate({
          taskId: 'task:4',
          status: 'needs_handoff',
          isLive: true,
          finishedAt: undefined,
          updatedAt: '2026-12-27T08:04:00.000Z',
        }),
      ],
      { connected: true },
    );
    expect(allActive.slots.every((slot) => slot.kind === 'task' && slot.isLive)).toBe(true);
    expect(allActive.extraTaskCount).toBe(1);
    expect(allActive.extraHandoffCount).toBe(1);
    expect(allActive.extraTasks[0].taskId).toBe('task:4');

    const protectedHistory = assignCanvasSlots(
      [
        {
          slotIndex: 0,
          kind: 'task',
          taskId: 'task:A',
          status: 'completed',
          isLive: false,
          finishedAt: '2026-12-27T08:01:00.000Z',
          updatedAt: '2026-12-27T08:01:00.000Z',
        },
        {
          slotIndex: 1,
          kind: 'task',
          taskId: 'task:B',
          status: 'completed',
          isLive: false,
          finishedAt: '2026-12-27T08:02:00.000Z',
          updatedAt: '2026-12-27T08:02:00.000Z',
        },
        {
          slotIndex: 2,
          kind: 'task',
          taskId: 'task:C',
          status: 'completed',
          isLive: false,
          finishedAt: '2026-12-27T08:03:00.000Z',
          updatedAt: '2026-12-27T08:03:00.000Z',
        },
      ],
      [
        makeCandidate({ taskId: 'task:A', finishedAt: '2026-12-27T08:01:00.000Z' }),
        makeCandidate({ taskId: 'task:B', finishedAt: '2026-12-27T08:02:00.000Z' }),
        makeCandidate({ taskId: 'task:C', finishedAt: '2026-12-27T08:03:00.000Z' }),
        makeCandidate({
          taskId: 'task:D',
          status: 'running',
          isLive: true,
          finishedAt: undefined,
          updatedAt: '2026-12-27T08:04:00.000Z',
        }),
      ],
      { connected: true, protectedTaskIds: ['task:A'] },
    );
    expect(protectedHistory.slots.map((slot) => slot.taskId)).toEqual([
      'task:A',
      'task:D',
      'task:C',
    ]);
  });

  it.each(['idle', 'completed'] as const)(
    'keeps a pinned %s workflow in its slot as newer tasks arrive',
    (status) => {
      const pinned = makeCandidate({
        taskId: 'workflow:pin',
        rootKind: 'workflow',
        workflowId: 'pin',
        status,
        pinned: true,
      });
      const recent = ['A', 'B', 'C'].map((name, index) =>
        makeCandidate({ taskId: name, finishedAt: `2026-12-27T10:00:0${index}Z` }),
      );
      const initial = assignCanvasSlots([], recent, { connected: true });
      const next = assignCanvasSlots(initial.slots, [pinned, ...recent], {
        connected: true,
        protectedTaskIds: ['A'],
      });
      expect(next.slots.map((item) => item.taskId)).toEqual(['C', 'workflow:pin', 'A']);
      const active = ['D', 'E', 'F', 'G'].map((taskId, index) =>
        makeCandidate({
          taskId,
          isLive: true,
          status: 'running',
          finishedAt: undefined,
          updatedAt: `2026-12-27T11:00:0${index}Z`,
        }),
      );
      let board = next;
      for (let count = 1; count <= active.length; count++) {
        board = assignCanvasSlots(board.slots, [pinned, ...recent, ...active.slice(0, count)], {
          connected: true,
        });
        expect(board.slots[1]).toEqual(next.slots[1]);
      }
      expect(board.extraTasks.map((item) => item.taskId)).toEqual(['G', 'F']);
      const cold = assignCanvasSlots([], [...active, pinned], { connected: true });
      expect(cold.slots.some((slot) => slot.workflowId === 'pin')).toBe(true);
      expect(cold.extraTasks).toHaveLength(2);
    },
  );

  it.each(['idle', 'completed'] as const)(
    'keeps the stored %s pin visible across snapshots with four new requests',
    (status) =>
      withTempHome(async (home) => {
        const base = {
          connected: true,
          profileScope: 'board',
          browserInstanceId: 'test-window',
          groupLocalHistory: true,
          groupSiteTasks: true,
        };
        const dir = profileHome(home, base.profileScope);
        upsertWorkflow(dir, {
          id: 'research',
          name: 'Research',
          status,
          steps: [
            { id: 'read', label: 'Read', status: status === 'idle' ? 'pending' : 'completed' },
          ],
        });
        pinWorkflowRecord(dir, 'research');
        const initial = await buildOverviewCanvasSnapshot(home, base);
        expect(initial.slots?.[1]).toMatchObject({ workflowId: 'research', status });
        const liveRequests = ['a', 'b', 'c', 'd'].map((requestId) => ({
          profileScope: base.profileScope,
          requestId,
          command: 'websearch',
          startedAt: Date.now(),
        }));
        const next = await buildOverviewCanvasSnapshot(home, { ...base, liveRequests });
        expect(next.pinnedWorkflowId).toBe('research');
        expect(next.slots?.[1]).toEqual(initial.slots?.[1]);
        expect(next.slots?.filter((slot) => slot.isLive)).toHaveLength(2);
        expect(next.extraTasks?.map((slot) => slot.status)).toEqual(['running', 'running']);
      }),
  );

  it('adds an idle workflow on pin, retains partial lock under site restriction, and drops on unpin', async () =>
    withTempHome(async (home) => {
      const base = { connected: true, profileScope: 'board', browserInstanceId: 'test-window' };
      const dir = profileHome(home, base.profileScope);
      upsertWorkflow(dir, {
        id: 'research',
        name: 'Daily research',
        status: 'idle',
        steps: [{ id: 'pages', label: 'Read', site: 'github.com', status: 'pending' }],
      });
      const visible = async () =>
        (await buildOverviewCanvasSnapshot(home, base)).slots?.filter((slot) => slot.workflowId);
      expect(await visible()).toHaveLength(0);
      pinWorkflowRecord(dir, 'research');
      expect(await visible()).toMatchObject([
        { taskId: 'workflow:research', status: 'idle', isLive: false },
      ]);
      const denied = await buildOverviewCanvasSnapshot(home, {
        ...base,
        sitePolicy: { mode: 'allowlist', hosts: [] },
      });
      expect(denied.pinnedWorkflowId).toBe('research');
      expect(denied.slots?.some((slot) => slot.workflowId === 'research')).toBe(true);
      expect(denied.workflows?.[0]).toMatchObject({
        id: 'research',
        restrictedStepCount: 1,
        steps: [
          expect.objectContaining({
            id: 'pages',
            siteRestricted: true,
            errorCode: 'site_policy_restricted',
          }),
        ],
      });
      pinWorkflowRecord(dir, null);
      expect(await visible()).toHaveLength(0);
    }));

  it('does not rotate stale terminal results through occupied positions on poll or ties', () => {
    const history = Array.from({ length: 10 }, (_, index) =>
      makeCandidate({
        taskId: `task:${index}`,
        finishedAt: new Date(1000 * (index + 1)).toISOString(),
        status: index === 9 ? 'cancelled' : index === 8 ? 'failed' : 'completed',
      }),
    );
    let assigned = assignCanvasSlots([], history, { connected: true });
    for (let index = 0; index < 10; index++) {
      expect(assigned.slots.map((slot) => slot.taskId)).toEqual(['task:9', 'task:8', 'task:7']);
      expect(assigned.extraTaskCount).toBe(0);
      assigned = assignCanvasSlots(assigned.slots, history.reverse(), { connected: true });
    }
    const tied = history.map((item) => makeCandidate({ taskId: item.taskId }));
    const cold = assignCanvasSlots([], tied.reverse(), { connected: true });
    expect(cold.slots.map((slot) => slot.taskId)).toEqual(['task:0', 'task:1', 'task:2']);
    expect(assignCanvasSlots(cold.slots, tied.reverse(), { connected: true })).toEqual(cold);
  });

  it('preserves independent request outcomes, excludes children, and drops expired or cleared history', async () => {
    await withTempHome(async (home) => {
      const base = { connected: true, profileScope: 'one', browserInstanceId: 'inst' };
      const request = {
        profileScope: base.profileScope,
        requestId: 'root',
        startedAt: Date.now(),
        command: 'websearch',
      };
      const child = { ...request, requestId: 'private-child', taskId: 'other-task' };
      const view = await buildOverviewCanvasSnapshot(home, {
        ...base,
        liveRequests: [request, child],
      });
      expect(view.slots?.map((slot) => slot.kind)).toEqual(['task', 'empty', 'empty']);
      expect(view.slots?.[0]).toMatchObject({ status: 'running', isLive: true, rootKind: 'local' });
      expect(view.slots?.[0].tabId).toBeUndefined();
      recordCanvasResult(home, child, 'completed');
      recordCanvasResult(home, request, 'failed');
      const settled = await buildOverviewCanvasSnapshot(home, { ...base, liveRequests: [request] });
      expect(settled.slots?.some((slot) => slot.taskId === view.slots?.[0].taskId)).toBe(false);
      recordCanvasResult(home, { ...request, requestId: 'good-run', resultCount: 4 }, 'completed');
      const completed = await buildOverviewCanvasSnapshot(home, base);
      expect(completed.slots?.[0]).toMatchObject({
        status: 'completed',
        resultCount: 4,
        isLive: false,
      });
      const file = path.join(profileHome(home, base.profileScope), 'canvas-slots.json');
      expect(fs.readFileSync(file, 'utf8')).not.toMatch(
        /root|private-child|profileScope|actor|tabId|url/,
      );
      const before = fs.statSync(file).mtimeMs;
      await buildOverviewCanvasSnapshot(home, base);
      expect(fs.statSync(file).mtimeMs).toBe(before);
      clearCanvasSlots(home, base.profileScope);
      recordCanvasResult(home, request, 'cancelled', Date.now() - 86400001);
      expect(
        (await buildOverviewCanvasSnapshot(home, base)).slots?.every((slot) => !slot.taskId),
      ).toBe(true);
    });
  });
  it('counts only returned search hits and successfully read pages, without retaining the payload', () => {
    expect(canvasResultCount('websearch', { results: [{}, {}] })).toBe(2);
    expect(canvasResultCount('websearch', { results: [] })).toBe(0);
    expect(
      canvasResultCount('webfetch', { pages: [{ ok: true }, { ok: false }, { ok: true }] }),
    ).toBe(2);
    expect(canvasResultCount('webfetch', { ok: false, pages: [{ ok: true }] })).toBeUndefined();
    expect(canvasResultCount('webfetch', { ok: true, selectedPath: 'native_http' })).toBe(1);
    expect(canvasResultCount('webfetch', { ok: true, selectedPath: 'plugin' })).toBeUndefined();
    expect(canvasResultCount('other', { results: [{}] })).toBeUndefined();
  });
  it('makes room for a pin without losing stacked completions, held results or independent failures', async () =>
    withTempHome(async (home) => {
      const base = {
        connected: true,
        profileScope: 'stack',
        browserInstanceId: 'test-instance',
        groupLocalHistory: true,
      };
      const dir = profileHome(home, base.profileScope);
      const now = Date.now() - 2000;
      const record = (requestId: string, command: string, offset: number, success = true) =>
        recordCanvasResult(
          home,
          {
            profileScope: base.profileScope,
            requestId,
            command,
            resultCount: offset,
            startedAt: now,
          },
          success ? 'completed' : 'failed',
          now + offset,
        );
      const key = (id: string) => `local:${canvasKey(id)}`;
      record('read', 'webfetch', 1);
      record('first', 'websearch', 2);
      await buildOverviewCanvasSnapshot(home, base);
      const working = await buildOverviewCanvasSnapshot(home, {
        ...base,
        liveRequests: [
          {
            profileScope: base.profileScope,
            requestId: 'second',
            command: 'websearch',
            startedAt: now + 3,
          },
        ],
      });
      expect(working.slots?.[1]).toMatchObject({ status: 'running', category: 'search' });
      record('second', 'websearch', 3);
      const before = await buildOverviewCanvasSnapshot(home, base);
      expect(before.slots?.filter((item) => item.kind === 'task')).toHaveLength(2);
      const search = before.slots?.find((item) => item.category === 'search');
      expect(search?.taskId).toBe(key('second'));
      expect(search?.slotIndex).toBe(0);
      expect(search?.stackedResults).toEqual([
        { taskId: key('first'), resultCount: 2, finishedAt: new Date(now + 2).toISOString() },
      ]);
      upsertWorkflow(dir, {
        id: 'curation',
        name: 'Reading list',
        status: 'idle',
        steps: [{ id: 'read', label: 'Read', site: 'github.com', status: 'pending' }],
      });
      pinWorkflowRecord(dir, 'curation');
      const withPin = await buildOverviewCanvasSnapshot(home, {
        ...base,
        protectedTaskIds: [key('first')],
      });
      expect(withPin.slots?.map((item) => item.taskId)).toEqual([
        key('first'),
        'workflow:curation',
        key('read'),
      ]);
      expect(
        withPin.slots?.find((item) => item.category === 'search')?.stackedResults?.[0].taskId,
      ).toBe(key('second'));
      expect(withPin.extraTaskCount).toBe(0);
      pinWorkflowRecord(dir, null);
      record('third', 'websearch', 4, false);
      const failed = await buildOverviewCanvasSnapshot(home, base);
      expect(failed.slots?.find((item) => item.taskId === key('third'))).toBeUndefined();
      expect(
        failed.slots?.find((item) => item.taskId === key('second'))?.stackedResults,
      ).toHaveLength(1);
      const holding = await buildOverviewCanvasSnapshot(home, {
        ...base,
        protectedTaskIds: [key('second'), key('first')],
      });
      expect(
        holding.slots?.find((item) => item.taskId === key('second'))?.stackedResults?.[0],
      ).toMatchObject({ taskId: key('first'), resultCount: 2 });
      record('fresh', 'webfetch', 5);
      const retained = await buildOverviewCanvasSnapshot(home, {
        ...base,
        protectedTaskIds: [key('second'), key('first')],
      });
      expect(
        retained.slots?.find((item) => item.taskId === key('second'))?.stackedResults?.[0]?.taskId,
      ).toEqual(key('first'));
      const legacy = await buildOverviewCanvasSnapshot(home, { ...base, groupLocalHistory: false });
      expect(legacy.slots?.filter((item) => item.taskId)).toHaveLength(3);
      expect(legacy.slots?.some((item) => item.stackedResults)).toBe(false);
    }));
  it('protects the local result under inspection and retains durable outcomes per capability', async () => {
    await withTempHome(async (home) => {
      const base = { connected: true, profileScope: 'one', browserInstanceId: 'inst' };
      const time = Date.now() - 5000;
      const add = (index: number) =>
        recordCanvasResult(
          home,
          {
            profileScope: base.profileScope,
            requestId: String(index),
            startedAt: time,
            command: 'webfetch',
          },
          'completed',
          time + index,
        );
      for (const index of [1, 2, 3]) add(index);
      const before = await buildOverviewCanvasSnapshot(home, base);
      const selected = before.slots![2].taskId!;
      add(4);
      const after = await buildOverviewCanvasSnapshot(home, {
        ...base,
        protectedTaskIds: [selected],
      });
      expect(after.slots?.map((item) => item.taskId)).toEqual([
        before.slots![0].taskId,
        `local:${canvasKey('4')}`,
        selected,
      ]);
      const saved = fs.readFileSync(
        path.join(profileHome(home, base.profileScope), 'canvas-slots.json'),
        'utf8',
      );
      expect(JSON.parse(saved).results).toHaveLength(4);
      clearCanvasSlots(home, base.profileScope);
      const cleared = await buildOverviewCanvasSnapshot(home, {
        ...base,
        protectedTaskIds: [selected],
      });
      expect(cleared.slots?.some((item) => item.taskId)).toBe(false);
    });
  });

  it('keeps recently closed sites, hides restricted members and restores them when restriction lifts', async () => {
    await withTempHome(async (home) => {
      const now = Date.now() - 10000;
      const base = {
        connected: true,
        profileScope: 'current',
        browserInstanceId: 'instance',
        groupSiteTasks: true,
      };
      const hosts = [
        'separate.org',
        'second.dev',
        'answers.example.co.uk',
        'www.example.co.uk',
        'example.co.uk',
        'example.co.uk',
      ];
      const tasks = hosts.map((host, index) => {
        const id = 'visit-' + index;
        const updatedAt = now + 1000 * index;
        recordClosedSite(
          home,
          base.profileScope,
          id,
          updatedAt,
          'https://' + host + '/omit-query?q=private',
        );
        return {
          id,
          name: 'hidden',
          status: 'finished' as const,
          profileScope: base.profileScope,
          maxPages: 1,
          createdAt: updatedAt,
          updatedAt,
          finishedAt: updatedAt,
          pages: [],
          pendingCreations: [],
        };
      });
      await writeTaskLedger(taskLedgerFile(home), {
        version: 1,
        tasks: Object.fromEntries(tasks.map((item) => [item.id, item])),
      });
      const slots = (await buildOverviewCanvasSnapshot(home, base)).slots!;
      expect(slots.map((slot) => slot.domain)).toEqual([
        'example.co.uk',
        'second.dev',
        'separate.org',
      ]);
      expect(slots[0].stackedTasks?.length).toBe(3);
      const restricted = await buildOverviewCanvasSnapshot(home, {
        ...base,
        sitePolicy: { mode: 'blocklist', hosts: ['answers.example.co.uk'] },
      });
      expect(restricted.slots?.[0].stackedTasks).toHaveLength(2);
      expect(JSON.stringify(restricted)).not.toMatch(/omit-query|hidden|private|answers|visit-2/);
      expect((await buildOverviewCanvasSnapshot(home, base)).slots?.[0].stackedTasks).toHaveLength(
        3,
      );
      expect(
        fs.readFileSync(
          path.join(profileHome(home, base.profileScope), 'canvas-slots.json'),
          'utf8',
        ),
      ).not.toMatch(/omit-query|hidden|private|visit-/);
    });
  });

  it('never resurrects evicted site entries as unnamed tasks when the remaining sites are hidden', async () =>
    withTempHome(async (home) => {
      const base = {
        connected: true,
        profileScope: 'canvas',
        browserInstanceId: 'latest',
        groupSiteTasks: true,
      };
      const now = Date.now() - 1000;
      const hosts = [
        'older.org',
        'news.org',
        'tools.net',
        ...Array.from({ length: 25 }, () => 'docs.example.org'),
      ];
      const tasks = hosts.map((host, index) => {
        const id = 'closed-' + index;
        const stamp = now + index;
        recordClosedSite(home, base.profileScope, id, stamp, 'https://' + host + '/page');
        return {
          id,
          name: 'closed',
          profileScope: base.profileScope,
          status: 'finished' as const,
          maxPages: 1,
          createdAt: stamp,
          updatedAt: stamp,
          finishedAt: stamp,
          pages: [],
          pendingCreations: [],
        };
      });
      await writeTaskLedger(taskLedgerFile(home), {
        version: 1,
        tasks: Object.fromEntries(tasks.map((task) => [task.id, task])),
      });
      const snapshot = await buildOverviewCanvasSnapshot(home, base);
      expect(
        snapshot.slots?.find((slot) => slot.domain === 'docs.example.org')?.stackedTasks,
      ).toHaveLength(23);
      const hidden = await buildOverviewCanvasSnapshot(home, {
        ...base,
        sitePolicy: { mode: 'allowlist', hosts: [] },
      });
      expect(hidden.slots?.some((slot) => slot.taskId)).toBe(false);
      expect(
        (await buildOverviewCanvasSnapshot(home, base)).slots?.some((slot) => slot.taskId),
      ).toBe(true);
    }));

  it('retains only verified hostnames, auto-restores after policy lift, and drops expired or deleted tasks', async () => {
    await withTempHome(async (home) => {
      const base = { connected: true, profileScope: 'one', browserInstanceId: 'new' };
      const dir = profileHome(home, base.profileScope);
      const file = path.join(dir, 'canvas-slots.json');
      const now = Date.now();
      const save = async (finishedAt: number) => {
        await writeTaskLedger(taskLedgerFile(home), {
          version: 1,
          tasks: {
            privateId: {
              id: 'privateId',
              name: 'privateLabel',
              status: 'finished',
              profileScope: base.profileScope,
              browserInstanceId: 'old',
              maxPages: 1,
              createdAt: finishedAt,
              updatedAt: finishedAt,
              finishedAt,
              pendingCreations: [],
              pages: [],
            },
          },
        });
        recordClosedSite(
          home,
          base.profileScope,
          'privateId',
          finishedAt,
          'https://docs.example.org/path?private=query',
        );
      };
      await save(now - 1000);
      const view = () => buildOverviewCanvasSnapshot(home, base);
      expect((await view()).slots?.[0]).toMatchObject({
        domain: 'docs.example.org',
        category: 'doc',
        isLive: false,
      });
      expect(fs.readFileSync(file, 'utf8')).not.toMatch(/private|path|query/);
      expect(
        (await buildOverviewCanvasSnapshot(home, { ...base, profileScope: 'two' })).slots?.some(
          (slot) => slot.taskId,
        ),
      ).toBe(false);
      await buildOverviewCanvasSnapshot(home, {
        ...base,
        sitePolicy: { mode: 'blocklist', hosts: ['example.org'] },
      });
      expect((await view()).slots?.[0].domain).toBe('docs.example.org');
      await save(now - 86400001);
      expect((await view()).slots?.some((slot) => slot.taskId)).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).not.toContain('example.org');
      await save(now);
      expect((await view()).slots?.[0].domain).toBe('docs.example.org');
      await writeTaskLedger(taskLedgerFile(home), { version: 1, tasks: {} });
      expect((await view()).slots?.some((slot) => slot.taskId)).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).not.toContain('example.org');
    });
  });

  it('ties active requests to matching ledger roots and drops unsafe page versions', async () => {
    await withTempHome(async (home) => {
      const base = { connected: true, profileScope: 'current', browserInstanceId: 'session' };
      const request = {
        command: 'webfetch',
        startedAt: Date.now(),
        requestId: 'child',
        taskId: 'run',
        profileScope: 'current',
      };
      const now = Date.now();
      const save = async (
        page: { incognito?: boolean; navigationPending?: boolean },
        updatedAt = now,
        status: 'active' | 'finished' = 'active',
      ) =>
        writeTaskLedger(taskLedgerFile(home), {
          version: 1,
          tasks: {
            run: {
              id: 'run',
              name: 'internal',
              status,
              profileScope: 'current',
              browserInstanceId: 'session',
              maxPages: 2,
              createdAt: updatedAt,
              updatedAt,
              pendingCreations: [],
              pages: [
                {
                  tabId: 13,
                  url: 'https://example.org/secret',
                  documentId: 'doc',
                  browserInstanceId: 'session',
                  ownership: 'owned',
                  state: 'active',
                  openedAt: updatedAt,
                  lastVerifiedAt: updatedAt,
                  ...page,
                },
              ],
              ...(status === 'finished'
                ? {
                    finishedAt: updatedAt,
                    timeline: [
                      {
                        requestId: 'hidden',
                        action: 'webfetch',
                        startedAt: updatedAt,
                        endedAt: updatedAt,
                        durationMs: 0,
                        outcome: 'blocked' as const,
                      },
                    ],
                  }
                : {}),
            },
          },
        });
      const view = () => buildOverviewCanvasSnapshot(home, { ...base, liveRequests: [request] });
      for (const page of [{ incognito: true }, { navigationPending: true }]) {
        await save(page);
        expect((await view()).slots?.some((slot) => slot.taskId)).toBe(false);
      }
      await save({});
      const active = await view();
      expect(active.slots?.filter((slot) => slot.taskId)).toHaveLength(1);
      expect(active.slots?.[0]).toMatchObject({
        taskId: 'task:run',
        status: 'running',
        actionLabel: 'webfetch',
        isLive: true,
      });
      expect(active.slots?.[0].tabId).toBeUndefined();
      const foreign = await buildOverviewCanvasSnapshot(home, {
        ...base,
        liveRequests: [{ ...request, profileScope: 'another' }],
      });
      expect(foreign.slots?.[0].isLive).toBe(false);
      await save({}, now, 'finished');
      expect(
        (await view()).slots?.every((slot) => !slot.isLive && slot.taskId !== 'task:run'),
      ).toBe(true);
      const restrictions = [{ at: now, policy: { mode: 'blocklist', hosts: ['example.org'] } }];
      const denied = await buildOverviewCanvasSnapshot(home, { ...base, restrictions });
      expect(denied).toMatchObject({ restrictionsApplied: true });
      expect(denied.slots?.some((slot) => slot.taskId)).toBe(false);
      await save({ navigationPending: true }, now, 'finished');
      await view();
      await save({}, now, 'finished');
      expect((await view()).slots?.some((slot) => slot.taskId)).toBe(false);
      await save({}, now - 86400001, 'finished');
      expect((await view()).slots?.some((slot) => slot.taskId)).toBe(false);
    });
  });

  it('binds workflow actions and snapshots to the native connection, not parameters', async () => {
    await withTempHome(async (homeDir) => {
      const profileScope = 'A';
      const identity = { profileScope, browserInstanceId: 'inst-a' };
      const host = {
        isConnected: true,
        getCanvasIdentity: () => identity,
      } as unknown as NativeMessagingHost;
      const context = { host, homeDir, nativeOptions: true };
      upsertWorkflow(profileHome(homeDir, profileScope), {
        id: 'demo',
        name: 'Test run',
        steps: [{ id: 'step', label: 'Read', site: 'github.com', status: 'completed' }],
      });
      const request = {
        action: 'overview_canvas_snapshot' as const,
        params: { profileScope: 'B' },
      };
      expect((await handleManagementOperation(request, context)).data).toMatchObject({
        profileScope: canvasKey('A'),
        workflows: [{ id: 'demo' }],
      });
      expect((await handleManagementOperation(request, { homeDir, host })).data).toMatchObject({
        historyUnavailable: true,
        workflows: [],
      });
      const deny = { mode: 'allowlist', hosts: [] };
      const lockedList = (
        await handleManagementOperation(
          { action: 'workflow_list', params: { sitePolicy: deny } },
          context,
        )
      ).data as {
        workflows: Array<{
          id: string;
          restrictedStepCount?: number;
          steps: Array<{ siteRestricted?: boolean; summary?: string }>;
        }>;
      };
      expect(lockedList.workflows).toHaveLength(1);
      expect(lockedList.workflows[0]).toMatchObject({
        id: 'demo',
        restrictedStepCount: 1,
        steps: [expect.objectContaining({ siteRestricted: true })],
      });
      expect(lockedList.workflows[0].steps[0].summary).toBeUndefined();
      identity.profileScope = 'B';
      expect(
        (
          await handleManagementOperation(
            { action: 'workflow_delete', params: { id: 'demo', profileScope: 'A' } },
            context,
          )
        ).ok,
      ).toBe(false);
      expect(listWorkflowState(profileHome(homeDir, 'A')).workflows).toHaveLength(1);
    });
  });

  it('T4: strips live flags when offline and purges deleted or profile-changed tasks', async () => {
    await withTempHome(async (home) => {
      await writeTaskLedger(taskLedgerFile(home), {
        version: 1,
        tasks: {
          'run-1': {
            id: 'run-1',
            name: 'private title',
            goal: 'private goal',
            ownerSessionId: 'private owner',
            profileScope: 'Profile 1',
            status: 'active',
            maxPages: 3,
            createdAt: Date.now() - 60000,
            updatedAt: Date.now(),
            pages: [
              {
                tabId: 11,
                url: 'https://github.com/private-path?query=private-query',
                documentId: 'doc-1',
                browserInstanceId: 'inst-1',
                ownership: 'owned',
                state: 'active',
                openedAt: Date.parse('2026-12-27T08:00:00.000Z'),
                lastVerifiedAt: Date.parse('2026-12-27T08:01:00.000Z'),
              },
            ],
            pendingCreations: [],
          },
        },
      });

      const agents = ['Codex', 'Hermes', 'DeepSeek'].map((label, index) => ({
        agentId: `private-id-${index}`,
        label,
        updatedAt: Date.now(),
        role: 'primary',
        phase: index === 0 ? 'question' : 'waiting',
        handoffReason: index === 0 ? 'choose' : undefined,
      }));
      const base = {
        connected: true,
        profileScope: 'Profile 1',
        browserInstanceId: 'inst-1',
        liveDocuments: [{ tabId: 11, documentId: 'doc-1', agents }],
      };
      const online = await buildOverviewCanvasSnapshot(home, base);
      const slot = online.slots?.[0];
      expect(slot?.actors?.filter((actor) => actor.role === 'primary')).toHaveLength(1);
      expect(slot).toMatchObject({
        collaboratorCount: 3,
        status: 'needs_handoff',
        handoffReason: 'choose',
        documentId: 'doc-1',
      });
      expect(JSON.stringify(online)).not.toContain('private');
      expect(JSON.stringify(online)).not.toContain('Profile 1');
      const wrongProfile = await buildOverviewCanvasSnapshot(home, {
        ...base,
        profileScope: 'Profile 2',
      });
      expect(wrongProfile.slots?.every((item) => item.kind === 'empty')).toBe(true);
      for (const override of [
        { browserInstanceId: 'inst-2' },
        { liveDocuments: [{ tabId: 11, documentId: 'doc-2', agents }] },
        {
          liveDocuments: [
            {
              tabId: 11,
              documentId: 'doc-1',
              agents: agents.map((agent) => ({ ...agent, updatedAt: Date.now() - 61000 })),
            },
          ],
        },
      ]) {
        const stale = await buildOverviewCanvasSnapshot(home, { ...base, ...override });
        expect(stale.slots?.[0]?.isLive).toBe(false);
        expect(stale.slots?.[0]?.tabId).toBeUndefined();
        expect(stale.actors).toHaveLength(0);
      }
      const waiting = await buildOverviewCanvasSnapshot(home, {
        ...base,
        liveDocuments: [{ tabId: 11, documentId: 'doc-1', agents: [agents[1]] }],
      });
      expect(waiting.slots?.[0]?.status).toBe('running');
      expect(online.slots?.[0].taskId).toBe('task:run-1');
      expect(online.slots?.[0].category).toBe('code');
      expect(online.slots?.[0].isLive).toBe(true);

      const offline = await buildOverviewCanvasSnapshot(home, { ...base, connected: false });
      expect(offline.slots?.[0].isLive).toBe(false);

      const blocked = await buildOverviewCanvasSnapshot(home, {
        ...base,
        sitePolicy: { mode: 'blocklist', hosts: ['github.com'] },
      });
      expect(blocked.slots?.every((item) => item.kind === 'empty')).toBe(true);
      const restored = await buildOverviewCanvasSnapshot(home, base);
      expect(restored.slots?.[0]?.domain).toBe('github.com');
      await writeTaskLedger(taskLedgerFile(home), { version: 1, tasks: {} });
      const cleared = await buildOverviewCanvasSnapshot(home, base);
      expect(cleared.slots?.every((slot) => slot.kind === 'empty')).toBe(true);
      expect(inferCanvasCategory('xiaohongshu.com', 'note')).toBe('note');
      expect(inferCanvasCategory('x.com', 'post')).toBe('social');
    });
  });

  it('keeps workflow sub-tasks inside their workflow slot and filters empty/internal outcomes before truncating', async () => {
    await withTempHome(async (home) => {
      const base = {
        connected: true,
        profileScope: 'plan-p2',
        browserInstanceId: 'inst-p2',
        groupLocalHistory: true,
        groupSiteTasks: true,
      };
      const dir = profileHome(home, base.profileScope);
      const now = Date.now() - 5000;
      upsertWorkflow(dir, {
        id: 'ai-weekly',
        name: 'AI Weekly',
        status: 'completed',
        steps: [
          {
            id: 'gh',
            label: 'GitHub',
            site: 'github.com',
            status: 'completed',
            summary: 'Found 4 repos',
            evidenceItems: [{ id: 'ev-gh-1', title: 'Repo A', url: 'https://github.com/org/repo' }],
          },
          {
            id: 'xhs',
            label: 'Xiaohongshu',
            site: 'xiaohongshu.com',
            status: 'completed',
            summary: 'Secret XHS note content',
            evidenceItems: [
              {
                id: 'ev-xhs-1',
                title: 'XHS Secret',
                url: 'https://www.xiaohongshu.com/explore/abc',
              },
            ],
          },
          {
            id: 'merge',
            label: 'Summary',
            dependsOn: ['gh', 'xhs'],
            status: 'completed',
            summary: 'Combined summary mentioning XHS Secret',
          },
        ],
      });
      pinWorkflowRecord(dir, 'ai-weekly');
      await writeTaskLedger(taskLedgerFile(home), {
        version: 1,
        tasks: {
          'wf-child-gh': {
            id: 'wf-child-gh',
            name: 'Workflow child',
            status: 'finished',
            profileScope: base.profileScope,
            browserInstanceId: base.browserInstanceId,
            workflowId: 'ai-weekly',
            workflowRunId: 'run-1',
            workflowStepId: 'gh',
            maxPages: 1,
            createdAt: now,
            updatedAt: now,
            finishedAt: now,
            pendingCreations: [],
            pages: [
              {
                tabId: 1,
                url: 'https://github.com/org/repo',
                documentId: 'doc-wf-1',
                browserInstanceId: base.browserInstanceId,
                ownership: 'owned',
                state: 'closed',
                openedAt: now,
                lastVerifiedAt: now,
              },
            ],
          },
          'no-domain-empty': {
            id: 'no-domain-empty',
            name: 'Internal heartbeat',
            status: 'finished',
            profileScope: base.profileScope,
            browserInstanceId: base.browserInstanceId,
            maxPages: 1,
            createdAt: now + 10,
            updatedAt: now + 10,
            finishedAt: now + 10,
            pendingCreations: [],
            pages: [],
          },
        },
      });

      recordCanvasResult(
        home,
        {
          profileScope: base.profileScope,
          requestId: 's1',
          startedAt: now,
          command: 'websearch',
          resultCount: 5,
        },
        'completed',
        now + 100,
      );
      recordCanvasResult(
        home,
        {
          profileScope: base.profileScope,
          requestId: 's2',
          startedAt: now + 200,
          command: 'websearch',
          resultCount: 3,
        },
        'completed',
        now + 300,
      );
      recordCanvasResult(
        home,
        {
          profileScope: base.profileScope,
          requestId: 'f1',
          startedAt: now + 400,
          command: 'webfetch',
          resultCount: 2,
        },
        'completed',
        now + 500,
      );
      for (const emptyId of ['e1', 'e2', 'e3']) {
        recordCanvasResult(
          home,
          {
            profileScope: base.profileScope,
            requestId: emptyId,
            startedAt: now + 600,
            command: 'websearch',
            resultCount: 0,
          },
          'completed',
          now + 700,
        );
      }

      const snap = await buildOverviewCanvasSnapshot(home, base);
      expect(snap.slots?.some((s) => s.taskId === 'task:wf-child-gh')).toBe(false);
      expect(snap.slots?.some((s) => s.taskId === 'task:no-domain-empty')).toBe(false);
      expect(snap.slots?.some((s) => s.title === 'BrowserPaw')).toBe(false);
      const searchSlot = snap.slots?.find((s) => s.category === 'search');
      expect(searchSlot?.resultCount).toBe(3);
      expect(searchSlot?.stackedResults).toHaveLength(1);
      expect(searchSlot?.stackedResults?.[0].resultCount).toBe(5);
      const fetchSlot = snap.slots?.find((s) => s.category === 'extract');
      expect(fetchSlot?.resultCount).toBe(2);

      const restricted = await buildOverviewCanvasSnapshot(home, {
        ...base,
        sitePolicy: { mode: 'blocklist', hosts: ['xiaohongshu.com'] },
      });
      expect(restricted.pinnedWorkflowId).toBe('ai-weekly');
      const wfSlot = restricted.slots?.find((s) => s.workflowId === 'ai-weekly');
      expect(wfSlot).toBeDefined();
      expect(wfSlot?.domain).toBe('github.com');
      expect(JSON.stringify(restricted.workflows)).not.toContain('Secret XHS note content');
      expect(JSON.stringify(restricted.workflows)).not.toContain('XHS Secret');
      const wfView = restricted.workflows?.find((w) => w.id === 'ai-weekly');
      expect(wfView?.restrictedStepCount).toBe(1);
      expect(wfView?.steps.find((s) => s.id === 'gh')?.status).toBe('completed');
      expect(wfView?.steps.find((s) => s.id === 'xhs')).toMatchObject({
        siteRestricted: true,
        status: 'blocked',
        errorCode: 'site_policy_restricted',
      });
      expect(wfView?.steps.find((s) => s.id === 'merge')).toMatchObject({
        status: 'blocked',
        executionState: 'blocked_by_dependency',
        errorCode: 'dependency_site_restricted',
      });
    });
  });
});

describe('Workflow store & Gateway clients via management-service', () => {
  it('persists workflows, selects hero deterministically, and resumes only blocked ready steps', async () => {
    await withTempHome(async (home) => {
      upsertWorkflow(home, {
        id: 'wf-repo',
        name: 'Repo overview',
        origin: 'agent_learned',
        steps: [
          { id: 's1', label: 'Find repo', site: 'github.com', status: 'completed' },
          {
            id: 's2',
            label: 'Read README',
            site: 'github.com',
            dependsOn: ['s1'],
            status: 'blocked',
            handoffRequired: true,
            blockedReason: 'Sign-in required',
          },
          {
            id: 's3',
            label: 'Compare diff',
            site: 'github.com',
            dependsOn: ['s2'],
            status: 'pending',
          },
        ],
        updatedAt: '2026-12-27T08:00:00.000Z',
      });
      upsertWorkflow(home, {
        id: 'wf-done',
        name: 'Done digest',
        origin: 'custom',
        steps: [{ id: 'd1', label: 'Search', status: 'completed' }],
        updatedAt: '2026-12-27T09:00:00.000Z',
      });

      const list = listWorkflowState(home);
      expect(selectHeroWorkflow(list.workflows, list.pinnedWorkflowId)?.id).toBe('wf-repo');
      pinWorkflowRecord(home, 'wf-done');
      const pinned = listWorkflowState(home);
      expect(selectHeroWorkflow(pinned.workflows, pinned.pinnedWorkflowId)?.id).toBe('wf-done');
      expect(pinned.needsHandoffCount).toBe(1);

      // Resume without verifying handoff must keep the handoff-blocked step paused.
      const guarded = resumeWorkflowRecord(home, 'wf-repo', { handoffVerified: false });
      expect(guarded.workflow.steps[0].status).toBe('completed');
      expect(guarded.workflow.steps[1].status).toBe('blocked');

      const resumed = resumeWorkflowRecord(home, 'wf-repo', { handoffVerified: true });
      expect(resumed.workflow.steps[0].status).toBe('completed');
      expect(resumed.workflow.steps[1].status).toBe('running');
      expect(resumed.workflow.steps[2].status).toBe('pending');

      const deleted = deleteWorkflowRecord(home, 'wf-done');
      expect(deleted.pinnedWorkflowId).toBeNull();
    });
  });

  it('never broadens an invalid restriction and requires trusted Options for grant changes', async () => {
    await withTempHome(async (home) => {
      const data = {
        name: 'Reader',
        scopes: ['search'],
        allowedDomains: ['docs.example.org'],
        allowedTaskIds: ['read-docs'],
      };
      const created = createGatewayClientRecord(home, data, 12309, true);
      for (const patch of [
        { allowedDomains: ['https://docs.example.org'] },
        { allowedDomains: 'example.org' },
        { allowedDomains: ['docs.example.org', 'bad host'] },
        { allowedTaskIds: [null] },
        { allowedWorkflowIds: [''] },
        { allowedProfileScopes: {} },
      ]) {
        expect(() =>
          updateGatewayClientRecord(home, created.client.id, patch, 12309, true),
        ).toThrow();
      }
      expect(authenticateGatewayClient(home, created.token)).toMatchObject({
        ok: true,
        client: data,
      });
      expect(
        (
          await handleManagementOperation(
            { action: 'gateway_configure', params: { enabled: false } },
            { homeDir: home },
          )
        ).code,
      ).toBe('forbidden');
      const updated = updateGatewayClientRecord(
        home,
        created.client.id,
        { name: 'Docs', allowedDomains: [] },
        12309,
        true,
      );
      expect(updated.client.allowedDomains).toBeUndefined();
      expect(updated.client.name).toBe('Docs');
      expect(updated.client.allowedTaskIds).toEqual(['read-docs']);
    });
  });

  it('hashes gateway tokens, enforces MCP single toggle, and wires management operations', async () => {
    await withTempHome(async (home) => {
      const created = createGatewayClientRecord(
        home,
        { name: 'Research Helper', scopes: ['search', 'plugins', 'mcp'], mcpEnabled: false },
        12309,
        true,
      );
      // mcpEnabled=false must strip the mcp scope.
      expect(created.client.mcpEnabled).toBe(false);
      expect(created.client.scopes).not.toContain('mcp');
      expect(fs.readFileSync(gatewayClientsFilePath(home), 'utf8')).not.toContain(created.token);

      expect(authenticateGatewayClient(home, created.token, 'search').ok).toBe(true);
      expect(authenticateGatewayClient(home, created.token, 'mcp')).toEqual({
        ok: false,
        code: 'forbidden',
      });

      updateGatewayClientRecord(home, created.client.id, { mcpEnabled: true }, 12309, true);
      expect(authenticateGatewayClient(home, created.token, 'mcp').ok).toBe(true);

      revokeGatewayClientRecord(home, created.client.id, 12309, true);
      expect(authenticateGatewayClient(home, created.token, 'search')).toEqual({
        ok: false,
        code: 'revoked',
      });

      const offlineStatus = buildGatewayStatusPayload(home, 0, false);
      expect(offlineStatus.running).toBe(false);
      expect(offlineStatus.apiBaseUrl).toBe('');

      const mgmtCanvas = await handleManagementOperation(
        { action: 'overview_canvas_snapshot' },
        { homeDir: home },
      );
      expect(mgmtCanvas.ok).toBe(true);
      expect((mgmtCanvas.data as { slots: unknown[] }).slots).toHaveLength(3);

      const mgmtGw = await handleManagementOperation(
        { action: 'gateway_status' },
        { homeDir: home },
      );
      expect(mgmtGw.ok).toBe(true);
      expect((mgmtGw.data as { running: boolean }).running).toBe(false);
    });
  });
});
