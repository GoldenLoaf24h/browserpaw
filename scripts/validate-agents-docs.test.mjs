import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const VALIDATOR_PATH = fileURLToPath(new URL('./validate-agents-docs.mjs', import.meta.url));

function runValidator(cwd) {
  return spawnSync(process.execPath, [VALIDATOR_PATH], { cwd, encoding: 'utf8' });
}

test('passes for concise root AGENTS.md and ignores excluded archive/research/plugin dirs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-agents-valid-'));
  try {
    fs.writeFileSync(
      path.join(root, 'AGENTS.md'),
      '# browserpaw\n\n- Keep root guidance minimal and judgment-only.\n',
      'utf8',
    );
    const excluded = [
      'research',
      'releases',
      'docs/archive',
      '.artifacts',
      'skills/browserpaw',
      'plugins/browserpaw',
    ];
    for (const rel of excluded) {
      fs.mkdirSync(path.join(root, rel), { recursive: true });
      fs.writeFileSync(path.join(root, rel, 'AGENTS.md'), 'Historical or packaged text.\n', 'utf8');
    }

    const result = runValidator(root);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Root AGENTS\.md PASSED validation/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects root AGENTS.md exceeding byte budget or containing generated boilerplate', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-agents-bloat-'));
  try {
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# browserpaw\n' + 'x'.repeat(2100), 'utf8');
    const oversized = runValidator(root);
    assert.notEqual(oversized.status, 0);
    assert.match(oversized.stderr, /exceeds byte budget/);

    fs.writeFileSync(
      path.join(root, 'AGENTS.md'),
      '# browserpaw\n\n**Generated:** 2026-11-20\n\n## Manual Notes\nNotes under this heading are written by humans.\n',
      'utf8',
    );
    const boilerplate = runValidator(root);
    assert.notEqual(boilerplate.status, 0);
    assert.match(boilerplate.stderr, /forbidden boilerplate marker/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects active nested AGENTS.md files and missing root AGENTS.md', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-agents-nested-'));
  try {
    const missingRoot = runValidator(root);
    assert.notEqual(missingRoot.status, 0);
    assert.match(missingRoot.stderr, /Missing root AGENTS\.md/);

    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# browserpaw\n\n- Minimal.\n', 'utf8');
    fs.mkdirSync(path.join(root, 'app', 'native-server'), { recursive: true });
    fs.writeFileSync(path.join(root, 'app', 'native-server', 'AGENTS.md'), '# nested\n', 'utf8');
    const nested = runValidator(root);
    assert.notEqual(nested.status, 0);
    assert.match(nested.stderr, /Disallowed nested AGENTS\.md/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
