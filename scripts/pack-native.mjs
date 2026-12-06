import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPackAssets, resolveRepoRoot } from './lib/repo.mjs';

export const repoRoot = resolveRepoRoot();

export const REQUIRED_NATIVE_PACKAGE_FILES = Object.freeze([
  'LICENSE',
  'dist/v5/NOTICE',
  'dist/v5/cli.cjs',
  'dist/v5/host.cjs',
  'dist/v5/extension/manifest.json',
  'dist/v5/extension/browserpaw-build.json',
  'dist/v5/skill/browserpaw/SKILL.md',
]);

export const REQUIRED_NATIVE_PACKAGE_DIRECTORIES = Object.freeze([
  'dist/v5/extension',
  'dist/v5/recipes',
  'dist/v5/skill',
]);

function parsePackJson(stdout) {
  const text = String(stdout || '').trim();
  if (!text) throw new Error('npm pack returned no JSON output');
  try {
    return JSON.parse(text);
  } catch {
    const arrayStart = text.indexOf('[');
    const arrayEnd = text.lastIndexOf(']');
    if (arrayStart >= 0 && arrayEnd > arrayStart) {
      try {
        return JSON.parse(text.slice(arrayStart, arrayEnd + 1));
      } catch {}
    }
    throw new Error(`npm pack returned invalid JSON: ${text}`);
  }
}

export function normalizeTarballEntries(stdout) {
  const entries = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    if (!line || line.endsWith('/')) continue;
    const portable = line.replace(/\\/g, '/');
    if (!portable.startsWith('package/')) {
      throw new Error(`Unexpected tarball entry outside package/: ${line}`);
    }
    const relativePath = portable.slice('package/'.length);
    if (
      !relativePath ||
      relativePath.startsWith('/') ||
      /^[a-zA-Z]:/.test(relativePath) ||
      relativePath.split('/').some((segment) => !segment || segment === '.' || segment === '..')
    ) {
      throw new Error(`Unsafe tarball entry: ${line}`);
    }
    entries.push(relativePath);
  }
  return entries;
}

export function assertRequiredNativePackageEntries(entries) {
  const entrySet = new Set(entries);
  const missing = REQUIRED_NATIVE_PACKAGE_FILES.filter((file) => !entrySet.has(file));
  for (const directory of REQUIRED_NATIVE_PACKAGE_DIRECTORIES) {
    if (!entries.some((entry) => entry.startsWith(`${directory}/`))) {
      missing.push(`${directory}/`);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Native tarball is missing required package entries: ${missing.join(', ')}`);
  }
}

function assertSafePackFilename(filename) {
  if (
    typeof filename !== 'string' ||
    !filename ||
    filename === '.' ||
    filename === '..' ||
    filename !== basename(filename) ||
    /[\\/]/.test(filename)
  ) {
    throw new Error(`npm pack returned an unsafe tarball filename: ${String(filename)}`);
  }
}

function resolveNpmCli() {
  const execPath = process.env.npm_execpath;
  if (execPath && execPath.endsWith('npm-cli.js')) return execPath;
  return resolve(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
}

function runPackViaNpm(npmArgs, npmOptions) {
  const npmCli = resolveNpmCli();
  // Run the npm CLI through Node itself so no shell is ever involved (a shell on
  // Windows is the source of quoting/injection risk). If the resolved CLI is
  // missing we still spawn a direct npm binary with shell disabled.
  if (existsSync(npmCli))
    return spawnSync(process.execPath, [npmCli, ...npmArgs], { ...npmOptions, shell: false });
  return spawnSync('npm', npmArgs, { ...npmOptions, shell: false });
}

export async function packNativeTarball(options = {}) {
  const root = options.repoRoot || repoRoot;
  const packageRoot = resolve(root, 'app/native-server');
  const packDestination = resolve(options.packDestination || packageRoot);
  mkdirSync(packDestination, { recursive: true });

  if (/[&|<>^"]/.test(packDestination))
    throw new Error(`Unsafe --pack-destination path: ${packDestination}`);
  const args = ['pack', '--ignore-scripts', '--json', '--pack-destination', packDestination];
  const runNpm = options.runNpm || runPackViaNpm;
  const packed = runNpm(args, {
    cwd: packageRoot,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, BROWSERPAW_EXTENSION_SYNC_DIR: '' },
  });
  if (packed.error) throw packed.error;
  if (packed.status !== 0) {
    throw new Error(`npm pack failed (exit ${packed.status}):\n${packed.stdout}\n${packed.stderr}`);
  }

  const parsed = parsePackJson(packed.stdout);
  const packInfo = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!packInfo || typeof packInfo !== 'object') {
    throw new Error('npm pack returned no package metadata');
  }
  assertSafePackFilename(packInfo.filename);
  const tarball = resolve(packDestination, packInfo.filename);
  if (dirname(tarball) !== packDestination) {
    throw new Error(`Tarball escaped the requested destination: ${tarball}`);
  }

  const runTar = options.runTar || ((tarArgs, tarOptions) => spawnSync('tar', tarArgs, tarOptions));
  const listed = runTar(['-tzf', tarball], {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (listed.error) throw listed.error;
  if (listed.status !== 0) {
    throw new Error(
      `Unable to inspect tarball ${tarball} (exit ${listed.status}):\n${listed.stdout}\n${listed.stderr}`,
    );
  }
  const entries = normalizeTarballEntries(listed.stdout);
  assertRequiredNativePackageEntries(entries);
  return { tarball, packInfo, entries };
}

export async function packVerifiedNative(options = {}) {
  const root = options.repoRoot || repoRoot;
  const packAssets = options.packAssets || (await loadPackAssets(root));
  await packAssets.prepareVerifiedNativePackage(root);
  return packNativeTarball({ ...options, repoRoot: root });
}

/**
 * Test-only helper for `pnpm verify`: package smoke must run before the final
 * verification receipt exists. Release packaging must use packVerifiedNative.
 */
export async function packNativeSmokeTarball(options = {}) {
  const root = options.repoRoot || repoRoot;
  const packAssets = options.packAssets || (await loadPackAssets(root));
  const candidate = await packAssets.inspectNativePackage(root);
  await packAssets.stageBundledExtension(candidate);
  const packed = await packNativeTarball({ ...options, repoRoot: root });
  return { candidate, ...packed };
}

function parseCliArgs(args) {
  let packDestination;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--pack-destination') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) {
        throw new Error('--pack-destination requires a directory');
      }
      packDestination = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--pack-destination=')) {
      packDestination = arg.slice('--pack-destination='.length);
      if (!packDestination) throw new Error('--pack-destination requires a directory');
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return {
    packDestination: packDestination
      ? isAbsolute(packDestination)
        ? packDestination
        : resolve(process.cwd(), packDestination)
      : undefined,
  };
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const usage = 'Usage: node scripts/pack-native.mjs [--pack-destination <directory>]';
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.help) {
      console.log(usage);
      process.exit(0);
    }
    const result = await packVerifiedNative({ packDestination: cli.packDestination });
    console.log(`[PACK-NATIVE] Created verified package: ${result.tarball}`);
    console.log(`[PACK-NATIVE] Verified ${result.entries.length} package entries.`);
  } catch (error) {
    console.error(`[PACK-NATIVE-ERROR] ${error.message}`);
    console.error(usage);
    process.exit(1);
  }
}
