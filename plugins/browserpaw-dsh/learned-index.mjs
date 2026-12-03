// Canonical template. Run node scripts/sync-skills.mjs to update the plugin copies.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MAX_CONTEXT_BYTES = 6 * 1024;
export const DISCOVERY = 'Use `browserpaw recipe find <query>` for live workflow discovery.';
const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_DSH_ROWS = 8;
const MAX_PLUGIN_ROWS = 30;
const RECIPE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const DOMAIN = /^[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*$/i;
const PARAMETER = /^([a-z\d_][a-z\d_-]{0,63})=<\1>$/i;
const VERSION = /^\d+\.\d+\.\d+(?:-[\da-z]+(?:[.-][\da-z]+)*)?(?:\+[\da-z]+(?:[.-][\da-z]+)*)?$/i;

export function resolveBrowserPawHome(env = process.env) {
  return path.resolve(env.BROWSERPAW_HOME || path.join(os.homedir(), '.browserpaw'));
}

function readBoundedFile(file, maxBytes) {
  const before = fs.lstatSync(file);
  if (!before.isFile()) return {};
  if (before.size > maxBytes) return { oversized: true, sizeBytes: before.size };
  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(file, flags);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) return {};
    if (opened.size > maxBytes) return { oversized: true, sizeBytes: opened.size };
    const bytes = Buffer.allocUnsafe(maxBytes + 1);
    let sizeBytes = 0;
    while (sizeBytes < bytes.length) {
      const count = fs.readSync(fd, bytes, sizeBytes, bytes.length - sizeBytes, null);
      if (count === 0) break;
      sizeBytes += count;
    }
    if (sizeBytes > maxBytes) return { oversized: true, sizeBytes };
    return {
      text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, sizeBytes)),
      sizeBytes,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function sanitizeWorkflow(item) {
  if (!item || typeof item.id !== 'string' || !RECIPE_ID.test(item.id)) return;
  if (item.status !== undefined && item.status !== 'active' && item.status !== 'bundled') return;
  const domains = new Set();
  if (Array.isArray(item.domains)) {
    for (const domain of item.domains) {
      if (typeof domain === 'string' && domain.length <= 63 && DOMAIN.test(domain)) {
        domains.add(domain.toLowerCase());
        if (domains.size === 3) break;
      }
    }
  }
  const prefix = `browserpaw recipe run ${item.id}`;
  const keys = new Set();
  if (
    typeof item.command === 'string' &&
    item.command.length <= 512 &&
    item.command.startsWith(prefix + ' ')
  ) {
    const tokens = item.command.slice(prefix.length + 1).split(' ');
    if (tokens.length <= 3) {
      for (const token of tokens) {
        const key = PARAMETER.exec(token)?.[1];
        if (!key || token !== `${key}=<${key}>` || keys.has(key)) {
          keys.clear();
          break;
        }
        keys.add(key);
      }
    }
  }
  return {
    id: item.id,
    domains: [...domains],
    command: [prefix, ...Array.from(keys, (key) => `${key}=<${key}>`)].join(' '),
  };
}

export function readLearnedWorkflowState(
  homeDir = resolveBrowserPawHome(),
  maxRows = MAX_DSH_ROWS,
) {
  const indexPath = path.join(homeDir, 'learned-index.json');
  const workflows = [];
  const empty = {
    workflows,
    total: 0,
    remaining: 0,
    truncated: false,
    oversized: false,
    sizeBytes: 0,
    indexPath,
  };
  try {
    const { text, sizeBytes, oversized } = readBoundedFile(indexPath, MAX_INDEX_BYTES);
    if (oversized) return { ...empty, oversized, sizeBytes };
    if (!text) return empty;
    const parsed = JSON.parse(text);
    if (parsed?.version !== 1 || !Array.isArray(parsed.workflows)) return empty;
    const seen = new Set();
    for (const item of parsed.workflows) {
      const row = sanitizeWorkflow(item);
      if (!row || seen.has(row.id)) continue;
      seen.add(row.id);
      if (workflows.length < Math.min(maxRows, MAX_PLUGIN_ROWS)) workflows.push(row);
    }
    const total = seen.size;
    return {
      ...empty,
      total,
      remaining: total - workflows.length,
      truncated: total > workflows.length,
      sizeBytes,
    };
  } catch {
    return empty;
  }
}

export function buildLearnedWorkflowHints(workflows, state, maxBytes = MAX_CONTEXT_BYTES) {
  const fits = (value) => Buffer.byteLength(value) <= maxBytes;
  if (state?.oversized) {
    const note = `BrowserPaw learned-index.json is larger than 1 MiB. ${DISCOVERY}`;
    return fits(note) ? note : fits(DISCOVERY) ? DISCOVERY : '';
  }
  const rows = workflows
    .slice(0, MAX_PLUGIN_ROWS)
    .map(sanitizeWorkflow)
    .filter(Boolean)
    .map(
      ({ id, domains, command }) =>
        `- ${id}${domains.length ? ` [${domains.join(', ')}]` : ''} → \`${command}\``,
    );
  if (!rows.length) return '';
  const total =
    Number.isSafeInteger(state?.total) && state.total >= rows.length ? state.total : rows.length;
  for (let count = rows.length; count > 0; count--) {
    const bounded =
      count < total ? ` (showing ${count} of ${total}, ${total - count} more available)` : '';
    const section = [
      `**Active workflow hints${bounded}**`,
      '',
      DISCOVERY,
      '',
      ...rows.slice(0, count),
    ].join('\n');
    if (fits(section)) return section;
  }
  return fits(DISCOVERY) ? DISCOVERY : '';
}

export function findBrowserPawCli(env, platform, searchDirs = []) {
  const candidates =
    platform === 'win32' ? ['browserpaw.cmd', 'browserpaw.exe', 'browserpaw'] : ['browserpaw'];
  for (const dir of [...searchDirs, ...(env.PATH || env.Path || '').split(path.delimiter)]) {
    if (!dir.trim()) continue;
    for (const bin of candidates) {
      const full = path.resolve(dir.trim(), bin);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return null;
}

export function cliVersionNotice(cliPath, expected) {
  if (!cliPath || typeof expected !== 'string' || expected.length > 64 || !VERSION.test(expected))
    return '';
  try {
    const realCli = fs.realpathSync(cliPath);
    const directory = path.dirname(cliPath);
    // Direct npm bin, global Windows shim, or a package-manager node_modules/.bin shim.
    const candidates = [
      path.resolve(path.dirname(realCli), '../..'),
      path.join(directory, 'node_modules/browserpaw'),
      ...(path.basename(directory) === '.bin' ? [path.resolve(directory, '../browserpaw')] : []),
    ];
    for (const root of candidates) {
      try {
        const { text } = readBoundedFile(path.join(root, 'package.json'), 64 * 1024);
        const manifest = JSON.parse(text);
        if (manifest?.name !== 'browserpaw') continue;
        const version = manifest.version;
        const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.browserpaw;
        if (bin !== './dist/v5/cli.cjs' && bin !== 'dist/v5/cli.cjs') continue;
        const target = path.join(root, bin);
        if (!fs.statSync(target).isFile()) continue;
        if (root === candidates[0] && fs.realpathSync(target) !== realCli) continue;
        if (typeof version !== 'string' || version.length > 64 || !VERSION.test(version)) continue;
        return version === expected
          ? ''
          : `BrowserPaw CLI ${version} differs from plugin version ${expected}.`;
      } catch {}
    }
  } catch {}
  return '';
}
