import { build } from 'tsup';
import fs from 'fs';
import path from 'path';

const distDir = path.join(__dirname, '..', '..', 'dist', 'v5');
export const PORTABLE_SKILL_EXCLUDED_NAMES = Object.freeze(
  new Set(['AGENTS.md', 'HERMES_PLUGIN_SKILL.md', '.DS_Store', 'Thumbs.db', 'desktop.ini']),
);
export const RECIPE_META_FILE_NAMES = Object.freeze(
  new Set(['AGENTS.md', 'README.md', 'template.md']),
);

// QUAL-01: Ensure required host wrapper scripts are verified and copied fail-fast
export function copyHostWrapperScripts(srcDir: string, destDir: string): void {
  const macSrc = path.join(srcDir, 'run_host.sh');
  const winSrc = path.join(srcDir, 'run_host.bat');
  if (!fs.existsSync(macSrc)) {
    throw new Error(`[QUAL-01] Required macOS wrapper script missing: ${macSrc}`);
  }
  if (!fs.existsSync(winSrc)) {
    throw new Error(`[QUAL-01] Required Windows wrapper script missing: ${winSrc}`);
  }
  fs.copyFileSync(macSrc, path.join(destDir, 'run_host.sh'));
  fs.copyFileSync(winSrc, path.join(destDir, 'run_host.bat'));
}

export function copyRecipeDataFiles(canonicalDir: string, destDir: string): void {
  if (!fs.existsSync(canonicalDir)) {
    return;
  }
  for (const name of listBundledRecipeFiles(canonicalDir)) {
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(path.join(canonicalDir, name), path.join(destDir, name));
  }
}

/**
 * Canonical bundled recipe inventory: every non-dotfile *.json/*.md entry under
 * skills/browserpaw/assets/recipes. Build, pack, and smoke checks all derive
 * from this one rule instead of hand-maintained filename lists.
 */
export function listBundledRecipeFiles(canonicalDir: string): string[] {
  if (!fs.existsSync(canonicalDir)) return [];
  return fs
    .readdirSync(canonicalDir, { withFileTypes: true })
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

export function assertBundledRecipeSet(sourceDir: string, destDir: string): string[] {
  const expected = listBundledRecipeFiles(sourceDir);
  const actual = fs.existsSync(destDir)
    ? fs
        .readdirSync(destDir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .sort()
    : [];
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  const missing = expected.filter((name) => !actualSet.has(name));
  const unexpected = actual.filter((name) => !expectedSet.has(name));
  if (missing.length || unexpected.length || expected.length === 0) {
    throw new Error(
      `[RECIPES] Bundled recipe set mismatch (missing: [${missing.join(', ')}], unexpected: [${unexpected.join(', ')}])`,
    );
  }
  for (const name of expected) {
    if (
      !fs.readFileSync(path.join(sourceDir, name)).equals(fs.readFileSync(path.join(destDir, name)))
    ) {
      throw new Error(`[RECIPES] Recipe content drift after copy: ${name}`);
    }
  }
  return expected;
}

export function copyPortableSkill(canonicalDir: string, destDir: string): void {
  const skillFile = path.join(canonicalDir, 'SKILL.md');
  if (!fs.existsSync(skillFile) || !fs.statSync(skillFile).isFile()) {
    throw new Error(`[SKILL] Canonical BrowserPaw skill is missing: ${skillFile}`);
  }
  fs.rmSync(destDir, { recursive: true, force: true });
  const copy = (source: string, destination: string) => {
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      if (PORTABLE_SKILL_EXCLUDED_NAMES.has(entry.name)) continue;
      const from = path.join(source, entry.name);
      const to = path.join(destination, entry.name);
      const stat = fs.lstatSync(from);
      if (stat.isSymbolicLink()) throw new Error(`[SKILL] Symlink forbidden: ${from}`);
      if (stat.isDirectory()) {
        fs.mkdirSync(to, { recursive: true });
        copy(from, to);
      } else if (stat.isFile()) {
        fs.mkdirSync(destination, { recursive: true });
        fs.copyFileSync(from, to);
      } else {
        throw new Error(`[SKILL] Unsupported file type: ${from}`);
      }
    }
  };
  fs.mkdirSync(destDir, { recursive: true });
  copy(canonicalDir, destDir);
}

export function copyCliClientFiles(srcDir: string, destDir: string): void {
  for (const name of ['cli-files.cjs']) {
    fs.copyFileSync(path.join(srcDir, name), path.join(destDir, name));
  }
}

export function assertRequiredRecipeFiles(canonicalDir: string): string[] {
  const required = listBundledRecipeFiles(canonicalDir);
  if (required.length === 0) {
    throw new Error(
      `[RECIPES] Required bundled recipe files missing: no bundled recipes found in ${canonicalDir}`,
    );
  }
  for (const filename of required) {
    const filePath = path.join(canonicalDir, filename);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw new Error(`[RECIPES] Required bundled recipe missing: ${filePath}`);
    }
  }
  return required;
}

export function cleanDistDir(targetDir: string): void {
  if (!fs.existsSync(targetDir)) {
    return;
  }
  // Clear contents while keeping root intact to avoid Windows EBUSY when process cwd is pinned to targetDir
  const entries = fs.readdirSync(targetDir);
  for (const entry of entries) {
    fs.rmSync(path.join(targetDir, entry), {
      recursive: true,
      force: true,
      maxRetries: 2,
      retryDelay: 100,
    });
  }
}

export async function runBuild(): Promise<void> {
  // Clean previous build
  console.log('Cleaning previous build...');
  cleanDistDir(distDir);

  // Create dist directory
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(path.join(distDir, 'logs'), { recursive: true }); // Create logs directory
  console.log('Created dist and dist/logs directories');

  await build({
    entry: { cli: 'src/cli.ts', host: 'src/index.ts' },
    config: false,
    format: ['cjs'],
    outDir: distDir,
    outExtension: () => ({ js: '.cjs' }),
    target: 'node22',
    splitting: false,
    clean: false,
    noExternal: [/.*/],
  });

  copyCliClientFiles(path.join(__dirname, '..'), distDir);

  // Copy installation instructions
  const pkgReadme = path.join(__dirname, '..', '..', 'README.md');
  if (fs.existsSync(pkgReadme)) {
    fs.copyFileSync(pkgReadme, path.join(distDir, 'README.md'));
  }

  console.log('Copying built-in site recipes...');
  const canonicalRecipesDir = path.join(
    __dirname,
    '..',
    '..',
    '..',
    '..',
    'skills',
    'browserpaw',
    'assets',
    'recipes',
  );
  const distRecipesDir = path.join(distDir, 'recipes');
  try {
    const recipeNames = assertRequiredRecipeFiles(canonicalRecipesDir);
    copyRecipeDataFiles(canonicalRecipesDir, distRecipesDir);
    assertBundledRecipeSet(canonicalRecipesDir, distRecipesDir);
    console.log(`Copied ${recipeNames.length} recipe data files to ${distRecipesDir}`);
  } catch (error) {
    console.error('Error copying built-in site recipes:', error);
    throw error;
  }

  console.log('Copying portable Agent Skill...');
  const canonicalSkillDir = path.join(__dirname, '..', '..', '..', '..', 'skills', 'browserpaw');
  const distSkillDir = path.join(distDir, 'skill', 'browserpaw');
  try {
    copyPortableSkill(canonicalSkillDir, distSkillDir);
    console.log(`Copied portable Agent Skill to ${distSkillDir}`);
  } catch (error) {
    console.error('Error copying Agent Skill:', error);
    throw error;
  }

  console.log('Copying wrapper scripts...');
  const scriptsSourceDir = path.join(__dirname, '.');
  try {
    copyHostWrapperScripts(scriptsSourceDir, distDir);
    console.log(`Copied wrapper scripts to ${distDir}`);
  } catch (error) {
    console.error('Error copying wrapper scripts:', error);
    process.exit(1);
  }

  // Add executable permissions for key JavaScript files and shell scripts
  console.log('Adding executable permissions...');
  const filesToMakeExecutable = ['host.cjs', 'cli.cjs', 'run_host.sh'];

  filesToMakeExecutable.forEach((file) => {
    const filePath = path.join(distDir, file); // filePath target
    try {
      if (fs.existsSync(filePath)) {
        fs.chmodSync(filePath, '755');
        console.log(`Added executable permissions (755) to ${file}`);
      } else {
        console.warn(`Warning: ${filePath} does not exist, cannot set permissions`);
      }
    } catch (error) {
      console.error(`Error setting executable permissions for ${file}:`, error);
    }
  });

  // Write node_path.txt immediately after build to ensure Chrome uses the correct Node.js version.
  // This is critical for development mode where dist is deleted on each rebuild.
  // The file points to the Node.js executable used during build/installation
  console.log('Writing node_path.txt...');
  const nodePathFile = path.join(distDir, 'node_path.txt');
  fs.writeFileSync(nodePathFile, process.execPath, 'utf8');
  console.log(`Saved Node.js path: ${process.execPath}`);

  console.log('Build completed successfully');
}

if (require.main === module) {
  void runBuild().catch((err) => {
    console.error('Build failed:', err);
    process.exitCode = 1;
  });
}
