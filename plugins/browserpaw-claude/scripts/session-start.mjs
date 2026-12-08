import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import manifest from '../.claude-plugin/plugin.json' with { type: 'json' };
import {
  buildLearnedWorkflowHints,
  cliVersionNotice,
  findBrowserPawCli as findLocalCli,
  MAX_CONTEXT_BYTES,
  readLearnedWorkflowState as readLearnedIndex,
  resolveBrowserPawHome,
} from './learned-index.mjs';

const MAX_WORKFLOWS = 30;
const CHROME_WEB_STORE_URL =
  'https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac';
const EDGE_ADDONS_URL =
  'https://microsoftedge.microsoft.com/addons/detail/browserpaw/kicdjjpdheljnbcoepjpaaecjlinobfo';

export { resolveBrowserPawHome };

export function findBrowserPawCli(env = process.env, platform = process.platform) {
  const searchDirs = [env.CLAUDE_PLUGIN_ROOT, env.CLAUDE_PLUGIN_DATA]
    .filter(Boolean)
    .map((dir) => path.join(dir, 'node_modules', '.bin'));
  return findLocalCli(env, platform, searchDirs);
}

export function readLearnedWorkflows(homeDir = resolveBrowserPawHome()) {
  return readLearnedWorkflowState(homeDir).workflows;
}

export function readLearnedWorkflowState(homeDir = resolveBrowserPawHome()) {
  return readLearnedIndex(homeDir, MAX_WORKFLOWS);
}

export function buildSessionContext(env = process.env, platform = process.platform) {
  const homeDir = resolveBrowserPawHome(env);
  const cliPath = findBrowserPawCli(env, platform);
  const packageSpec = `browserpaw@${manifest.version}`;
  const mismatch = cliVersionNotice(cliPath, manifest.version);
  const cliNote = cliPath
    ? mismatch
      ? `${mismatch} Align the CLI with \`npm install -g ${packageSpec}\`.`
      : 'BrowserPaw CLI is available locally.'
    : `BrowserPaw CLI (\`browserpaw\`) was not found on PATH. Install with \`npm install -g ${packageSpec} && browserpaw setup --no-skill\` (or use \`npx --yes ${packageSpec}\`), then install the extension from Chrome Web Store (${CHROME_WEB_STORE_URL}) or Microsoft Edge Add-ons (${EDGE_ADDONS_URL}) (or load the printed unpacked extension directory for Chromium/offline setups).`;
  const state = readLearnedWorkflowState(homeDir);
  const hints = buildLearnedWorkflowHints(
    state.workflows,
    state,
    MAX_CONTEXT_BYTES - Buffer.byteLength(cliNote) - 2,
  );

  return {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: [cliNote, hints].filter(Boolean).join('\n\n'),
    },
  };
}

function resolveRealPath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

if (
  process.argv[1] &&
  resolveRealPath(process.argv[1]) === resolveRealPath(fileURLToPath(import.meta.url))
) {
  try {
    process.stdout.write(`${JSON.stringify(buildSessionContext())}\n`);
  } catch {
    // Never block session startup on diagnostics errors.
  }
}
