import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import manifest from './package.json' with { type: 'json' };

const SKILL_NAME = 'browserpaw';
const DEFAULT_DESCRIPTION =
  "Control the user's Chrome or Chromium through the BrowserPaw CLI and run learned site workflows stored in ~/.browserpaw.";
const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_ROUTING_ROWS = 8;
const MAX_CONTEXT_BYTES = 6 * 1024;
const RECIPE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const DISCOVERY = 'Use `browserpaw recipe find <query>` for live workflow discovery.';

export const name = 'browserpaw-skill';
export const inject = ['skills'];

export function resolveBrowserPawHome(env = process.env) {
  return path.resolve(env.BROWSERPAW_HOME || path.join(os.homedir(), '.browserpaw'));
}

export function resolveBundledCliBin(fromUrl = import.meta.url) {
  try {
    const req = createRequire(fromUrl);
    const pkgPath = req.resolve('browserpaw/package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const relBin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.browserpaw;
    if (!relBin || typeof relBin !== 'string') return null;
    const resolved = path.resolve(path.dirname(pkgPath), relBin);
    return fs.existsSync(resolved) ? resolved : null;
  } catch {
    return null;
  }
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
        RECIPE_ID.test(item.id) &&
        (!item.status || item.status === 'active' || item.status === 'bundled'),
    );
    const workflows = eligible.slice(0, MAX_ROUTING_ROWS).map((item) => ({
      id: item.id,
      domains: Array.isArray(item.domains)
        ? item.domains
            .filter((domain) => typeof domain === 'string' && /^[a-z\d.-]{1,63}$/i.test(domain))
            .slice(0, 3)
        : [],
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

function parseSkillDescription(markdown) {
  const fm = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1];
  if (!fm) return DEFAULT_DESCRIPTION;
  const line = fm.match(/^description:\s*(.+)$/m)?.[1]?.trim();
  if (!line) return DEFAULT_DESCRIPTION;
  if (
    (line.startsWith('"') && line.endsWith('"')) ||
    (line.startsWith("'") && line.endsWith("'"))
  ) {
    try {
      return JSON.parse(line);
    } catch {
      return line.slice(1, -1);
    }
  }
  return line;
}

function stripFrontmatter(markdown) {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

export function buildRuntimeNote({ bundledCliPath = null } = {}) {
  if (bundledCliPath) {
    return `Invoke the plugin-bundled CLI via \`node "${bundledCliPath}"\`. For first setup, run \`dsh plugin --profile <name> exec browserpaw setup --no-skill\` and load the printed extension directory.`;
  }
  return `If the CLI is missing, run \`npm install -g browserpaw@${manifest.version}\` and \`browserpaw setup --no-skill\`. Load the printed extension directory in Chrome.`;
}

export function buildLearnedWorkflowsSection(workflows = [], state = null) {
  if (state?.oversized) {
    return `Learned workflow index exceeds 1 MiB. ${DISCOVERY}`;
  }
  if (!workflows.length) return '';
  const bounded = state?.truncated ? ` (showing ${workflows.length} of ${state.total})` : '';
  const lines = [`**Active workflow hints${bounded}**`, '', DISCOVERY, ''];
  for (const wf of workflows) {
    const commandPrefix = `browserpaw recipe run ${wf.id}`;
    const args = wf.command.startsWith(commandPrefix) ? wf.command.slice(commandPrefix.length) : '';
    const command = /^(?: [a-z\d_-]{1,64}=<[a-z\d_-]{1,64}>){0,3}$/i.test(args)
      ? commandPrefix + args
      : commandPrefix;
    lines.push(
      `- ${wf.id}${wf.domains.length ? ` [${wf.domains.join(', ')}]` : ''} → \`${command}\``,
    );
  }
  return lines.join('\n');
}

export function apply(ctx) {
  const pkgRoot = path.dirname(fileURLToPath(import.meta.url));
  const skillDir = path.join(pkgRoot, 'skills', SKILL_NAME);
  const bundledCliPath = resolveBundledCliBin();
  const runtimeNote = buildRuntimeNote({ bundledCliPath });
  const fallback = `The bundled BrowserPaw skill could not be read. Reinstall the plugin, or run \`browserpaw help\` and \`browserpaw doctor\` to continue. ${DISCOVERY}`;
  const state = readLearnedWorkflowState();
  const workflowsSection = buildLearnedWorkflowsSection(state.workflows, state);
  let description = DEFAULT_DESCRIPTION;
  let skillBody = fallback;
  try {
    const skillFile = path.join(skillDir, 'SKILL.md');
    if (fs.statSync(skillFile).size <= MAX_CONTEXT_BYTES) {
      const markdown = fs.readFileSync(skillFile, 'utf8');
      const body = stripFrontmatter(markdown).trim();
      if (body && body !== markdown.trim() && !markdown.includes('\uFFFD')) {
        const parsedDescription = parseSkillDescription(markdown);
        if (Buffer.byteLength(parsedDescription) <= 512) description = parsedDescription;
        skillBody = body;
      }
    }
  } catch {}
  const base = [runtimeNote, skillBody].join('\n\n');
  const content = [base, workflowsSection].filter(Boolean).join('\n\n');
  const contentLimit = MAX_CONTEXT_BYTES - Buffer.byteLength(description);

  ctx.skills.register({
    name: SKILL_NAME,
    description,
    content: [content, base, fallback].find((value) => Buffer.byteLength(value) <= contentLimit),
    source: 'runtime',
    resourceBase: { kind: 'directory', path: skillDir },
  });
}
