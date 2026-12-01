import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  apply as applyDshPlugin,
  buildLearnedWorkflowsSection,
  buildRuntimeNote,
  name as dshPluginName,
  inject as dshPluginInject,
  readLearnedWorkflows as readDshLearnedWorkflows,
  readLearnedWorkflowState as readDshLearnedWorkflowState,
} from '../plugins/browserpaw-dsh/index.js';
import { buildSessionContext } from '../plugins/browserpaw-claude/scripts/session-start.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

test('dsh-browserpaw manifest declares bundle patch, browserpaw dependency, and pack files', () => {
  const dshDir = path.join(repoRoot, 'plugins/browserpaw-dsh');
  const pkg = JSON.parse(fs.readFileSync(path.join(dshDir, 'package.json'), 'utf8'));

  assert.equal(pkg.name, 'dsh-browserpaw');
  assert.equal(pkg.version, rootManifest.version);
  assert.equal(pkg.license, rootManifest.license);
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(pkg.dependencies?.browserpaw, `^${rootManifest.version}`);
  assert.ok(buildRuntimeNote().includes(`browserpaw@${rootManifest.version}`));
  assert.equal(pkg.peerDependencies?.['@deepseek-ai/dsh-mcp-client'], undefined);
  assert.equal(dshPluginName, 'browserpaw-skill');
  assert.deepEqual(dshPluginInject, ['skills']);

  const patch = fs.readFileSync(path.join(dshDir, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /id:\s*browserpaw-skill/);
  assert.match(patch, /name:\s*dsh-browserpaw/);

  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const pack = spawnSync(npmCmd, ['pack', '--dry-run', '--json'], {
    cwd: dshDir,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  assert.equal(pack.status, 0, pack.stderr || pack.stdout);
  const entries = JSON.parse(pack.stdout)[0].files.map((item) => item.path);
  assert.ok(entries.includes('index.js'));
  assert.ok(entries.includes('cordis.patch.yml'));
  assert.ok(entries.includes('skills/browserpaw/SKILL.md'));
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
  context.after(() => {
    if (prevHome === undefined) delete process.env.BROWSERPAW_HOME;
    else process.env.BROWSERPAW_HOME = prevHome;
    fs.rmSync(tempHome, { recursive: true, force: true });
  });
  process.env.BROWSERPAW_HOME = tempHome;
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
  for (const file of ['index.js', 'package.json']) {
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
    assert.match(present.hookSpecificOutput.additionalContext, /CLI is available at/);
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
    assert.match(fromPluginRoot.hookSpecificOutput.additionalContext, /CLI is available at/);

    const missing = buildSessionContext({ PATH: '', BROWSERPAW_HOME: homeDir });
    assert.ok(
      missing.hookSpecificOutput.additionalContext.includes(
        `npm install -g browserpaw@${rootManifest.version}`,
      ),
    );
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
