const { cpSync, existsSync, readdirSync, readFileSync, rmSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { join, relative } = require('node:path');
const version = require('../package.json').version;

const repoRoot = join(__dirname, '..', '..', '..');
const dist = join(__dirname, '..', 'dist', 'v5');
const extension = join(__dirname, '..', '..', 'chrome-extension', '.output', 'chrome-mv3');
const canonicalRecipesDir = join(repoRoot, 'skills', 'browserpaw', 'assets', 'recipes');

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const RECIPE_META_FILE_NAMES = new Set(['AGENTS.md', 'README.md', 'template.md']);

function listBundledRecipeFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        !entry.name.startsWith('.') &&
        !RECIPE_META_FILE_NAMES.has(entry.name) &&
        (entry.name.endsWith('.md') || entry.name.endsWith('.json')),
    )
    .map((entry) => entry.name)
    .sort();
}

function listAllFiles(dir, base = dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listAllFiles(full, base));
    else if (entry.isFile()) files.push(relative(base, full).split('\\').join('/'));
  }
  return files.sort();
}

function calculateArtifactDigest(artifacts) {
  const lines = Object.keys(artifacts)
    .sort()
    .map((relPath) => `${relPath}:${artifacts[relPath]}`);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

const canonicalRecipes = listBundledRecipeFiles(canonicalRecipesDir);
if (canonicalRecipes.length === 0) {
  throw new Error(`No canonical bundled recipes found in ${canonicalRecipesDir}.`);
}
for (const file of ['cli.cjs', 'host.cjs', 'cli-files.cjs', 'run_host.bat', 'run_host.sh']) {
  if (!existsSync(join(dist, file))) {
    throw new Error(`Run pnpm build before packing BrowserPaw (missing dist/v5/${file}).`);
  }
}

const distRecipesDir = join(dist, 'recipes');
const actualRecipes = existsSync(distRecipesDir)
  ? readdirSync(distRecipesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort()
  : [];
const expectedRecipeSet = new Set(canonicalRecipes);
const actualRecipeSet = new Set(actualRecipes);
const missingRecipes = canonicalRecipes.filter((name) => !actualRecipeSet.has(name));
const unexpectedRecipes = actualRecipes.filter((name) => !expectedRecipeSet.has(name));
if (missingRecipes.length || unexpectedRecipes.length) {
  throw new Error(
    `Bundled recipe set mismatch (missing: [${missingRecipes.join(', ')}], unexpected: [${unexpectedRecipes.join(', ')}]). Run pnpm build again.`,
  );
}
for (const name of canonicalRecipes) {
  if (sha256(join(canonicalRecipesDir, name)) !== sha256(join(distRecipesDir, name))) {
    throw new Error(`Bundled recipe content drift for ${name}. Run pnpm build again.`);
  }
}
for (const file of [
  'skill/browserpaw/SKILL.md',
  'skill/browserpaw/references/commands.md',
  'skill/browserpaw/references/recipe-contract.md',
]) {
  if (!existsSync(join(dist, file))) {
    throw new Error(`Run pnpm build before packing BrowserPaw (missing dist/v5/${file}).`);
  }
}

for (const extFile of ['manifest.json', 'popup.html']) {
  if (!existsSync(join(extension, extFile))) {
    throw new Error(`Build the matching BrowserPaw extension before packing (missing ${extFile}).`);
  }
}
const manifest = JSON.parse(readFileSync(join(extension, 'manifest.json'), 'utf8'));
if (manifest.version !== version || !manifest.key) {
  throw new Error('Build the matching BrowserPaw extension before packing.');
}

const provenancePath = join(extension, 'browserpaw-build.json');
if (!existsSync(provenancePath)) {
  throw new Error(
    'Build the matching BrowserPaw extension before packing (missing browserpaw-build.json).',
  );
}
const provenance = JSON.parse(readFileSync(provenancePath, 'utf8'));
if (!provenance.buildId || !provenance.sourceHash || !provenance.artifacts) {
  throw new Error('browserpaw-build.json is missing buildId, sourceHash, or artifacts.');
}
const artifactDigest = calculateArtifactDigest(provenance.artifacts);
const actualArtifacts = listAllFiles(extension).filter((file) => file !== 'browserpaw-build.json');
const expectedArtifacts = Object.keys(provenance.artifacts).sort();
const missingArtifacts = expectedArtifacts.filter((file) => !actualArtifacts.includes(file));
const extraArtifacts = actualArtifacts.filter((file) => !(file in provenance.artifacts));
if (missingArtifacts.length || extraArtifacts.length) {
  throw new Error(
    `Extension artifact set mismatch (missing: [${missingArtifacts.join(', ')}], unexpected: [${extraArtifacts.join(', ')}]). Rebuild the extension.`,
  );
}
for (const file of expectedArtifacts) {
  if (sha256(join(extension, file)) !== provenance.artifacts[file]) {
    throw new Error(`Extension artifact hash mismatch for ${file}. Rebuild the extension.`);
  }
}

const reportPath = join(repoRoot, '.artifacts', 'verification', 'latest.json');
if (existsSync(reportPath)) {
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  if (report.status === 'passed') {
    if (!report.extensionBuildId || !report.extensionArtifactDigest) {
      throw new Error(
        'Verification report is missing extensionBuildId/extensionArtifactDigest. Re-run pnpm verify.',
      );
    }
    if (report.extensionBuildId !== provenance.buildId) {
      throw new Error(
        `Verification report extensionBuildId ${report.extensionBuildId} does not match built extension ${provenance.buildId}. Re-run pnpm verify.`,
      );
    }
    if (report.extensionArtifactDigest !== artifactDigest) {
      throw new Error(
        `Verification report extensionArtifactDigest does not match built extension ${artifactDigest}. Re-run pnpm verify.`,
      );
    }
  }
}

const destination = join(dist, 'extension');
rmSync(destination, { recursive: true, force: true });
cpSync(extension, destination, { recursive: true });
