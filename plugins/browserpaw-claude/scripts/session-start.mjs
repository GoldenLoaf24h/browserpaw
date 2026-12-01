import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_WORKFLOWS = 30;

export function resolveBrowserPawHome(env = process.env) {
  return path.resolve(env.BROWSERPAW_HOME || path.join(os.homedir(), '.browserpaw'));
}

export function findBrowserPawCli(env = process.env, platform = process.platform) {
  const candidates =
    platform === 'win32' ? ['browserpaw.cmd', 'browserpaw.exe', 'browserpaw'] : ['browserpaw'];
  const searchDirs = [];

  if (env.CLAUDE_PLUGIN_ROOT) {
    searchDirs.push(path.join(env.CLAUDE_PLUGIN_ROOT, 'node_modules', '.bin'));
  }
  if (env.CLAUDE_PLUGIN_DATA) {
    searchDirs.push(path.join(env.CLAUDE_PLUGIN_DATA, 'node_modules', '.bin'));
  }
  const rawPath = env.PATH || env.Path || '';
  for (const dir of rawPath.split(path.delimiter)) {
    if (dir && dir.trim()) searchDirs.push(dir.trim());
  }

  for (const dir of searchDirs) {
    for (const bin of candidates) {
      const full = path.join(dir, bin);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return null;
}

export function readLearnedWorkflows(homeDir = resolveBrowserPawHome()) {
  return readLearnedWorkflowState(homeDir).workflows;
}

export function readLearnedWorkflowState(homeDir = resolveBrowserPawHome()) {
  const indexPath = path.join(homeDir, 'learned-index.json');
  const empty = {
    workflows: [],
    total: 0,
    remaining: 0,
    truncated: false,
    oversized: false,
    sizeBytes: 0,
    indexPath,
  };
  try {
    const stat = fs.lstatSync(indexPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return empty;
    if (stat.size > MAX_INDEX_BYTES) {
      return { ...empty, oversized: true, sizeBytes: stat.size };
    }
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    if (!parsed || !Array.isArray(parsed.workflows)) return empty;
    const eligible = parsed.workflows.filter(
      (item) =>
        item &&
        typeof item.id === 'string' &&
        (!item.status || item.status === 'active' || item.status === 'bundled'),
    );
    const workflows = eligible.slice(0, MAX_WORKFLOWS).map((item) => ({
      id: item.id,
      domains: Array.isArray(item.domains) ? item.domains.filter((d) => typeof d === 'string') : [],
      command: typeof item.command === 'string' ? item.command : `browserpaw recipe run ${item.id}`,
    }));
    return {
      workflows,
      total: eligible.length,
      remaining: Math.max(0, eligible.length - workflows.length),
      truncated: eligible.length > workflows.length,
      oversized: false,
      sizeBytes: stat.size,
      indexPath,
    };
  } catch {
    return empty;
  }
}

export function buildSessionContext(env = process.env, platform = process.platform) {
  const homeDir = resolveBrowserPawHome(env);
  const cliPath = findBrowserPawCli(env, platform);
  const state = readLearnedWorkflowState(homeDir);
  const { workflows } = state;
  const lines = [];

  if (cliPath) {
    lines.push(`BrowserPaw CLI is available at ${cliPath}.`);
  } else {
    let packageSpec = 'browserpaw';
    try {
      const file = new URL('../.claude-plugin/plugin.json', import.meta.url);
      const { version } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (/^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i.test(version)) packageSpec += `@${version}`;
    } catch {}
    lines.push(
      `BrowserPaw CLI (\`browserpaw\`) was not found on PATH. Install with \`npm install -g ${packageSpec} && browserpaw setup --no-skill\` (or use \`npx --yes ${packageSpec}\`) and load the Chrome extension.`,
    );
  }

  if (state.oversized) {
    lines.push(
      `BrowserPaw learned-index.json at ${state.indexPath} is larger than 1 MiB (${state.sizeBytes} bytes), so static workflow hints were skipped. Use \`browserpaw recipe find <query>\` for live discovery.`,
    );
  } else if (workflows.length > 0) {
    const summary = workflows
      .map((wf) => {
        const domainTag = wf.domains.length ? ` [${wf.domains.join(', ')}]` : '';
        return `- ${wf.id}${domainTag}: \`${wf.command}\``;
      })
      .join('\n');
    const bounded = state.truncated
      ? ` (showing ${workflows.length} of ${state.total}; ${state.remaining} more available via \`browserpaw recipe find <query>\`)`
      : '';
    lines.push(`Active BrowserPaw learned workflows in ${homeDir}${bounded}:\n${summary}`);
  }

  return {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: lines.join('\n'),
    },
  };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.stdout.write(`${JSON.stringify(buildSessionContext())}\n`);
  } catch {
    // Never block session startup on diagnostics errors.
  }
}
