import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import console from 'node:console';
import { sourceFingerprint } from './verify.mjs';
import packAssets from '../app/native-server/scripts/pack-assets.cjs';

import {
  createBuildInfo,
  writeBuildProvenance,
  checkBuild,
  resolveSyncTarget,
  deploy,
  checkDeployment,
  assertVerificationReceipt,
  verifyDirectoryArtifacts,
  calculateExtensionArtifactDigest,
  calculateExtensionSourceFingerprint,
  isPathInsideRelative,
  sha256File,
  unpackedExtensionId,
  validateSyncTargetBoundaries,
  REQUIRED_STEP_NAMES,
} from './extension-artifacts.mjs';
import { packVerifiedNative } from './pack-native.mjs';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scriptPath = path.join(repoRoot, 'scripts', 'extension-artifacts.mjs');
const tempRoot = fs.realpathSync(os.tmpdir());

function createFixtureSandbox() {
  const root = fs.mkdtempSync(path.join(tempRoot, 'paw-artifacts-test-'));
  const extSrc = path.join(root, 'app', 'chrome-extension');
  const sharedSrc = path.join(root, 'packages', 'shared', 'src');
  const sharedDist = path.join(root, 'packages', 'shared', 'dist');
  const outDir = path.join(extSrc, '.output', 'chrome-mv3');
  const scriptsDir = path.join(root, 'scripts');

  fs.mkdirSync(path.join(extSrc, 'entrypoints'), { recursive: true });
  fs.mkdirSync(sharedSrc, { recursive: true });
  fs.mkdirSync(sharedDist, { recursive: true });
  fs.mkdirSync(path.join(outDir, 'chunks'), { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });

  fs.writeFileSync(path.join(extSrc, 'entrypoints', 'main.ts'), 'console.log("hello");');
  fs.writeFileSync(path.join(sharedSrc, 'types.ts'), 'export type Foo = string;');
  fs.writeFileSync(path.join(sharedSrc, 'version.test.mjs'), 'test-only');
  fs.writeFileSync(
    path.join(root, 'packages', 'shared', 'package.json'),
    JSON.stringify({ name: 'shared', version: '1.0.0' }),
  );
  fs.writeFileSync(
    path.join(root, 'packages', 'shared', 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true } }),
  );
  fs.writeFileSync(path.join(sharedDist, 'index.mjs'), 'export const shared = true;');
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'root', version: '1.0.0' }),
  );
  fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), 'lockfile: true');
  fs.writeFileSync(path.join(scriptsDir, 'extension-artifacts.mjs'), '// script');
  for (const [source, artifact] of [
    [path.join(extSrc, 'LICENSE'), path.join(outDir, 'LICENSE')],
    [path.join(root, 'NOTICE'), path.join(outDir, 'NOTICE')],
  ]) {
    fs.writeFileSync(source, path.basename(source));
    fs.copyFileSync(source, artifact);
  }

  fs.writeFileSync(
    path.join(outDir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'browserpaw',
      version: '1.0.0',
      content_security_policy: {
        extension_pages: "script-src 'self'; object-src 'self';",
      },
      background: { service_worker: 'chunks/main.js' },
    }),
  );
  fs.writeFileSync(path.join(outDir, 'chunks', 'main.js'), 'console.log("built");');

  return { root, extSrc, sharedDist, outDir };
}

function createPassingVerificationReport(root, fingerprint = sourceFingerprint(root), extra = {}) {
  const repDir = path.join(root, '.artifacts', 'verification');
  fs.mkdirSync(repDir, { recursive: true });
  const provenancePath = path.join(
    root,
    'app',
    'chrome-extension',
    '.output',
    'chrome-mv3',
    'browserpaw-build.json',
  );
  const provenance = JSON.parse(fs.readFileSync(provenancePath, 'utf8'));
  const report = {
    status: 'passed',
    sourceFingerprint: fingerprint,
    extensionBuildId: provenance.buildId,
    extensionArtifactDigest: calculateExtensionArtifactDigest(provenance.artifacts),
    extensionProvenanceDigest: sha256File(provenancePath),
    ...extra,
    steps: REQUIRED_STEP_NAMES.map((name) => ({
      name,
      status: 'passed',
      durationMs: 10,
    })),
  };
  fs.writeFileSync(path.join(repDir, 'latest.json'), JSON.stringify(report, null, 2), 'utf-8');
}

function createNativeFixture(root) {
  const native = path.join(root, 'app', 'native-server');
  const dist = path.join(native, 'dist', 'v5');
  const recipes = path.join(root, 'skills', 'browserpaw', 'assets', 'recipes');
  fs.mkdirSync(path.join(dist, 'recipes'), { recursive: true });
  fs.mkdirSync(path.join(dist, 'skill', 'browserpaw'), { recursive: true });
  fs.mkdirSync(recipes, { recursive: true });
  fs.writeFileSync(path.join(native, 'LICENSE'), 'license');
  fs.writeFileSync(path.join(native, 'README.md'), 'readme');
  fs.writeFileSync(
    path.join(native, 'package.json'),
    JSON.stringify({
      version: '1.0.0',
      files: [
        'dist/v5/cli.cjs',
        'dist/v5/host.cjs',
        'dist/v5/NOTICE',
        'dist/v5/extension',
        'dist/v5/recipes',
        'dist/v5/skill',
      ],
    }),
  );
  fs.copyFileSync(path.join(root, 'NOTICE'), path.join(dist, 'NOTICE'));
  fs.writeFileSync(path.join(dist, 'cli.cjs'), 'original CLI');
  fs.writeFileSync(path.join(dist, 'host.cjs'), 'host');
  fs.writeFileSync(path.join(dist, 'skill', 'browserpaw', 'SKILL.md'), '# Skill');
  fs.writeFileSync(path.join(recipes, 'fixture.json'), '{"id":"fixture"}\n');
  fs.copyFileSync(path.join(recipes, 'fixture.json'), path.join(dist, 'recipes', 'fixture.json'));
  return { native, dist, recipes };
}

// 0. Windows cross-drive containment must not be mistaken for a subdirectory
{
  const crossDrive = path.win32.relative('D:\\workspace\\build', 'C:\\Users\\chrome-ext');
  assert.strictEqual(path.win32.isAbsolute(crossDrive), true);
  assert.strictEqual(isPathInsideRelative(crossDrive), false);
  assert.strictEqual(isPathInsideRelative(path.win32.relative('C:\\ext', 'C:\\ext\\chunks')), true);
  assert.strictEqual(isPathInsideRelative('..'), false);
  assert.strictEqual(isPathInsideRelative(''), false);
  assert.strictEqual(isPathInsideRelative('../escape'), false);
}

// 1. Source fingerprint covers extension, shared build inputs/output, root metadata, and scripts
{
  const { root, extSrc, sharedDist } = createFixtureSandbox();
  try {
    const fp1 = calculateExtensionSourceFingerprint(root);
    assert.ok(fp1.sourceInputs['app/chrome-extension/entrypoints/main.ts']);
    assert.ok(fp1.sourceInputs['packages/shared/src/types.ts']);
    assert.ok(fp1.sourceInputs['packages/shared/package.json']);
    assert.ok(fp1.sourceInputs['packages/shared/tsconfig.json']);
    assert.ok(!fp1.sourceInputs['packages/shared/src/version.test.mjs']);
    assert.ok(fp1.sourceInputs['package.json']);
    assert.ok(fp1.sourceInputs['pnpm-lock.yaml']);
    assert.ok(fp1.sourceInputs['scripts/extension-artifacts.mjs']);

    const info1 = createBuildInfo({ repoRoot: root });
    assert.strictEqual(info1.sourceHash, fp1.sourceHash);
    assert.notStrictEqual(info1.identityHash, info1.sourceHash);
    assert.match(info1.sharedBuildDigest, /^[a-f0-9]{64}$/);
    assert.strictEqual(info1.identityHash, createBuildInfo({ repoRoot: root }).identityHash);
    assert.match(info1.buildId, /^paw-[a-f0-9]{12}$/);

    const sameInputs = createBuildInfo({ repoRoot: root });
    assert.strictEqual(sameInputs.buildId, info1.buildId);
    assert.ok(Date.parse(sameInputs.buildTime) >= Date.parse(info1.buildTime));

    const keyed = createBuildInfo({ repoRoot: root, extensionKey: 'key-a' });
    assert.notStrictEqual(keyed.buildId, info1.buildId);
    assert.strictEqual(keyed.sourceHash, info1.sourceHash);
    assert.notStrictEqual(keyed.identityHash, info1.identityHash);
    const dev = createBuildInfo({
      repoRoot: root,
      extensionKey: 'key-a',
      buildMode: 'development',
    });
    assert.notStrictEqual(dev.buildId, keyed.buildId);
    assert.strictEqual(
      createBuildInfo({
        repoRoot: root,
        extensionKey: 'key-a',
        buildMode: 'development',
      }).buildId,
      dev.buildId,
    );

    const sessionDir = path.join(extSrc, '.omc', 'state');
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'session.json'), '{"transient":true}');
    const withoutSessionState = calculateExtensionSourceFingerprint(root);
    assert.strictEqual(withoutSessionState.sourceHash, fp1.sourceHash);
    assert.ok(
      !Object.keys(withoutSessionState.sourceInputs).some((name) => name.includes('/.omc/')),
    );

    // Modifying shared source must alter sourceHash
    fs.writeFileSync(
      path.join(root, 'packages', 'shared', 'src', 'types.ts'),
      'export type Bar = number;',
    );
    const fp2 = calculateExtensionSourceFingerprint(root);
    assert.notStrictEqual(fp1.sourceHash, fp2.sourceHash);

    // Modifying the shared package metadata must alter sourceHash
    const sharedPackagePath = path.join(root, 'packages', 'shared', 'package.json');
    const sharedPackage = fs.readFileSync(sharedPackagePath, 'utf8');
    fs.writeFileSync(sharedPackagePath, JSON.stringify({ name: 'shared', version: '1.0.1' }));
    const fp2b = calculateExtensionSourceFingerprint(root);
    assert.notStrictEqual(fp2.sourceHash, fp2b.sourceHash);
    fs.writeFileSync(sharedPackagePath, sharedPackage);

    // Mutating the actual shared build output must alter the build identity
    fs.writeFileSync(path.join(sharedDist, 'index.mjs'), 'export const shared = false;');
    const changedDist = createBuildInfo({ repoRoot: root });
    assert.notStrictEqual(changedDist.sharedBuildDigest, info1.sharedBuildDigest);
    assert.notStrictEqual(changedDist.buildId, info1.buildId);
    fs.writeFileSync(path.join(sharedDist, 'index.mjs'), 'export const shared = true;');

    // Modifying extension source must alter sourceHash
    fs.writeFileSync(path.join(extSrc, 'entrypoints', 'main.ts'), 'console.log("changed");');
    const fp3 = calculateExtensionSourceFingerprint(root);
    assert.notStrictEqual(fp2.sourceHash, fp3.sourceHash);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// 2. Provenance write and checkBuild strict validations
{
  const { root, outDir } = createFixtureSandbox();
  try {
    const buildInfo = createBuildInfo({ repoRoot: root });
    const provenance = writeBuildProvenance(outDir, buildInfo);
    assert.ok(provenance.artifacts['manifest.json']);
    assert.ok(provenance.artifacts['chunks/main.js']);

    const checkRes = checkBuild({ repoRoot: root, outDir });
    assert.strictEqual(checkRes.valid, true);

    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
    const keyedBuildInfo = createBuildInfo({ repoRoot: root, extensionKey: 'fixture-key' });
    fs.writeFileSync(
      path.join(outDir, 'manifest.json'),
      JSON.stringify({ ...manifest, key: 'fixture-key' }),
    );
    writeBuildProvenance(outDir, keyedBuildInfo);
    assert.strictEqual(checkBuild({ repoRoot: root, outDir }).valid, true);
    fs.writeFileSync(
      path.join(outDir, 'manifest.json'),
      JSON.stringify({ ...manifest, key: 'different-key' }),
    );
    writeBuildProvenance(outDir, keyedBuildInfo);
    assert.throws(
      () => checkBuild({ repoRoot: root, outDir }),
      /Build identity mismatch: manifest key or build mode changed/,
    );
    fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest));
    writeBuildProvenance(outDir, buildInfo);

    fs.writeFileSync(path.join(outDir, 'AGENTS.md'), '# Engineering instructions');
    writeBuildProvenance(outDir, buildInfo);
    assert.throws(
      () => checkBuild({ repoRoot: root, outDir }),
      /Development document must not be packaged/,
    );
    fs.rmSync(path.join(outDir, 'AGENTS.md'));
    fs.writeFileSync(path.join(outDir, 'browserpaw-build.json'), JSON.stringify(provenance));

    // Empty artifacts rejection
    const emptyProv = { ...provenance, artifacts: {} };
    fs.writeFileSync(path.join(outDir, 'browserpaw-build.json'), JSON.stringify(emptyProv));
    assert.throws(() => checkBuild({ repoRoot: root, outDir }), /cannot be empty/);

    // Missing manifest.json in artifacts dictionary
    const noManifestProv = {
      ...provenance,
      artifacts: { 'chunks/main.js': provenance.artifacts['chunks/main.js'] },
    };
    fs.writeFileSync(path.join(outDir, 'browserpaw-build.json'), JSON.stringify(noManifestProv));
    assert.throws(() => checkBuild({ repoRoot: root, outDir }), /manifest.json must be present/);

    // Missing referenced service worker on disk
    fs.writeFileSync(path.join(outDir, 'browserpaw-build.json'), JSON.stringify(provenance));
    fs.rmSync(path.join(outDir, 'chunks', 'main.js'), { force: true });
    assert.throws(
      () => checkBuild({ repoRoot: root, outDir }),
      /Invalid manifest reference \(background\.service_worker\)/,
    );

    // Restore chunks/main.js then add untracked file on disk
    fs.writeFileSync(path.join(outDir, 'chunks', 'main.js'), 'console.log("built");');
    fs.writeFileSync(path.join(outDir, 'untracked.js'), 'rogue');
    assert.throws(
      () => checkBuild({ repoRoot: root, outDir }),
      /Untracked extraneous artifact found on disk/,
    );
    fs.rmSync(path.join(outDir, 'untracked.js'), { force: true });

    // Path traversal in artifacts list
    const traversalProv = {
      ...provenance,
      artifacts: { ...provenance.artifacts, '../escape.js': 'hash' },
    };
    fs.writeFileSync(path.join(outDir, 'browserpaw-build.json'), JSON.stringify(traversalProv));
    assert.throws(
      () => checkBuild({ repoRoot: root, outDir }),
      /Invalid artifact path in provenance/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// 2b. Manifest references reject traversal and enforce package-root WAR paths
{
  const { root, outDir } = createFixtureSandbox();
  try {
    const manifestPath = path.join(outDir, 'manifest.json');
    const originalManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    fs.writeFileSync(path.join(path.dirname(outDir), 'outside.js'), 'outside');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        ...originalManifest,
        background: { service_worker: '../outside.js' },
      }),
    );
    assert.throws(
      () => checkBuild({ repoRoot: root, outDir }),
      /Invalid manifest reference \(background\.service_worker\)/,
    );

    const warManifest = {
      ...originalManifest,
      web_accessible_resources: [
        { resources: ['/images/cursor-chat.png'], matches: ['<all_urls>'] },
      ],
    };
    fs.writeFileSync(manifestPath, JSON.stringify(warManifest));
    writeBuildProvenance(outDir, createBuildInfo({ repoRoot: root }));
    assert.throws(
      () => checkBuild({ repoRoot: root, outDir }),
      /Invalid manifest reference \(web_accessible_resources\[0\]\.resources\[0\]\)/,
    );

    fs.mkdirSync(path.join(outDir, 'images'), { recursive: true });
    fs.writeFileSync(path.join(outDir, 'images', 'cursor-chat.png'), 'png');
    writeBuildProvenance(outDir, createBuildInfo({ repoRoot: root }));
    const warCheck = checkBuild({ repoRoot: root, outDir });
    assert.strictEqual(warCheck.valid, true);
    assert.ok(warCheck.provenance.artifacts['images/cursor-chat.png']);

    for (const [name, content] of [
      ['popup.html', '<html></html>'],
      ['options.html', '<html></html>'],
      ['sidepanel.html', '<html></html>'],
    ]) {
      fs.writeFileSync(path.join(outDir, name), content);
    }
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        ...warManifest,
        action: { default_popup: 'popup.html' },
        options_ui: { page: 'options.html' },
        side_panel: { default_path: 'sidepanel.html' },
      }),
    );
    writeBuildProvenance(outDir, createBuildInfo({ repoRoot: root }));
    assert.strictEqual(checkBuild({ repoRoot: root, outDir }).valid, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// 3. Stale workspace inputs detection
{
  const { root, outDir, sharedDist } = createFixtureSandbox();
  try {
    const buildInfo = createBuildInfo({ repoRoot: root });
    writeBuildProvenance(outDir, buildInfo);

    fs.writeFileSync(
      path.join(root, 'app', 'chrome-extension', 'entrypoints', 'main.ts'),
      'console.log("drift");',
    );
    assert.throws(() => checkBuild({ repoRoot: root, outDir }), /Source fingerprint mismatch/);

    const keyedInfo = createBuildInfo({ repoRoot: root, extensionKey: 'fixture-key' });
    const manifestPath = path.join(outDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, key: 'fixture-key' }));
    writeBuildProvenance(outDir, keyedInfo);
    assert.strictEqual(checkBuild({ repoRoot: root, outDir }).valid, true);

    fs.writeFileSync(path.join(sharedDist, 'index.mjs'), 'export const shared = "stale";');
    assert.throws(
      () => checkBuild({ repoRoot: root, outDir }),
      /Shared build output digest mismatch/,
    );
    fs.writeFileSync(path.join(sharedDist, 'index.mjs'), 'export const shared = true;');
    assert.strictEqual(checkBuild({ repoRoot: root, outDir }).valid, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// 4. resolveSyncTarget: env, relative config resolution, and config parse errors
{
  const { root } = createFixtureSandbox();
  try {
    const prevEnv = process.env.BROWSERPAW_EXTENSION_SYNC_DIR;
    delete process.env.BROWSERPAW_EXTENSION_SYNC_DIR;

    assert.strictEqual(resolveSyncTarget({ repoRoot: root }), null);

    // Invalid JSON error must NOT be swallowed
    fs.writeFileSync(path.join(root, 'browserpaw.local.json'), '{ malformed json');
    assert.throws(() => resolveSyncTarget({ repoRoot: root }), /invalid JSON/);

    // Relative path must resolve relative to repo root
    fs.writeFileSync(
      path.join(root, 'browserpaw.local.json'),
      JSON.stringify({ extensionSyncDir: 'dist/local-target' }),
    );
    assert.strictEqual(
      resolveSyncTarget({ repoRoot: root }),
      path.resolve(root, 'dist/local-target'),
    );

    // Env overrides config
    const envTarget = path.resolve(root, 'env', 'custom');
    process.env.BROWSERPAW_EXTENSION_SYNC_DIR = envTarget;
    assert.strictEqual(resolveSyncTarget({ repoRoot: root }), envTarget);

    if (prevEnv) process.env.BROWSERPAW_EXTENSION_SYNC_DIR = prevEnv;
    else delete process.env.BROWSERPAW_EXTENSION_SYNC_DIR;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

{
  const dir = fs.mkdtempSync(path.join(tempRoot, 'paw-ext-id-'));
  try {
    const keyless = path.join(dir, 'keyless.json');
    fs.writeFileSync(keyless, JSON.stringify({ manifest_version: 3 }));
    if (process.platform === 'win32') {
      for (const drive of ['D', 'd']) {
        assert.equal(
          unpackedExtensionId(keyless, `${drive}:\\workspace\\browserpaw`),
          'khhcnflfblablipoehnkcagaamejkele',
        );
      }
    }

    const key = Buffer.from('stable manifest key').toString('base64');
    const keyed = path.join(dir, 'keyed.json');
    fs.writeFileSync(keyed, JSON.stringify({ manifest_version: 3, key }));
    const keyedId = unpackedExtensionId(keyed, dir);
    assert.match(keyedId, /^[a-p]{32}$/);
    assert.strictEqual(
      unpackedExtensionId(keyed, path.join(dir, 'another-location')),
      keyedId,
      'A manifest key must pin the ID regardless of the install path',
    );

    const pemKeyed = path.join(dir, 'pem.json');
    fs.writeFileSync(
      pemKeyed,
      JSON.stringify({
        manifest_version: 3,
        key: `-----BEGIN PUBLIC KEY-----\n${key}\n-----END PUBLIC KEY-----`,
      }),
    );
    assert.strictEqual(unpackedExtensionId(pemKeyed, dir), keyedId);

    const invalid = path.join(dir, 'invalid.json');
    fs.writeFileSync(invalid, JSON.stringify({ manifest_version: 3, key: 'not base64!' }));
    assert.throws(() => unpackedExtensionId(invalid, dir), /invalid manifest key/);
    assert.throws(
      () => unpackedExtensionId(path.join(dir, 'missing.json'), dir),
      /Cannot determine/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 5. Deploy & CheckDeployment with verification gate evidence checks and negative counterexamples
{
  const { root, outDir } = createFixtureSandbox();
  const targetDir = fs.mkdtempSync(path.join(tempRoot, 'paw-deploy-target-'));
  const previousLocalAppData = process.env.LOCALAPPDATA;
  const localAppData = path.join(root, '.artifacts', 'fake-local-app-data');
  process.env.LOCALAPPDATA = localAppData;
  try {
    const extensionKey = Buffer.from('fixture deployment key').toString('base64');
    const manifestPath = path.join(outDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, key: extensionKey }));
    createNativeFixture(root);

    const buildInfo = createBuildInfo({ repoRoot: root, extensionKey });
    writeBuildProvenance(outDir, buildInfo);
    const candidate = await packAssets.inspectNativePackage(root);
    const options = { repoRoot: root, outDir, targetDir, packAssets };
    const targetFile = path.join(targetDir, 'browserpaw-build.json');
    await assert.rejects(() => deploy(options), /Verification report missing/);
    assert.equal(fs.existsSync(targetFile), false);
    assert.throws(
      () => validateSyncTargetBoundaries(path.dirname(outDir), root, outDir),
      /Target cannot contain the build output/,
    );
    createPassingVerificationReport(root, sourceFingerprint(root), candidate.evidence);

    // Negative: target tree with symlink must be rejected during deploy
    const symlinkChild = path.join(targetDir, 'unsafe-link');
    try {
      fs.symlinkSync(root, symlinkChild, 'junction');
      await assert.rejects(() => deploy(options), /Security violation/);
    } finally {
      try {
        fs.unlinkSync(symlinkChild);
      } catch {}
    }

    // Successful deploy
    const initialTargetIno = fs.statSync(targetDir).ino;
    const deployRes = await deploy(options);
    assert.strictEqual(deployRes.success, true);
    assert.strictEqual(deployRes.buildId, buildInfo.buildId);
    assert.match(deployRes.extensionId, /^[a-p]{32}$/);
    assert.strictEqual(
      deployRes.extensionId,
      (await checkDeployment(options)).extensionId,
      'Deploy and delivery verification must report the same extension ID',
    );
    assert.strictEqual(
      fs.statSync(targetDir).ino,
      initialTargetIno,
      'In-place deploy must preserve the loaded target directory itself',
    );
    assert.deepStrictEqual(
      fs
        .readdirSync(path.dirname(targetDir))
        .filter(
          (name) => name.startsWith('.browserpaw-stage-') || name.startsWith('.browserpaw-backup-'),
        ),
      [],
      'Successful deployment must leave no staging or backup directories',
    );

    const retiredMetadataPath = path.join(targetDir, 'browserpaw-build.json');
    const targetManifestPath = path.join(targetDir, 'manifest.json');
    const deployedManifest = fs.readFileSync(targetManifestPath, 'utf8');
    const deployedReceipt = fs.readFileSync(retiredMetadataPath, 'utf8');
    if (process.platform === 'win32') {
      const profile = path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Profile 1');
      fs.mkdirSync(profile, { recursive: true });
      const preferences = path.join(profile, 'Preferences');
      const securePreferences = path.join(profile, 'Secure Preferences');
      const staleId = 'khhcnflfblablipoehnkcagaamejkele';
      const matchingRegistration = { [deployRes.extensionId]: { path: targetDir } };
      fs.writeFileSync(
        preferences,
        JSON.stringify({ extensions: { settings: matchingRegistration } }),
      );
      fs.writeFileSync(
        securePreferences,
        JSON.stringify({
          extensions: {
            settings: { ...matchingRegistration, [staleId]: { path: targetDir.toLowerCase() } },
          },
        }),
      );
      const conflict = /Chrome has conflicting extension IDs.*khhcnflfblablipoehnkcagaamejkele/;
      await assert.rejects(() => deploy(options), conflict);
      await assert.rejects(() => checkDeployment(options), conflict);
      assert.equal(fs.readFileSync(targetManifestPath, 'utf8'), deployedManifest);
      assert.equal(fs.readFileSync(retiredMetadataPath, 'utf8'), deployedReceipt);
      fs.writeFileSync(
        securePreferences,
        JSON.stringify({ extensions: { settings: { [staleId]: { path: root } } } }),
      );
      assert.equal((await deploy(options)).extensionId, deployRes.extensionId);
    }
    const changedId = /Extension ID would change.*[a-p]{32} -> [a-p]{32}/;
    for (const previousManifest of [
      manifest,
      { ...manifest, key: Buffer.from('different deployment key').toString('base64') },
    ]) {
      const previousContent = JSON.stringify(previousManifest);
      fs.writeFileSync(targetManifestPath, previousContent);
      await assert.rejects(() => deploy(options), changedId);
      assert.equal(fs.readFileSync(targetManifestPath, 'utf8'), previousContent);
      assert.equal(fs.readFileSync(retiredMetadataPath, 'utf8'), deployedReceipt);
    }
    fs.unlinkSync(targetManifestPath);
    await assert.rejects(() => deploy(options), /Cannot verify the existing extension ID/);
    fs.writeFileSync(
      targetManifestPath,
      JSON.stringify({
        ...manifest,
        key: `-----BEGIN PUBLIC KEY-----\n${extensionKey}\n-----END PUBLIC KEY-----`,
      }),
    );
    await deploy(options);
    assert.equal(fs.readFileSync(targetManifestPath, 'utf8'), deployedManifest);

    const retiredMetadata = JSON.parse(fs.readFileSync(retiredMetadataPath, 'utf-8'));
    retiredMetadata.artifacts['retired.md'] = 'previous-build-owned-file';
    retiredMetadata.artifacts['old-chunks/retired.js'] = 'previous-build-owned-nested-file';
    fs.writeFileSync(path.join(targetDir, 'retired.md'), '# Retired build document');
    fs.mkdirSync(path.join(targetDir, 'old-chunks'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'old-chunks', 'retired.js'), '// retired');
    fs.writeFileSync(retiredMetadataPath, JSON.stringify(retiredMetadata));
    await deploy(options);
    assert.ok(!fs.existsSync(path.join(targetDir, 'retired.md')));
    assert.ok(!fs.existsSync(path.join(targetDir, 'old-chunks')));
    assert.strictEqual(fs.statSync(targetDir).ino, initialTargetIno);

    // In-place rollback restores previous files without replacing targetDir
    const previousMainContent = fs.readFileSync(path.join(targetDir, 'chunks', 'main.js'), 'utf-8');
    const previousProvContent = fs.readFileSync(retiredMetadataPath, 'utf-8');
    fs.writeFileSync(path.join(outDir, 'chunks', 'main.js'), 'console.log("updated");');
    fs.writeFileSync(path.join(outDir, 'chunks', 'extra.js'), 'console.log("extra");');
    const updatedInfo = createBuildInfo({ repoRoot: root, extensionKey });
    writeBuildProvenance(outDir, updatedInfo);
    const updatedCandidate = await packAssets.inspectNativePackage(root);
    createPassingVerificationReport(root, sourceFingerprint(root), updatedCandidate.evidence);
    await assert.rejects(
      () =>
        deploy({
          ...options,
          verifyDirectory(dir, prov, digest, label) {
            if (label === 'Deployed directory') {
              throw new Error('simulated post-sync failure');
            }
            return verifyDirectoryArtifacts(dir, prov, digest, label);
          },
        }),
      /Deployment verification failed; previous extension directory restored: simulated post-sync failure/,
    );
    assert.strictEqual(fs.statSync(targetDir).ino, initialTargetIno);
    assert.strictEqual(
      fs.readFileSync(path.join(targetDir, 'chunks', 'main.js'), 'utf-8'),
      previousMainContent,
    );
    assert.strictEqual(fs.existsSync(path.join(targetDir, 'chunks', 'extra.js')), false);
    assert.strictEqual(fs.readFileSync(retiredMetadataPath, 'utf-8'), previousProvContent);
    fs.writeFileSync(path.join(outDir, 'chunks', 'main.js'), previousMainContent);
    fs.rmSync(path.join(outDir, 'chunks', 'extra.js'));
    writeBuildProvenance(outDir, buildInfo);
    createPassingVerificationReport(root, sourceFingerprint(root), candidate.evidence);

    // Negative: target browserpaw-build.json altered
    const targetProvPath = path.join(targetDir, 'browserpaw-build.json');
    const originalProvContent = fs.readFileSync(targetProvPath, 'utf-8');
    fs.writeFileSync(
      targetProvPath,
      JSON.stringify({ ...JSON.parse(originalProvContent), buildId: 'hacked' }),
    );
    await assert.rejects(
      () => checkDeployment(options),
      /browserpaw-build.json does not match source verbatim/,
    );
    fs.writeFileSync(targetProvPath, originalProvContent, 'utf-8');

    // Negative: missing verification report (.artifacts/verification/latest.json)
    const repPath = path.join(root, '.artifacts', 'verification', 'latest.json');
    fs.rmSync(repPath);
    await assert.rejects(() => checkDeployment(options), /Verification report missing/);

    // Negative: verification report status failed
    createPassingVerificationReport(root, 'mock-fp', candidate.evidence);
    fs.writeFileSync(repPath, JSON.stringify({ status: 'failed', steps: [] }));
    await assert.rejects(
      () => checkDeployment(options),
      /Verification gate failed: status is "failed"/,
    );

    // Negative: verification report missing required steps
    fs.writeFileSync(
      repPath,
      JSON.stringify({ status: 'passed', steps: [{ name: 'lint', status: 'passed' }] }),
    );
    await assert.rejects(
      () => checkDeployment(options),
      /Verification report missing required passed step/,
    );
    createPassingVerificationReport(root, sourceFingerprint(root), candidate.evidence);
    assert.strictEqual((await checkDeployment(options)).valid, true);

    const digestReport = JSON.parse(fs.readFileSync(repPath, 'utf-8'));
    fs.writeFileSync(
      repPath,
      JSON.stringify({ ...digestReport, extensionArtifactDigest: 'wrong-digest' }),
    );
    await assert.rejects(() => checkDeployment(options), /extensionArtifactDigest mismatch/);
    fs.writeFileSync(repPath, JSON.stringify(digestReport));

    const sourceProvenancePath = path.join(outDir, 'browserpaw-build.json');
    fs.appendFileSync(sourceProvenancePath, '\n');
    await assert.rejects(() => deploy(options), /extensionProvenanceDigest mismatch/);
    assert.equal(fs.readFileSync(targetProvPath, 'utf8'), originalProvContent);
    fs.writeFileSync(sourceProvenancePath, originalProvContent);

    const unownedFile = path.join(targetDir, 'unowned.md');
    fs.writeFileSync(unownedFile, '# Unowned document');
    await assert.rejects(() => checkDeployment(options), /file set does not match/);
    await assert.rejects(() => deploy(options), /unmanaged file/);
    assert.ok(fs.existsSync(unownedFile), 'Unknown files are rejected without deletion');
    fs.rmSync(unownedFile);

    const validReport = JSON.parse(fs.readFileSync(repPath, 'utf-8'));
    fs.writeFileSync(
      repPath,
      JSON.stringify({ ...validReport, steps: [...validReport.steps, validReport.steps[0]] }),
    );
    await assert.rejects(() => checkDeployment(options), /exactly the complete passed step set/);

    const wrongNativeReport = {
      ...validReport,
      nativePackageDigest: '0'.repeat(64),
    };
    fs.writeFileSync(repPath, JSON.stringify(wrongNativeReport));
    await assert.rejects(() => deploy(options), /nativePackageDigest mismatch/);
    await assert.rejects(() => checkDeployment(options), /nativePackageDigest mismatch/);
    assert.equal(
      fs.readFileSync(targetProvPath, 'utf8'),
      originalProvContent,
      'A wrong nativePackageDigest must be rejected before replacing the target',
    );

    const partialEvidence = Object.fromEntries(
      Object.entries(candidate.evidence).filter(([key]) => key !== 'nativePackageDigest'),
    );
    await assert.rejects(
      () => assertVerificationReceipt(root, partialEvidence),
      /Verification evidence must contain exactly/,
    );

    fs.writeFileSync(repPath, JSON.stringify(validReport));
    fs.writeFileSync(path.join(root, 'new-source.mjs'), 'export const changed = true;');
    await assert.rejects(() => checkDeployment(options), /sourceFingerprint mismatch/);
  } finally {
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
}

{
  const { root, outDir } = createFixtureSandbox();
  try {
    const extensionKey = 'fixture-key';
    const manifestPath = path.join(outDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, key: extensionKey }));
    writeBuildProvenance(outDir, createBuildInfo({ repoRoot: root, extensionKey }));
    const { dist } = createNativeFixture(root);

    await assert.rejects(
      () => packAssets.prepareVerifiedNativePackage(root),
      /Verification report missing/,
    );
    assert.equal(fs.existsSync(path.join(dist, 'extension')), false);

    let npmInvocations = 0;
    const runNpm = () => {
      npmInvocations += 1;
      return { status: 0, stdout: '[]', stderr: '' };
    };
    await assert.rejects(
      () =>
        packVerifiedNative({
          repoRoot: root,
          packDestination: path.join(root, 'pack-out'),
          packAssets,
          runNpm,
        }),
      /Verification report missing/,
    );
    assert.equal(npmInvocations, 0, 'A missing receipt must stop packaging before npm runs');

    const candidate = await packAssets.inspectNativePackage(root);
    createPassingVerificationReport(root, sourceFingerprint(root), candidate.evidence);
    await packAssets.prepareVerifiedNativePackage(root);
    assert.equal(
      sha256File(path.join(dist, 'extension', 'NOTICE')),
      sha256File(path.join(root, 'NOTICE')),
    );
    fs.writeFileSync(path.join(dist, 'cli.cjs'), 'unverified rebuilt CLI');
    await assert.rejects(
      () =>
        packVerifiedNative({
          repoRoot: root,
          packDestination: path.join(root, 'pack-out'),
          packAssets,
          runNpm,
        }),
      /nativePackageDigest mismatch/,
    );
    assert.equal(npmInvocations, 0, 'A stale receipt must stop packaging before npm runs');
    await assert.rejects(
      () => packAssets.prepareVerifiedNativePackage(root),
      /nativePackageDigest mismatch/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// 6. CLI strict argument validation: reject extra arguments
{
  const resExtra = spawnSync(process.execPath, [scriptPath, '--deploy', 'extra-arg'], {
    cwd: repoRoot,
    encoding: 'utf-8',
  });
  assert.strictEqual(resExtra.status, 1, 'CLI must reject extra argument');

  const resUnknown = spawnSync(process.execPath, [scriptPath, '--unknown'], {
    cwd: repoRoot,
    encoding: 'utf-8',
  });
  assert.strictEqual(resUnknown.status, 1, 'CLI must reject unknown argument');
}

// 7. CSP, externally_connectable, and non-deploy sentinel checks
{
  const { root, outDir } = createFixtureSandbox();
  try {
    writeBuildProvenance(outDir, createBuildInfo({ repoRoot: root }));
    const manifestPath = path.join(outDir, 'manifest.json');
    const goodManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    for (const badCsp of [
      "script-src 'self' 'unsafe-inline'; object-src 'self';",
      "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
      undefined,
    ]) {
      const mutated = { ...goodManifest };
      if (badCsp === undefined) delete mutated.content_security_policy;
      else mutated.content_security_policy = { extension_pages: badCsp };
      fs.writeFileSync(manifestPath, JSON.stringify(mutated));
      assert.throws(() => checkBuild({ repoRoot: root, outDir }), /extension_pages CSP/);
    }

    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ ...goodManifest, externally_connectable: { matches: ['https://*/*'] } }),
    );
    assert.throws(() => checkBuild({ repoRoot: root, outDir }), /externally_connectable/);

    // Non-deploy sentinel: checkBuild and provenance generation never write to sync targets
    fs.writeFileSync(manifestPath, JSON.stringify(goodManifest));
    const syncTarget = path.join(root, 'sentinel-sync-dir');
    fs.mkdirSync(syncTarget, { recursive: true });
    const sentinelFile = path.join(syncTarget, 'sentinel.txt');
    fs.writeFileSync(sentinelFile, 'untouched');
    const sentinelHashBefore = sha256File(sentinelFile);
    fs.writeFileSync(
      path.join(root, 'browserpaw.local.json'),
      JSON.stringify({ extensionSyncDir: syncTarget }),
    );
    const prevSyncEnv = process.env.BROWSERPAW_EXTENSION_SYNC_DIR;
    process.env.BROWSERPAW_EXTENSION_SYNC_DIR = syncTarget;
    try {
      writeBuildProvenance(outDir, createBuildInfo({ repoRoot: root }));
      checkBuild({ repoRoot: root, outDir });
    } finally {
      if (prevSyncEnv === undefined) delete process.env.BROWSERPAW_EXTENSION_SYNC_DIR;
      else process.env.BROWSERPAW_EXTENSION_SYNC_DIR = prevSyncEnv;
    }
    assert.equal(sha256File(sentinelFile), sentinelHashBefore);
    assert.deepEqual(fs.readdirSync(syncTarget), ['sentinel.txt']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

console.log('All enhanced extension-artifacts.test.mjs checks passed.');
