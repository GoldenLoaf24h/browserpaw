import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import prettier from 'prettier';
import ts from 'typescript';

const source = fileURLToPath(new URL('../packages/shared/src/', import.meta.url));
const target = new URL('../plugins/browserpaw-hermes/policy-manifest.json', import.meta.url);
const modules = new Map();

function loadSharedCommandModule(name) {
  assert.match(name, /^\.\/commands(?:-[a-z-]+)?$/);
  if (modules.has(name)) return modules.get(name);
  const file = resolve(source, `${name}.ts`);
  const { outputText, diagnostics } = ts.transpileModule(readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    reportDiagnostics: true,
  });
  assert.equal(diagnostics.length, 0, `Cannot transpile ${file}`);
  const exports = {};
  modules.set(name, exports);
  compileFunction(outputText, ['exports', 'require'], { filename: file })(
    exports,
    loadSharedCommandModule,
  );
  return exports;
}

const { COMMANDS } = loadSharedCommandModule('./commands');
const names = Object.keys(COMMANDS).sort();
const contextualOptions = ['task', 'tab', 'frame'];
const valueOptions = new Set();
const booleanOptions = new Set();
const commandOptions = Object.fromEntries(
  names.map((name) => {
    const { usage, options, context } = COMMANDS[name];
    const words = name.split(' ');
    assert.ok(words.length <= 3 && words.every((word) => /^[a-z][a-z0-9-]*$/.test(word)));
    assert.equal(usage.split(' ').slice(0, words.length).join(' '), name);
    const local = new Map([
      ...contextualOptions.filter((flag) => context?.[flag] === true).map((flag) => [flag, true]),
      ['json', false],
      ['help', false],
    ]);
    for (const { name: flag, takesValue } of options ?? []) {
      assert.match(flag, /^[a-z][a-z0-9-]*$/);
      assert.equal(typeof takesValue, 'boolean');
      assert.ok(!local.has(flag), `Duplicate option ${flag} in ${name}`);
      local.set(flag, takesValue);
    }
    for (const [flag, takesValue] of local) {
      (takesValue ? valueOptions : booleanOptions).add(flag);
    }
    return [
      name,
      Object.fromEntries([...local.keys()].sort().map((flag) => [flag, local.get(flag)])),
    ];
  }),
);

const pathCommands = names.filter((name) => {
  const requiredArgs = COMMANDS[name].usage.slice(name.length).split(' [', 1)[0].trim().split(' ');
  return (
    name === 'batch' ||
    name === 'recipe patch' ||
    requiredArgs.some(
      (part, index) => /^FILE\b/.test(part) && !requiredArgs[index - 1]?.startsWith('--'),
    )
  );
});
const policy = {
  TWO_WORD_COMMANDS: names.filter((name) => name.split(' ').length === 2),
  THREE_WORD_COMMANDS: names.filter((name) => name.split(' ').length === 3),
  VALUE_OPTIONS: [...valueOptions].sort(),
  BOOLEAN_OPTIONS: [...booleanOptions].sort(),
  POSITIONAL_PATH_COMMAND_OPTIONS: Object.fromEntries(
    pathCommands.map((name) => [name, commandOptions[name]]),
  ),
  COMMAND_OPTIONS: commandOptions,
};
const filepath = fileURLToPath(target);
const generated = await prettier.format(JSON.stringify(policy), {
  ...(await prettier.resolveConfig(filepath)),
  filepath,
});

if (process.argv.includes('--check')) {
  let current;
  try {
    current = readFileSync(target, 'utf8').replaceAll('\r\n', '\n');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (current !== generated) {
    console.error('Hermes policy drift. Run node scripts/gen-hermes-policy.mjs.');
    process.exitCode = 1;
  }
} else {
  writeFileSync(target, generated, 'utf8');
}
