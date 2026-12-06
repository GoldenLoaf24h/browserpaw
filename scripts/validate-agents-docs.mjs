import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const MAX_ROOT_AGENTS_BYTES = 2048;
export const FORBIDDEN_BOILERPLATE_MARKERS = [
  '**Generated:**',
  '**Updated:**',
  '**Parent context:**',
  'Notes under this heading are written by humans',
];

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.claude',
  '.artifacts',
  'dist',
  '.output',
  '__pycache__',
  '.wxt',
  'research',
]);
const EXCLUDED_REL_DIR = /^(?:releases|docs\/archive|skills\/browserpaw)(?:\/|$)/;
const SKILL_MIRROR_DIR = /^plugins\/[^/]+\/(?:skills|mcp-skills)(?:\/|$)/;
const PACKAGED_PLUGIN_DIR = /^plugins\/browserpaw(?:-[^/]+)?(?:\/|$)/;

function findActiveAgentsFiles(rootDir, currentDir = rootDir) {
  const results = [];
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(currentDir, entry.name);
    const relativePath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (EXCLUDED_REL_DIR.test(relativePath)) continue;
      if (PACKAGED_PLUGIN_DIR.test(relativePath)) continue;
      if (SKILL_MIRROR_DIR.test(relativePath)) continue;
      results.push(...findActiveAgentsFiles(rootDir, fullPath));
    } else if (entry.name === 'AGENTS.md') {
      results.push({ fullPath, relativePath });
    }
  }
  return results;
}

export function validateAgentsDocs(rootDir = '.') {
  const resolvedRoot = path.resolve(rootDir);
  const errors = [];
  const rootAgentsPath = path.join(resolvedRoot, 'AGENTS.md');
  let rootBytes = 0;

  if (!fs.existsSync(rootAgentsPath)) {
    errors.push('Missing root AGENTS.md');
  } else {
    const content = fs.readFileSync(rootAgentsPath, 'utf-8');
    rootBytes = Buffer.byteLength(content, 'utf-8');
    if (content.trim().length === 0) {
      errors.push('Root AGENTS.md must not be empty');
    }
    if (rootBytes > MAX_ROOT_AGENTS_BYTES) {
      errors.push(
        `Root AGENTS.md exceeds byte budget (${rootBytes} > ${MAX_ROOT_AGENTS_BYTES} bytes); move enforceable rules to scripts/check-invariants.mjs or tests`,
      );
    }
    for (const marker of FORBIDDEN_BOILERPLATE_MARKERS) {
      if (content.includes(marker)) {
        errors.push(`Root AGENTS.md contains forbidden boilerplate marker "${marker}"`);
      }
    }
  }

  const activeFiles = findActiveAgentsFiles(resolvedRoot);
  const nestedFiles = activeFiles.filter((file) => file.relativePath !== 'AGENTS.md');
  for (const nested of nestedFiles) {
    errors.push(
      `Disallowed nested AGENTS.md found at ${nested.relativePath}; keep minimal judgment calls in root AGENTS.md and enforce code rules via lints/tests`,
    );
  }

  return {
    valid: errors.length === 0,
    rootBytes,
    nestedCount: nestedFiles.length,
    errors,
  };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const result = validateAgentsDocs('.');
  if (result.valid) {
    console.log(
      `Root AGENTS.md PASSED validation (${result.rootBytes}/${MAX_ROOT_AGENTS_BYTES} bytes, 0 nested AGENTS.md).`,
    );
  } else {
    for (const err of result.errors) {
      console.error(`ERROR: ${err}`);
    }
    console.error(`Validation failed with ${result.errors.length} errors.`);
    process.exit(1);
  }
}
