import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  writeFileSync,
  copyFileSync,
  renameSync,
  lstatSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import { resolve, join, relative, dirname, sep, isAbsolute, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import process from 'node:process';
import os from 'node:os';
import console from 'node:console';

import { REQUIRED_STEP_NAMES, sourceFingerprint } from './verify.mjs';
import { loadPackAssets, resolveRepoRoot, walkDirectory } from './lib/repo.mjs';
export { REQUIRED_STEP_NAMES };

export const repoRoot = resolveRepoRoot();
export const defaultOutDir = resolve(repoRoot, 'app/chrome-extension/.output/chrome-mv3');
export const REQUIRED_VERIFICATION_EVIDENCE = Object.freeze([
  'extensionBuildId',
  'extensionArtifactDigest',
  'extensionProvenanceDigest',
  'nativePackageDigest',
]);

export function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

/**
 * Stable digest over the complete artifact dictionary recorded in
 * browserpaw-build.json. Deployment/packaging gates bind to this value so a
 * verification pass cannot be reused for a different built extension.
 */
export function calculateExtensionArtifactDigest(artifacts) {
  const entries = Object.keys(artifacts || {}).sort();
  const lines = entries.map((relPath) => `${relPath}:${artifacts[relPath]}`);
  return sha256Buffer(Buffer.from(lines.join('\n'), 'utf-8'));
}

/**
 * True when a path.relative() result denotes a descendant of the base path.
 * On Windows, path.relative() returns an absolute path when the two inputs are
 * on different drives; that must not be mistaken for a subdirectory.
 */
export function isPathInsideRelative(relPath) {
  if (!relPath || relPath === '..') return false;
  if (isAbsolute(relPath) || win32.isAbsolute(relPath)) return false;
  return (
    !relPath.startsWith('..' + sep) && !relPath.startsWith('../') && !relPath.startsWith('..\\')
  );
}

export function scanDirectoryFiles(dir, excludeDirs = new Set(), baseDir = dir) {
  // Public name kept for pack-assets.cjs; implementation lives in repo.mjs so
  // every script walks the tree identically.
  return walkDirectory(dir, excludeDirs, baseDir);
}

export function calculateExtensionSourceFingerprint(root = repoRoot) {
  const extensionDir = resolve(root, 'app/chrome-extension');
  const sharedDir = resolve(root, 'packages/shared/src');
  const scriptFile = resolve(root, 'scripts/extension-artifacts.mjs');

  const excludes = new Set(['node_modules', '.output', '.wxt', '.omc', 'dist', '.git', 'tests']);
  const files = [];

  if (existsSync(extensionDir)) {
    files.push(...scanDirectoryFiles(extensionDir, excludes, root));
  }
  if (existsSync(sharedDir)) {
    files.push(
      ...scanDirectoryFiles(
        sharedDir,
        new Set(['node_modules', 'tests', '__tests__']),
        root,
      ).filter((file) => !/\.(?:test|spec)\.[^/]+$/i.test(file.relPath)),
    );
  }
  for (const sharedFile of ['packages/shared/package.json', 'packages/shared/tsconfig.json']) {
    const full = resolve(root, sharedFile);
    if (existsSync(full)) {
      files.push({ fullPath: full, relPath: sharedFile });
    }
  }
  if (existsSync(scriptFile)) {
    files.push({ fullPath: scriptFile, relPath: 'scripts/extension-artifacts.mjs' });
  }

  for (const rootFile of ['pnpm-lock.yaml', 'package.json', 'pnpm-workspace.yaml', 'NOTICE']) {
    const full = resolve(root, rootFile);
    if (existsSync(full)) {
      files.push({ fullPath: full, relPath: rootFile });
    }
  }

  files.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const sourceInputs = {};
  const hashLines = [];

  for (const file of files) {
    if (/\.md$/i.test(file.relPath)) continue;
    const hash = file.hash || sha256File(file.fullPath);
    sourceInputs[file.relPath] = hash;
    hashLines.push(`${file.relPath}:${hash}`);
  }

  const sourceHash = sha256Buffer(Buffer.from(hashLines.join('\n'), 'utf-8'));
  return { sourceHash, sourceInputs };
}

export function calculateSharedBuildDigest(root = repoRoot) {
  const sharedDist = resolve(root, 'packages/shared/dist');
  if (!existsSync(sharedDist)) {
    throw new Error(
      `Shared build output is missing: ${sharedDist}. Run pnpm build:shared before building the extension.`,
    );
  }
  assertNoSymlinksInTree(sharedDist);
  const files = scanDirectoryFiles(sharedDist).sort((a, b) => a.relPath.localeCompare(b.relPath));
  if (files.length === 0) {
    throw new Error(
      `Shared build output is empty: ${sharedDist}. Run pnpm build:shared before building the extension.`,
    );
  }

  const artifacts = {};
  const lines = [];
  for (const file of files) {
    assertSafeArtifactRelativePath(file.relPath);
    const digest = sha256File(file.fullPath);
    artifacts[file.relPath] = digest;
    lines.push(`${file.relPath}:${digest}`);
  }
  return {
    sharedBuildDigest: sha256Buffer(Buffer.from(lines.join('\n'), 'utf-8')),
    artifacts,
  };
}

export function createBuildInfo(options = {}) {
  const root = options.repoRoot || repoRoot;
  const buildMode = options.buildMode || 'production';
  const { sourceHash, sourceInputs } = calculateExtensionSourceFingerprint(root);
  const { sharedBuildDigest } = calculateSharedBuildDigest(root);
  const identityHash = sha256Buffer(
    Buffer.from(
      JSON.stringify({
        sourceHash,
        sharedBuildDigest,
        extensionKey: options.extensionKey || '',
        buildMode,
      }),
      'utf-8',
    ),
  );
  const buildId = `paw-${identityHash.slice(0, 12)}`;

  return {
    buildId,
    buildTime: new Date().toISOString(),
    buildMode,
    sourceHash,
    sharedBuildDigest,
    identityHash,
    sourceInputs,
  };
}

export function writeBuildProvenance(outDir = defaultOutDir, buildInfo) {
  if (!existsSync(outDir)) {
    throw new Error(`Build output directory does not exist: ${outDir}`);
  }

  assertNoSymlinksInTree(outDir);

  const files = scanDirectoryFiles(outDir).filter((f) => f.relPath !== 'browserpaw-build.json');
  const artifacts = {};
  for (const file of files) {
    artifacts[file.relPath] = sha256File(file.fullPath);
  }

  const provenance = {
    buildId: buildInfo.buildId,
    buildTime: buildInfo.buildTime || new Date().toISOString(),
    buildMode: buildInfo.buildMode || 'production',
    sourceHash: buildInfo.sourceHash,
    sharedBuildDigest: buildInfo.sharedBuildDigest,
    identityHash: buildInfo.identityHash,
    sourceInputs: buildInfo.sourceInputs,
    artifacts,
  };

  const provenancePath = join(outDir, 'browserpaw-build.json');
  writeFileSync(provenancePath, JSON.stringify(provenance, null, 2), 'utf-8');
  return provenance;
}

function manifestReferenceError(label, reference) {
  return new Error(`Invalid manifest reference (${label}): ${String(reference)}`);
}

function containsControlCharacters(value) {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function resolveManifestReference(outDir, reference, label, options = {}) {
  const allowLeadingSlash = options.allowLeadingSlash === true;
  if (
    typeof reference !== 'string' ||
    !reference ||
    reference !== reference.trim() ||
    containsControlCharacters(reference) ||
    reference.includes('\\')
  ) {
    throw manifestReferenceError(label, reference);
  }

  let rel = reference;
  if (rel.startsWith('/')) {
    if (!allowLeadingSlash || rel.startsWith('//')) {
      throw manifestReferenceError(label, reference);
    }
    rel = rel.slice(1);
  }
  if (!rel || isAbsolute(rel) || win32.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) {
    throw manifestReferenceError(label, reference);
  }

  const segments = rel.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw manifestReferenceError(label, reference);
  }

  const resolved = resolve(outDir, rel);
  if (!isPathInsideRelative(relative(outDir, resolved))) {
    throw manifestReferenceError(label, reference);
  }
  return { rel, resolved, hasGlob: /[*?]/.test(rel) };
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
}

function assertManifestFileReference(outDir, reference, label, options = {}) {
  const { rel, resolved, hasGlob } = resolveManifestReference(outDir, reference, label, options);
  if (hasGlob) {
    const pattern = globToRegExp(rel);
    if (!scanDirectoryFiles(outDir).some((file) => pattern.test(file.relPath))) {
      throw manifestReferenceError(label, reference);
    }
    return;
  }
  const stat = lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    throw manifestReferenceError(label, reference);
  }
}

function assertWebAccessibleMatchPattern(pattern, index) {
  const label = `web_accessible_resources[${index}].matches`;
  if (
    typeof pattern !== 'string' ||
    !pattern ||
    pattern !== pattern.trim() ||
    containsControlCharacters(pattern) ||
    pattern.includes('\\')
  ) {
    throw manifestReferenceError(label, pattern);
  }
  if (pattern === '<all_urls>') return;

  const match = /^(?:\*|https?|wss?|ftp|file):\/\/([^/]+)(\/.*)$/.exec(pattern);
  if (!match || match[2].split('/').includes('..')) {
    throw manifestReferenceError(label, pattern);
  }
}

function assertStringArray(value, label) {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`${label} must be an array of strings`);
  }
}

function validateManifestReferences(outDir, manifest) {
  const fileReferences = [];
  const addReference = (reference, label, options) => {
    if (reference === undefined || reference === null) return;
    fileReferences.push({ reference, label, options });
  };

  addReference(manifest.background?.service_worker, 'background.service_worker');
  addReference(manifest.action?.default_popup, 'action.default_popup');
  addReference(manifest.options_ui?.page, 'options_ui.page');
  addReference(manifest.side_panel?.default_path, 'side_panel.default_path');

  for (const [size, icon] of Object.entries(manifest.icons || {})) {
    addReference(icon, `icons.${size}`);
  }
  if (typeof manifest.action?.default_icon === 'string') {
    addReference(manifest.action.default_icon, 'action.default_icon');
  } else {
    for (const [size, icon] of Object.entries(manifest.action?.default_icon || {})) {
      addReference(icon, `action.default_icon.${size}`);
    }
  }

  if (manifest.content_scripts !== undefined) {
    if (!Array.isArray(manifest.content_scripts)) {
      throw new Error('manifest content_scripts must be an array');
    }
    for (const [index, script] of manifest.content_scripts.entries()) {
      for (const kind of ['js', 'css']) {
        if (script?.[kind] === undefined) continue;
        assertStringArray(script[kind], `content_scripts[${index}].${kind}`);
        for (const [fileIndex, file] of script[kind].entries()) {
          addReference(file, `content_scripts[${index}].${kind}[${fileIndex}]`);
        }
      }
    }
  }

  if (manifest.web_accessible_resources !== undefined) {
    if (!Array.isArray(manifest.web_accessible_resources)) {
      throw new Error('manifest web_accessible_resources must be an array');
    }
    for (const [index, entry] of manifest.web_accessible_resources.entries()) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`web_accessible_resources[${index}] must be an object`);
      }
      assertStringArray(entry.resources, `web_accessible_resources[${index}].resources`);
      if (entry.resources.length === 0) {
        throw new Error(`web_accessible_resources[${index}].resources must not be empty`);
      }
      for (const [resourceIndex, resource] of entry.resources.entries()) {
        addReference(resource, `web_accessible_resources[${index}].resources[${resourceIndex}]`, {
          allowLeadingSlash: true,
        });
      }
      if (entry.matches !== undefined) {
        assertStringArray(entry.matches, `web_accessible_resources[${index}].matches`);
        if (entry.matches.length === 0) {
          throw new Error(`web_accessible_resources[${index}].matches must not be empty`);
        }
        for (const pattern of entry.matches) {
          assertWebAccessibleMatchPattern(pattern, index);
        }
      } else if (entry.extension_ids === undefined) {
        throw new Error(`web_accessible_resources[${index}] must define matches or extension_ids`);
      }
    }
  }

  for (const { reference, label, options } of fileReferences) {
    assertManifestFileReference(outDir, reference, label, options);
  }
}

export function checkBuild(options = {}) {
  const root = options.repoRoot || repoRoot;
  const outDir = options.outDir || defaultOutDir;

  if (!existsSync(outDir)) {
    throw new Error(`Build output directory does not exist: ${outDir}`);
  }
  assertNoSymlinksInTree(outDir);

  const manifestPath = join(outDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`manifest.json missing in build output: ${outDir}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  } catch (e) {
    throw new Error(`manifest.json is invalid JSON: ${e.message}`);
  }

  if (manifest.manifest_version !== 3) {
    throw new Error(
      `manifest.json must be MV3, got manifest_version: ${manifest.manifest_version}`,
    );
  }
  if (!manifest.version || typeof manifest.version !== 'string') {
    throw new Error('manifest.json must contain a valid string version');
  }
  const packageVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')).version;
  if (manifest.version !== packageVersion) {
    throw new Error(
      `Extension manifest version ${manifest.version} does not match package version ${packageVersion}`,
    );
  }
  if (manifest.externally_connectable) {
    throw new Error('manifest.json must not declare externally_connectable');
  }
  const extensionCsp = manifest.content_security_policy?.extension_pages;
  if (
    typeof extensionCsp !== 'string' ||
    !/script-src\s+'self'/.test(extensionCsp) ||
    /unsafe-inline|unsafe-eval|wasm-unsafe-eval/i.test(extensionCsp)
  ) {
    throw new Error(
      `manifest.json extension_pages CSP must enforce script-src 'self' without unsafe-inline/unsafe-eval/wasm-unsafe-eval, got: ${extensionCsp ?? 'missing'}`,
    );
  }

  validateManifestReferences(outDir, manifest);

  const provenancePath = join(outDir, 'browserpaw-build.json');
  if (!existsSync(provenancePath)) {
    throw new Error(`browserpaw-build.json missing in build output: ${outDir}`);
  }

  let provenance;
  try {
    provenance = JSON.parse(readFileSync(provenancePath, 'utf-8'));
  } catch (e) {
    throw new Error(`browserpaw-build.json is invalid JSON: ${e.message}`);
  }

  if (
    !provenance.buildId ||
    !provenance.sourceHash ||
    !provenance.sharedBuildDigest ||
    !provenance.artifacts
  ) {
    throw new Error(
      'browserpaw-build.json is missing required fields (buildId, sourceHash, sharedBuildDigest, artifacts)',
    );
  }
  if (!provenance.identityHash) {
    throw new Error('browserpaw-build.json is missing required field identityHash');
  }

  const artifactKeys = Object.keys(provenance.artifacts);
  if (artifactKeys.length === 0) {
    throw new Error('Build artifacts dictionary cannot be empty');
  }

  if (!provenance.artifacts['manifest.json']) {
    throw new Error('manifest.json must be present in build artifacts dictionary');
  }

  // Exact file set check: disk files (excluding provenance itself) must match artifacts list precisely
  const actualFiles = scanDirectoryFiles(outDir).filter(
    (f) => f.relPath !== 'browserpaw-build.json',
  );
  const actualFileSet = new Set(actualFiles.map((f) => f.relPath));
  const expectedFileSet = new Set(artifactKeys);

  for (const rel of artifactKeys) {
    if (/\.md$/i.test(rel)) {
      throw new Error(`Development document must not be packaged: ${rel}`);
    }
    if (isAbsolute(rel) || rel.startsWith('/') || rel.startsWith('\\') || rel.includes('..')) {
      throw new Error(`Invalid artifact path in provenance: ${rel}`);
    }
    if (!actualFileSet.has(rel)) {
      throw new Error(`Artifact listed in provenance is missing on disk: ${rel}`);
    }
    const fullPath = join(outDir, rel);
    const actualHash = sha256File(fullPath);
    if (actualHash !== provenance.artifacts[rel]) {
      throw new Error(
        `Artifact hash mismatch for ${rel}: expected ${provenance.artifacts[rel]}, got ${actualHash}`,
      );
    }
  }

  for (const actualRel of actualFileSet) {
    if (!expectedFileSet.has(actualRel)) {
      throw new Error(`Untracked extraneous artifact found on disk: ${actualRel}`);
    }
  }

  for (const [artifact, source] of [
    ['LICENSE', 'app/chrome-extension/LICENSE'],
    ['NOTICE', 'NOTICE'],
  ]) {
    if (provenance.artifacts[artifact] !== sha256File(join(root, source))) {
      throw new Error(`Packaged ${artifact} does not match ${source}`);
    }
  }

  const expected = createBuildInfo({
    repoRoot: root,
    extensionKey: manifest.key,
    buildMode: provenance.buildMode || 'production',
  });
  if (expected.sharedBuildDigest !== provenance.sharedBuildDigest) {
    throw new Error(
      `Shared build output digest mismatch: packages/shared/dist changed since the extension build (${expected.sharedBuildDigest} !== ${provenance.sharedBuildDigest}). Rebuild shared and the extension.`,
    );
  }
  if (expected.sourceHash !== provenance.sourceHash) {
    throw new Error(
      `Source fingerprint mismatch: extension build inputs have changed since build (${expected.sourceHash} !== ${provenance.sourceHash})`,
    );
  }
  if (
    provenance.identityHash !== expected.identityHash ||
    provenance.buildId !== expected.buildId
  ) {
    throw new Error(
      `Build identity mismatch: manifest key or build mode changed since build (expected ${expected.buildId}, got ${provenance.buildId})`,
    );
  }

  return {
    valid: true,
    manifest,
    provenance,
    evidence: {
      extensionBuildId: provenance.buildId,
      extensionArtifactDigest: calculateExtensionArtifactDigest(provenance.artifacts),
      extensionProvenanceDigest: sha256File(provenancePath),
    },
  };
}

export function assertNoSymlink(p) {
  let curr = resolve(p);
  while (true) {
    try {
      const stat = lstatSync(curr, { throwIfNoEntry: false });
      const isMacSystemRootLink =
        stat?.isSymbolicLink() &&
        (curr === '/var' || curr === '/tmp' || curr === '/etc') &&
        resolve(dirname(curr), readlinkSync(curr)) === `/private${curr}`;
      if (stat?.isSymbolicLink() && !isMacSystemRootLink) {
        throw new Error('Security violation: symlink or junction forbidden: ' + curr);
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const parent = dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
}

export function assertNoSymlinksInTree(dir) {
  if (!existsSync(dir)) return;
  assertNoSymlink(dir);
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    assertNoSymlink(fullPath);
    if (entry.isDirectory()) {
      assertNoSymlinksInTree(fullPath);
    }
  }
}

export function resolveRealSafe(p) {
  assertNoSymlink(p);
  let curr = resolve(p);
  while (!existsSync(curr)) {
    const parent = dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  const realBase = existsSync(curr) ? realpathSync(curr) : resolve(curr);
  return resolve(realBase, relative(curr, resolve(p)));
}

export function validateSyncTargetBoundaries(target, root = repoRoot, src = defaultOutDir) {
  assertNoSymlink(target);
  const realRepo = realpathSync(root);
  const realSrc = existsSync(src) ? realpathSync(src) : src;
  const realTarget = resolveRealSafe(target);

  const relFromSrcToTarget = relative(realSrc, realTarget);
  if (realTarget === realSrc || isPathInsideRelative(relFromSrcToTarget)) {
    throw new Error('Security boundary violation: Target cannot be source or inside source.');
  }
  if (realTarget === realRepo) {
    throw new Error('Security boundary violation: Target cannot be repository root.');
  }

  const relFromTargetToRepo = relative(realTarget, realRepo);
  if (isPathInsideRelative(relFromTargetToRepo)) {
    throw new Error(
      'Security boundary violation: Target cannot be an ancestor/parent of repository root.',
    );
  }
  if (isPathInsideRelative(relative(realTarget, realSrc))) {
    throw new Error('Security boundary violation: Target cannot contain the build output.');
  }

  try {
    const realHome = realpathSync(os.homedir());
    if (realTarget === realHome) {
      throw new Error('Security boundary violation: Target cannot be user home directory.');
    }
  } catch (e) {
    if (e.message && e.message.startsWith('Security boundary')) throw e;
  }

  if (realTarget === resolve('/') || realTarget.match(/^[a-zA-Z]:\\?$/)) {
    throw new Error('Security boundary violation: Target cannot be filesystem root.');
  }

  return { realTarget };
}

export function resolveSyncTarget(options = {}) {
  const envTarget = (process.env.BROWSERPAW_EXTENSION_SYNC_DIR || '').trim();
  const root = options.repoRoot || repoRoot;

  if (envTarget) {
    return isAbsolute(envTarget) ? envTarget : resolve(root, envTarget);
  }

  const configPath = join(root, 'browserpaw.local.json');
  if (existsSync(configPath)) {
    let cfg;
    try {
      cfg = JSON.parse(readFileSync(configPath, 'utf-8'));
    } catch (e) {
      throw new Error(`browserpaw.local.json is invalid JSON: ${e.message}`);
    }

    if (typeof cfg?.extensionSyncDir !== 'string' || !cfg.extensionSyncDir.trim()) {
      throw new Error('browserpaw.local.json missing or invalid extensionSyncDir string');
    }

    const dir = cfg.extensionSyncDir.trim();
    return isAbsolute(dir) ? dir : resolve(root, dir);
  }

  return null;
}

function siblingTempPath(targetDir, prefix) {
  const parent = dirname(targetDir);
  const base = `${prefix}-${process.pid}-${Date.now()}`;
  let candidate = join(parent, base);
  let suffix = 1;
  while (existsSync(candidate)) {
    candidate = join(parent, `${base}-${suffix++}`);
  }
  return candidate;
}

function assertSafeArtifactRelativePath(relPath) {
  if (
    isAbsolute(relPath) ||
    win32.isAbsolute(relPath) ||
    relPath.startsWith('/') ||
    relPath.startsWith('\\') ||
    relPath.split(/[\\/]/).includes('..')
  ) {
    throw new Error(`Invalid artifact path: ${relPath}`);
  }
}

export function verifyDirectoryArtifacts(dir, provenance, provenanceDigest, label) {
  assertNoSymlinksInTree(dir);
  const expected = new Set(Object.keys(provenance.artifacts));
  const actualFiles = scanDirectoryFiles(dir).filter(
    (file) => file.relPath !== 'browserpaw-build.json',
  );
  const actual = new Set(actualFiles.map((file) => file.relPath));

  for (const relPath of expected) {
    if (!actual.has(relPath)) throw new Error(`${label} is missing artifact: ${relPath}`);
    const actualHash = sha256File(join(dir, relPath));
    if (actualHash !== provenance.artifacts[relPath]) {
      throw new Error(
        `${label} artifact hash mismatch for ${relPath}: ${actualHash} !== ${provenance.artifacts[relPath]}`,
      );
    }
  }
  for (const relPath of actual) {
    if (!expected.has(relPath)) {
      throw new Error(`${label} has untracked extraneous artifact: ${relPath}`);
    }
  }

  const provenanceFile = join(dir, 'browserpaw-build.json');
  if (!existsSync(provenanceFile)) {
    throw new Error(`${label} is missing browserpaw-build.json`);
  }
  if (sha256File(provenanceFile) !== provenanceDigest) {
    throw new Error(`${label} browserpaw-build.json does not match source verbatim`);
  }
}

function assertManagedDeploymentTarget(targetDir) {
  const files = scanDirectoryFiles(targetDir).filter(
    (entry) => entry.relPath !== 'browserpaw-build.json',
  );
  if (files.length === 0) return;
  const metadataPath = join(targetDir, 'browserpaw-build.json');
  const previous = existsSync(metadataPath)
    ? JSON.parse(readFileSync(metadataPath, 'utf8'))?.artifacts
    : undefined;
  const unmanaged = files.find((entry) => !previous || !Object.hasOwn(previous, entry.relPath));
  if (unmanaged) {
    throw new Error(`Deployment target contains an unmanaged file: ${unmanaged.relPath}`);
  }
}

export function unpackedExtensionId(manifestPath, installDir) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new Error(`Cannot determine the extension ID from manifest.json: ${manifestPath}`);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`Invalid manifest.json: ${manifestPath}`);
  }

  let identity;
  if (Object.hasOwn(manifest, 'key')) {
    const rawKey = typeof manifest.key === 'string' ? manifest.key : '';
    const pem = /^-----BEGIN (PUBLIC|PRIVATE) KEY-----([\s\S]+)-----END \1 KEY-----\s*$/.exec(
      rawKey,
    );
    const key = (pem?.[2] ?? rawKey).replace(/[\t\n\f\r ]/g, '');
    const decoded = Buffer.from(key, 'base64');
    const canonicalKey = decoded.toString('base64');
    if (!key || (canonicalKey !== key && canonicalKey.replace(/=+$/, '') !== key)) {
      throw new Error(
        `Cannot determine the extension ID from an invalid manifest key: ${manifestPath}`,
      );
    }
    identity = decoded;
  } else {
    const windows = process.platform === 'win32';
    const normalizedPath = windows
      ? installDir.replace(/^[a-z]:/, (drive) => drive.toUpperCase())
      : installDir;
    identity = Buffer.from(normalizedPath, windows ? 'utf16le' : 'utf8');
  }

  return sha256Buffer(identity)
    .slice(0, 32)
    .replace(/[\da-f]/g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
}

function assertStableDeploymentId(stageDir, targetDir) {
  const installDir = resolveRealSafe(targetDir);
  const nextId = unpackedExtensionId(join(stageDir, 'manifest.json'), installDir);
  const targetManifest = join(targetDir, 'manifest.json');
  if (existsSync(targetManifest)) {
    const currentId = unpackedExtensionId(targetManifest, installDir);
    if (currentId !== nextId) {
      throw new Error(
        `Extension ID would change in ${targetDir}: ${currentId} -> ${nextId}. Deploy to a fresh directory and uninstall the old extension in chrome://extensions when migrating IDs.`,
      );
    }
  } else if (existsSync(join(targetDir, 'browserpaw-build.json'))) {
    throw new Error(
      `Cannot verify the existing extension ID: manifest.json is missing in ${targetDir}`,
    );
  }
  assertChromeRegistrationId(installDir, nextId);
  return nextId;
}

function assertChromeRegistrationId(installDir, extensionId) {
  const localAppData = process.env.LOCALAPPDATA;
  if (process.platform !== 'win32' || !localAppData) return;
  const userData = join(localAppData, 'Google', 'Chrome', 'User Data');
  if (!existsSync(userData)) return;

  const conflicts = new Set();
  for (const profile of readdirSync(userData, { withFileTypes: true })) {
    if (!profile.isDirectory()) continue;
    if (profile.name !== 'Default' && !profile.name.startsWith('Profile ')) continue;
    for (const fileName of ['Preferences', 'Secure Preferences']) {
      const filePath = join(userData, profile.name, fileName);
      let preferences;
      try {
        preferences = JSON.parse(readFileSync(filePath, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw new Error(`Cannot check Chrome extension registrations in ${filePath}`, {
          cause: error,
        });
      }
      for (const [id, entry] of Object.entries(preferences?.extensions?.settings ?? {})) {
        if (id === extensionId || !/^[a-p]{32}$/.test(id)) continue;
        if (typeof entry?.path !== 'string' || !isAbsolute(entry.path)) continue;
        if (relative(installDir, entry.path) === '') conflicts.add(`${id} (${profile.name})`);
      }
    }
  }

  if (conflicts.size > 0) {
    throw new Error(
      `Chrome has conflicting extension IDs for ${installDir}: expected ${extensionId}, found ${[...conflicts].join(', ')}. Remove the stale entries in chrome://extensions or deploy to a fresh directory.`,
    );
  }
}

export async function getCanonicalVerificationEvidence(root = repoRoot, packAssetsOverride) {
  const packAssets = packAssetsOverride || (await loadPackAssets(root));
  const { evidence } = await packAssets.inspectNativePackage(root);
  return evidence;
}

export function assertCompleteVerificationEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    throw new Error(
      'Verification evidence is missing; the complete canonical evidence set is required.',
    );
  }
  const fields = Object.keys(evidence).sort();
  const required = [...REQUIRED_VERIFICATION_EVIDENCE].sort();
  if (
    fields.length !== required.length ||
    fields.some((field, index) => field !== required[index])
  ) {
    throw new Error(
      `Verification evidence must contain exactly: ${REQUIRED_VERIFICATION_EVIDENCE.join(', ')}`,
    );
  }
  for (const field of REQUIRED_VERIFICATION_EVIDENCE) {
    if (typeof evidence[field] !== 'string' || !evidence[field]) {
      throw new Error(`Verification evidence ${field} must be a non-empty string`);
    }
  }
}

function pruneEmptySubdirs(dir, isRoot = true) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      pruneEmptySubdirs(join(dir, entry.name), false);
    }
  }
  if (!isRoot && readdirSync(dir).length === 0) {
    rmdirSync(dir);
  }
}

function restoreTargetInPlace(targetDir, backupDir, previousFiles, previousSet, hadTarget) {
  if (!hadTarget) {
    if (existsSync(targetDir)) {
      rmSync(targetDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    }
    return;
  }
  for (const { fullPath, relPath } of scanDirectoryFiles(targetDir)) {
    if (!previousSet.has(relPath)) {
      rmSync(fullPath, { force: true, maxRetries: 2, retryDelay: 100 });
    }
  }
  for (const { relPath } of previousFiles) {
    const backupSrc = join(backupDir, relPath);
    const destPath = join(targetDir, relPath);
    if (!existsSync(backupSrc)) continue;
    mkdirSync(dirname(destPath), { recursive: true });
    copyFileSync(backupSrc, destPath);
  }
  pruneEmptySubdirs(targetDir);
}

export async function deploy(options = {}) {
  const root = options.repoRoot || repoRoot;
  const outDir = options.outDir || defaultOutDir;
  const targetDir = options.targetDir || resolveSyncTarget({ repoRoot: root });
  const verifyDirectory = options.verifyDirectory || verifyDirectoryArtifacts;

  if (!targetDir) {
    throw new Error(
      'Deployment target not configured: BROWSERPAW_EXTENSION_SYNC_DIR env unset and browserpaw.local.json missing extensionSyncDir',
    );
  }

  // 1. Bind the receipt to both the extension and the Native package.
  const packAssets = options.packAssets || (await loadPackAssets(root));
  const { provenance, evidence } = await packAssets.inspectNativePackage(root, {
    extensionDir: outDir,
  });
  await assertVerificationReceipt(root, evidence, { canonicalEvidence: evidence });

  // 2. Validate target boundaries & verify existing target tree has no symlinks
  validateSyncTargetBoundaries(targetDir, root, outDir);
  assertNoSymlinksInTree(targetDir);
  assertManagedDeploymentTarget(targetDir);

  // 3. Stage a complete copy in a sibling directory and verify every artifact
  // before the live target is touched.
  mkdirSync(dirname(targetDir), { recursive: true });
  const stageDir = siblingTempPath(targetDir, '.browserpaw-stage');
  const backupDir = siblingTempPath(targetDir, '.browserpaw-backup');
  const sourceProvFile = join(outDir, 'browserpaw-build.json');
  const artifactEntries = Object.keys(provenance.artifacts).sort();
  const expectedEntries = [...artifactEntries, 'browserpaw-build.json'];
  const expectedSet = new Set(expectedEntries);
  let extensionId;
  let backupCreated = false;
  let hadTarget = false;
  let previousFiles = [];
  let previousSet = new Set();
  try {
    mkdirSync(stageDir, { recursive: true });
    for (const relPath of artifactEntries) {
      assertSafeArtifactRelativePath(relPath);
      const destination = join(stageDir, relPath);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(join(outDir, relPath), destination);
    }
    copyFileSync(sourceProvFile, join(stageDir, 'browserpaw-build.json'));
    verifyDirectory(stageDir, provenance, evidence.extensionProvenanceDigest, 'Staging directory');
    extensionId = assertStableDeploymentId(stageDir, targetDir);

    // 4. Sync in place so targetDir itself keeps its directory identity/handle.
    // Moving or replacing the loaded unpacked directory causes Chrome on Windows
    // to unload/drop the extension from chrome://extensions.
    hadTarget = existsSync(targetDir);
    if (!hadTarget) {
      mkdirSync(targetDir, { recursive: true });
    } else {
      previousFiles = scanDirectoryFiles(targetDir);
      previousSet = new Set(previousFiles.map((entry) => entry.relPath));
      if (previousFiles.length > 0) {
        mkdirSync(backupDir, { recursive: true });
        backupCreated = true;
        for (const { fullPath, relPath } of previousFiles) {
          const backupDest = join(backupDir, relPath);
          mkdirSync(dirname(backupDest), { recursive: true });
          copyFileSync(fullPath, backupDest);
        }
      }
    }

    try {
      for (const relPath of expectedEntries) {
        assertSafeArtifactRelativePath(relPath);
        const stagePath = join(stageDir, relPath);
        const destPath = join(targetDir, relPath);
        const expectedHash =
          relPath === 'browserpaw-build.json'
            ? evidence.extensionProvenanceDigest
            : provenance.artifacts[relPath];
        if (existsSync(destPath) && sha256File(destPath) === expectedHash) {
          continue;
        }
        mkdirSync(dirname(destPath), { recursive: true });
        renameSync(stagePath, destPath);
      }

      for (const { fullPath, relPath } of previousFiles) {
        if (!expectedSet.has(relPath)) {
          rmSync(fullPath, { force: true, maxRetries: 2, retryDelay: 100 });
        }
      }
      pruneEmptySubdirs(targetDir);

      verifyDirectory(
        targetDir,
        provenance,
        evidence.extensionProvenanceDigest,
        'Deployed directory',
      );
    } catch (error) {
      restoreTargetInPlace(targetDir, backupDir, previousFiles, previousSet, hadTarget);
      throw new Error(
        `Deployment verification failed; previous extension directory restored: ${error.message}`,
      );
    }
  } finally {
    if (existsSync(stageDir)) {
      rmSync(stageDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    }
    if (backupCreated && existsSync(backupDir)) {
      rmSync(backupDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    }
  }

  return {
    success: true,
    targetDir,
    buildId: provenance.buildId,
    artifactDigest: evidence.extensionArtifactDigest,
    extensionId,
  };
}

export async function checkDeployment(options = {}) {
  const root = options.repoRoot || repoRoot;
  const outDir = options.outDir || defaultOutDir;
  const targetDir = options.targetDir || resolveSyncTarget({ repoRoot: root });

  if (!targetDir) {
    throw new Error(
      'Deployment target not configured: BROWSERPAW_EXTENSION_SYNC_DIR env unset and browserpaw.local.json missing extensionSyncDir',
    );
  }

  // 1. Check source build provenance, Native package inputs, and receipt freshness.
  const packAssets = options.packAssets || (await loadPackAssets(root));
  const { provenance: sourceProvenance, evidence } = await packAssets.inspectNativePackage(root, {
    extensionDir: outDir,
  });

  // 2. Target must exist, pass boundaries, and have clean symlink tree
  if (!existsSync(targetDir)) {
    throw new Error(`Deployment target directory does not exist: ${targetDir}`);
  }
  validateSyncTargetBoundaries(targetDir, root, outDir);
  assertNoSymlinksInTree(targetDir);
  const targetFiles = scanDirectoryFiles(targetDir).filter(
    (file) => file.relPath !== 'browserpaw-build.json',
  );
  if (
    targetFiles.length !== Object.keys(sourceProvenance.artifacts).length ||
    targetFiles.some((file) => !(file.relPath in sourceProvenance.artifacts))
  ) {
    throw new Error('Deployment target file set does not match build artifacts');
  }

  const targetManifestPath = join(targetDir, 'manifest.json');
  if (!existsSync(targetManifestPath)) {
    throw new Error(`Deployment target missing manifest.json: ${targetDir}`);
  }

  const sourceProvFile = join(outDir, 'browserpaw-build.json');
  const targetProvFile = join(targetDir, 'browserpaw-build.json');
  if (!existsSync(targetProvFile)) {
    throw new Error(`Deployment target missing browserpaw-build.json: ${targetDir}`);
  }

  if (sha256File(sourceProvFile) !== sha256File(targetProvFile)) {
    throw new Error('Deployment target browserpaw-build.json does not match source verbatim');
  }

  let targetProvenance;
  try {
    targetProvenance = JSON.parse(readFileSync(targetProvFile, 'utf-8'));
  } catch (e) {
    throw new Error(`Deployment target browserpaw-build.json is invalid JSON: ${e.message}`);
  }

  if (targetProvenance.buildId !== sourceProvenance.buildId) {
    throw new Error(
      `Deployment target buildId mismatch: target has ${targetProvenance.buildId}, source has ${sourceProvenance.buildId}`,
    );
  }

  // Check all artifacts hashes
  for (const [relPath, expectedHash] of Object.entries(sourceProvenance.artifacts)) {
    const targetFile = join(targetDir, relPath);
    if (!existsSync(targetFile)) {
      throw new Error(`Deployment target missing artifact: ${relPath}`);
    }
    const actualHash = sha256File(targetFile);
    if (actualHash !== expectedHash) {
      throw new Error(
        `Deployment target artifact hash mismatch for ${relPath}: ${actualHash} !== ${expectedHash}`,
      );
    }
  }

  await assertVerificationReceipt(root, evidence, { canonicalEvidence: evidence });
  const installDir = resolveRealSafe(targetDir);
  const extensionId = unpackedExtensionId(targetManifestPath, installDir);
  assertChromeRegistrationId(installDir, extensionId);
  return {
    valid: true,
    targetDir,
    buildId: sourceProvenance.buildId,
    artifactDigest: evidence.extensionArtifactDigest,
    extensionId,
  };
}

export async function assertVerificationReceipt(root, evidence, options = {}) {
  if (evidence) assertCompleteVerificationEvidence(evidence);
  const canonicalEvidence =
    options.canonicalEvidence || (await getCanonicalVerificationEvidence(root));
  assertCompleteVerificationEvidence(canonicalEvidence);
  if (evidence) {
    for (const field of REQUIRED_VERIFICATION_EVIDENCE) {
      if (evidence[field] !== canonicalEvidence[field]) {
        throw new Error(
          `Verification evidence ${field} does not match the current artifacts. Run pnpm verify.`,
        );
      }
    }
  }

  const reportPath = join(root, '.artifacts', 'verification', 'latest.json');
  if (!existsSync(reportPath)) {
    throw new Error(`Verification report missing: ${reportPath}. Run pnpm verify.`);
  }

  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf-8'));
  } catch (e) {
    throw new Error(`Verification report is invalid JSON: ${e.message}. Run pnpm verify.`);
  }

  if (report?.status !== 'passed') {
    throw new Error(
      `Verification gate failed: status is "${report?.status}", expected "passed". Run pnpm verify.`,
    );
  }

  if (!Array.isArray(report.steps)) {
    throw new Error('Verification report missing steps array');
  }

  const passedStepNames = new Set(
    report.steps.filter((step) => step?.status === 'passed').map((step) => step.name),
  );

  for (const stepName of REQUIRED_STEP_NAMES) {
    if (!passedStepNames.has(stepName)) {
      throw new Error(`Verification report missing required passed step: ${stepName}`);
    }
  }

  if (
    report.steps.length !== REQUIRED_STEP_NAMES.length ||
    report.steps.some(
      (step) => step?.status !== 'passed' || !REQUIRED_STEP_NAMES.includes(step.name),
    )
  ) {
    throw new Error('Verification report must contain exactly the complete passed step set');
  }

  for (const field of REQUIRED_VERIFICATION_EVIDENCE) {
    const expected = canonicalEvidence[field];
    if (report[field] !== expected) {
      throw new Error(
        `Verification report ${field} mismatch for the current artifacts. Run pnpm verify.`,
      );
    }
  }
  if (report.sourceFingerprint !== sourceFingerprint(root)) {
    throw new Error('Verification gate sourceFingerprint mismatch. Run pnpm verify again.');
  }
}

// CLI entrypoint. Keep this as an async function rather than top-level await:
// deploy() dynamically imports pack-assets.cjs, which imports this module back.
// A top-level await here would deadlock that circular import.
async function runCli() {
  const args = process.argv.slice(2);
  const usage =
    'Usage: node scripts/extension-artifacts.mjs <--check-build | --check-verified-build | --deploy | --check-deployment>';
  if (args.length !== 1) {
    console.error(usage);
    process.exit(1);
  }

  const arg = args[0];
  try {
    if (arg === '--check-build' || arg === '--check-verified-build') {
      const res = checkBuild();
      if (arg === '--check-verified-build') await assertVerificationReceipt(repoRoot);
      console.log(
        `[CHECK-BUILD] Passed: buildId=${res.provenance.buildId}, artifacts=${Object.keys(res.provenance.artifacts).length}`,
      );
      process.exit(0);
    } else if (arg === '--deploy') {
      const res = await deploy();
      console.log(
        `[DEPLOY] Succeeded: synced and verified buildId=${res.buildId} extensionId=${res.extensionId} to ${res.targetDir}`,
      );
      process.exit(0);
    } else if (arg === '--check-deployment') {
      const res = await checkDeployment();
      console.log(
        `[CHECK-DEPLOYMENT] Passed: verified buildId=${res.buildId} extensionId=${res.extensionId} in ${res.targetDir}`,
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}. ${usage}`);
      process.exit(1);
    }
  } catch (err) {
    console.error(`[ARTIFACTS-ERROR] ${err.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  void runCli();
}
