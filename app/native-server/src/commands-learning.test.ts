import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { parseCommand, type CallToolResult } from 'chrome-mcp-shared';
import { getLearningTaskPage } from './browser-dispatch';
import { runLearningCommand } from './commands-learning';
import { captureCliLearning } from './learning-cli-capture';
import { isLearningRecipeStep, learningRecipeStep } from './learning-recipe-step';
import { showLearnedWorkflow } from './learned-recipes';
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
    runLearningCommand(parseCommand(['context', 'learn', ...argv]));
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

  it('turns repeated CLI tasks into an explicitly saved, non-overwriting candidate', async () => {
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
    expect(run('promote', id, '--id', 'learned-example')).toMatchObject({ status: 'candidate' });
    expect(() => run('promote', id, '--id', 'learned-example')).toThrow('already exists');
    const candidate = showLearnedWorkflow('learned-example', homeDir);
    expect(candidate?.summary.status).toBe('candidate');
    expect(candidate?.definition).toMatchObject({
      domains: ['example.com'],
      steps: [['open', '--', '{{url_1}}'], ['fill', '--', '{{target_2}}', '{{input_2}}'], ['text']],
    });
    const serialized = fs.readFileSync(path.join(homeDir, 'activity-learning.json'), 'utf8');
    for (const value of ['secret-input', 'personal-account', '/private', 'key=raw', '11111111-']) {
      expect(serialized).not.toContain(value);
    }
    run('clear', '--yes');
    expect(run('suggest')).toEqual({ suggestions: [] });
    expect(showLearnedWorkflow('learned-example', homeDir)?.summary.status).toBe('candidate');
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
    });
    expect(isLearningRecipeStep(step)).toBe(true);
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
