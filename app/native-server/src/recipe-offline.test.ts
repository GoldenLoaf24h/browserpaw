import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCommand } from 'chrome-mcp-shared';
import { BrowserTaskManager } from './browser-tasks';
import { taskLedgerFile } from './browser-task-ledger';
import {
  activateRecipeCandidate,
  savedRecipeFilePath,
  validateSavedRecipe,
} from './learned-recipes';
import { runOfflineRecipeCommand } from './recipe-offline';
import { recordableRecipeStep, recordedRecipe } from './recipe-recording';

describe('offline recipe lifecycle', () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env.BROWSERPAW_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-recipe-offline-'));
    process.env.BROWSERPAW_HOME = home;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.BROWSERPAW_HOME;
    else process.env.BROWSERPAW_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('lints stdin and validates inputs without activating or exposing arguments', () => {
    const recipe = {
      id: 'offline-fixture',
      steps: [['open', 'https://example.test/?q={{query}}'], ['observe']],
    };
    const serialized = JSON.stringify(recipe);
    expect(
      runOfflineRecipeCommand(parseCommand(['recipe', 'lint', '-']), serialized),
    ).toMatchObject({ valid: true, steps: 2 });
    const input = path.join(home, 'import.json');
    fs.writeFileSync(input, serialized);
    expect(runOfflineRecipeCommand(parseCommand(['recipe', 'install', input]))).toMatchObject({
      status: 'candidate',
    });
    const dryRun = (values: string[]) =>
      runOfflineRecipeCommand(
        parseCommand(['recipe', 'validate', recipe.id, '--dry-run', ...values]),
      );
    expect(() => dryRun([])).toThrow(/query is required/);
    const result = dryRun(['query=private-search']);
    expect(result).toMatchObject({
      dryRun: true,
      requestDispatched: false,
      commands: ['open', 'observe'],
    });
    expect(JSON.stringify(result)).not.toContain('private-search');
    expect(fs.existsSync(savedRecipeFilePath(recipe.id, home))).toBe(false);
    expect(() => runOfflineRecipeCommand(parseCommand(['recipe', 'lint', 'unknown-id']))).toThrow(
      /Unknown learned skill or recipe/,
    );
  });

  it('exports without modifying an existing file and restores the previous active revision', () => {
    const id = 'offline-fixture';
    const file = path.join(home, 'import.json');
    const installAndActivate = (step: string) => {
      const definition = { id, steps: [[step]] };
      fs.writeFileSync(file, JSON.stringify(definition));
      runOfflineRecipeCommand(parseCommand(['recipe', 'install', file]));
      expect(activateRecipeCandidate(validateSavedRecipe(definition), home)).toBe(true);
    };
    installAndActivate('observe');
    installAndActivate('text');
    const target = path.join(home, 'out.json');
    const exportRecipe = parseCommand(['recipe', 'export', id, '--out', target]);
    runOfflineRecipeCommand(exportRecipe);
    expect(JSON.parse(fs.readFileSync(target, 'utf8')).steps).toEqual([['text']]);
    expect(() => runOfflineRecipeCommand(exportRecipe)).toThrow();
    expect(runOfflineRecipeCommand(parseCommand(['recipe', 'rollback', id]))).toMatchObject({
      status: 'active',
    });
    expect(JSON.parse(fs.readFileSync(savedRecipeFilePath(id, home), 'utf8')).steps).toEqual([
      ['observe'],
    ]);
  });

  it('records only after opt-in and persists command shapes instead of arguments', async () => {
    const browser = new BrowserTaskManager({
      storageDir: home,
      call: async () => ({ content: [] }),
    });
    const owner = 'browserpaw-cli:';
    const started = await browser.execute({ action: 'start', name: 'Record fixture' }, owner);
    const taskId = started.task!.id;
    expect(await browser.updateRecipeRecording(taskId, owner + taskId, 'observe')).toBeUndefined();
    await browser.updateRecipeRecording(taskId, owner + taskId, 'start');
    const secret = 'https://example.test/?token=private';
    const step = recordableRecipeStep(parseCommand(['open', secret, '--task', taskId]));
    expect(step).toBe('open');
    await browser.updateRecipeRecording(taskId, owner + taskId, step!);
    expect(recordableRecipeStep(parseCommand(['text', '42', '--task', taskId]))).toBeUndefined();
    expect(
      recordableRecipeStep(parseCommand(['fill', '42', 'password', '--task', taskId])),
    ).toBeUndefined();
    const trace = await browser.updateRecipeRecording(taskId, owner + taskId, 'read');
    expect(fs.readFileSync(taskLedgerFile(home), 'utf8')).not.toContain(secret);
    await browser.updateRecipeRecording(taskId, owner + taskId, 'clear');
    await browser.updateRecipeRecording(taskId, owner + taskId, 'screenshot');
    expect(trace).toEqual({ steps: ['open'] });
    expect(recordedRecipe('captured', trace!.steps)).toEqual({
      id: 'captured',
      steps: [['open', '--', '{{url_1}}']],
      inputs: { url_1: { type: 'string', required: true } },
    });
    expect(await browser.updateRecipeRecording(taskId, owner + taskId, 'read')).toBeUndefined();
  });
});
