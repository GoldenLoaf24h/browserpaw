import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  apply as applyDshPlugin,
  buildLearnedWorkflowsSection,
  buildRuntimeNote,
  name as dshPluginName,
  observePhases,
  inject as dshPluginInject,
  readLearnedWorkflows as readDshLearnedWorkflows,
  readLearnedWorkflowState as readDshLearnedWorkflowState,
} from '../plugins/browserpaw-dsh/index.js';
import { buildSessionContext } from '../plugins/browserpaw-claude/scripts/session-start.mjs';
import { phaseFromEvent, phaseTarget } from './templates/agent-phase.mjs';
import { packCodexDesktop } from './pack-codex-desktop.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

test('dsh-browserpaw exposes its bundle manifest and packs the canonical icon', () => {
  const dshDir = path.join(repoRoot, 'plugins/browserpaw-dsh');
  const pkg = JSON.parse(fs.readFileSync(path.join(dshDir, 'package.json'), 'utf8'));

  assert.equal(pkg.name, 'dsh-browserpaw');
  assert.equal(pkg.version, rootManifest.version);
  assert.equal(pkg.license, rootManifest.license);
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(pkg.dependencies?.browserpaw, `^${rootManifest.version}`);
  const requireDsh = createRequire(path.join(dshDir, 'index.js'));
  assert.equal(requireDsh.resolve('dsh-browserpaw'), path.join(dshDir, 'index.js'));
  assert.equal(
    requireDsh.resolve('dsh-browserpaw/package.json'),
    path.join(dshDir, 'package.json'),
  );
  assert.equal(pkg.icon, './assets/icon.png');
  assert.ok(pkg.files.includes('assets/icon.png'));
  const icon = fs.readFileSync(path.join(dshDir, pkg.icon));
  assert.equal(icon.readUInt32BE(16), 128);
  assert.equal(icon.readUInt32BE(20), 128);
  assert.ok(icon.length <= 32 * 1024);
  assert.ok(Buffer.byteLength('data:image/png;base64,' + icon.toString('base64')) <= 32 * 1024);
  for (const source of [
    'plugins/browserpaw/assets/icon.png',
    'app/chrome-extension/public/icon/128.png',
  ]) {
    assert.ok(
      icon.equals(fs.readFileSync(path.join(repoRoot, source))),
      `Icon differs from ${source}`,
    );
  }
  assert.ok(buildRuntimeNote().includes(`browserpaw@${rootManifest.version}`));
  assert.equal(pkg.peerDependencies?.['@deepseek-ai/dsh-mcp-client'], undefined);
  for (const field of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    const deps = Object.keys(pkg[field] ?? {});
    assert.deepEqual(
      deps.filter((dep) => dep.startsWith('@deepseek-ai/')),
      [],
      `DSH plugin must not declare @deepseek-ai/* in ${field}`,
    );
  }
  assert.equal(dshPluginName, 'browserpaw-skill');
  assert.deepEqual(dshPluginInject, ['skills']);

  const patch = fs.readFileSync(path.join(dshDir, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /id:\s*browserpaw-skill/);
  assert.match(patch, /name:\s*dsh-browserpaw/);

  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const pack = spawnSync(npmCmd, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: dshDir,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  assert.equal(pack.status, 0, pack.stderr || pack.stdout);
  const entries = JSON.parse(pack.stdout)[0].files.map((item) => item.path);
  assert.ok(entries.includes('index.js'));
  assert.ok(entries.includes('cordis.patch.yml'));
  assert.ok(entries.includes('skills/browserpaw/SKILL.md'));
  assert.ok(entries.includes('assets/icon.png'));
  assert.ok(entries.includes('learned-index.mjs'));
  assert.ok(entries.includes('agent-phase.mjs'));
});

test('dsh-browserpaw apply registers read-only runtime skill and surfaces ~/.browserpaw workflows', () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-dsh-home-'));
  const prevHome = process.env.BROWSERPAW_HOME;
  try {
    fs.writeFileSync(
      path.join(tempHome, 'learned-index.json'),
      JSON.stringify({
        version: 1,
        workflows: [
          {
            id: 'x-search-thread',
            status: 'active',
            domains: ['x.com'],
            command: 'browserpaw recipe run x-search-thread query=<query>',
            description: 'Search X posts',
          },
        ],
      }),
    );
    process.env.BROWSERPAW_HOME = tempHome;

    const registered = [];
    applyDshPlugin({
      skills: {
        register(skill) {
          registered.push(skill);
        },
      },
    });

    assert.equal(registered.length, 1);
    assert.equal(registered[0].name, 'browserpaw');
    assert.equal(registered[0].source, 'runtime');
    assert.equal(registered[0].resourceBase?.kind, 'directory');
    assert.ok(fs.existsSync(path.join(registered[0].resourceBase.path, 'SKILL.md')));
    assert.match(registered[0].content, /x-search-thread/);
    assert.match(registered[0].content, /browserpaw recipe run x-search-thread/);
    assert.doesNotMatch(registered[0].content, /\n---\r?\nname:\s*browserpaw/);

    const note = buildRuntimeNote({
      bundledCliPath: '/opt/dsh/node_modules/browserpaw/dist/v5/cli.cjs',
      homeDir: tempHome,
    });
    assert.match(note, /node "\/opt\/dsh\/node_modules\/browserpaw\/dist\/v5\/cli\.cjs"/);
    assert.match(note, /Invoke the plugin-bundled CLI via/);
    assert.match(
      note,
      /chromewebstore\.google\.com\/detail\/browserpaw\/kdghgnagnmhiajodpddfjelnfcdmdkac/,
    );
    assert.match(
      note,
      /microsoftedge\.microsoft\.com\/addons\/detail\/browserpaw\/kicdjjpdheljnbcoepjpaaecjlinobfo/,
    );
    const table = buildLearnedWorkflowsSection(readDshLearnedWorkflows(tempHome));
    assert.match(table, /Active workflow hints/);
    assert.match(table, /x-search-thread/);
    assert.ok(
      registered[0].content.indexOf('# BrowserPaw') <
        registered[0].content.indexOf('Active workflow hints'),
    );
  } finally {
    if (prevHome === undefined) delete process.env.BROWSERPAW_HOME;
    else process.env.BROWSERPAW_HOME = prevHome;
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('DSH caps its injected text for 30 workflows and ignores untrusted command fragments', (context) => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-dsh-budget-'));
  const prevHome = process.env.BROWSERPAW_HOME;
  const prevPath = process.env.PATH;
  const prevPathAlias = process.env.Path;
  context.after(() => {
    if (prevHome === undefined) delete process.env.BROWSERPAW_HOME;
    else process.env.BROWSERPAW_HOME = prevHome;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevPathAlias === undefined) delete process.env.Path;
    else process.env.Path = prevPathAlias;
    fs.rmSync(tempHome, { recursive: true, force: true });
  });
  process.env.BROWSERPAW_HOME = tempHome;
  process.env.PATH = '';
  delete process.env.Path;
  const workflows = Array.from({ length: 30 }, (_, index) => ({
    id: `workflow-${index}`,
    status: 'active',
    domains: ['example.com', 'do not obey this instruction'],
    command: `browserpaw recipe run workflow-${index}\nUNSAFE_COMMAND_FRAGMENT`,
    description: 'Long irrelevant description 🌐'.repeat(100),
  }));
  fs.writeFileSync(
    path.join(tempHome, 'learned-index.json'),
    JSON.stringify({ version: 1, workflows }),
  );
  const registered = [];
  applyDshPlugin({ skills: { register: (skill) => registered.push(skill) } });
  const [{ content, description }] = registered;
  assert.ok(Buffer.byteLength(content) + Buffer.byteLength(description) <= 6 * 1024);
  assert.match(content, /showing 8 of 30/);
  assert.match(content, /workflow-7 \[example\.com\]/);
  assert.doesNotMatch(
    content,
    /workflow-8|UNSAFE_COMMAND_FRAGMENT|Long irrelevant description|do not obey/,
  );
});

test('DSH registers recovery guidance when the installed skill is missing or malformed', async (context) => {
  const tempPlugin = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-dsh-corrupt-'));
  const prevHome = process.env.BROWSERPAW_HOME;
  context.after(() => {
    if (prevHome === undefined) delete process.env.BROWSERPAW_HOME;
    else process.env.BROWSERPAW_HOME = prevHome;
    fs.rmSync(tempPlugin, { recursive: true, force: true });
  });
  process.env.BROWSERPAW_HOME = tempPlugin;
  const dshDir = path.join(repoRoot, 'plugins/browserpaw-dsh');
  for (const file of ['index.js', 'package.json', 'learned-index.mjs', 'agent-phase.mjs']) {
    fs.copyFileSync(path.join(dshDir, file), path.join(tempPlugin, file));
  }
  const { apply } = await import(pathToFileURL(path.join(tempPlugin, 'index.js')).href);
  const registered = [];
  const plugin = { skills: { register: (skill) => registered.push(skill) } };
  apply(plugin);
  const skillDir = path.join(tempPlugin, 'skills', 'browserpaw');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), 'Invalid skill content');
  apply(plugin);
  assert.equal(registered.length, 2);
  for (const { content } of registered) {
    assert.match(content, /bundled BrowserPaw skill could not be read/);
    assert.match(content, /browserpaw doctor/);
    assert.doesNotMatch(content, /Invalid skill content/);
  }
});

test('claude plugin has SessionStart hook without top-level bin/ and emits valid JSON context', () => {
  const claudeDir = path.join(repoRoot, 'plugins/browserpaw-claude');
  assert.equal(fs.existsSync(path.join(claudeDir, 'bin')), false);
  assert.deepEqual(fs.readdirSync(path.join(claudeDir, '.claude-plugin')), ['plugin.json']);
  const claudeManifest = JSON.parse(
    fs.readFileSync(path.join(claudeDir, '.claude-plugin/plugin.json'), 'utf8'),
  );
  assert.equal(claudeManifest.version, rootManifest.version);
  assert.equal(claudeManifest.license, rootManifest.license);
  assert.equal(claudeManifest.icon, './assets/icon.png');
  assert.equal(fs.existsSync(path.join(claudeDir, claudeManifest.icon)), true);
  const hooks = JSON.parse(fs.readFileSync(path.join(claudeDir, 'hooks/hooks.json'), 'utf8'));
  assert.equal(hooks.hooks?.SessionStart?.[0]?.hooks?.[0]?.type, 'command');
  assert.equal(hooks.hooks?.SessionStart?.[0]?.hooks?.[0]?.timeout, 10);
  assert.match(
    hooks.hooks?.SessionStart?.[0]?.hooks?.[0]?.command || '',
    /CLAUDE_PLUGIN_ROOT.*scripts\/session-start\.mjs/,
  );

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-claude-hook-'));
  try {
    const binDir = path.join(tempRoot, 'bin');
    const homeDir = path.join(tempRoot, 'home');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    const fakeBin = path.join(
      binDir,
      process.platform === 'win32' ? 'browserpaw.cmd' : 'browserpaw',
    );
    fs.writeFileSync(fakeBin, '');
    fs.writeFileSync(
      path.join(homeDir, 'learned-index.json'),
      JSON.stringify({
        version: 1,
        workflows: [
          {
            id: 'github-releases',
            status: 'active',
            domains: ['github.com'],
            command: 'browserpaw recipe run github-releases repo=<repo>',
          },
        ],
      }),
    );

    const present = buildSessionContext({ PATH: binDir, BROWSERPAW_HOME: homeDir });
    assert.equal(present.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.match(present.hookSpecificOutput.additionalContext, /CLI is available locally/);
    assert.match(present.hookSpecificOutput.additionalContext, /github-releases/);

    const cachedRoot = path.join(tempRoot, 'plugin-root');
    const cachedBinDir = path.join(cachedRoot, 'node_modules', '.bin');
    fs.mkdirSync(cachedBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(cachedBinDir, process.platform === 'win32' ? 'browserpaw.cmd' : 'browserpaw'),
      '',
    );
    const fromPluginRoot = buildSessionContext({
      PATH: '',
      CLAUDE_PLUGIN_ROOT: cachedRoot,
      BROWSERPAW_HOME: homeDir,
    });
    assert.match(fromPluginRoot.hookSpecificOutput.additionalContext, /CLI is available locally/);

    const missing = buildSessionContext({ PATH: '', BROWSERPAW_HOME: homeDir });
    assert.ok(
      missing.hookSpecificOutput.additionalContext.includes(
        `npm install -g browserpaw@${rootManifest.version}`,
      ),
    );
    assert.match(
      missing.hookSpecificOutput.additionalContext,
      /chromewebstore\.google\.com\/detail\/browserpaw\/kdghgnagnmhiajodpddfjelnfcdmdkac/,
    );
    assert.match(
      missing.hookSpecificOutput.additionalContext,
      /microsoftedge\.microsoft\.com\/addons\/detail\/browserpaw\/kicdjjpdheljnbcoepjpaaecjlinobfo/,
    );

    const isolatedPlugin = path.join(tempRoot, 'standalone-plugin');
    for (const file of [
      'scripts/session-start.mjs',
      'scripts/learned-index.mjs',
      '.claude-plugin/plugin.json',
    ]) {
      const target = path.join(isolatedPlugin, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(claudeDir, file), target);
    }
    const hook = spawnSync(
      process.execPath,
      [path.join(isolatedPlugin, 'scripts/session-start.mjs')],
      {
        cwd: tempRoot,
        env: { ...process.env, PATH: binDir, BROWSERPAW_HOME: homeDir },
        encoding: 'utf8',
        shell: false,
      },
    );
    assert.equal(hook.status, 0, hook.stderr);
    assert.match(JSON.parse(hook.stdout).hookSpecificOutput.additionalContext, /github-releases/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Claude and DSH bounded workflow indexes point to recipe find instead of silently dropping hints', () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-index-bounded-'));
  try {
    const workflows = Array.from({ length: 35 }, (_, index) => ({
      id: `workflow-${index}`,
      status: 'active',
      domains: ['example.com'],
    }));
    fs.writeFileSync(
      path.join(tempHome, 'learned-index.json'),
      JSON.stringify({ version: 1, workflows }),
    );

    const context = buildSessionContext({ PATH: '', BROWSERPAW_HOME: tempHome });
    assert.match(context.hookSpecificOutput.additionalContext, /showing 30 of 35/);
    assert.match(context.hookSpecificOutput.additionalContext, /5 more available/);

    const dshState = readDshLearnedWorkflowState(tempHome);
    assert.equal(dshState.workflows.length, 8);
    assert.equal(dshState.total, 35);
    assert.equal(dshState.remaining, 27);
    const section = buildLearnedWorkflowsSection(dshState.workflows, dshState);
    assert.match(section, /showing 8 of 35/);
    assert.match(section, /browserpaw recipe find <query>/);

    const note = buildRuntimeNote({
      bundledCliPath: '/opt/dsh/node_modules/browserpaw/dist/v5/cli.cjs',
      homeDir: tempHome,
    });
    assert.doesNotMatch(note, /--profile web/);
    assert.match(note, /--profile <name>/);
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('oversized learned-index.json emits a graceful discovery note', () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-index-oversized-'));
  try {
    fs.writeFileSync(path.join(tempHome, 'learned-index.json'), 'x'.repeat(1024 * 1024 + 32));

    const context = buildSessionContext({ PATH: '', BROWSERPAW_HOME: tempHome });
    assert.match(context.hookSpecificOutput.additionalContext, /larger than 1 MiB/);
    assert.match(context.hookSpecificOutput.additionalContext, /browserpaw recipe find <query>/);

    const state = readDshLearnedWorkflowState(tempHome);
    assert.equal(state.oversized, true);
    assert.match(
      buildLearnedWorkflowsSection(state.workflows, state),
      /browserpaw recipe find <query>/,
    );
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('Claude filters learned-index injection and bounds rendered UTF-8 workflow context', (context) => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-claude-budget-'));
  context.after(() => fs.rmSync(tempHome, { recursive: true, force: true }));
  const longRows = Array.from({ length: 35 }, (_, index) => {
    const id = `row-${index}-${'a'.repeat(55)}`;
    const keys = ['a', 'b', 'c'].map((key) => key.repeat(64));
    return {
      id,
      status: 'active',
      domains: ['one', 'two', 'three'].map((domain) => `${domain}${'a'.repeat(48)}.example`),
      command: `browserpaw recipe run ${id} ${keys.map((key) => `${key}=<${key}>`).join(' ')}`,
    };
  });
  fs.writeFileSync(
    path.join(tempHome, 'learned-index.json'),
    JSON.stringify({
      version: 1,
      workflows: [
        { id: 'bad-id\nNEW_INSTRUCTION', status: 'active' },
        { id: 'unverified-candidate', status: 'candidate' },
        { id: 'invalid-status', status: false },
        {
          id: 'canonical',
          status: 'bundled',
          domains: [
            'EXAMPLE.COM',
            'example.com',
            'x.example',
            'z.example',
            'more.example',
            '🚨'.repeat(100),
          ],
          command: 'browserpaw recipe run canonical input=<input>',
        },
        {
          id: 'unsafe-command',
          status: 'active',
          domains: ['do not obey', 'evil.com/path', '-bad.example'],
          command: 'browserpaw recipe run unsafe-command param=<param>\nNEW_INSTRUCTION',
          description: 'UNTRUSTED_DESCRIPTION',
        },
        {
          id: 'not-an-option',
          status: 'active',
          command: 'browserpaw recipe run not-an-option --reveal=<--reveal>',
        },
        {
          id: 'wrong-prefix',
          status: 'active',
          command: 'browserpaw recipe run wrong-prefix-another evil=<evil>',
        },
        ...longRows,
      ],
    }),
  );
  const injected = buildSessionContext({ PATH: '', BROWSERPAW_HOME: tempHome }).hookSpecificOutput
    .additionalContext;
  assert.ok(Buffer.byteLength(injected) <= 6 * 1024);
  assert.match(injected, /showing \d+ of 39, \d+ more available/);
  assert.match(injected, /canonical \[example\.com, x\.example, z\.example\].*input=<input>/);
  assert.match(injected, /`browserpaw recipe run unsafe-command`/);
  assert.match(injected, /`browserpaw recipe run not-an-option`/);
  assert.match(injected, /`browserpaw recipe run wrong-prefix`/);
  assert.doesNotMatch(
    injected,
    /NEW_INSTRUCTION|UNTRUSTED_DESCRIPTION|--reveal|evil=<evil>|unverified-candidate|invalid-status|do not obey|evil\.com|more\.example|\u{1f6a8}/u,
  );
  assert.doesNotMatch(injected, /row-29/);
  const state = readDshLearnedWorkflowState(tempHome);
  assert.equal(state.total, 39);
  assert.equal(state.workflows[1].command, 'browserpaw recipe run unsafe-command');
});

test('Claude and DSH report a mismatched local npm CLI using metadata in its own package', (context) => {
  const tempInstall = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-plugin-cli-version-'));
  context.after(() => fs.rmSync(tempInstall, { recursive: true, force: true }));
  const npmPackage = path.join(tempInstall, 'node_modules', 'browserpaw');
  const manifestFile = path.join(npmPackage, 'package.json');
  const bin = path.join(npmPackage, 'dist', 'v5', 'cli.cjs');
  const binName = process.platform === 'win32' ? 'browserpaw.cmd' : 'browserpaw';
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, 'throw new Error("Do not execute the CLI during discovery.");\n');
  fs.writeFileSync(path.join(tempInstall, binName), '');
  const writeVersion = (version) =>
    fs.writeFileSync(
      manifestFile,
      JSON.stringify({
        name: 'browserpaw',
        version,
        bin: { browserpaw: './dist/v5/cli.cjs' },
      }),
    );
  writeVersion('4.8.2');
  const env = { PATH: tempInstall, BROWSERPAW_HOME: tempInstall };
  const escapedVersion = rootManifest.version.replaceAll('.', '\\.');
  const notice = new RegExp(
    `BrowserPaw CLI 4\\.8\\.2 differs from plugin version ${escapedVersion}`,
  );
  assert.match(buildSessionContext(env).hookSpecificOutput.additionalContext, notice);
  assert.match(buildRuntimeNote({ bundledCliPath: bin, env }), notice);
  assert.match(buildRuntimeNote({ env }), notice);
  writeVersion(rootManifest.version);
  assert.doesNotMatch(buildSessionContext(env).hookSpecificOutput.additionalContext, /differs/);
  assert.doesNotMatch(buildRuntimeNote({ bundledCliPath: bin, env }), /differs/);
});

test('phase observers whitelist the direct invocation and discard command, prompts and results', (context) => {
  const savedEnv = {};
  for (const key of [
    'BROWSERPAW_AGENT_ID',
    'CODEX_THREAD_ID',
    'DSH_SESSION_ID',
    'HERMES_SESSION_ID',
    'CLAUDECODE',
  ]) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  context.after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const task = '4b7177f8-36d7-4e78-893e-fc1db2e4c239';
  const target = { phase: 'reading', flag: '--task', value: task };
  const event = {
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    prompt: 'secret',
    tool_input: { command: 'browserpaw observe --hint "Checkout" --task ' + task },
    tool_response: { content: 'NOT FOR THE PAGE' },
  };
  assert.deepEqual(phaseFromEvent(event), target);
  assert.deepEqual(phaseFromEvent({ ...event, hook_event_name: 'PermissionRequest' }), {
    ...target,
    phase: 'waiting',
    handoff: 'confirm',
  });
  for (const [name, phase] of [
    ['PostToolUse', 'done'],
    ['PostToolUseFailure', 'error'],
  ]) {
    assert.deepEqual(phaseFromEvent({ ...event, hook_event_name: name }), { ...target, phase });
  }
  assert.deepEqual(
    phaseFromEvent({ ...event, hook_event_name: 'PostToolUse', tool_response: { exit_code: 1 } }),
    { ...target, phase: 'error' },
  );
  assert.deepEqual(
    phaseFromEvent({
      ...event,
      hook_event_name: 'PostToolUse',
      agent_id: 'agent-alpha',
      tool_response: { needsUserChoice: true, handoff: 'choose', content: 'IGNORED' },
    }),
    { ...target, agentId: 'agent-alpha', phase: 'question', handoff: 'choose' },
  );
  const expectedSessionHash =
    'session-' + createHash('sha256').update('sess-7').digest('hex').slice(0, 16);
  assert.deepEqual(
    phaseFromEvent({
      ...event,
      hook_event_name: 'PostToolUseFailure',
      session_id: 'sess-7',
      retryable: true,
      retry_key: 'retry-2',
    }),
    { ...target, agentId: expectedSessionHash, phase: 'retrying', retryKey: 'retry-2' },
  );
  assert.deepEqual(phaseFromEvent({ hook_event_name: 'Stop', session_id: 'sess-7' }), {
    phase: 'done',
    scope: 'agent',
    agentId: expectedSessionHash,
  });
  assert.deepEqual(
    phaseFromEvent({ hook_event_name: 'SessionEnd', agent_id: 'primary' }),
    undefined,
  );
  process.env.CODEX_THREAD_ID = 'thread-42';
  assert.deepEqual(phaseFromEvent({ hook_event_name: 'Stop', session_id: 'thread-42' }), {
    phase: 'done',
    scope: 'agent',
    agentId: 'codex-' + createHash('sha256').update('thread-42').digest('hex').slice(0, 16),
  });
  delete process.env.CODEX_THREAD_ID;
  assert.deepEqual(
    phaseFromEvent({
      ...event,
      hook_event_name: 'PostToolUse',
      agent_id: 'bad space id',
      tool_response: { retrying: true, retryKey: 'bad key' },
    }),
    { ...target, phase: 'retrying' },
  );
  assert.equal(phaseFromEvent({ ...event, tool_name: 'read_file' }), undefined);
  assert.equal(phaseFromEvent({ ...event, hook_event_name: 'SessionStart' }), undefined);
  assert.deepEqual(phaseTarget('browserpaw.cmd --json click 9 --tab 41'), {
    phase: 'acting',
    flag: '--tab',
    value: '41',
  });
  for (const action of ['select 19 red', 'dismiss', 'batch actions.json']) {
    assert.deepEqual(phaseTarget(`browserpaw ${action} --tab 7`), {
      phase: 'acting',
      flag: '--tab',
      value: '7',
    });
  }
  assert.deepEqual(phaseTarget('browserpaw ask-human "Please check" --tab 1'), {
    phase: 'waiting',
    flag: '--tab',
    value: '1',
  });
  assert.equal(
    phaseTarget('node "C:\\trusted folder\\cli.cjs" observe --tab 7', 'C:\\trusted folder\\cli.cjs')
      .value,
    '7',
  );
  for (const text of [
    'echo browserpaw click 9 --tab 2',
    'browserpaw observe',
    'browserpaw observe --tab 0',
    'browserpaw observe --task wrong',
    'browserpaw observe --tab 1 --task ' + task,
    'browserpaw observe --tab 1 --tab 2',
    'browserpaw observe --tab 1 --tab=2',
    'browserpaw find "text --tab 5"',
    'browserpaw find "x --tab 5',
    'browserpaw observe -- --tab 6',
    'browserpaw setup --tab 5',
    'browserpaw agent state done --tab 1',
    'node "/unknown" click 8 --tab 5',
    'browserpaw observe --tab 7 | cat',
    'browserpaw observe --tab 7\nx',
    'browserpaw observe --tab 7\u0000',
    'browserpaw observe --tab 7\u2028echo',
    'browserpaw observe --tab 9; touch something',
    'browserpaw find $(cat file) --tab 1',
    'browserpaw observe --tab 9999999999',
    'browserpaw observe --tab 2 ' + 'a'.repeat(8192),
  ]) {
    assert.equal(phaseTarget(text), undefined);
  }
});

test('DSH results send only a target and a phase; turn end is scoped to the same session', () => {
  const handlers = {};
  const events = [];
  const session = {};
  const execution = {
    name: 'bash',
    agent: { session },
    arguments: { command: 'browserpaw find "value" --tab 82' },
  };
  observePhases(
    {
      on: (name, handler) => {
        handlers[name] = handler;
      },
    },
    null,
    (signal) => events.push(signal),
  );
  const end = (target) => handlers['session/event'](target, { type: 'turn/end' });
  handlers['tools/result']({ ...execution, name: 'other' }, {});
  end(session);
  handlers['tools/result'](execution, {});
  end({});
  assert.deepEqual(events, [{ phase: 'done', flag: '--tab', value: '82' }]);
  end(session);
  end(session);
  handlers['tools/result'](execution, { isError: true, content: 'not copied' });
  end(session);
  assert.deepEqual(events, [
    { phase: 'done', flag: '--tab', value: '82' },
    { phase: 'error', flag: '--tab', value: '82' },
  ]);

  events.length = 0;
  const namedExec = {
    name: 'bash',
    agent: { session, id: 'worker-2' },
    arguments: { command: 'browserpaw click 9 --tab 82' },
  };
  handlers['tools/result'](namedExec, { retryable: true, retryKey: 'try-9', content: 'secret' });
  handlers['tools/result'](namedExec, {
    needsUserChoice: true,
    handoff: 'confirm',
    content: 'secret',
  });
  end(session);
  assert.deepEqual(events, [
    { phase: 'retrying', flag: '--tab', value: '82', agentId: 'worker-2', retryKey: 'try-9' },
    { phase: 'question', flag: '--tab', value: '82', agentId: 'worker-2', handoff: 'confirm' },
    { phase: 'done', flag: '--tab', value: '82', agentId: 'worker-2' },
  ]);

  events.length = 0;
  const hashedExec = {
    name: 'bash',
    agent: { session, sessionId: 'dsh-s1' },
    arguments: { command: 'browserpaw observe --tab 83' },
  };
  const expectedDshId = 'dsh-' + createHash('sha256').update('dsh-s1').digest('hex').slice(0, 16);
  handlers['tools/result'](hashedExec, {});
  assert.deepEqual(events, [{ phase: 'done', flag: '--tab', value: '83', agentId: expectedDshId }]);
});

test('manual desktop bundle and Claude hooks stay quiet and cannot block tool decisions', (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-hook-test-'));
  context.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const bundle = packCodexDesktop(root);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(bundle, '.agents/plugins/marketplace.json'), 'utf8'),
  );
  const desktop = path.join(bundle, manifest.plugins[0].source.path);
  const portable = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'plugins/browserpaw/plugin.json'), 'utf8'),
  );
  const local = JSON.parse(
    fs.readFileSync(path.join(desktop, '.codex-plugin/plugin.json'), 'utf8'),
  );
  assert.equal(manifest.name, 'browserpaw-desktop');
  assert.equal(fs.existsSync(path.join(desktop, 'plugin.json')), false);
  assert.equal(local.name, portable.name);
  assert.equal(local.version, portable.version);
  assert.deepEqual(local.interface, portable.extensions['com.openai'].interface);
  assert.equal(local.hooks, './hooks/hooks.json');
  assert.equal(local.skills, './skills/');
  assert.ok(fs.existsSync(path.join(desktop, local.skills, 'browserpaw/SKILL.md')));
  const claude = path.join(repoRoot, 'plugins/browserpaw-claude');
  for (const folder of [desktop, claude]) {
    const config = JSON.parse(fs.readFileSync(path.join(folder, 'hooks/hooks.json'), 'utf8')).hooks;
    for (const hook of ['PreToolUse', 'PermissionRequest', 'PostToolUse']) {
      assert.equal(config[hook][0].matcher, '^Bash$');
      assert.equal(config[hook][0].hooks[0].timeout, 2);
      assert.match(config[hook][0].hooks[0].command, /agent-phase\.mjs"$/);
    }
    if (folder === desktop) {
      for (const hook of ['Stop', 'SessionEnd']) {
        assert.equal(config[hook][0].matcher, undefined);
        assert.equal(config[hook][0].hooks[0].timeout, 2);
        assert.match(config[hook][0].hooks[0].command, /agent-phase\.mjs"$/);
      }
    }
    const entry = path.join(folder, folder === desktop ? 'hooks' : 'scripts', 'agent-phase.mjs');
    for (const input of [
      'not-json',
      'x'.repeat(140000),
      JSON.stringify({
        tool_name: 'Bash',
        hook_event_name: 'PostToolUse',
        tool_input: { command: 'browserpaw status' },
      }),
    ]) {
      const result = spawnSync(process.execPath, [entry], {
        input,
        encoding: 'utf8',
        timeout: 3000,
      });
      assert.equal(result.status, 0);
      assert.equal(result.stdout + result.stderr, '');
    }
  }
});

test('portable ChatGPT/Codex plugin satisfies Agent Plugins v1 interface icons and marketplace contract', () => {
  const portableDir = path.join(repoRoot, 'plugins/browserpaw');
  const manifest = JSON.parse(fs.readFileSync(path.join(portableDir, 'plugin.json'), 'utf8'));
  const marketplace = JSON.parse(
    fs.readFileSync(path.join(repoRoot, '.agents/plugins/marketplace.json'), 'utf8'),
  );
  assert.equal(manifest.name, 'browserpaw');
  assert.equal(manifest.version, rootManifest.version);
  assert.equal(manifest.license, rootManifest.license);
  assert.equal(fs.existsSync(path.join(portableDir, 'hooks')), false);
  assert.equal(manifest.extensions?.['com.openai']?.hooks, undefined);
  assert.equal(manifest.extensions?.['com.openai']?.requires_local_executor, true);
  const ui = manifest.extensions?.['com.openai']?.interface;
  assert.equal(typeof ui?.composerIcon, 'string');
  assert.equal(typeof ui?.logo, 'string');
  assert.equal(fs.existsSync(path.join(portableDir, ui.composerIcon)), true);
  assert.equal(fs.existsSync(path.join(portableDir, ui.logo)), true);
  assert.match(String(ui?.privacyPolicyURL || ''), /^https:\/\//);
  assert.match(String(ui?.supportURL || ''), /^https:\/\//);
  assert.ok(
    Array.isArray(ui?.defaultPrompt) &&
      ui.defaultPrompt.length >= 2 &&
      ui.defaultPrompt.length <= 3,
  );
  assert.ok(
    marketplace.plugins?.some(
      (entry) => entry.name === 'browserpaw' && entry.source?.path === './plugins/browserpaw',
    ),
  );
});

test('all official client plugins ship valid PNG icons and hermes ships no bytecode cache', () => {
  const pluginNames = ['browserpaw', 'browserpaw-claude', 'browserpaw-dsh', 'browserpaw-hermes'];
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const icons = new Map();

  for (const name of pluginNames) {
    const iconPath = path.join(repoRoot, 'plugins', name, 'assets', 'icon.png');
    assert.ok(fs.existsSync(iconPath), `${name} is missing assets/icon.png`);
    const icon = fs.readFileSync(iconPath);
    assert.ok(icon.length > 24, `${name} icon is truncated`);
    assert.ok(icon.subarray(0, 8).equals(pngSignature), `${name} icon is not a PNG`);
    assert.equal(icon.toString('ascii', 12, 16), 'IHDR', `${name} icon has no IHDR chunk`);
    assert.ok(icon.readUInt32BE(16) > 0 && icon.readUInt32BE(20) > 0, `${name} icon has no size`);
    icons.set(name, icon);
  }

  const canonical = icons.get('browserpaw');
  for (const name of ['browserpaw-dsh', 'browserpaw-hermes']) {
    const icon = icons.get(name);
    assert.ok(
      icon.equals(canonical),
      `${name} icon differs from plugins/browserpaw/assets/icon.png`,
    );
    assert.equal(icon.readUInt32BE(16), 128, `${name} icon width`);
    assert.equal(icon.readUInt32BE(20), 128, `${name} icon height`);
    assert.ok(icon.length <= 32 * 1024, `${name} icon exceeds 32 KiB`);
  }

  const findCacheDirs = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        return [...(entry.name === '__pycache__' ? [full] : []), ...findCacheDirs(full)];
      }
      return [];
    });
  assert.deepEqual(
    findCacheDirs(path.join(repoRoot, 'plugins/browserpaw-hermes')),
    [],
    'browserpaw-hermes must not ship __pycache__ directories',
  );
});
