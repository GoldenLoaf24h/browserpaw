const { cpSync, readFileSync, readdirSync, rmSync, statSync } = require('node:fs');
const { isAbsolute, join, resolve } = require('node:path');
const { listBundledRecipeFiles } = require('./bundled-recipes.cjs');

const repoRoot = resolve(__dirname, '..', '..', '..');
const bundledExtension = 'dist/v5/extension';
const artifactsModule = '../../../scripts/extension-artifacts.mjs';

async function inspectNativePackage(root = repoRoot, options = {}) {
  const {
    assertNoSymlink,
    assertNoSymlinksInTree,
    calculateExtensionArtifactDigest,
    checkBuild,
    isPathInsideRelative,
    scanDirectoryFiles,
    sha256File,
  } = await import(artifactsModule);
  const packageRoot = join(root, 'app', 'native-server');
  const dist = join(packageRoot, 'dist', 'v5');
  const extension =
    options.extensionDir || join(root, 'app', 'chrome-extension', '.output', 'chrome-mv3');
  const {
    manifest: extensionManifest,
    provenance,
    evidence,
  } = checkBuild({
    repoRoot: root,
    outDir: extension,
  });
  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  if (
    provenance.buildMode !== 'production' ||
    !extensionManifest.key ||
    extensionManifest.version !== manifest.version
  ) {
    throw new Error('Build the matching BrowserPaw extension before packing.');
  }
  if (!manifest.files.includes(bundledExtension)) {
    throw new Error(`BrowserPaw package must include ${bundledExtension}.`);
  }

  const canonicalRecipesDir = join(root, 'skills', 'browserpaw', 'assets', 'recipes');
  const recipeFiles = listBundledRecipeFiles(canonicalRecipesDir);
  const distRecipesDir = join(dist, 'recipes');
  const builtRecipeFiles = readdirSync(distRecipesDir).sort();
  if (
    recipeFiles.length === 0 ||
    JSON.stringify(recipeFiles) !== JSON.stringify(builtRecipeFiles)
  ) {
    throw new Error('Bundled recipe inventory differs from canonical recipes. Run pnpm verify.');
  }
  for (const name of recipeFiles) {
    if (sha256File(join(canonicalRecipesDir, name)) !== sha256File(join(distRecipesDir, name))) {
      throw new Error(`Bundled recipe content drift for ${name}. Run pnpm verify.`);
    }
  }
  if (sha256File(join(dist, 'NOTICE')) !== sha256File(join(root, 'NOTICE'))) {
    throw new Error('Bundled Native NOTICE differs from its source. Run pnpm verify.');
  }

  const files = {};
  const packageInputs = new Set(['package.json', 'LICENSE', 'README.md', ...manifest.files]);
  packageInputs.delete(bundledExtension);
  for (const relativePath of packageInputs) {
    if (
      !isPathInsideRelative(relativePath) ||
      isAbsolute(relativePath) ||
      relativePath.split(/[\\/]/).includes('..')
    ) {
      throw new Error(`Invalid BrowserPaw package path: ${relativePath}`);
    }
    const absolutePath = join(packageRoot, relativePath);
    assertNoSymlink(absolutePath);
    if (statSync(absolutePath).isDirectory()) {
      assertNoSymlinksInTree(absolutePath);
      for (const entry of scanDirectoryFiles(absolutePath, undefined, packageRoot)) {
        files[entry.relPath] = sha256File(entry.fullPath);
      }
    } else {
      files[relativePath] = sha256File(absolutePath);
    }
  }
  for (const [relativePath, hash] of Object.entries(provenance.artifacts)) {
    files[`${bundledExtension}/${relativePath}`] = hash;
  }
  files[`${bundledExtension}/browserpaw-build.json`] = evidence.extensionProvenanceDigest;

  return {
    packageRoot,
    extension,
    provenance,
    files,
    evidence: {
      ...evidence,
      nativePackageDigest: calculateExtensionArtifactDigest(files),
    },
  };
}

async function stageBundledExtension(candidate) {
  const { assertNoSymlink, verifyDirectoryArtifacts } = await import(artifactsModule);
  const destination = join(candidate.packageRoot, bundledExtension);
  assertNoSymlink(destination);
  rmSync(destination, { recursive: true, force: true });
  cpSync(candidate.extension, destination, { recursive: true });
  verifyDirectoryArtifacts(
    destination,
    candidate.provenance,
    candidate.evidence.extensionProvenanceDigest,
    'Bundled extension',
  );
}

async function prepareVerifiedNativePackage(root = repoRoot) {
  const { assertVerificationReceipt } = await import(artifactsModule);
  const candidate = await inspectNativePackage(root);
  await assertVerificationReceipt(root, candidate.evidence, {
    canonicalEvidence: candidate.evidence,
  });
  await stageBundledExtension(candidate);
}

module.exports = { inspectNativePackage, prepareVerifiedNativePackage, stageBundledExtension };

if (require.main === module) {
  if (process.argv.length !== 2) {
    console.error('Usage: node app/native-server/scripts/pack-assets.cjs');
    process.exitCode = 1;
  } else {
    prepareVerifiedNativePackage().catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
