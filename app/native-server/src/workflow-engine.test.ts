import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  applyWorkflowHandoffCallback,
  cancelWorkflowRun,
  executeWorkflowRun,
  listWorkflowState,
  pinWorkflowRecord,
  resumeWorkflowRecord,
  selectHeroWorkflow,
  upsertWorkflow,
  validateWorkflowDag,
  workflowsFilePath,
} from './workflow-store';

async function withTempHome(run: (home: string) => Promise<void> | void): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-wf-'));
  try {
    await run(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

describe('5A DAG workflow engine', () => {
  it('rejects duplicate ids, missing deps, self/multi-node cycles, and invalid inputs', () => {
    expect(
      validateWorkflowDag([
        { id: 'a', label: 'A', status: 'pending' },
        { id: 'a', label: 'A2', status: 'pending' },
      ]),
    ).toMatchObject({ ok: false, code: 'duplicate_step_id' });

    expect(
      validateWorkflowDag([{ id: 'a', label: 'A', dependsOn: ['missing'], status: 'pending' }]),
    ).toMatchObject({ ok: false, code: 'missing_dependency' });

    expect(
      validateWorkflowDag([
        { id: 'a', label: 'A', dependsOn: ['b'], status: 'pending' },
        { id: 'b', label: 'B', dependsOn: ['a'], status: 'pending' },
      ]),
    ).toMatchObject({ ok: false, code: 'dependency_cycle' });

    expect(
      validateWorkflowDag(
        [{ id: 'a', label: 'A', status: 'pending' }],
        { topic: { type: 'string', required: true } },
        {},
      ),
    ).toMatchObject({ ok: false, code: 'missing_input' });

    expect(
      validateWorkflowDag(
        [{ id: 'a', label: 'A', status: 'pending' }],
        { target: { type: 'url', required: true } },
        { target: 'not-a-url' },
      ),
    ).toMatchObject({ ok: false, code: 'invalid_input' });
  });

  it('runs independent branches, consolidates handoff, dedupes evidence, and never replays verified steps', async () => {
    await withTempHome(async (home) => {
      const calls: string[] = [];
      upsertWorkflow(home, {
        id: 'wf-tri-site',
        name: 'Tri-site research',
        origin: 'custom',
        grantedScopes: ['search', 'plugins'],
        steps: [
          {
            id: 'x',
            label: 'Read X',
            site: 'x.com',
            status: 'pending',
            requiredScopes: ['plugins'],
          },
          {
            id: 'xhs',
            label: 'Read Xiaohongshu',
            site: 'xiaohongshu.com',
            status: 'pending',
            requiredScopes: ['plugins'],
          },
          {
            id: 'gh',
            label: 'Read GitHub',
            site: 'github.com',
            status: 'pending',
            requiredScopes: ['plugins'],
          },
          { id: 'merge', label: 'Merge', dependsOn: ['x', 'xhs', 'gh'], status: 'pending' },
        ],
      });

      const first = await executeWorkflowRun(home, 'wf-tri-site', {
        concurrency: 3,
        stepExecutor: async (step) => {
          calls.push(step.id);
          if (step.id === 'x') {
            return {
              outcome: 'verified',
              evidenceItems: Array.from({ length: 6 }, (_, i) => ({
                id: `x-${i}`,
                url: `https://x.com/post/${i}`,
              })),
            };
          }
          if (step.id === 'gh') {
            return {
              outcome: 'verified',
              evidenceItems: Array.from({ length: 4 }, (_, i) => ({
                id: `gh-${i}`,
                url: `https://github.com/org/repo/issues/${i}`,
              })),
            };
          }
          if (step.id === 'xhs') {
            return {
              outcome: 'waiting_user',
              reason: 'Xiaohongshu login',
              errorCode: 'login_required',
            };
          }
          return { outcome: 'verified', itemCount: 0 };
        },
      });

      expect(calls.sort()).toEqual(['gh', 'x', 'xhs']);
      expect(first.workflow.status).toBe('needs_handoff');
      expect(first.workflow.collectedCount).toBe(10);
      expect(first.workflow.handoffGroups).toEqual([
        { reason: 'Xiaohongshu login', stepIds: ['xhs'], sites: ['xiaohongshu.com'] },
      ]);
      expect(first.workflow.lastSummary).toBe('Collected 10 items, waiting: Xiaohongshu login');
      expect(first.workflow.steps.find((s) => s.id === 'merge')?.executionState).toBe(
        'blocked_by_dependency',
      );

      // Unverified resume keeps xhs blocked and never replays x or gh.
      const unverified = resumeWorkflowRecord(home, 'wf-tri-site', { handoffVerified: false });
      expect(unverified.workflow.steps.find((s) => s.id === 'xhs')?.executionState).toBe(
        'waiting_user',
      );
      expect(unverified.workflow.steps.find((s) => s.id === 'x')?.executionState).toBe('verified');

      // Verify handoff callback, then resume to completion with deduped count (1 overlapping URL).
      const cb = applyWorkflowHandoffCallback(home, 'wf-tri-site', 'xhs', { verified: true });
      expect(cb.applied).toBe(true);
      calls.length = 0;

      const second = await executeWorkflowRun(home, 'wf-tri-site', {
        stepExecutor: async (step) => {
          calls.push(step.id);
          if (step.id === 'xhs') {
            return {
              outcome: 'verified',
              evidenceItems: [
                { id: 'xhs-1', url: 'https://xiaohongshu.com/note/1' },
                { id: 'xhs-2', url: 'https://xiaohongshu.com/note/2' },
                { id: 'xhs-3', url: 'https://xiaohongshu.com/note/3' },
                { id: 'dup-gh', url: 'https://github.com/org/repo/issues/0' },
              ],
            };
          }
          return { outcome: 'verified', summary: 'Merged cleanly' };
        },
      });

      expect(calls).toEqual(['xhs', 'merge']);
      expect(second.skippedVerifiedSteps.sort()).toEqual(['gh', 'x']);
      expect(second.workflow.status).toBe('completed');
      expect(second.workflow.collectedCount).toBe(13);
      expect(second.workflow.lastSummary).toBe('Collected 13 items');
    });
  });

  it('handles crash post-condition recovery, unknown_outcome fail-safe, double-resume lock, and tab serialization', async () => {
    await withTempHome(async (home) => {
      upsertWorkflow(home, {
        id: 'wf-recover',
        name: 'Recovery test',
        steps: [
          {
            id: 'crashed-done',
            label: 'Already submitted',
            status: 'running',
            executionState: 'running',
          },
          {
            id: 'crashed-unknown',
            label: 'Uncertain side effect',
            status: 'running',
            executionState: 'running',
          },
          { id: 't1', label: 'Tab step 1', tabId: 7, status: 'pending' },
          { id: 't2', label: 'Tab step 2', tabId: 7, status: 'pending' },
        ],
      });

      let activeOnTab7 = 0;
      let maxOnTab7 = 0;
      const executed: string[] = [];
      const runPromise = executeWorkflowRun(home, 'wf-recover', {
        concurrency: 2,
        verifyPostCondition: async (step) =>
          step.id === 'crashed-done'
            ? { status: 'verified', itemCount: 2, resultFingerprint: 'fp-1' }
            : { status: 'unknown', reason: 'Remote confirmation missing' },
        stepExecutor: async (step) => {
          executed.push(step.id);
          if (step.tabId === 7) {
            activeOnTab7 += 1;
            maxOnTab7 = Math.max(maxOnTab7, activeOnTab7);
            await new Promise((resolve) => setTimeout(resolve, 25));
            activeOnTab7 -= 1;
          }
          return { outcome: 'verified', itemCount: 1 };
        },
      });
      const duplicate = await executeWorkflowRun(home, 'wf-recover', {
        stepExecutor: async () => ({ outcome: 'verified' }),
      });
      expect(duplicate.duplicateLocked).toBe(true);

      const res = await runPromise;
      expect(maxOnTab7).toBe(1);
      expect(executed.sort()).toEqual(['t1', 't2']);
      expect(res.skippedVerifiedSteps).toContain('crashed-done');
      expect(res.workflow.steps.find((s) => s.id === 'crashed-unknown')?.executionState).toBe(
        'unknown_outcome',
      );
      expect(res.workflow.status).toBe('needs_handoff');

      const legacyResume = resumeWorkflowRecord(home, 'wf-recover', { handoffVerified: true });
      expect(
        legacyResume.workflow.steps.find((s) => s.id === 'crashed-unknown')?.executionState,
      ).toBe('unknown_outcome');
    });
  });

  it('pauses on plugin disable, version drift, account change, permission revoke, and blocks late callbacks after cancel', async () => {
    await withTempHome(async (home) => {
      upsertWorkflow(home, {
        id: 'wf-guards',
        name: 'Guard test',
        grantedScopes: ['plugins'],
        accountFingerprint: 'acct-a',
        pluginVersions: { 'x-post-detail': '1.0.0' },
        steps: [
          {
            id: 'disabled',
            label: 'Disabled plugin',
            pluginId: 'x-post-detail',
            status: 'pending',
          },
          {
            id: 'scope',
            label: 'Scope escalation',
            requiredScopes: ['interact'],
            status: 'pending',
          },
          { id: 'bill', label: 'Paid step', billingRequired: true, status: 'pending' },
          { id: 'acct', label: 'Account check', status: 'pending' },
        ],
      });
      const res = await executeWorkflowRun(home, 'wf-guards', {
        checkPlugin: async () => ({ enabled: false, reason: 'Plugin disabled' }),
        getAccountFingerprint: async () => 'acct-b',
        stepExecutor: async () => ({ outcome: 'verified' }),
      });
      expect(res.executedSteps).toEqual([]);
      expect(res.workflow.steps.find((s) => s.id === 'disabled')?.errorCode).toBe(
        'plugin_disabled',
      );
      expect(res.workflow.steps.find((s) => s.id === 'scope')?.errorCode).toBe(
        'authorization_required',
      );
      expect(res.workflow.steps.find((s) => s.id === 'bill')?.errorCode).toBe(
        'billing_authorization_required',
      );
      expect(res.workflow.steps.find((s) => s.id === 'acct')?.errorCode).toBe('account_changed');

      // Cancel prevents late handoff callback from resurrecting the workflow.
      const cancelled = cancelWorkflowRun(home, 'wf-guards', 'Stopped by user');
      expect(cancelled.workflow.cancelledAt).toBeTruthy();
      expect(cancelled.workflow.status).toBe('idle');
      const late = applyWorkflowHandoffCallback(home, 'wf-guards', 'disabled', { verified: true });
      expect(late.applied).toBe(false);
      expect(late.reason).toBe('workflow_cancelled');

      // Concurrent runs + pinning preserve hero selection accurately.
      upsertWorkflow(home, {
        id: 'wf-second',
        name: 'Pinned run',
        steps: [{ id: 's1', label: 'Fetch', status: 'pending' }],
      });
      pinWorkflowRecord(home, 'wf-second');
      const state = listWorkflowState(home);
      expect(selectHeroWorkflow(state.workflows, state.pinnedWorkflowId)?.id).toBe('wf-second');
      expect(JSON.parse(fs.readFileSync(workflowsFilePath(home), 'utf8')).version).toBe(2);
    });
  });
});
