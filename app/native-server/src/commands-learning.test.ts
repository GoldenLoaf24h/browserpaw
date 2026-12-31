import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { parseCommand, type CallToolResult } from 'chrome-mcp-shared';
import { getLearningTaskPage } from './browser-dispatch';
import { runLearningCommand } from './commands-learning';
import { previewLearningEvidence, setLearningPermission } from './activity-learning';
import { captureCliLearning } from './learning-cli-capture';
import { isLearningRecipeStep, learningRecipeStep } from './learning-recipe-step';
import {
  activateRecipeCandidate,
  loadLearnedWorkflows,
  patchSavedRecipe,
  rollbackSavedRecipe,
  saveRecipeCandidate,
  showLearnedWorkflow,
} from './learned-recipes';
import { handleManagementOperation } from './management-service';
import { assertBatchStep } from './command-utils';

jest.mock('./browser-dispatch', () => ({ getLearningTaskPage: jest.fn() }));

const mockTaskPage = jest.mocked(getLearningTaskPage);
const payload = (data: Record<string, unknown> = { success: true }) => ({
  structuredContent: data,
  content: [],
});

describe('local learning CLI and management', () => {
  let homeDir: string;
  const previousHome = process.env.BROWSERPAW_HOME;
  const taskPage = { tabId: 20, documentId: 'doc-20', url: 'https://example.com/private?key=raw' };
  const run = (...argv: string[]) =>
    runLearningCommand(parseCommand(['context', 'learn', ...argv]), homeDir, 'codex-1');
  const approvedBrief = (id: string) => {
    expect(() => run('suggest', '--id', id)).toThrow(/approve/i);
    expect(() => run('claim', id)).toThrow(/cannot claim/i);
    const preview = previewLearningEvidence(id, homeDir);
    setLearningPermission({ id, agentId: 'codex-1', revision: preview.revision }, homeDir);
    const claim = run('claim', id) as { evidence: unknown };
    expect(claim.evidence).toEqual(preview);
    const packet = run('suggest', '--id', id);
    expect(packet).toEqual(preview);
    return packet;
  };
  const capture = (argv: string[], taskId: string, result: CallToolResult = payload()) =>
    captureCliLearning(
      parseCommand([...argv, '--task', taskId]),
      new AbortController().signal,
      async () => result,
    );

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-learning-cli-'));
    process.env.BROWSERPAW_HOME = homeDir;
    mockTaskPage.mockReset();
    mockTaskPage.mockReturnValue(taskPage);
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.BROWSERPAW_HOME;
    else process.env.BROWSERPAW_HOME = previousHome;
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('does not touch the task ledger or create a store on the default off path', async () => {
    await capture(['open', taskPage.url], '11111111-1111-4111-8111-111111111111');
    expect(mockTaskPage).not.toHaveBeenCalled();
    expect(fs.readdirSync(homeDir)).toEqual([]);
  });

  it('starts CLI-only learning with no required sites, keeping exclusions on resume', async () => {
    expect(run('start')).toMatchObject({
      cliEnabled: true,
      clicksEnabled: false,
      excludedHosts: [],
    });
    await handleManagementOperation(
      { action: 'learning.configure', params: { excludedHosts: ['example.com'] } },
      { homeDir },
    );
    run('stop');
    expect(run('start')).toMatchObject({ excludedHosts: ['example.com'] });
    await capture(['open', taskPage.url], '11111111-1111-4111-8111-111111111111');
    expect(run('status')).toMatchObject({ eventCount: 0 });
  });

  it('blocks direct non-agent promotion from raw learning suggestions', async () => {
    run('start', '--domain', 'example.com');
    for (const index of [1, 2, 3]) {
      const task = `11111111-1111-4111-8111-11111111111${index}`;
      await capture(['open', taskPage.url], task);
      await capture(['fill', 'css:#personal-account', 'secret-input'], task);
      await capture(['text'], task, {
        content: [{ type: 'text', text: '# Example Page\nBody content' }],
        isError: false,
      });
    }
    run('run');
    const { suggestions } = run('suggest') as { suggestions: Array<{ id: string }> };
    expect(suggestions).toHaveLength(1);
    const id = suggestions[0].id;
    expect(() => run('promote', id, '--id', 'learned-example')).toThrow(
      /Direct promotion without Agent analysis is disabled/,
    );
    expect(showLearnedWorkflow('learned-example', homeDir)).toBeUndefined();
    const serialized = fs.readFileSync(path.join(homeDir, 'activity-learning.json'), 'utf8');
    for (const value of ['secret-input', 'personal-account', '/private', 'key=raw', '11111111-']) {
      expect(serialized).not.toContain(value);
    }
    run('clear', '--yes');
    expect(run('suggest')).toEqual({ suggestions: [] });
  });

  it('produces a scoped non-executable Agent brief without locator or value leakage', async () => {
    run('start', '--domain', 'example.com');
    for (const task of ['alpha-task', 'bravo-task', 'charlie-task']) {
      await capture(['open', taskPage.url, '--observe'], task);
      await capture(['observe', '--viewport', '--main', '--max', '30'], task);
      await capture(
        ['click', '71'],
        task,
        payload({
          success: true,
          interaction: { execution: { status: 'dispatched' } },
        }),
      );
      await capture(['fill', 'label:Account', 'secret-value'], task);
      await capture(['fill', 'css:#other', 'different-value'], task);
    }
    run('run');
    const { suggestions } = run('suggest', '--domain', 'example.com', '--limit', '1') as {
      suggestions: Array<{ id: string }>;
    };
    const id = suggestions[0].id;
    saveRecipeCandidate(
      {
        id: 'reader',
        domains: ['example.com'],
        steps: [['text']],
        name: 'Private title',
      },
      homeDir,
    );
    const untrusted = await handleManagementOperation(
      {
        action: 'learning.authorize',
        params: { id, agentId: 'codex-1', revision: previewLearningEvidence(id, homeDir).revision },
      },
      { homeDir },
    );
    expect(untrusted).toMatchObject({ ok: false, code: 'forbidden' });
    expect(JSON.stringify(run('suggest'))).not.toMatch(/"steps"|"inputs"|"argv"|scopeKey/);
    const brief = approvedBrief(id);
    expect(brief).toMatchObject({
      stage: 'evidence',
      executable: false,
      distinctTasks: 3,
      observedEnds: 3,
      risk: 'interactive',
      steps: [
        { command: 'open', flags: ['--observe'], slots: ['url_1'] },
        { command: 'observe', flags: ['--main', '--viewport'] },
        { command: 'click', targetKind: 'ref', slots: ['target_3'] },
        { command: 'fill', targetKind: 'label', slots: ['target_4', 'input_4'] },
        { command: 'fill', targetKind: 'css', slots: ['target_5', 'input_5'] },
      ],
      sameSite: [{ id: 'reader', status: 'candidate', kind: 'recipe' }],
    });
    const exposed =
      JSON.stringify(brief) + fs.readFileSync(path.join(homeDir, 'activity-learning.json'), 'utf8');
    for (const raw of [
      'secret-value',
      'different-value',
      '#other',
      'Account',
      'alpha-task',
      '/private',
      'key=raw',
      '"71"',
      'Private title',
    ])
      expect(exposed).not.toContain(raw);
    expect(run('suggest', '--domain', 'other.example')).toEqual({ suggestions: [] });
    expect(() => run('suggest', '--domain', 'other.example', '--id', id)).toThrow(/No matching/);
    expect(() => run('suggest', '--domain', 'https://example.com')).toThrow(/hostname/);
    expect(() => run('suggest', '--limit', '0')).toThrow(/integer/);
    await capture(['task', 'cancel'], 'alpha-task');
    expect(() => run('suggest', '--id', id)).toThrow(/No matching/);
  });

  it('connects a pending cross-site navigation only after the expected document is adopted', async () => {
    run('start');
    const next = {
      ...taskPage,
      documentId: 'next-document',
      url: 'https://other.example/account/private',
    };
    const pending = { ...taskPage, pendingDocumentId: next.documentId, pendingUrl: next.url };
    for (const task of ['one', 'two', 'three', 'unrelated', 'unadopted']) {
      mockTaskPage.mockReturnValue(taskPage);
      await capture(['open', taskPage.url], task);
      mockTaskPage.mockReturnValueOnce(taskPage).mockReturnValue(pending);
      await capture(
        ['nav', next.url],
        task,
        payload({ success: true, pendingDocumentId: next.documentId }),
      );
      await capture(['observe'], task, payload({ success: true }));
      if (task === 'unadopted') continue;
      mockTaskPage
        .mockReturnValueOnce(pending)
        .mockReturnValue(task === 'unrelated' ? { ...next, documentId: 'another-document' } : next);
      await capture(['task', 'resume', '--adopt'], task);
      await capture(['text'], task, { content: [{ type: 'text', text: 'Verified sample' }] });
      await capture(['task', 'finish'], task);
    }
    const { suggestions } = run('suggest') as { suggestions: { id: string }[] };
    expect(suggestions).toHaveLength(1);
    const brief = approvedBrief(suggestions[0].id);
    expect(brief).toMatchObject({
      distinctTasks: 3,
      sites: ['example.com', 'other.example'],
      steps: [{ command: 'open' }, { command: 'nav' }, { command: 'text' }],
    });
    expect(JSON.stringify(brief)).not.toMatch(/account|private|next-document|scopeKey/);
  });

  it('retains only evidence of navigation, waits, meaningful scroll and successful ref extraction', async () => {
    run('start', '--domain', 'example.com');
    const after = {
      ...taskPage,
      url: 'https://example.com/account?t=private-link',
      documentId: 'doc-new',
    };
    for (const task of ['task-one', 'task-two', 'task-three', 'task-uncertain']) {
      mockTaskPage.mockReturnValue(taskPage);
      await capture(['open', taskPage.url], task);
      mockTaskPage.mockReturnValueOnce(taskPage).mockReturnValue(after);
      await capture(
        ['click', '18253'],
        task,
        payload({
          success: true,
          interaction: { execution: { status: 'dispatched' } },
          urlChanged: true,
          previousUrl: taskPage.url,
          currentUrl: task === 'task-uncertain' ? taskPage.url : after.url,
        }),
      );
      await capture(
        ['wait', '--text', 'Pending private label', '--gone', '--timeout', '3000'],
        task,
        payload({ matched: false, conditionMet: true }),
      );
      await capture(
        ['scroll', '--by', '337'],
        task,
        payload({ success: true, direction: 'down', scrolledPixels: 110 }),
      );
      await capture(
        ['text', '13015', '--max-chars', '1000'],
        task,
        payload({
          success: true,
          completedActions: 1,
          totalActions: 1,
          interaction: { execution: { status: 'not_dispatched' } },
          extractedData: { text: 'private message' },
        }),
      );
      await capture(['task', 'finish'], task);
    }
    run('run');
    const { suggestions } = run('suggest') as { suggestions: Array<{ id: string }> };
    expect(suggestions).toHaveLength(1);
    const brief = approvedBrief(suggestions[0].id);
    expect(brief).toMatchObject({
      distinctTasks: 3,
      interruptedTraces: 1,
      finishedTasks: 3,
      verification: [{ step: 2, verifiedTasks: 0 }],
      steps: [
        { command: 'open' },
        { command: 'click', targetKind: 'ref', navigated: true },
        { command: 'wait', flags: ['--text', '--gone'], slots: ['expectation_3'] },
        { command: 'scroll', flags: ['--down'] },
        { command: 'text', targetKind: 'ref', slots: ['target_5'] },
      ],
    });
    const data =
      JSON.stringify(brief) + fs.readFileSync(path.join(homeDir, 'activity-learning.json'), 'utf8');
    for (const secret of [
      'private-link',
      'Pending private label',
      'private message',
      '"18253"',
      '"13015"',
      'doc-new',
    ])
      expect(data).not.toContain(secret);
    expect(
      learningRecipeStep(
        parseCommand(['text', '109']),
        payload({ success: true, extractedData: { text: '  ' } }),
      ),
    ).toBeUndefined();
    for (const execution of ['not_dispatched', 'unknown']) {
      const receipt = payload({
        success: true,
        completedActions: 0,
        totalActions: 1,
        interaction: { execution: { status: execution } },
        extractedData: { text: 'untrusted' },
      });
      expect(learningRecipeStep(parseCommand(['text', '109']), receipt)).toBeUndefined();
      expect(learningRecipeStep(parseCommand(['click', '109']), receipt)).toBeUndefined();
    }
    expect(
      learningRecipeStep(
        parseCommand(['wait', '--text', 'x']),
        payload({ matched: false, conditionMet: true }),
      ),
    ).toBeUndefined();
    expect(
      learningRecipeStep(
        parseCommand(['wait', '--url', '/account']),
        payload({ matched: true, conditionMet: true }),
      ),
    ).toMatchObject({ argv: ['wait', '--url', '--', '{{expectation}}'] });
    expect(
      learningRecipeStep(
        parseCommand(['scroll', '--up']),
        payload({ success: true, direction: 'up', scrolledPixels: 0 }),
      ),
    ).toBeUndefined();
    expect(isLearningRecipeStep({ argv: ['scroll', '--up', '--down'], inputs: [] })).toBe(false);
  });

  it('retains only matched scopes and approved role categories in the evidence brief', async () => {
    run('start', '--domain', 'example.com');
    const data = {
      selectorMatched: true,
      totalElements: 5,
      coverage: { status: 'complete' },
      hintSummary: {
        matchedElements: 1,
        actionableMatches: 1,
        topMatches: 1,
        partial: false,
        ambiguousBest: false,
        bestMatch: 'exact',
        bestBlocked: false,
      },
    };
    const observe = ['observe', '--scope', 'css:#private-region', '--hint', 'private-action'];
    const legacyPage = payload({ ...data, selectorMatched: false });
    expect(
      learningRecipeStep(parseCommand(['observe', '--hint', 'private-action']), legacyPage),
    ).toMatchObject({ argv: ['observe'], focused: true });
    expect(learningRecipeStep(parseCommand(['observe']), legacyPage)).toBeDefined();
    for (const change of [
      { selectorMatched: false },
      { selectorMatched: undefined },
      { totalElements: 0 },
      { scanTruncated: true },
      { treeTruncated: true },
      { coverage: { status: 'partial' } },
    ]) {
      expect(
        learningRecipeStep(parseCommand(observe), payload({ ...data, ...change })),
      ).toBeUndefined();
    }
    expect(isLearningRecipeStep({ argv: ['observe'], inputs: [], scoped: 'css:#leak' })).toBe(
      false,
    );
    const selected = learningRecipeStep(
      parseCommand(['click', 'role:link:private-name']),
      payload(),
    );
    expect(selected?.targetRole).toBe('link');
    expect(isLearningRecipeStep({ ...selected, targetRole: 'private-role' })).toBe(false);
    expect(isLearningRecipeStep({ ...selected, scoped: true })).toBe(false);
    for (const task of ['first', 'second', 'third', 'different']) {
      await capture(['open', taskPage.url], task);
      await capture(
        task === 'second' ? ['observe', '--selector', '#other', '--hint', 'private-2'] : observe,
        task,
        payload(data),
      );
      await capture(
        ['click', task === 'different' ? 'role:link:private-name' : 'role:button:private-name'],
        task,
        payload({ success: true, interaction: { execution: { status: 'dispatched' } } }),
      );
    }
    run('run');
    const summary = run('suggest', '--brief') as {
      suggestions: { id: string; commands: string[] }[];
    };
    const items = summary.suggestions;
    expect(items).toEqual((run('status') as { suggestions: unknown[] }).suggestions);
    expect(JSON.stringify(items)).not.toMatch(/"steps"|"argv"|"inputs"/);
    expect(JSON.stringify(summary).length).toBeLessThan(JSON.stringify(run('suggest')).length);
    const pattern = items.find((entry) => entry.commands.length === 3);
    expect(pattern).toBeDefined();
    expect(() => run('suggest', '--brief', '--id', pattern!.id)).toThrow(/cannot be combined/);
    const brief = approvedBrief(pattern!.id);
    expect(brief).toMatchObject({
      distinctTasks: 3,
      steps: [
        { command: 'open' },
        { command: 'observe', scoped: true, focused: true, slots: ['scope_2', 'hint_2'] },
        { command: 'click', targetKind: 'role', targetRole: 'button', slots: ['target_3'] },
      ],
    });
    const stored = fs.readFileSync(path.join(homeDir, 'activity-learning.json'), 'utf8');
    expect(stored + JSON.stringify(brief)).not.toMatch(/private-|#other|role:button:/);
  });

  it('drops partial, empty or ambiguous hint observations instead of learning a false success', () => {
    const command = parseCommand(['observe', '--hint', 'Save']);
    for (const patch of [
      { partial: true },
      { ambiguousBest: true },
      { matchedElements: 0 },
      { actionableMatches: 0 },
      { actionableMatches: 3 },
      { topMatches: 2 },
      { bestBlocked: true },
      { bestMatch: 'partial' },
      { bestMatch: undefined },
    ]) {
      expect(
        learningRecipeStep(
          command,
          payload({
            hintSummary: {
              matchedElements: 1,
              partial: false,
              ambiguousBest: false,
              bestMatch: 'exact',
              bestBlocked: false,
              ...patch,
            },
          }),
        ),
      ).toBeUndefined();
    }
    expect(learningRecipeStep(command, payload())).toBeUndefined();
  });

  it('separates verified effects, explicit closes, and same-site review links from bare repetition', async () => {
    run('start', '--domain', 'example.com');
    for (const task of ['one', 'two', 'three']) {
      await capture(['open', taskPage.url], task);
      await capture(
        ['observe', '--hint', 'private-query'],
        task,
        payload({
          hintSummary: {
            matchedElements: 1,
            partial: false,
            ambiguousBest: false,
            bestMatch: 'exact',
            bestBlocked: false,
          },
        }),
      );
      await capture(
        ['click', 'label:Account'],
        task,
        payload({
          success: true,
          interaction: {
            execution: { status: 'dispatched' },
            verification: { status: task === 'two' ? 'verified' : 'not_requested' },
          },
        }),
      );
      if (task !== 'three')
        await capture(['task', 'finish'], task, payload({ success: task === 'one' }));
    }
    run('run');
    const entry = (run('suggest') as { suggestions: { id: string }[] }).suggestions[0];
    const curated = {
      origin: 'learned',
      curation: { by: 'agent', summary: 'Agent review', suggestionIds: [entry.id] },
      steps: [['text']],
    };
    saveRecipeCandidate({ ...curated, id: 'same-site', domains: ['example.com'] }, homeDir);
    saveRecipeCandidate({ ...curated, id: 'other-site', domains: ['other.example'] }, homeDir);
    const brief = approvedBrief(entry.id);
    expect(brief).toMatchObject({
      observedEnds: 3,
      finishedTasks: 1,
      verification: [{ step: 3, verifiedTasks: 1 }],
      steps: [{ command: 'open' }, { command: 'observe', focused: true }, { command: 'click' }],
      reviews: [{ id: 'same-site', status: 'candidate' }],
    });
    expect(JSON.stringify(brief)).not.toMatch(/other-site|private-query|Account|Agent review/);
    expect(fs.readFileSync(path.join(homeDir, 'activity-learning.json'), 'utf8')).not.toContain(
      'private-query',
    );
    expect(run('status')).toMatchObject({
      suggestions: [{ finishedTasks: 1, reviews: [{ id: 'same-site' }] }],
    });
  });

  it('separates navigation scaffolds and links only the latest same-site Agent reader without exposing its content', async () => {
    run('start', '--domain', 'example.com');
    for (const task of ['one', 'two', 'three']) {
      await capture(['open', taskPage.url], task);
      await capture(['observe', '--viewport'], task);
    }
    run('run');
    const { id } = (run('suggest') as { suggestions: { id: string }[] }).suggestions[0];
    fs.mkdirSync(path.join(homeDir, 'skills'), { recursive: true });
    function record(reader: string, domain: string) {
      const definition = {
        id: reader,
        source: { type: 'agent' },
        domains: [domain],
        curation: { by: 'agent', summary: 'Private review', suggestionIds: [id] },
      };
      fs.writeFileSync(
        path.join(homeDir, 'skills', reader + '.json'),
        JSON.stringify({
          id: reader,
          activeVersion: 1,
          versions: [
            { version: 1, status: 'active', definition, verifiedAt: new Date().toISOString() },
            { version: 2, status: 'candidate', definition },
            { version: 3, status: 'candidate', definition: { ...definition, curation: undefined } },
          ],
        }),
      );
    }
    record('same-site', 'example.com');
    record('another-site', 'not-example.com');
    record('external', 'example.com');
    fs.writeFileSync(
      path.join(homeDir, 'import-provenance.json'),
      JSON.stringify({ external: { sha256: 'external-import' } }),
    );
    const brief = approvedBrief(id);
    expect(brief).toMatchObject({
      navigationOnly: true,
      reviews: [{ id: 'same-site', kind: 'skill', status: 'active' }],
    });
    expect(JSON.stringify(brief)).not.toMatch(/Private review|another-site|external-import/);
    expect(run('status')).toMatchObject({
      suggestions: [{ navigationOnly: true, reviews: [{ kind: 'skill' }] }],
    });
  });

  it('never inherits verification from external files, edited steps or uncurated rollbacks', () => {
    const id = 'curated-example';
    const definition = {
      id,
      steps: [['text']],
      domains: ['example.com'],
      origin: 'learned',
      curation: { by: 'agent', summary: 'Generalize a single read.' },
      verifiedAt: '2026-12-01T00:00:00.000Z',
    };
    const { recipe } = saveRecipeCandidate(definition, homeDir);
    expect(recipe.verifiedAt).toBeUndefined();
    expect(activateRecipeCandidate(recipe, homeDir)).toBe(false);
    expect(activateRecipeCandidate({ ...recipe, verifiedAt: definition.verifiedAt }, homeDir)).toBe(
      true,
    );
    expect(patchSavedRecipe(id, 0, ['observe'], homeDir).verifiedAt).toBeUndefined();
    const invalid = JSON.stringify({ ...definition, curation: undefined, status: 'active' });
    fs.writeFileSync(path.join(homeDir, 'recipes', id + '.previous.json'), invalid);
    expect(() => rollbackSavedRecipe(id, homeDir)).toThrow();
    fs.writeFileSync(path.join(homeDir, 'recipes', id + '.json'), invalid);
    expect(loadLearnedWorkflows(homeDir).find((item) => item.id === id)).toBeUndefined();
  });

  it('keeps CLI controls out of nested dispatch and requires consent to clear', async () => {
    expect(() => assertBatchStep(parseCommand(['context', 'learn', 'start']))).toThrow('batch');
    expect(() => run('clear')).toThrow('--yes');
    const rejected = await handleManagementOperation({ action: 'learning.clear' }, { homeDir });
    expect(rejected).toMatchObject({ ok: false, code: 'confirmation_required' });
    expect(fs.readdirSync(homeDir)).toEqual([]);
  });

  it('returns consistent LearningStatus envelopes across all Options management actions', async () => {
    const configured = await handleManagementOperation(
      {
        action: 'learning.configure',
        params: {
          cliEnabled: true,
          clicksEnabled: true,
          hosts: ['example.com'],
          schedule: 'nightly',
          customTime: '02:00',
          retention: 'week',
        },
      },
      { homeDir },
    );
    expect(configured).toMatchObject({
      ok: true,
      data: {
        settings: {
          cliEnabled: true,
          clicksEnabled: true,
          hosts: ['example.com'],
          schedule: 'nightly',
          retention: 'week',
        },
        eventCount: 0,
        suggestionCount: 0,
        sites: [],
      },
    });

    const ran = await handleManagementOperation({ action: 'learning.run' }, { homeDir });
    expect(ran).toMatchObject({
      ok: true,
      data: {
        settings: { cliEnabled: true, hosts: ['example.com'] },
        eventCount: 0,
        suggestionCount: 0,
        sites: [],
      },
    });
    expect((ran.data as { lastRunAt?: string }).lastRunAt).toBeTruthy();

    const cleared = await handleManagementOperation(
      { action: 'learning.clear', params: { confirm: true } },
      { homeDir },
    );
    expect(cleared).toMatchObject({
      ok: true,
      data: {
        settings: { cliEnabled: true, hosts: ['example.com'] },
        eventCount: 0,
        suggestionCount: 0,
        sites: [],
      },
    });
  });

  it('rejects unstable, uncertain, and noncanonical templates instead of retaining literals', () => {
    expect(learningRecipeStep(parseCommand(['click', '42']), payload())).toBeUndefined();
    expect(learningRecipeStep(parseCommand(['click', '@4,2']), payload())).toBeUndefined();
    expect(
      learningRecipeStep(
        parseCommand(['click', 'text:Continue']),
        payload({
          success: true,
          navigation: { status: 'pending' },
        }),
      ),
    ).toBeUndefined();
    expect(isLearningRecipeStep({ argv: ['click', '--', 'css:#private'], inputs: [] })).toBe(false);
    const step = learningRecipeStep(parseCommand(['fill', 'css:#private', 'secret']), payload());
    expect(step).toEqual({
      argv: ['fill', '--', '{{target}}', '{{input}}'],
      inputs: [{ name: 'target' }, { name: 'input' }],
      targetKind: 'css',
    });
    expect(isLearningRecipeStep(step)).toBe(true);
    expect(isLearningRecipeStep({ ...step, targetKind: 'css:#secret' })).toBe(false);
    expect(
      learningRecipeStep(parseCommand(['find', 'anything']), payload({ matches: [] })),
    ).toBeUndefined();
  });

  it('accepts plain Markdown text results only for bare text while preserving failure guards', () => {
    expect(
      learningRecipeStep(parseCommand(['text']), {
        content: [{ type: 'text', text: '# Hello\n\nBody' }],
        isError: false,
      }),
    ).toEqual({ argv: ['text'], inputs: [] });
    expect(
      learningRecipeStep(parseCommand(['text']), {
        content: [{ type: 'text', text: 'Cannot extract markdown from error page' }],
        isError: true,
      }),
    ).toBeUndefined();
    expect(
      learningRecipeStep(parseCommand(['text']), {
        content: [],
        isError: false,
      }),
    ).toBeUndefined();
    expect(
      learningRecipeStep(parseCommand(['text']), {
        content: [{ type: 'text', text: '   \n' }],
        isError: false,
      }),
    ).toBeUndefined();
    expect(
      learningRecipeStep(
        parseCommand(['text']),
        payload({ success: true, navigation: { status: 'pending' } }),
      ),
    ).toBeUndefined();
    expect(
      learningRecipeStep(parseCommand(['text', 'css:#main']), {
        content: [{ type: 'text', text: '# Hello' }],
        isError: false,
      }),
    ).toBeUndefined();
    expect(
      learningRecipeStep(parseCommand(['observe']), {
        content: [{ type: 'text', text: '## Browser Navigation / Network Error' }],
        isError: false,
      }),
    ).toBeUndefined();
  });
});
