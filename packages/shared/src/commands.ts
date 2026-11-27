import { dataCommands } from './commands-extra-data';
import { debugCommands } from './commands-extra-debug';
import { pageCommands } from './commands-extra-page';

export interface CommandSpec {
  usage: string;
  summary: string;
  keywords?: readonly string[];
}

export const COMMANDS = {
  setup: {
    usage: 'setup [--browser BROWSER] [--skill-scope SCOPE] [--skill-dir DIR] [--no-skill]',
    summary:
      'Install or refresh the host and base Skill. Prepare the bundled extension on first setup only.',
  },
  status: {
    usage: 'status',
    summary: 'Show local host and extension connection and build identity.',
  },
  doctor: {
    usage: 'doctor [--fix]',
    summary: 'Diagnose installation and connection. Use --fix to repair registration.',
  },
  uninstall: {
    usage: 'uninstall [--purge]',
    summary: 'Remove the managed installation. Purge also removes its user data.',
  },
  help: {
    usage: 'help [COMMAND|TOPIC]',
    summary: 'Show usage and examples without opening Chrome.',
  },
  search: {
    usage: 'search KEYWORD... [--limit N]',
    summary: 'Find CLI commands offline by name, purpose, option, or English and Chinese keywords.',
    keywords: ['tool search', 'command discovery', '查找命令', '搜索工具'],
  },
  open: {
    usage: 'open URL [--foreground]',
    summary: 'Open a new tab. --foreground applies only to non-task opens.',
  },
  nav: { usage: 'nav URL|back|forward|reload', summary: 'Navigate the selected page.' },
  'tab focus': { usage: 'tab focus ID', summary: 'Bring the selected tab to the foreground.' },
  'tab close': { usage: 'tab close ID...', summary: 'Close explicitly named tabs.' },
  observe: {
    usage: 'observe [--scope CSS|--selector CSS] [--delta] [--max N]',
    summary:
      'Read page structure, frame IDs, and actionable refs. --selector is an alias for --scope.',
    keywords: ['DOM snapshot', 'inspect elements', '网页结构', '元素定位'],
  },
  find: {
    usage: 'find PATTERN [--regex] [--scroll]',
    summary: 'Find matching elements in the page.',
  },
  screenshot: {
    usage: 'screenshot [TARGET] [--full] [--out FILE]',
    summary: 'Save an image locally and return its capture ID.',
    keywords: ['screen capture', 'full page screenshot', '截图', '页面截图', '截屏'],
  },
  wait: {
    usage: 'wait [TARGET] [--text TEXT|--url URL] [--gone] [--timeout MS]',
    summary: 'Wait for a target, page text, or URL condition.',
  },
  click: {
    usage: 'click TARGET [--double|--right] [--capture ID]',
    summary: 'Click the target from the current observation or capture.',
  },
  fill: {
    usage: 'fill TARGET TEXT [--append] [--input FILE|-]',
    summary: 'Replace or append text. Use -- before option-like text.',
    keywords: ['form input', 'type into a field'],
  },
  hover: { usage: 'hover TARGET [--capture ID]', summary: 'Move the pointer to a target.' },
  press: {
    usage: 'press KEYS [TARGET]',
    summary: 'Send a key sequence, optionally to a strict target.',
    keywords: ['keyboard shortcut', 'hotkey'],
  },
  drag: {
    usage: 'drag FROM TO [--capture ID]',
    summary: 'Drag between two observed refs or capture coordinates.',
  },
  upload: {
    usage: 'upload TARGET FILE...',
    summary: 'Choose local files for the specified input.',
  },
  dialog: {
    usage: 'dialog accept|dismiss [--id ID] [--text TEXT]',
    summary: 'Handle a dialog from the selected page.',
  },
  download: {
    usage: 'download [TARGET] [--url URL] [--out DIR] [--timeout MS]',
    summary: 'Trigger and wait for a verified download from this page.',
  },
  eval: {
    usage: 'eval [CODE] [--file FILE|-] [--timeout MS]',
    summary: 'Evaluate explicit JavaScript in the selected page.',
    keywords: ['execute JavaScript', 'run page script'],
  },
  fetch: {
    usage: 'fetch URL [--method METHOD] [--header KEY:VALUE]... [--body BODY]',
    summary: 'Send an explicit request from the selected page.',
  },
  cdp: {
    usage: 'cdp METHOD [JSON]',
    summary: 'Call a supported DevTools command in the selected tab.',
    keywords: ['Chrome DevTools Protocol'],
  },
  'ask-human': {
    usage: 'ask-human MESSAGE [--timeout MS]',
    summary: 'Pause at a page and ask the user to intervene.',
  },
  'task start': {
    usage: 'task start NAME [--goal TEXT]',
    summary: 'Start a durable task and return its ID.',
  },
  'task list': { usage: 'task list', summary: 'List local tasks.' },
  'task status': {
    usage: 'task status [ID]',
    summary: 'Inspect task pages and known and uncertain outcomes.',
  },
  'task resume': {
    usage: 'task resume --task ID [--adopt]',
    summary:
      'Revalidate task pages. After inspecting the page, use --adopt to accept a recorded pending document.',
    keywords: ['recover task', 'pending navigation', 'document identity', '恢复任务', '文档身份'],
  },
  'task finish': {
    usage: 'task finish [--keep ID]... [--keep-unknown]',
    summary: 'Close verified owned pages and preserve borrowed pages.',
  },
  'task cancel': {
    usage: 'task cancel',
    summary: 'Stop the task without rolling back dispatched work.',
  },
  'task borrow': {
    usage: 'task borrow ID',
    summary: 'Associate an existing user tab with the task.',
  },
  'task release': { usage: 'task release ID', summary: 'Hand an owned tab back to the user.' },
  batch: {
    usage: 'batch FILE|-',
    summary: 'Run JSON argument arrays in order, stopping at the first failure.',
  },
  'recipe list': {
    usage: 'recipe list [--url URL] [--query TEXT] [--all]',
    summary: 'List learned skills and saved workflows under ~/.browserpaw.',
  },
  'recipe find': {
    usage: 'recipe find [QUERY...] [--url URL] [--all]',
    summary: 'Match learned skills and workflows by intent or URL.',
  },
  'recipe show': {
    usage: 'recipe show ID',
    summary: 'Inspect a learned skill or saved workflow and its inputs.',
  },
  'recipe run': {
    usage: 'recipe run ID [KEY=VALUE...]',
    summary: 'Run a learned skill or saved workflow with typed inputs.',
  },
  'recipe save': {
    usage: 'recipe save FILE|-',
    summary: 'Save a candidate learned workflow or propose a verified skill.',
  },
  'recipe patch': {
    usage: 'recipe patch ID --step INDEX -- ARGS...',
    summary: 'Replace one candidate recipe step after static validation.',
  },
  'recipe validate': {
    usage: 'recipe validate ID [KEY=VALUE...]',
    summary: 'Validate a candidate and activate only a verified read-only workflow.',
  },
  'recipe rm': {
    usage: 'recipe rm ID',
    summary: 'Remove a saved workflow or disable a learned skill.',
  },
  ...pageCommands,
  ...dataCommands,
  ...debugCommands,
} satisfies Record<string, CommandSpec>;

export type CommandName = keyof typeof COMMANDS;
export type CommandOptions = Record<string, string | true | string[]>;
export interface ParsedCommand {
  name: CommandName;
  operands: string[];
  options: CommandOptions;
}

export function isProfileCommand(name: string): boolean {
  return /^(history|bookmark|downloads|cookies|window|group) /.test(name) || name === 'tab move';
}

export function commandLockKey(options: CommandOptions, name?: string): string | undefined {
  if (name && isProfileCommand(name)) return 'profile:' + name.split(' ')[0];
  if (options.task) return `task:${options.task}`;
  const rawTab = options.tab;
  const parsedTab = typeof rawTab === 'string' && /^\d+$/.test(rawTab) ? Number(rawTab) : undefined;
  const normalizedTab =
    parsedTab !== undefined && Number.isSafeInteger(parsedTab) && parsedTab > 0
      ? String(parsedTab)
      : rawTab;
  return normalizedTab ? `tab:${normalizedTab}` : undefined;
}

const globalOptions = '--task ID --tab ID --frame ID --json';
const repeated = new Set(['header', 'keep']);
const isCommand = (key: string): key is CommandName =>
  Object.prototype.hasOwnProperty.call(COMMANDS, key);

export function parseCommand(argv: readonly string[]): ParsedCommand {
  const qualified = `${argv[0]} ${argv[1]}`;
  const name = isCommand(qualified) ? qualified : argv[0];
  if (!isCommand(name)) throw new Error('Unknown command. Run browserpaw help.');
  const usage = COMMANDS[name].usage;
  const spec = new Map(
    [...(usage + ' ' + globalOptions).matchAll(/--([a-z-]+)(?: ([A-Z][A-Z:-]*))?/g)].map(
      ([, key, value]) => [key, Boolean(value)],
    ),
  );
  if (name === 'tabs') spec.set('windows', false);
  if (name === 'select') spec.set('list', false);
  const options: CommandOptions = Object.create(null);
  const operands: string[] = [];
  const input = argv.slice(name.split(' ').length);
  for (let index = 0; index < input.length; index++) {
    const token = input[index];
    if (token === '--') {
      operands.push(...input.slice(index + 1));
      break;
    }
    if (!token.startsWith('--')) {
      operands.push(token);
      continue;
    }
    const separator = token.indexOf('=');
    const key = token.slice(2, separator === -1 ? undefined : separator);
    const inlineValue = separator === -1 ? undefined : token.slice(separator + 1);
    if (!spec.has(key)) throw new Error(`Unknown option ${token} for ${name}.`);
    if (options[key] !== undefined && !repeated.has(key))
      throw new Error(`Repeated option ${token}.`);
    if (!spec.get(key)) {
      if (inlineValue !== undefined) throw new Error(`Option --${key} does not take a value.`);
      options[key] = true;
      continue;
    }
    const value = inlineValue ?? input[++index];
    if (value === undefined || (inlineValue === undefined && value.startsWith('--')))
      throw new Error(`Missing value for ${token}.`);
    options[key] = repeated.has(key) ? [...((options[key] as string[]) ?? []), value] : value;
  }
  if (name === 'tabs' && options.windows) {
    if (operands.length || options.content || options.limit !== undefined)
      throw new Error('Use window list without a query, --content or --limit.');
    delete options.windows;
    return { name: 'window list', operands, options };
  }
  if (name === 'select' && options.list) {
    if (operands.length !== 1) throw new Error('Use select TARGET to list available choices.');
    delete options.list;
  }
  if (name === 'observe' && typeof options.selector === 'string') {
    if (
      typeof options.scope === 'string' &&
      options.scope.replace(/^css:/, '') !== options.selector.replace(/^css:/, '')
    )
      throw new Error('--scope and --selector must match when both are supplied.');
    options.scope ??= options.selector;
    delete options.selector;
  }
  if (name === 'scroll' && ['up', 'down', 'top', 'bottom'].includes(operands[0])) {
    const [direction] = operands;
    throw new Error(`Invalid scroll target "${direction}". Use the --${direction} flag.`);
  }
  return { name, operands, options };
}

export const TARGET_HELP =
  'Targets: 12 (observed ref), css:SELECTOR, text:TEXT, role:ROLE[:NAME], label:LABEL, or @X,Y --capture ID. Use --frame ID to select a frame. After navigation or a stale ref, observe again.';

const examples: Partial<Record<CommandName, readonly string[]>> = {
  search: [
    'search network response body',
    'search network throttling',
    'search 导出书签 --limit 3 --json',
    'search screenshot -- --full',
  ],
  setup: [
    'setup',
    'setup --skill-scope project',
    'setup --browser chromium --skill-dir ./custom-skills',
  ],
  open: ['open https://example.com --task TASK_ID', 'open https://example.com --foreground'],
  observe: ['observe --task TASK_ID --json', 'observe --selector main --tab 12'],
  click: ['click 7 --task TASK_ID --frame 0', 'click @120,240 --capture CAPTURE_ID --tab 12'],
  fill: ['fill label:Email agent@example.com --tab 12', 'fill 8 --task TASK_ID --input draft.txt'],
  select: ['select 19 --tab 12', 'select 19 blue red --tab 12'],
  screenshot: ['screenshot --task TASK_ID --out page.png', 'screenshot --tab 12 --full'],
  batch: ['batch steps.json --task TASK_ID', 'batch - --tab 12'],
  'task resume': ['task resume --task TASK_ID --adopt'],
  'task finish': ['task finish --task TASK_ID', 'task finish --task TASK_ID --keep 12'],
  'recipe find': ['recipe find twitter search', 'recipe find --url https://x.com/search?q=ai'],
  'recipe show': ['recipe show x-search-thread'],
  'recipe patch': ['recipe patch x-search-thread --step 1 -- wait css:main'],
  'recipe run': [
    'recipe run read-title selector=h1 --tab 12',
    'recipe run x-search-thread query=typescript limit=5',
  ],
  'recipe validate': ['recipe validate x-search-thread', 'recipe validate x-hot query=ai'],
  'history search': ['history search example.com --since 7d --limit 20'],
  'history visits': ['history visits https://example.com/ --since 24h'],
  'history top': ['history top --since 7d --limit 10'],
  'history rm': ['history rm https://example.com/'],
  'bookmark tree': ['bookmark tree --folder 18'],
  'bookmark search': ['bookmark search Research'],
  'bookmark add': ['bookmark add https://example.com/ --title Example --folder 18'],
  'bookmark mkdir': ['bookmark mkdir Research --folder 18'],
  'bookmark mv': ['bookmark mv 27 --folder 18 --index 0'],
  'bookmark rename': ['bookmark rename 27 Research'],
  'bookmark rm': ['bookmark rm 27'],
  'bookmark dedupe': ['bookmark dedupe --folder 18'],
  'bookmark export': ['bookmark export --folder 18 --format html --out backup.html'],
  'downloads list': ['downloads list --state complete --limit 10'],
  'downloads reveal': ['downloads reveal 9'],
  'downloads rm': ['downloads rm 9'],
  'storage get': ['storage get theme --tab 12'],
  'storage set': ['storage set theme dark --tab 12'],
  'storage rm': ['storage rm theme --tab 12'],
  'storage clear': ['storage clear --session --tab 12'],
  'cookies list': ['cookies list --domain example.com'],
  'cookies set': ['cookies set https://example.com/ theme dark --secure'],
  'cookies rm': ['cookies rm https://example.com/ theme'],
  'network start': ['network start --tab 12 --bodies --filter /api/'],
  'network list': ['network list --tab 12 --status 200'],
  'network show': ['network show REQUEST_ID --tab 12'],
  'network stop': ['network stop --tab 12'],
  'network clear': ['network clear --tab 12'],
  console: ['console --tab 12 --level error,warning --grep fixture'],
  'perf metrics': ['perf metrics --tab 12'],
  'perf trace': ['perf trace start --tab 12', 'perf trace stop --tab 12'],
  emulate: ['emulate --viewport 390x844 --mobile --tab 12'],
  'emulate reset': ['emulate reset --tab 12'],
  pdf: ['pdf --tab 12 --out page.pdf'],
  tabs: ['tabs', 'tabs example.com --limit 10'],
  'tab move': ['tab move 12 0 --window 5'],
  'window list': ['window list'],
  'window open': ['window open https://example.com/ --background'],
  'window focus': ['window focus 5'],
  'window close': ['window close 5'],
  'group list': ['group list --window 5'],
  'group create': ['group create 12 13 --title Research'],
  'group update': ['group update 8 --color blue'],
  'group ungroup': ['group ungroup 12 13'],
  'group close': ['group close 8'],
  text: ['text --links --tab 12', 'text css:article --tab 12'],
  scroll: ['scroll --down --tab 12', 'scroll --until Results --max 10 --tab 12'],
  dismiss: ['dismiss --tab 12'],
};

const commandTopics: Record<string, string[]> = {
  install: ['setup', 'status', 'doctor', 'uninstall'],
  page: ['tabs', 'tab', 'window', 'group', 'open', 'nav'],
  read: ['observe', 'text', 'find', 'screenshot', 'wait'],
  act: [
    'click',
    'fill',
    'select',
    'hover',
    'press',
    'scroll',
    'drag',
    'upload',
    'dialog',
    'dismiss',
    'ask-human',
    'batch',
  ],
  data: ['history', 'bookmark', 'download', 'downloads', 'storage', 'cookies'],
  debug: ['console', 'network', 'perf', 'emulate', 'pdf', 'eval', 'fetch', 'cdp'],
  task: ['task'],
  recipe: ['recipe'],
};

const exitHelp =
  'Exit codes: 0 success, 1 failure, 2 usage error, 3 disconnected, 4 outcome unknown. Observe before acting again after exit 4.';

function searchWords(text: string): string[] {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

export function searchCommands(query: string) {
  const terms = [...new Set(searchWords(query))];
  if (!terms.length) return [];
  const phrase = terms.join(' ');
  return (Object.keys(COMMANDS) as CommandName[])
    .flatMap((name) => {
      const spec: CommandSpec = COMMANDS[name];
      const commandWords = searchWords(name);
      const topic = Object.entries(commandTopics).find(([, members]) =>
        members.includes(name.split(' ')[0]),
      )?.[0];
      const fields = [
        { words: commandWords, weight: 10 },
        { words: searchWords(spec.keywords?.join(' ') ?? ''), weight: 6 },
        { words: searchWords(spec.summary), weight: 4 },
        { words: searchWords(spec.usage + ' ' + (topic ?? '')), weight: 2 },
      ];
      let score = commandWords.join(' ') === phrase ? 30 : 0;
      for (const term of terms) {
        const best = Math.max(
          ...fields.map(({ words, weight }) =>
            words.includes(term)
              ? weight
              : term.length >= 2 && words.some((word) => word.startsWith(term))
                ? weight - 1
                : 0,
          ),
        );
        if (!best) return [];
        score += best;
      }
      return [
        {
          score,
          item: {
            name,
            usage: `browserpaw ${spec.usage}`,
            summary: spec.summary,
            ...(examples[name]?.[0] ? { example: `browserpaw ${examples[name][0]}` } : {}),
          },
        },
      ];
    })
    .sort((a, b) => b.score - a.score)
    .map(({ item }) => item);
}

export function commandHelp(topic?: string): string {
  if (topic === 'targets') return TARGET_HELP;
  if (topic === 'recipes')
    return 'Learned skills and recipes live under ~/.browserpaw. Use recipe find to match by intent or URL, recipe show ID for inputs, recipe patch ID --step INDEX -- ARGS... to create a candidate revision, recipe run ID key=value to execute, recipe save FILE to save a candidate or propose a verified skill, and recipe validate ID key=value to activate only a verified read-only candidate.';
  if (topic && isCommand(topic)) {
    const spec = COMMANDS[topic];
    return [
      `browserpaw ${spec.usage}`,
      spec.summary,
      topic === 'search'
        ? 'Returns 8 matches by default. Use --limit 1–50 to change the count, --json for structured results, and -- before an option used as a keyword.'
        : `Common options: ${topic === 'task resume' ? '--json' : globalOptions}`,
      exitHelp,
      ...(examples[topic] ?? []).map((example) => `Example: browserpaw ${example}`),
    ].join('\n');
  }
  if (topic) {
    const members = Object.prototype.hasOwnProperty.call(commandTopics, topic)
      ? commandTopics[topic]
      : undefined;
    const group = Object.entries(COMMANDS).filter(([name]) =>
      members ? members.includes(name.split(' ')[0]) : name.startsWith(topic + ' '),
    );
    if (group.length)
      return group.map(([, spec]) => `browserpaw ${spec.usage}\n  ${spec.summary}`).join('\n');
    throw new Error(`Unknown help topic ${topic}.`);
  }
  return [
    'BrowserPaw CLI — control Chrome through the BrowserPaw extension.',
    'Run browserpaw status to verify the connection, or browserpaw setup to install.',
    'Workflow: task start → open --task ID → observe --task ID → act → verify → task finish --task ID.',
    'Use --tab ID to select an existing tab, or --task ID for a task page. --json emits a single receipt.',
    exitHelp,
    'Run browserpaw search KEYWORD to find commands by name, purpose, or option.',
    'Run browserpaw help GROUP for a list, help COMMAND for usage, or help targets for locator syntax.',
    '',
    ...Object.entries(commandTopics).map(
      ([name, members]) => `  ${name.padEnd(9)} ${members.join(', ')}`,
    ),
  ].join('\n');
}
