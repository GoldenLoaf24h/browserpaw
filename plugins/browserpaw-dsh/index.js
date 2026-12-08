import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import manifest from './package.json' with { type: 'json' };
import {
  buildLearnedWorkflowHints,
  cliVersionNotice,
  DISCOVERY,
  findBrowserPawCli,
  MAX_CONTEXT_BYTES,
  readLearnedWorkflowState,
  resolveBrowserPawHome,
} from './learned-index.mjs';

const SKILL_NAME = 'browserpaw';
const DEFAULT_DESCRIPTION =
  "Control the user's Chrome or Chromium through the BrowserPaw CLI and run learned site workflows stored in ~/.browserpaw.";
const CHROME_WEB_STORE_URL =
  'https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac';
const EDGE_ADDONS_URL =
  'https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo';
const EXTENSION_INSTALL_NOTE = `Install the BrowserPaw extension from the Chrome Web Store (${CHROME_WEB_STORE_URL}) or Microsoft Edge Add-ons (${EDGE_ADDONS_URL}); for Chromium or offline setups, load the printed unpacked extension directory instead.`;
export const name = 'browserpaw-skill';
export const inject = ['skills'];
export { readLearnedWorkflowState, resolveBrowserPawHome };

export function resolveBundledCliBin(fromUrl = import.meta.url) {
  try {
    const req = createRequire(fromUrl);
    const pkgPath = req.resolve('browserpaw/package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const relBin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.browserpaw;
    if (pkg.name !== 'browserpaw' || !['./dist/v5/cli.cjs', 'dist/v5/cli.cjs'].includes(relBin))
      return null;
    const resolved = path.resolve(path.dirname(pkgPath), relBin);
    return fs.statSync(resolved).isFile() ? resolved : null;
  } catch {
    return null;
  }
}

export function readLearnedWorkflows(homeDir = resolveBrowserPawHome()) {
  return readLearnedWorkflowState(homeDir).workflows;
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

export function buildRuntimeNote({ bundledCliPath = null, env = process.env } = {}) {
  const installedCli = bundledCliPath ?? findBrowserPawCli(env, process.platform);
  const mismatch = cliVersionNotice(installedCli, manifest.version);
  const install = `npm install -g browserpaw@${manifest.version}`;
  if (bundledCliPath) {
    const bin = /^[\p{L}\p{M}\p{N} ._+:/\\@()-]{1,1024}$/u.test(bundledCliPath)
      ? `node "${bundledCliPath}"`
      : 'dsh plugin --profile <name> exec browserpaw';
    const usage = `Invoke the plugin-bundled CLI via \`${bin}\`. For first setup, run \`dsh plugin --profile <name> exec browserpaw setup --no-skill\`. ${EXTENSION_INSTALL_NOTE}`;
    return mismatch
      ? `${usage}\n${mismatch} Reinstall the plugin with its matching CLI dependency.`
      : usage;
  }
  const setup = `\`${install}\` and \`browserpaw setup --no-skill\`. ${EXTENSION_INSTALL_NOTE}`;
  return mismatch ? `${mismatch} Run ${setup}` : `If the CLI is missing, run ${setup}`;
}

export function buildLearnedWorkflowsSection(workflows = [], state = null) {
  return buildLearnedWorkflowHints(workflows, state);
}

export function apply(ctx) {
  const pkgRoot = path.dirname(fileURLToPath(import.meta.url));
  const skillDir = path.join(pkgRoot, 'skills', SKILL_NAME);
  const bundledCliPath = resolveBundledCliBin();
  const runtimeNote = buildRuntimeNote({ bundledCliPath });
  const fallback = `The bundled BrowserPaw skill could not be read. Reinstall the plugin, or run \`browserpaw help\` and \`browserpaw doctor\` to continue. ${DISCOVERY}`;
  const state = readLearnedWorkflowState();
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
  const contentLimit = MAX_CONTEXT_BYTES - Buffer.byteLength(description);
  const base = [
    [runtimeNote, skillBody].join('\n\n'),
    [runtimeNote, fallback].join('\n\n'),
    fallback,
  ].find((value) => Buffer.byteLength(value) <= contentLimit);
  const workflowsSection = buildLearnedWorkflowHints(
    state.workflows,
    state,
    contentLimit - Buffer.byteLength(base) - 2,
  );

  ctx.skills.register({
    name: SKILL_NAME,
    description,
    content: [base, workflowsSection].filter(Boolean).join('\n\n'),
    source: 'runtime',
    resourceBase: { kind: 'directory', path: skillDir },
  });
}
