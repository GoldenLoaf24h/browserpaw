const { existsSync, readdirSync } = require('node:fs');

const RECIPE_META_FILE_NAMES = new Set(['AGENTS.md', 'README.md', 'template.md']);

function listBundledRecipeFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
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

module.exports = { listBundledRecipeFiles };
