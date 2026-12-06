import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Repository root, resolved from this module's location (<repo>/scripts/lib).
 * Shared so pack-native.mjs and extension-artifacts.mjs agree on one value.
 */
export function resolveRepoRoot() {
  return resolve(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
}

/**
 * Load the CommonJS pack-assets helper. Dynamic import keeps the circular
 * reference (pack-assets.cjs imports extension-artifacts.mjs back) working.
 */
export async function loadPackAssets(root) {
  const modulePath = resolve(root, 'app/native-server/scripts/pack-assets.cjs');
  const loaded = await import(pathToFileURL(modulePath).href);
  return loaded.default || loaded;
}

/**
 * Recursively list regular files under `dir` as `{ fullPath, relPath }`, skipping
 * directory names in `excludeDirs`. `relPath` is always POSIX-style.
 */
export function walkDirectory(dir, excludeDirs = new Set(), baseDir = dir) {
  const result = [];
  if (!existsSync(dir)) return result;
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!excludeDirs.has(entry.name)) {
        result.push(...walkDirectory(fullPath, excludeDirs, baseDir));
      }
    } else if (entry.isFile()) {
      const relPath = relative(baseDir, fullPath).split(sep).join('/');
      result.push({ fullPath, relPath });
    }
  }
  return result;
}
