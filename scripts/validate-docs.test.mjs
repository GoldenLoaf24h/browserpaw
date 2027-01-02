import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  stripCodeBlocks,
  extractLocalLinks,
  collectMarkdownAnchors,
  resolveLocalLink,
  checkPackageVersions,
  checkTagReleaseRecords,
  checkDocsIndexCoverage,
  checkTextIntegrity,
  getActiveMarkdownFiles,
  validateDocs,
} from './validate-docs.mjs';

test('repository-owned files use the current product name', () => {
  const retiredName = new RegExp(['browser', 'claw'].join('[-_ ]?'), 'i');
  const files = execSync('git ls-files -z --cached --others --exclude-standard', {
    cwd: process.cwd(),
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  const violations = [...new Set(files)].filter((file) => {
    if (file.startsWith('research/') || !fs.existsSync(file) || !fs.statSync(file).isFile())
      return false;
    return (
      retiredName.test(file) ||
      (/\.(?:[cm]?js|ts|vue|md|json|toml|ya?ml|html|css|bat|ps1|sh)$/i.test(file) &&
        retiredName.test(fs.readFileSync(file, 'utf8')))
    );
  });
  assert.deepEqual(
    violations,
    [],
    'Retired product names must not reappear in repository-owned files',
  );
});

test('stripCodeBlocks removes fenced code and inline code', () => {
  const md = [
    '# Test',
    'Here is [active link](./real.md)',
    '```markdown',
    '[ignored link](./fake.md)',
    '```',
    'And inline `[ignored](./also-fake.md)` code.',
  ].join('\n');

  const stripped = stripCodeBlocks(md);
  assert.ok(stripped.includes('[active link](./real.md)'));
  assert.ok(!stripped.includes('./fake.md'));
  assert.ok(!stripped.includes('./also-fake.md'));
});

test('stripCodeBlocks removes tilde fences, longer fences, and nested examples', () => {
  const md = [
    '# Test',
    '~~~markdown',
    '[ignored tilde](./tilde-fake.md)',
    '~~~',
    '````markdown',
    '[ignored long](./long-fake.md)',
    '```',
    '````',
    '[active](./real.md)',
  ].join('\n');

  const stripped = stripCodeBlocks(md);
  assert.ok(stripped.includes('[active](./real.md)'));
  assert.ok(!stripped.includes('tilde-fake.md'));
  assert.ok(!stripped.includes('long-fake.md'));
});

test('extractLocalLinks resolves reference-style links and reports undefined references', () => {
  const content = ['See [quality][q] and [missing][nope].', '', '[q]: docs/QUALITY.md'].join('\n');
  const links = extractLocalLinks(content);
  assert.ok(links.some((item) => item.pathPart === 'docs/QUALITY.md'));
  assert.ok(
    links.some((item) => item.undefinedReference === 'nope' && item.raw.includes('[missing]')),
  );
});

test('collectMarkdownAnchors normalizes headings and explicit HTML anchors', () => {
  const anchors = collectMarkdownAnchors(
    [
      '```md',
      '## Ignored heading',
      '```',
      '## Extension Build, Deploy, and Reload Rules',
      '### `browserpaw` CLI & Flags',
      '## Repeat',
      '## Repeat',
      '<a name="explicit-anchor"></a>',
    ].join('\n'),
  );
  assert.ok(anchors.has('extension-build-deploy-and-reload-rules'));
  assert.ok(anchors.has('browserpaw-cli--flags'));
  assert.ok(anchors.has('repeat'));
  assert.ok(anchors.has('repeat-1'));
  assert.ok(anchors.has('explicit-anchor'));
  assert.ok(!anchors.has('ignored-heading'));
});

test('extractLocalLinks extracts markdown and html links while ignoring external', () => {
  const content = [
    'Check [docs](docs/README.md) and <a href="docs/QUALITY.md">Quality</a>.',
    'External: [GitHub](https://github.com)',
    'Anchor only: [Top](#heading)',
    'Chrome UI: [Extensions](chrome://extensions)',
  ].join('\n');

  const links = extractLocalLinks(content);
  assert.equal(links.length, 3);
  assert.equal(links[0].pathPart, 'docs/README.md');
  assert.equal(links[1].pathPart, '');
  assert.equal(links[1].hashPart, '#heading');
  assert.equal(links[2].pathPart, 'docs/QUALITY.md');
});

test('resolveLocalLink detects existing files, handles hashes, and rejects missing', () => {
  const repoRoot = process.cwd();
  const sourceFile = path.join(repoRoot, 'README.md');

  const validRes = resolveLocalLink(sourceFile, 'docs/README.md', repoRoot);
  assert.equal(validRes.exists, true);

  const missingRes = resolveLocalLink(sourceFile, 'docs/non-existent-file-xyz.md', repoRoot);
  assert.equal(missingRes.exists, false);

  const artifactRes = resolveLocalLink(sourceFile, '.artifacts/verification/report.json', repoRoot);
  assert.equal(artifactRes.exists, false);
  assert.equal(artifactRes.isArtifactLeak, true);

  const configRes = resolveLocalLink(sourceFile, 'browserpaw.local.json', repoRoot);
  assert.equal(configRes.exists, true);
  assert.equal(configRes.isIgnoredConfig, true);
});

test('checkTextIntegrity rejects illegal control characters, literal newlines, and unexpected CJK', () => {
  const ctrlIssues = checkTextIntegrity('docs/test.md', 'Hello\x1bWorld');
  assert.ok(ctrlIssues.some((i) => i.includes('control characters')));

  const unexpandedIssues = checkTextIntegrity(
    'docs/test.md',
    'Single line\\n\\nwith literal\\n\\nescapes\\n\\nmultiple times\\n\\n',
  );
  assert.ok(unexpandedIssues.some((i) => i.includes('Unexpanded literal newline')));

  const cjkIssues = checkTextIntegrity('docs/test.md', 'English document with 中文 characters');
  assert.ok(cjkIssues.some((i) => i.includes('Unexpected Chinese characters')));

  const zhIssues = checkTextIntegrity('docs/test.zh-CN.md', '中文镜像文档允许正常汉字');
  assert.equal(zhIssues.length, 0);
});

test('checkPackageVersions verifies consistency across monorepo packages', () => {
  const repoRoot = process.cwd();
  const res = checkPackageVersions(repoRoot);
  assert.equal(res.matched, true, res.errors.join('\n'));
  const expected = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
  assert.equal(res.canonicalVersion, expected);
  assert.equal(Object.keys(res.versions).length, 8);
  for (const [name, version] of Object.entries(res.versions)) {
    assert.equal(version, expected, name);
  }
});

function writeVersionFixture(root, version) {
  const files = {
    'package.json': JSON.stringify({ version }),
    'app/native-server/package.json': JSON.stringify({ version }),
    'packages/shared/package.json': JSON.stringify({ version }),
    'app/chrome-extension/package.json': JSON.stringify({ version }),
    'plugins/browserpaw/plugin.json': JSON.stringify({ version }),
    'plugins/browserpaw-claude/.claude-plugin/plugin.json': JSON.stringify({ version }),
    'plugins/browserpaw-dsh/package.json': JSON.stringify({
      version,
      dependencies: { browserpaw: `^${version}` },
    }),
    'plugins/browserpaw-hermes/plugin.yaml': `version: '${version}'\n`,
    'packages/shared/src/version.ts': [
      `export const CURRENT_VERSION = '${version}';`,
      `export const LATEST_EXTENSION_VERSION = '${version}';`,
      "export const MIN_COMPATIBLE_EXTENSION_VERSION = '5.0.0';",
    ].join('\n'),
    'skills/browserpaw/assets/marketplace/catalog.json': JSON.stringify({
      version: 1,
      appVersion: version,
      plugins: [{ id: 'demo', version }],
    }),
    'plugins/browserpaw-claude/README.md': `# Claude\n\nBrowserPaw plugin **v${version}**.`,
    'plugins/browserpaw-dsh/README.md': [
      '# DeepSeek Harness',
      '',
      `Bundle for **BrowserPaw v${version}**.`,
      '',
      `\`dependencies.browserpaw\` declares \`^${version}\`.`,
    ].join('\n'),
    'plugins/browserpaw-hermes/README.md': [
      '# Hermes',
      '',
      `Plugin for BrowserPaw v${version}.`,
      '',
      `Install \`browserpaw@${version}\`.`,
    ].join('\n'),
  };
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  }
}

test('checkPackageVersions enforces single-digit major and ecosystem version parity', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-doc-version-policy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeVersionFixture(root, '5.3.0');
  let res = checkPackageVersions(root);
  assert.equal(res.matched, true, res.errors.join('\n'));

  writeVersionFixture(root, '10.0.0');
  res = checkPackageVersions(root);
  assert.equal(res.matched, false);
  assert.ok(res.errors.some((error) => error.includes('double-digit major')));

  writeVersionFixture(root, '5.3.0');
  fs.writeFileSync(
    path.join(root, 'plugins/browserpaw-dsh/package.json'),
    JSON.stringify({ version: '5.3.0', dependencies: { browserpaw: '^5.2.0' } }),
  );
  res = checkPackageVersions(root);
  assert.equal(res.matched, false);
  assert.ok(res.errors.some((error) => error.includes('dependencies.browserpaw')));

  writeVersionFixture(root, '5.3.0');
  fs.writeFileSync(
    path.join(root, 'skills/browserpaw/assets/marketplace/catalog.json'),
    JSON.stringify({
      version: 1,
      appVersion: '5.2.0',
      plugins: [{ id: 'demo', version: 'not-a-semver' }],
    }),
  );
  res = checkPackageVersions(root);
  assert.equal(res.matched, false);
  assert.ok(res.errors.some((error) => error.includes('appVersion')));
  assert.ok(res.errors.some((error) => error.includes('plugin demo version')));

  writeVersionFixture(root, '5.3.0');
  fs.writeFileSync(
    path.join(root, 'skills/browserpaw/assets/marketplace/catalog.json'),
    JSON.stringify({
      version: 1,
      appVersion: '5.3.0',
      plugins: [{ id: 'demo', version: '5.4.1' }],
    }),
  );
  res = checkPackageVersions(root);
  assert.equal(res.matched, true, res.errors.join('\n'));
});

test('checkPackageVersions rejects runtime constant and plugin README drift', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-doc-versions-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const version = '5.1.0';
  const stale = '4.9.0';
  const files = {
    'package.json': JSON.stringify({ version }),
    'packages/shared/src/version.ts': [
      `export const CURRENT_VERSION = '${stale}';`,
      `export const LATEST_EXTENSION_VERSION = "${stale}";`,
      `export const MIN_COMPATIBLE_EXTENSION_VERSION = '${version}';`,
    ].join('\r\n'),
    'plugins/browserpaw-claude/README.md': `# Claude\n\nBrowserPaw plugin **v${stale}**.`,
    'plugins/browserpaw-dsh/README.md': [
      '# DeepSeek Harness',
      '',
      `Bundle for **BrowserPaw v${version}**.`,
      '',
      `\`dependencies.browserpaw\` declares \`^${stale}\`.`,
    ].join('\n'),
    'plugins/browserpaw-hermes/README.md': [
      '# Hermes',
      '',
      `Plugin for BrowserPaw v${version}.`,
      '',
      `Install \`browserpaw@${stale}\`.`,
    ].join('\n'),
    'plugins/browserpaw-dsh/package.json': JSON.stringify({
      version,
      dependencies: { browserpaw: `^${version}` },
    }),
    'skills/browserpaw/assets/marketplace/catalog.json': JSON.stringify({
      version: 1,
      appVersion: version,
      plugins: [{ id: 'demo', version }],
    }),
  };
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  }

  const res = checkPackageVersions(root);
  assert.equal(res.matched, false);
  assert.deepEqual(
    res.errors.filter((err) => !err.startsWith('Manifest missing: ')),
    [
      `Version mismatch in packages/shared/src/version.ts: CURRENT_VERSION is ${stale}, expected ${version}`,
      `Version mismatch in packages/shared/src/version.ts: LATEST_EXTENSION_VERSION is ${stale}, expected ${version}`,
      `Version mismatch in packages/shared/src/version.ts: MIN_COMPATIBLE_EXTENSION_VERSION is ${version}, expected 5.0.0`,
      `Version mismatch in plugins/browserpaw-claude/README.md: advertised version ${stale}, expected ${version}`,
      `Stale install example in plugins/browserpaw-dsh/README.md: \`dependencies.browserpaw\` declares \`^${stale}\`; expected version ${version}`,
      `Stale install example in plugins/browserpaw-hermes/README.md: browserpaw@${stale}; expected version ${version}`,
    ],
  );
});

test('checkTagReleaseRecords asserts all local git tags have release notes', () => {
  const repoRoot = process.cwd();
  const res = checkTagReleaseRecords(repoRoot);
  assert.equal(res.valid, true);
  const actualTags = execSync('git tag -l', { cwd: repoRoot, encoding: 'utf8' })
    .split('\n')
    .filter((line) => line.trim().length > 0).length;
  assert.equal(res.tagCount, actualTags);
  assert.equal(res.missingRecords.length, 0);
});

test('checkDocsIndexCoverage verifies canonical documents in docs/README.md', () => {
  const repoRoot = process.cwd();
  const res = checkDocsIndexCoverage(repoRoot);
  assert.equal(res.valid, true);
  assert.equal(res.missingEntries.length, 0);
});

test('getActiveMarkdownFiles excludes tracked files deleted without staging', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paw-doc-files-'));
  try {
    execSync('git init --quiet', { cwd: root });
    fs.writeFileSync(path.join(root, 'removed.md'), '# Removed\n');
    execSync('git add -- removed.md', { cwd: root });
    fs.unlinkSync(path.join(root, 'removed.md'));
    fs.writeFileSync(path.join(root, 'active.md'), '# Active\n');

    assert.deepEqual(getActiveMarkdownFiles(root), ['active.md']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('validateDocs full run on current repository succeeds', () => {
  const repoRoot = process.cwd();
  const report = validateDocs(repoRoot);
  assert.equal(report.valid, true, JSON.stringify(report, null, 2));
  assert.equal(report.brokenLinks.length, 0);
  assert.equal(report.textIssues.length, 0);
  assert.ok(report.totalFilesChecked > 30);
  assert.ok(report.totalLinksChecked > 50);
});
