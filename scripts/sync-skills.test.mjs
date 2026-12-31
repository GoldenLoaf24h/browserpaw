import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncSkills } from './sync-skills.mjs';

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-skill-sync-'));
  write(
    path.join(root, 'skills/browserpaw/SKILL.md'),
    '---\nname: browserpaw\ndescription: neutral skill\n---\n\n# BrowserPaw\n\n[Tools](references/tools.md)\n',
  );
  write(path.join(root, 'skills/browserpaw/references/tools.md'), '# Tools\n\nchrome_navigate\n');
  write(path.join(root, 'skills/browserpaw/scripts/doctor.mjs'), 'console.log("ok");\n');
  write(path.join(root, 'skills/browserpaw/assets/recipes/example.json'), '{"id":"x"}\n');
  write(path.join(root, 'package.json'), '{"version":"4.0.0"}\n');
  write(path.join(root, 'plugins/browserpaw/plugin.json'), '{"version":"4.0.0"}\n');
  write(
    path.join(root, 'plugins/browserpaw-claude/.claude-plugin/plugin.json'),
    '{"version":"4.0.0"}\n',
  );
  write(path.join(root, 'plugins/browserpaw-dsh/package.json'), '{"version":"4.0.0"}\n');
  write(path.join(root, 'plugins/browserpaw-hermes/plugin.yaml'), "version: '4.0.0'\n");
  write(path.join(root, 'scripts/templates/learned-index.mjs'), 'export const version = 1;\n');
  write(path.join(root, 'scripts/templates/agent-phase.mjs'), 'export const phase = 1;\n');
  return root;
}

const root = fixture();
try {
  assert.deepEqual(syncSkills(root).problems, []);
  for (const target of [
    'plugins/browserpaw/skills/browserpaw',
    'plugins/browserpaw-claude/skills/browserpaw',
    'plugins/browserpaw-dsh/skills/browserpaw',
    'plugins/browserpaw-hermes/skills/browserpaw',
  ]) {
    assert.equal(
      fs.readFileSync(path.join(root, target, 'SKILL.md'), 'utf8'),
      fs.readFileSync(path.join(root, 'skills/browserpaw/SKILL.md'), 'utf8'),
    );
    assert.equal(fs.existsSync(path.join(root, target, 'assets/recipes/example.json')), true);
  }
  assert.deepEqual(syncSkills(root, { check: true }).problems, []);

  for (const folder of ['plugins/browserpaw-claude/scripts', 'plugins/browserpaw-dsh']) {
    assert.deepEqual(
      fs.readFileSync(path.join(root, folder, 'agent-phase.mjs')),
      fs.readFileSync(path.join(root, 'scripts/templates/agent-phase.mjs')),
    );
  }
  const template = fs.readFileSync(path.join(root, 'scripts/templates/learned-index.mjs'));
  const claudeIndex = path.join(root, 'plugins/browserpaw-claude/scripts/learned-index.mjs');
  const dshIndex = path.join(root, 'plugins/browserpaw-dsh/learned-index.mjs');
  assert.deepEqual(fs.readFileSync(claudeIndex), template);
  assert.deepEqual(fs.readFileSync(dshIndex), template);
  fs.appendFileSync(claudeIndex, '// drift\n');
  assert.deepEqual(syncSkills(root, { check: true }).problems, [
    'learned-index: Content drift: plugins/browserpaw-claude/scripts/learned-index.mjs',
  ]);
  assert.deepEqual(syncSkills(root).problems, []);
  assert.deepEqual(fs.readFileSync(claudeIndex), template);

  const nativeSkill = path.join(root, 'app/native-server/dist/v5/skill/browserpaw');
  fs.mkdirSync(path.dirname(path.dirname(nativeSkill)), { recursive: true });
  syncSkills(root);
  assert.equal(fs.existsSync(path.join(nativeSkill, 'SKILL.md')), true);
  fs.appendFileSync(path.join(nativeSkill, 'SKILL.md'), 'drift\n');
  write(path.join(nativeSkill, 'orphan.md'), 'orphan\n');
  assert.match(syncSkills(root, { check: true }).problems.join('\n'), /native: Content drift/);
  assert.match(syncSkills(root, { check: true }).problems.join('\n'), /native: Orphan/);
  assert.deepEqual(syncSkills(root).problems, []);
  fs.rmSync(nativeSkill, { recursive: true, force: true });
  assert.match(syncSkills(root, { check: true }).problems.join('\n'), /native: Missing: SKILL\.md/);
  assert.deepEqual(syncSkills(root).problems, []);

  const portableSkill = path.join(root, 'plugins/browserpaw/skills/browserpaw/SKILL.md');
  fs.appendFileSync(portableSkill, 'drift\n');
  assert.match(syncSkills(root, { check: true }).problems.join('\n'), /Content drift: SKILL\.md/);
  write(path.join(root, 'plugins/browserpaw/skills/browserpaw/retired/orphan.md'), 'orphan\n');
  assert.match(
    syncSkills(root, { check: true }).problems.join('\n'),
    /Orphan: retired\/orphan\.md/,
  );
  write(path.join(root, 'plugins/browserpaw/skills/browserpaw/AGENTS.md'), 'internal\n');
  assert.match(syncSkills(root, { check: true }).problems.join('\n'), /Excluded: AGENTS\.md/);
  write(path.join(root, 'plugins/browserpaw/skills/browserpaw/.DS_Store'), 'junk\n');
  assert.match(syncSkills(root, { check: true }).problems.join('\n'), /Excluded: \.DS_Store/);
  fs.rmSync(path.join(root, 'plugins/browserpaw-claude/skills/browserpaw/scripts'), {
    recursive: true,
  });
  assert.match(syncSkills(root, { check: true }).problems.join('\n'), /Missing: scripts/);
  assert.deepEqual(syncSkills(root).problems, []);

  fs.appendFileSync(path.join(root, 'skills/browserpaw/references/tools.md'), 'Claude install\n');
  assert.throws(() => syncSkills(root, { check: true }), /client-specific leak/);
  fs.writeFileSync(
    path.join(root, 'skills/browserpaw/references/tools.md'),
    '# Tools\n\nchrome_navigate\nbrowserpaw_navigate\n',
  );
  assert.throws(() => syncSkills(root, { check: true }), /unavailable alias leak/);
  fs.writeFileSync(
    path.join(root, 'skills/browserpaw/references/tools.md'),
    '# Tools\n\nchrome_navigate\n',
  );

  fs.writeFileSync(
    path.join(root, 'skills/browserpaw/SKILL.md'),
    '---\nname: browserpaw\n---\n\n[Missing](references/missing.md)\n',
  );
  assert.throws(() => syncSkills(root, { check: true }), /Broken canonical reference/);

  const badVersionRoot = fixture();
  try {
    fs.writeFileSync(
      path.join(badVersionRoot, 'plugins/browserpaw/plugin.json'),
      '{"version":"3.0.0"}\n',
    );
    assert.throws(() => syncSkills(badVersionRoot, { check: true }), /does not match 4\.0\.0/);
  } finally {
    fs.rmSync(badVersionRoot, { recursive: true, force: true });
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

const linkRoot = fixture();
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-skill-outside-'));
try {
  write(path.join(outside, 'sentinel.txt'), 'untouched\n');
  const target = path.join(linkRoot, 'plugins/browserpaw/skills/browserpaw');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.symlinkSync(outside, target, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    console.log('[SKIP] target junction test requires platform link privileges');
  }
  if (fs.existsSync(target)) {
    assert.throws(() => syncSkills(linkRoot, { check: true }), /Symlink or junction forbidden/);
    assert.equal(fs.readFileSync(path.join(outside, 'sentinel.txt'), 'utf8'), 'untouched\n');
  }
} finally {
  fs.rmSync(linkRoot, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
}

const brokenLinkRoot = fixture();
try {
  const target = path.join(brokenLinkRoot, 'plugins/browserpaw/skills/browserpaw');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.symlinkSync(path.join(brokenLinkRoot, 'missing-target'), target, 'dir');
    assert.throws(
      () => syncSkills(brokenLinkRoot, { check: true }),
      /Symlink or junction forbidden/,
    );
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      console.log('[SKIP] broken symlink test requires platform link privileges');
    } else {
      throw error;
    }
  }
} finally {
  fs.rmSync(brokenLinkRoot, { recursive: true, force: true });
}

console.log('Skill synchronization regression passed.');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
assert.deepEqual(syncSkills(repoRoot, { check: true }).problems, []);
console.log('Repository skill mirrors are synchronized.');
