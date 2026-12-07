import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import prettier from 'prettier';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { COMMANDS, COMMAND_TOPICS, TARGET_HELP } = require('../packages/shared/dist/index.js');
const introduction = [
  'Run `browserpaw help COMMAND` for help from the installed version.',
  'Use `browserpaw search KEYWORD...` to find commands by name, purpose, or option. Common English and Chinese keywords work, such as `browserpaw search network throttling`, `browserpaw search export bookmarks`, and `browserpaw search 导出书签 --limit 3 --json`.',
  'Page commands take `--tab ID` or `--task ID`. Use `--frame ID` on frame-aware commands.',
  'For scripts, use `--json` and read the command result under `data` in the receipt. Default output is for interactive use. Use `--` before an argument starting with a dash.',
];

const fullMarkdown = [
  '# BrowserPaw commands',
  '',
  ...introduction,
  '',
  TARGET_HELP,
  '',
  '| Command | Purpose |',
  '| --- | --- |',
  ...Object.values(COMMANDS).map(
    ({ usage, summary }) => `| \`${usage.replaceAll('|', '\\|')}\` | ${summary} |`,
  ),
  '',
].join('\n');

const explicitlyAssigned = new Set(
  Object.values(COMMAND_TOPICS)
    .flat()
    .filter((entry) => Object.prototype.hasOwnProperty.call(COMMANDS, entry)),
);
const indexed = new Set();
const sections = [];
for (const [topic, members] of Object.entries(COMMAND_TOPICS)) {
  const commands = Object.entries(COMMANDS).filter(([name]) => {
    if (indexed.has(name)) return false;
    return (
      members.includes(name) ||
      (members.includes(name.split(' ')[0]) && !explicitlyAssigned.has(name))
    );
  });
  if (!commands.length) continue;
  for (const [name] of commands) indexed.add(name);
  sections.push(
    `## ${topic}`,
    '',
    ...commands.map(([, { usage, summary }]) => `- \`${usage}\` — ${summary}`),
    '',
  );
}
const remaining = Object.entries(COMMANDS).filter(([name]) => !indexed.has(name));
if (remaining.length)
  sections.push(
    '## core',
    '',
    ...remaining.map(([, { usage, summary }]) => `- \`${usage}\` — ${summary}`),
    '',
  );
const compactMarkdown = [
  '# BrowserPaw commands',
  '',
  ...introduction,
  '',
  TARGET_HELP,
  '',
  ...sections,
].join('\n');

const commandReference = path.join(root, 'docs/COMMANDS.md');
const skillReference = path.join(root, 'skills/browserpaw/references/commands.md');
const format = async (markdown, filepath) =>
  prettier.format(markdown, {
    ...(await prettier.resolveConfig(filepath)),
    filepath,
  });
const targets = [
  {
    file: 'docs/COMMANDS.md',
    target: commandReference,
    doc: await format(fullMarkdown, commandReference),
  },
  {
    file: 'skills/browserpaw/references/commands.md',
    target: skillReference,
    doc: await format(compactMarkdown, skillReference),
  },
];
for (const { file, target, doc } of targets) {
  if (process.argv.includes('--check')) {
    if (
      !fs.existsSync(target) ||
      fs.readFileSync(target, 'utf8').replaceAll('\r\n', '\n') !== doc
    ) {
      console.error(`Command documentation drift in ${file}. Run pnpm docs:commands.`);
      process.exitCode = 1;
    }
  } else fs.writeFileSync(target, doc);
}
