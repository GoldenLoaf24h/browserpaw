import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCommand, type CallToolResult } from 'chrome-mcp-shared';
import { updateRecipeRecording } from './browser-dispatch';
import { taskLedgerFile } from './browser-task-ledger';
import { BrowserTaskManager } from './browser-tasks';
import { MAX_RECORDED_RECIPE_STEPS } from './browser-task-types';
import { candidateRecipeFilePath } from './learned-recipes';
import { runOfflineRecipeCommand } from './recipe-offline';
import { dispatchRecipeRecording, recordCompletedRecipeStep } from './recipe-recording';

jest.mock('./browser-dispatch', () => ({ updateRecipeRecording: jest.fn() }));

function payload(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

describe('interactive recipe recording', () => {
  const previousHome = process.env.BROWSERPAW_HOME;
  let home: string;
  let manager: BrowserTaskManager;
  let taskId: string;
  let owner: string;

  const command = (args: string[]) => parseCommand([...args, '--task', taskId]);
  const record = (args: string[], data: CallToolResult = payload({ success: true })) =>
    recordCompletedRecipeStep(command(args), data);
  const recording = (action: 'start' | 'stop' | 'save', args: string[] = []) =>
    dispatchRecipeRecording(
      command(['recipe', 'record', ...(action === 'save' ? [] : [action]), ...args]),
      taskId,
    );

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'browserpaw-record-'));
    process.env.BROWSERPAW_HOME = home;
    manager = new BrowserTaskManager({ storageDir: home, call: async () => ({ content: [] }) });
    const { task } = await manager.execute({ action: 'start', name: 'Capture' }, 'browserpaw-cli:');
    taskId = task!.id;
    owner = 'browserpaw-cli:' + taskId;
    jest
      .mocked(updateRecipeRecording)
      .mockImplementation((...args) => manager.updateRecipeRecording(...args));
    await recording('start');
  });

  afterEach(() => {
    jest.resetAllMocks();
    if (previousHome === undefined) delete process.env.BROWSERPAW_HOME;
    else process.env.BROWSERPAW_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('stores stable argv and typed inputs, then lints and expands the candidate offline', async () => {
    await record(['open', 'https://example.test/?token=private-url']);
    await record(['observe', '--selector', 'css:main', '--max', '20']);
    await record(
      ['fill', '41', 'private-fill', '--append', '--wait-network', '--network-timeout=1000'],
      payload({ success: true, recordedLocator: { role: 'textbox', text: 'Search', exact: true } }),
    );
    await record(
      ['select', '42', 'private-first', 'private-second'],
      payload({
        success: true,
        recordedLocator: { selector: '[data-testid="choices"]' },
      }),
    );
    await record(
      ['click', 'role:button:Continue', '--right'],
      payload({
        success: true,
        recordedLocator: { text: 'Ignore this fallback', exact: true },
      }),
    );
    await record(['press', 'Control+a', 'label:Search']);
    await record(['wait', '--response=/private-response/', '--status', '200']);
    await record(['scroll', 'css:main', '--top', '--until=private-text']);
    await record(['find', 'private-pattern', '--regex']);
    await record(['screenshot', 'css:main', '--full']);
    await record(['text', '--content']);
    await record(['nav', 'https://example.test/private-destination']);

    const ledger = readFileSync(taskLedgerFile(home), 'utf8');
    expect(ledger).not.toMatch(/private-|"4[12]"/);
    await expect(recording('save', ['--id', 'recorded'])).resolves.toMatchObject({
      structuredContent: {
        status: 'candidate',
        recordedSteps: 12,
        next: expect.stringContaining('run it explicitly'),
      },
    });
    const file = candidateRecipeFilePath('recorded', home);
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain('private-');
    expect(JSON.parse(raw)).toMatchObject({
      steps: [
        ['open', '--', '{{url_1}}'],
        ['observe', '--scope=css:main', '--max=20'],
        [
          'fill',
          '--append',
          '--wait-network',
          '--network-timeout=1000',
          '--frame',
          '0',
          '--',
          'role:textbox:Search',
          '{{input_3}}',
        ],
        [
          'select',
          '--frame',
          '0',
          '--',
          'css:[data-testid="choices"]',
          '{{input_4}}',
          '{{input_4_2}}',
        ],
        ['click', '--right', '--', 'role:button:Continue'],
        ['press', '--', '{{keys_6}}', 'label:Search'],
        ['wait', '--response={{response_7}}', '--status=200'],
        ['scroll', '--top', '--until={{until_8}}', '--', 'css:main'],
        ['find', '--regex', '--', '{{pattern_9}}'],
        ['screenshot', '--full', '--', 'css:main'],
        ['text', '--content'],
        ['nav', '--', '{{url_12}}'],
      ],
      inputs: {
        input_3: { type: 'string', required: true },
        input_4: { type: 'string', required: true },
        input_4_2: { type: 'string', required: true },
      },
    });
    expect(runOfflineRecipeCommand(parseCommand(['recipe', 'lint', 'recorded']))).toMatchObject({
      valid: true,
      steps: 12,
    });
    expect(
      runOfflineRecipeCommand(
        parseCommand([
          'recipe',
          'validate',
          'recorded',
          '--dry-run',
          'url_1=https://new.example.test/',
          'input_3=--literal-argument',
          'input_4=green',
          'input_4_2=blue',
          'keys_6=Enter',
          'response_7=--literal-response',
          'until_8=Results',
          'pattern_9=Search',
          'url_12=https://new.example.test/next',
        ]),
      ),
    ).toMatchObject({ dryRun: true, requestDispatched: false });
    await expect(manager.updateRecipeRecording(taskId, owner, 'read')).resolves.toBeUndefined();
  });

  it('keeps original receipts and records warnings for unsupported or unstable targets', async () => {
    const image: CallToolResult = {
      content: [{ type: 'image', data: 'image', mimeType: 'image/png' }],
    };
    const screenshot = await record(['screenshot', '--out', 'private-file.png'], image);
    expect(screenshot.content).toEqual(image.content);
    expect(screenshot.structuredContent?.recipeRecordingWarning).toEqual({
      command: 'screenshot',
      code: 'unsupported_step',
    });
    const missingLocator = await record(['click', '41']);
    expect(missingLocator.structuredContent).toEqual({
      success: true,
      recipeRecordingWarning: {
        command: 'click',
        code: 'unstable_locator',
      },
    });
    await record(['fill', 'css:input', '--input', 'private-data.txt']);
    await record(['click', '@100,100', '--capture', 'private-capture']);
    await record(['click', 'role:button:Continue', '--frame', '7']);
    await record(['observe', '--cursor', '20']);
    await record(['click', 'css:button[data-token="private-secret"]']);
    await record(['click', 'text:{{private-template}}']);
    expect(readFileSync(taskLedgerFile(home), 'utf8')).not.toContain('private-');
    await expect(recording('stop')).resolves.toMatchObject({
      structuredContent: {
        discardedSteps: 0,
        skippedSteps: [
          { command: 'screenshot', code: 'unsupported_step' },
          { command: 'click', code: 'unstable_locator' },
          { command: 'fill', code: 'unsupported_step' },
          { command: 'click', code: 'unsupported_step' },
          { command: 'click', code: 'unsupported_step' },
          { command: 'observe', code: 'unsupported_step' },
          { command: 'click', code: 'unsupported_step' },
          { command: 'click', code: 'unsupported_step' },
        ],
      },
    });
  });

  it('skips failed or uncertain actions and retains a failed candidate save for retry', async () => {
    const evidence = { recordedLocator: { label: 'Title', exact: true } };
    for (const data of [
      { success: false, ...evidence },
      { success: true, partial: true, ...evidence },
      { success: true, interaction: { execution: { status: 'unknown' } }, ...evidence },
      { success: true, interaction: { verification: { status: 'failed' } }, ...evidence },
      { success: true, navigation: { status: 'pending' }, ...evidence },
    ]) {
      const original = payload(data);
      await expect(record(['fill', '41', 'private-value'], original)).resolves.toBe(original);
    }
    await record(['fill', 'css:input', '']);
    await expect(recording('save', ['--id', 'bad/id'])).rejects.toThrow(/Recipe ID/);
    await expect(recording('save', ['--id', 'empty-fill'])).resolves.toMatchObject({
      structuredContent: { recordedSteps: 1 },
    });
    const candidate = JSON.parse(readFileSync(candidateRecipeFilePath('empty-fill', home), 'utf8'));
    expect(candidate.steps).toEqual([['fill', '--', 'css:input', '{{input_1}}']]);
    expect(candidate.inputs.input_1).toEqual({ type: 'string', default: '' });
  });

  it('bounds warnings and warns about the step limit only after the last accepted step', async () => {
    for (let count = 0; count < MAX_RECORDED_RECIPE_STEPS + 1; count++)
      await record(['click', '41']);
    const success = payload({ success: true });
    for (let count = 0; count < MAX_RECORDED_RECIPE_STEPS; count++) {
      await expect(record(['observe'], success)).resolves.toBe(success);
    }
    await expect(record(['observe'], success)).resolves.toMatchObject({
      structuredContent: {
        success: true,
        recipeRecordingWarning: { command: 'observe', code: 'recording_limit' },
      },
    });
    const trace = await manager.updateRecipeRecording(taskId, owner, 'read');
    expect(trace?.steps).toHaveLength(MAX_RECORDED_RECIPE_STEPS);
    expect(trace?.warnings).toHaveLength(MAX_RECORDED_RECIPE_STEPS);
    expect(trace).not.toHaveProperty('limitExceeded');
  });
});
