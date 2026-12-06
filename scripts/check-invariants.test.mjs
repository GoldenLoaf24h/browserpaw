import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkInvariants, repoRoot } from './check-invariants.mjs';

function makeTempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-invariants-'));
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

test('current repository satisfies all static architectural and security invariants', () => {
  const result = checkInvariants(repoRoot, { checkGit: false });
  assert.deepEqual(result.violations, []);
  assert.equal(result.ok, true);
});

test('rejects executeScript({ func }) capturing outer imports, closures, or object spread', () => {
  const root = makeTempRepo();
  try {
    writeFile(
      root,
      'app/chrome-extension/entrypoints/background/tools/browser/bad-tool.ts',
      `
import { helper } from './helper';
const MODULE_CONST = 42;
export async function run(tabId: number, outerParam: string) {
  await safeExecuteScript(tabId, {
    target: { tabId },
    func: (arg: Record<string, string>) => {
      const copied = { ...arg };
      return [helper(), MODULE_CONST, outerParam, copied];
    },
    args: [{}],
  });
}
`,
    );
    const res = checkInvariants(root, { checkGit: false });
    assert.equal(res.ok, false);
    const joined = res.violations.join('\n');
    assert.match(joined, /captures outer binding "helper"/);
    assert.match(joined, /captures outer binding "MODULE_CONST"/);
    assert.match(joined, /captures outer binding "outerParam"/);
    assert.match(joined, /object spread/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects raw chrome.scripting.executeScript outside allowlist and unguarded onMessage listeners', () => {
  const root = makeTempRepo();
  try {
    writeFile(
      root,
      'app/chrome-extension/entrypoints/background/tools/browser/unguarded.ts',
      `
export async function run(tabId: number) {
  await chrome.scripting.executeScript({ target: { tabId }, func: () => document.title });
}
chrome.runtime.onMessage.addListener((msg, _sender) => {
  return Boolean(msg);
});
chrome.runtime.onMessageExternal.addListener(() => false);
`,
    );
    const res = checkInvariants(root, { checkGit: false });
    assert.equal(res.ok, false);
    const joined = res.violations.join('\n');
    assert.match(joined, /\[executeScript-guarded\]/);
    assert.match(joined, /must check sender\.id against chrome\.runtime\.id/);
    assert.match(joined, /must reject tab senders/);
    assert.match(joined, /onMessageExternal/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects Native stdout pollution, shared env coupling, and non-vanilla inject-scripts', () => {
  const root = makeTempRepo();
  try {
    writeFile(
      root,
      'app/native-server/src/index.ts',
      `import host from './native-messaging-host';\nhost.start();\n`,
    );
    writeFile(
      root,
      'app/native-server/src/worker.ts',
      `export function noisy() { console.log('oops'); process.stdout.write('bad'); }\n`,
    );
    writeFile(
      root,
      'packages/shared/src/leak.ts',
      `import fs from 'node:fs';\nexport const x = () => [fs, window.location, chrome.runtime];\n`,
    );
    writeFile(
      root,
      'app/chrome-extension/inject-scripts/bad.js',
      `import { x } from 'lodash';\nconst y = require('path');\nconsole.log(x, y);\n`,
    );
    const res = checkInvariants(root, { checkGit: false });
    assert.equal(res.ok, false);
    const joined = res.violations.join('\n');
    assert.match(joined, /must invoke reserveStdoutForProtocol/);
    assert.match(joined, /calls console\.log/);
    assert.match(joined, /writes directly to process\.stdout/);
    assert.match(joined, /imports Node module "node:fs"/);
    assert.match(joined, /references environment global "window"/);
    assert.match(joined, /references environment global "chrome"/);
    assert.match(joined, /imports external module "lodash"/);
    assert.match(joined, /calls require\(\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
