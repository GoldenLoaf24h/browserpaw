#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const repoRoot = path.resolve(__dirname, '..');

const VALID_SCOPES = new Set(['shared', 'native', 'extension', 'docs', 'scripts']);

export function normalizeChangedPath(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .trim();
}

export function detectChangedFiles(root = repoRoot) {
  const result = spawnSync('git', ['status', '--porcelain'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (result.status !== 0) return [];
  return (result.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
    .map((entry) => {
      const arrow = entry.indexOf(' -> ');
      return normalizeChangedPath(arrow >= 0 ? entry.slice(arrow + 4) : entry);
    });
}

export function selectFastChecks(changedFiles, explicitScopes = []) {
  const scopes = new Set();
  for (const scope of explicitScopes) {
    if (!VALID_SCOPES.has(scope)) {
      throw new Error(`Unknown scope "${scope}". Expected one of: ${[...VALID_SCOPES].join(', ')}`);
    }
    scopes.add(scope);
  }

  const normalizedFiles = changedFiles.map(normalizeChangedPath).filter(Boolean);
  const nativeTestTargets = new Set();
  const extensionTestTargets = new Set();

  for (const file of normalizedFiles) {
    if (file.startsWith('packages/shared/')) {
      scopes.add('shared');
    } else if (file.startsWith('app/native-server/')) {
      scopes.add('native');
      if (file.endsWith('.test.ts')) {
        nativeTestTargets.add(file.replace(/^app\/native-server\//, ''));
      } else if (file.endsWith('.ts')) {
        const siblingTest = file.replace(/\.ts$/, '.test.ts');
        if (fs.existsSync(path.join(repoRoot, siblingTest))) {
          nativeTestTargets.add(siblingTest.replace(/^app\/native-server\//, ''));
        }
      }
    } else if (file.startsWith('app/chrome-extension/')) {
      scopes.add('extension');
      if (file.endsWith('.test.ts')) {
        extensionTestTargets.add(file.replace(/^app\/chrome-extension\//, ''));
      }
    } else if (file.startsWith('docs/') || file.startsWith('skills/') || file.startsWith('plugins/')) {
      scopes.add('docs');
    } else if (file.startsWith('scripts/') || file === 'package.json') {
      scopes.add('scripts');
    }
  }

  const checks = [];
  if (scopes.has('shared')) {
    checks.push({
      id: 'shared-build',
      label: 'Build chrome-mcp-shared',
      cmd: 'pnpm',
      args: ['build:shared'],
    });
    checks.push({
      id: 'shared-tests',
      label: 'Run shared contract tests',
      cmd: process.execPath,
      args: [
        '--test',
        'packages/shared/src/protocol.test.mjs',
        'packages/shared/src/restricted-url.test.mjs',
        'packages/shared/src/search-core.test.mjs',
        'packages/shared/src/snapshot-text-diff.test.mjs',
        'packages/shared/src/throttle.test.mjs',
        'packages/shared/src/version.test.mjs',
      ],
    });
  }

  if (scopes.has('native') || scopes.has('shared')) {
    checks.push({
      id: 'native-typecheck',
      label: 'Typecheck native-server',
      cmd: 'pnpm',
      args: ['--filter', 'browserpaw', 'exec', 'tsc', '--noEmit'],
    });
    const jestArgs = ['--filter', 'browserpaw', 'test', '--', '--runInBand'];
    if (!scopes.has('shared') && nativeTestTargets.size > 0) {
      jestArgs.push(...[...nativeTestTargets].sort());
    }
    checks.push({
      id: 'native-tests',
      label:
        !scopes.has('shared') && nativeTestTargets.size > 0
          ? `Run targeted native tests (${nativeTestTargets.size})`
          : 'Run native Jest suite',
      cmd: 'pnpm',
      args: jestArgs,
    });
  }

  if (scopes.has('extension') || scopes.has('shared')) {
    checks.push({
      id: 'extension-typecheck',
      label: 'Typecheck chrome-extension',
      cmd: 'pnpm',
      args: ['--filter', 'chrome-mcp-server', 'exec', 'tsc', '--noEmit'],
    });
    const vitestArgs = ['--filter', 'chrome-mcp-server', 'exec', 'vitest', 'run'];
    if (!scopes.has('shared') && extensionTestTargets.size > 0) {
      vitestArgs.push(...[...extensionTestTargets].sort());
    }
    checks.push({
      id: 'extension-tests',
      label:
        !scopes.has('shared') && extensionTestTargets.size > 0
          ? `Run targeted extension tests (${extensionTestTargets.size})`
          : 'Run extension Vitest suite',
      cmd: 'pnpm',
      args: vitestArgs,
    });
  }

  if (scopes.has('docs')) {
    checks.push({
      id: 'docs-validate',
      label: 'Validate docs and links',
      cmd: process.execPath,
      args: ['scripts/validate-docs.mjs'],
    });
    checks.push({
      id: 'skills-sync-check',
      label: 'Check skill mirrors',
      cmd: process.execPath,
      args: ['scripts/sync-skills.mjs', '--check'],
    });
  }

  if (scopes.has('scripts')) {
    checks.push({
      id: 'invariants-check',
      label: 'Check repository invariants',
      cmd: process.execPath,
      args: ['scripts/check-invariants.mjs'],
    });
    checks.push({
      id: 'scripts-tests',
      label: 'Run script unit tests',
      cmd: process.execPath,
      args: ['--test', 'scripts/verify.test.mjs', 'scripts/verify-fast.test.mjs'],
    });
  }

  return { scopes: [...scopes].sort(), checks };
}

function parseArgs(argv) {
  const scopes = [];
  const files = [];
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--scope' && argv[i + 1]) {
      scopes.push(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--scope=')) {
      scopes.push(arg.slice('--scope='.length));
    } else if (!arg.startsWith('-')) {
      files.push(arg);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { scopes, files, dryRun };
}

function runCli() {
  const { scopes, files, dryRun } = parseArgs(process.argv.slice(2));
  const changed = files.length > 0 ? files : detectChangedFiles(repoRoot);
  const plan = selectFastChecks(changed, scopes);
  console.log(
    '[verify:fast] Development check only — does NOT replace the full release gate (pnpm verify) and writes no verification receipt.',
  );
  if (plan.checks.length === 0) {
    console.log('[verify:fast] No affected module scopes detected; pass --scope <shared|native|extension|docs|scripts> to target checks.');
    return;
  }
  console.log(`[verify:fast] Scopes: ${plan.scopes.join(', ')} (${plan.checks.length} checks)`);
  for (const check of plan.checks) {
    console.log(`- ${check.id}: ${check.label}`);
    if (dryRun) continue;
    const isPnpm = check.cmd === 'pnpm';
    const result = spawnSync(
      isPnpm && process.platform === 'win32' ? 'pnpm.cmd' : check.cmd,
      check.args,
      {
        cwd: repoRoot,
        stdio: 'inherit',
        shell: isPnpm && process.platform === 'win32',
      },
    );
    if (result.status !== 0) {
      process.exit(result.status ?? 1);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runCli();
}
