import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  COMMANDS,
  COMMAND_TOPICS,
  parseCommand,
  commandHelp,
  searchCommands,
} = require('../packages/shared/dist/index.js');

test('typed commands parse shell arguments and preserve literal text', () => {
  const command = parseCommand(['fill', '2', '--tab', '6', '--json', '--', '--json']);
  assert.equal(command.name, 'fill');
  assert.deepEqual(command.operands, ['2', '--json']);
  assert.equal(command.options.tab, '6');
  assert.equal(command.options.json, true);
  assert.throws(() => parseCommand(['click', '2', '--tab']), /Missing value/);
  assert.throws(() => parseCommand(['click', '2', '--tab', '3', '--tab', '4']), /Repeated option/);
  assert.throws(() => parseCommand(['click', '2', '--artifacts', 'out']), /Unknown option/);
  assert.equal(parseCommand(['setup', '--browser', 'chromium']).options.browser, 'chromium');
  assert.equal(
    parseCommand(['setup', '--skill-scope', 'project']).options['skill-scope'],
    'project',
  );
  const found = parseCommand([
    'recipe',
    'find',
    'twitter',
    'search',
    '--url',
    'https://x.com',
    '--all',
  ]);
  assert.equal(found.name, 'recipe find');
  assert.deepEqual(found.operands, ['twitter', 'search']);
  assert.equal(found.options.url, 'https://x.com');
  assert.equal(found.options.all, true);
  assert.equal(parseCommand(['recipe', 'show', 'x-search-thread']).name, 'recipe show');
  assert.equal(parseCommand(['recipe', 'validate', 'x-search-thread']).name, 'recipe validate');
  assert.equal(
    parseCommand(['recipe', 'record', 'start', '--task', 'example']).name,
    'recipe record start',
  );
  assert.equal(
    parseCommand(['recipe', 'record', '--task', 'example', '--id', 'flow']).name,
    'recipe record',
  );
  const patch = parseCommand([
    'recipe',
    'patch',
    'x-search-thread',
    '--step',
    '1',
    '--',
    'wait',
    'css:main',
  ]);
  assert.equal(patch.name, 'recipe patch');
  assert.equal(patch.options.step, '1');
  assert.deepEqual(patch.operands, ['x-search-thread', 'wait', 'css:main']);
});

test('legacy inventory and select flags resolve to canonical commands without appearing in help', () => {
  assert.deepEqual(
    parseCommand(['tabs', '--windows', '--json']),
    parseCommand(['window', 'list', '--json']),
  );
  assert.deepEqual(
    parseCommand(['select', '12', '--list', '--tab', '7']),
    parseCommand(['select', '12', '--tab', '7']),
  );
  assert.throws(() => parseCommand(['tabs', '--windows', '--limit', '2']), /window list/);
  assert.throws(() => parseCommand(['select', '12', 'blue', '--list']), /select TARGET/);
  assert.deepEqual(parseCommand(['select', '12', '--', '--list']).operands, ['12', '--list']);
  assert.doesNotMatch(commandHelp('tabs'), /--windows/);
  assert.doesNotMatch(commandHelp('select'), /--list/);
});

test('observe treats --selector as a documented alias for --scope', () => {
  const scoped = parseCommand(['observe', '--scope', 'css:main']);
  assert.deepEqual(parseCommand(['observe', '--selector=css:main']), scoped);
  assert.deepEqual(parseCommand(['observe', '--scope', 'css:main', '--selector', 'main']), scoped);
  assert.throws(
    () => parseCommand(['observe', '--scope', 'main', '--selector', 'aside']),
    /--scope and --selector must match/,
  );
  assert.match(commandHelp('observe'), /--scope CSS\|--selector CSS/);
});

test('scroll suggests the flag for a direction passed as its target', () => {
  for (const direction of ['up', 'down', 'top', 'bottom']) {
    assert.throws(
      () => parseCommand(['scroll', direction]),
      new RegExp(`Use the --${direction} flag`),
    );
    assert.equal(parseCommand(['scroll', 'css:main', `--${direction}`]).options[direction], true);
  }
});

test('help is available offline and contains supported command topics', () => {
  assert.match(commandHelp(), /task start.*observe/);
  assert.match(commandHelp('task'), /task finish/);
  assert.match(commandHelp('task resume'), /task resume --task ID \[--adopt \[--observe\]\]/);
  assert.doesNotMatch(commandHelp('task resume'), /--tab|--frame/);
  assert.match(commandHelp('click'), /--capture/);
  assert.match(commandHelp('setup'), /--skill-scope/);
  assert.match(commandHelp('recipe'), /recipe find/);
  assert.match(commandHelp('recipe'), /recipe validate/);
  assert.match(commandHelp('recipe patch'), /--step INDEX/);
  assert.throws(() => commandHelp('chrome_navigate'), /Unknown help topic/);
  for (const command of ['chrome_navigate', 'mcp', 'repl', 'session', 'jev']) {
    assert.throws(() => parseCommand([command]), /Unknown command/);
  }
});

test('command search ranks exact names and finds English and Chinese keywords and options', () => {
  assert.equal(searchCommands('BOOKMARK export')[0].name, 'bookmark export');
  assert.equal(searchCommands('network response body')[0].name, 'network show');
  assert.equal(searchCommands('pending navigation')[0].name, 'task resume');
  assert.equal(searchCommands('恢复任务')[0].name, 'task resume');
  for (const [query, name] of [
    ['export bookmarks', 'bookmark export'],
    ['find duplicate bookmarks', 'bookmark dedupe'],
    ['network throttling', 'emulate'],
    ['mobile emulation', 'emulate'],
    ['print to PDF', 'pdf'],
    ['read localStorage', 'storage get'],
    ['search across tabs', 'tabs'],
    ['how to capture a screenshot on windows', 'screenshot'],
    ['scroll until button', 'scroll'],
    ['滚动查找元素', 'scroll'],
    ['关闭弹窗', 'dismiss'],
  ]) {
    assert.equal(searchCommands(query)[0]?.name, name, query);
  }
  assert.equal(searchCommands('导出书签')[0].name, 'bookmark export');
  assert.equal(searchCommands('截图 --full')[0].name, 'screenshot');
  assert.match(searchCommands('full page screenshot')[0].example, /^browserpaw screenshot /);
  assert.deepEqual(searchCommands('network nonexistent-keyword-xyz'), []);
  assert.match(commandHelp(), /browserpaw search KEYWORD/);
  assert.match(commandHelp('search'), /8 matches by default/);
  assert.doesNotMatch(commandHelp('search'), /--tab/);
});

test('every registered command is reachable in COMMAND_TOPICS help groups', () => {
  const allCommands = Object.keys(COMMANDS);
  const coveredEntries = new Set(Object.values(COMMAND_TOPICS).flat());
  const missing = allCommands.filter(
    (name) =>
      name !== 'help' &&
      name !== 'search' &&
      !coveredEntries.has(name) &&
      !coveredEntries.has(name.split(' ')[0]),
  );
  assert.deepEqual(missing, []);

  const stale = [...coveredEntries].filter(
    (entry) => !allCommands.some((name) => name === entry || name.split(' ')[0] === entry),
  );
  assert.deepEqual(stale, []);
});

test('help topics separate downloads and context learning from read-only commands', () => {
  assert.ok(COMMAND_TOPICS.act.includes('download'));
  assert.ok(COMMAND_TOPICS.data.includes('downloads'));
  assert.ok(!COMMAND_TOPICS.data.includes('download'));
  assert.ok(COMMAND_TOPICS.read.includes('context memory'));
  for (const name of [
    'context clear',
    'context learn start',
    'context learn stop',
    'context learn status',
    'context learn run',
    'context learn suggest',
    'context learn promote',
    'context learn clear',
  ]) {
    assert.ok(COMMAND_TOPICS.learn.includes(name), name);
    assert.ok(!COMMAND_TOPICS.read.includes(name), name);
  }
  const read = commandHelp('read');
  assert.match(read, /browserpaw context \[/);
  assert.match(read, /context memory/);
  assert.doesNotMatch(read, /context clear|context learn/);
  const learn = commandHelp('learn');
  assert.match(learn, /context clear/);
  assert.match(learn, /context learn start/);
  assert.match(learn, /context learn clear/);
  assert.match(commandHelp('act'), /browserpaw download \[/);
  assert.doesNotMatch(commandHelp('act'), /browserpaw downloads/);
  assert.match(commandHelp('data'), /browserpaw downloads list/);
  assert.doesNotMatch(commandHelp('data'), /browserpaw download \[/);
});

test('help topic aliases resolve singular and plural forms without accepting unknown topics', () => {
  assert.equal(commandHelp('recipes'), commandHelp('recipe'));
  assert.equal(commandHelp('tasks'), commandHelp('task'));
  assert.equal(commandHelp('learning'), commandHelp('learn'));
  for (const topic of ['chrome_navigate', 'recipez', 'taskss', 'learnings'])
    assert.throws(() => commandHelp(topic), /Unknown help topic/);
});

test('help documents task defaults, version flags, and option caveats', () => {
  assert.match(commandHelp(), /BROWSERPAW_TASK/);
  assert.match(commandHelp(), /--version or -V/);
  assert.match(
    commandHelp('emulate'),
    /--timezone and --locale are not supported by the extension/,
  );
  assert.match(commandHelp('download'), /--out FILE only applies with --url URL/);
  assert.match(commandHelp('download'), /<ref> download returns its receipt/);
  assert.match(commandHelp('status'), /--strict-build exits non-zero/);
});

test('parse errors never echo inline option values that may contain secrets', () => {
  const secret = 'SECRETVALUE';
  const cases = [
    ['click', '4', `--unknown=${secret}`],
    ['click', '2', '--tab=3', `--tab=${secret}`],
  ];
  for (const args of cases) {
    assert.throws(
      () => parseCommand(args),
      (error) => {
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, new RegExp(secret));
        return true;
      },
    );
  }
  assert.throws(
    () => parseCommand(['click', '4', `--unknown=${secret}`]),
    /Unknown option --unknown for click\./,
  );
  assert.throws(
    () => parseCommand(['click', '2', '--tab=3', `--tab=${secret}`]),
    /Repeated option --tab\./,
  );
});
