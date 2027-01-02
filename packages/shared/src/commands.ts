import { dataCommands } from './commands-extra-data';
import { debugCommands } from './commands-extra-debug';
import { pageCommands } from './commands-extra-page';

export interface CommandContext {
  task?: boolean;
  tab?: boolean;
  frame?: boolean;
}

export interface CommandOptionSpec {
  name: string;
  takesValue: boolean;
  repeat?: boolean;
}

export interface CommandSpec {
  usage: string;
  summary: string;
  keywords?: readonly string[];
  context?: CommandContext;
  options?: readonly CommandOptionSpec[];
}

type OptionKind = 'value' | 'flag' | 'repeat';

function metadata(
  context: CommandContext,
  options: Record<string, OptionKind>,
): Pick<CommandSpec, 'context' | 'options'> {
  return {
    context,
    options: Object.entries(options).map(([name, kind]) => ({
      name,
      takesValue: kind !== 'flag',
      ...(kind === 'repeat' ? { repeat: true } : {}),
    })),
  };
}

export const COMMANDS = {
  setup: {
    usage:
      'setup [--browser auto|chrome|chromium|edge|all] [--extension-id STORE_ID] [--system] [--skill-scope SCOPE] [--skill-dir DIR] [--no-skill|--replace-skill]',
    summary: 'Install or refresh the host, base Skill, and managed extension files.',
    ...metadata(
      {},
      {
        browser: 'value',
        'extension-id': 'value',
        'skill-scope': 'value',
        'skill-dir': 'value',
        'no-skill': 'flag',
        'replace-skill': 'flag',
        system: 'flag',
      },
    ),
  },
  status: {
    usage: 'status [--extension-dir DIR] [--strict-build]',
    summary:
      'Show local host and extension connection and build identity. --strict-build exits non-zero when the build fingerprint is unavailable or does not match.',
    ...metadata({}, { 'extension-dir': 'value', 'strict-build': 'flag' }),
  },
  doctor: {
    usage: 'doctor [--fix]',
    summary: 'Diagnose installation and connection. Use --fix to repair registration.',
    ...metadata({}, { fix: 'flag' }),
  },
  'host status': {
    usage: 'host status',
    summary:
      'Show Native Host update slots, launcher state, idle eligibility, and redacted rollback diagnostics.',
    keywords: ['host update', 'rollback status', 'staged host', 'Host状态', '回滚诊断'],
    ...metadata({}, {}),
  },
  'host stage': {
    usage: 'host stage [--from-dir DIR] [--version VER] [--check] [--force]',
    summary:
      'Check for updates or stage a verified Native Host candidate side-by-side without overwriting the running host.',
    keywords: ['stage host', 'check update', '暂存更新', '检查更新'],
    ...metadata({}, { 'from-dir': 'value', version: 'value', check: 'flag', force: 'flag' }),
  },
  'host activate': {
    usage: 'host activate [--slot SLOT_ID] [--wait-idle MS] [--timeout MS] [--force]',
    summary:
      'Activate a staged Native Host slot when idle, verify reconnect and read-only probe, or roll back automatically.',
    keywords: ['activate host', 'switch host', '激活更新', '空闲切换'],
    ...metadata({}, { slot: 'value', 'wait-idle': 'value', timeout: 'value', force: 'flag' }),
  },
  'host rollback': {
    usage: 'host rollback [--slot SLOT_ID] [--timeout MS] [--force]',
    summary:
      'Roll back the active Native Host to the last known good slot and verify reconnection.',
    keywords: ['rollback host', 'restore host', '回滚Host', '恢复上一版本'],
    ...metadata({}, { slot: 'value', timeout: 'value', force: 'flag' }),
  },
  'host upgrade-launcher': {
    usage: 'host upgrade-launcher',
    summary:
      'Explicitly migrate the Native Host wrapper to the side-by-side slot launcher without changing extension ID or permissions.',
    keywords: ['upgrade launcher', 'slot launcher', '升级启动器'],
    ...metadata({}, {}),
  },
  'profile list': {
    usage: 'profile list',
    summary:
      'List discovered local Chrome profiles and per-site profile bindings through the connected Native Host.',
    keywords: ['chrome profile', 'account list', 'xiaohongshu profile', '账号配置', '配置列表'],
    ...metadata({}, {}),
  },
  uninstall: {
    usage: 'uninstall [--purge]',
    summary: 'Remove the managed installation. Purge also removes its user data.',
    ...metadata({}, { purge: 'flag' }),
  },
  help: {
    usage: 'help [COMMAND|TOPIC]',
    summary: 'Show usage and examples without opening Chrome.',
    ...metadata({}, {}),
  },
  search: {
    usage: 'search KEYWORD... [--limit N] [--brief]',
    summary:
      'Find commands offline by name, option or English/Chinese intent. --brief includes site plugins and returns syntax only.',
    keywords: ['tool search', 'command discovery', '查找命令', '搜索工具'],
    ...metadata({}, { limit: 'value', brief: 'flag' }),
  },
  route: {
    usage: 'route URL [--id ID] [KEY=VALUE...] [--run]',
    summary:
      'Match a site plugin offline and infer inputs. --run dispatches one unambiguous trusted reader; use --id to choose. Native commands never require plugins.',
    keywords: ['automatic plugin routing', 'site reader', '自动路由', '插件路由', '网站插件'],
    ...metadata({ task: true }, { id: 'value', run: 'flag' }),
  },
  'plugin install': {
    usage: 'plugin install ID [--yes]',
    summary: 'Install an available site plugin through the connected Native Host.',
    keywords: ['install plugin', '安装插件'],
    ...metadata({}, { yes: 'flag' }),
  },
  'plugin uninstall': {
    usage: 'plugin uninstall ID [--kind skill|recipe] [--yes]',
    summary: 'Uninstall one site reader or workflow. Specify --kind when both use the same ID.',
    keywords: ['remove plugin', '卸载插件'],
    ...metadata({}, { yes: 'flag', kind: 'value' }),
  },
  'plugin media status': {
    usage: 'plugin media status',
    summary: 'Show optional media exporter availability for the local machine.',
    keywords: ['media dependency status', '媒体依赖状态'],
    ...metadata({}, {}),
  },
  'plugin media check': {
    usage: 'plugin media check ID [--intent read|download] [--task ID]',
    summary: 'Check a plugin media dependency and decide whether the agent should prompt.',
    keywords: ['check plugin dependency', '检查插件依赖'],
    ...metadata({ task: true }, { intent: 'value' }),
  },
  'plugin media install': {
    usage: 'plugin media install ID --tool TOOL [--yes]',
    summary: 'Install one optional media exporter for a site plugin.',
    keywords: ['install media dependency', '安装媒体依赖'],
    ...metadata({}, { tool: 'value', yes: 'flag' }),
  },
  'plugin media uninstall': {
    usage: 'plugin media uninstall ID --tool TOOL [--yes]',
    summary: 'Uninstall one optional media exporter for a site plugin.',
    keywords: ['remove media dependency', '卸载媒体依赖'],
    ...metadata({}, { tool: 'value', yes: 'flag' }),
  },
  open: {
    usage: 'open URL [--foreground] [--observe]',
    summary:
      'Open a new tab (optionally observing immediately with --observe). --foreground applies only to non-task opens.',
    ...metadata({ task: true, tab: true }, { foreground: 'flag', observe: 'flag' }),
  },
  nav: {
    usage: 'nav URL|back|forward|reload [--observe]',
    summary: 'Navigate the selected page (optionally observing immediately with --observe).',
    ...metadata({ task: true, tab: true }, { observe: 'flag' }),
  },
  'tab focus': {
    usage: 'tab focus ID',
    summary: 'Bring the selected tab to the foreground.',
    keywords: ['switch tab', '切换标签页', '激活标签页'],
    ...metadata({}, {}),
  },
  'tab close': {
    usage: 'tab close ID...',
    summary: 'Close explicitly named tabs.',
    keywords: ['关闭标签页'],
    ...metadata({}, {}),
  },
  observe: {
    usage:
      'observe [--scope CSS|--selector CSS] [--hint TEXT] [--exclude CSS]... [--viewport] [--main] [--delta] [--text-diff] [--delta-format json|unified] [--max N] [--max-chars N] [--cursor N]',
    summary:
      'Read page structure, frame IDs and refs. Rank by visible label with --hint (16 refs by default, no delta). Narrow with --main/--viewport/--exclude.',
    keywords: [
      'DOM snapshot',
      'inspect elements',
      '网页结构',
      '元素定位',
      '增量变化',
      '网页差异',
      'iframe',
      'shadow DOM',
    ],
    ...metadata(
      { task: true, tab: true },
      {
        scope: 'value',
        selector: 'value',
        hint: 'value',
        exclude: 'repeat',
        viewport: 'flag',
        main: 'flag',
        delta: 'flag',
        'text-diff': 'flag',
        'delta-format': 'value',
        max: 'value',
        'max-chars': 'value',
        cursor: 'value',
      },
    ),
  },
  find: {
    usage: 'find PATTERN [--regex] [--scroll]',
    summary: 'Find matching elements in the page.',
    keywords: ['查找元素', '查找文字', '页面内搜索'],
    ...metadata({ task: true, tab: true }, { regex: 'flag', scroll: 'flag' }),
  },
  webfetch: {
    usage:
      'webfetch TARGET... [--task ID] [--intent auto|url|research|site|download] [--site DOMAIN] [--plugin ID] [--input JSON] [--limit N] [--cursor TOKEN] [--crawl N] [--depth N] [--format markdown|text|html] [--max-chars N] [--timeout MS] [--raw] [--header KEY:VALUE]... [--allow-search] [--no-plugin] [--no-cache] [--no-throttle] [--no-memory]',
    summary:
      'Fetch content, crawl up to 8 public same-origin pages (--crawl N, --depth 0..3), or route research through Search Core and validated site plugins.',
    keywords: [
      'fetch webpage',
      'readability',
      'markdown',
      'extract article',
      'crawl website',
      '多页爬取',
      '抓取网页',
      '正文抽取',
    ],
    ...metadata(
      { task: true },
      {
        intent: 'value',
        site: 'value',
        plugin: 'value',
        input: 'value',
        limit: 'value',
        cursor: 'value',
        crawl: 'value',
        depth: 'value',
        format: 'value',
        'max-chars': 'value',
        timeout: 'value',
        raw: 'flag',
        header: 'repeat',
        'allow-search': 'flag',
        'no-plugin': 'flag',
        'no-cache': 'flag',
        'no-throttle': 'flag',
        'no-memory': 'flag',
      },
    ),
  },
  websearch: {
    usage:
      'websearch QUERY... [--task ID] [--limit N] [--cursor TOKEN] [--provider NAME] [--providers LIST] [--sources auto|keyless_only|api_only|all_enabled] [--intent auto|research|site|url|download] [--site DOMAIN] [--time day|week|month|year] [--lang CODE] [--fetch N] [--fetch-chars N] [--format markdown|text] [--timeout MS] [--no-cache] [--no-throttle] [--no-memory]',
    summary:
      'Aggregate multi-source web search locally with deduplication, rank fusion, API key rotation, and optional parallel webfetch extraction.',
    keywords: [
      'web search',
      'search web',
      'ask search',
      'fast search',
      '网页搜索',
      '联网搜索',
      '快速搜索',
    ],
    ...metadata(
      { task: true },
      {
        limit: 'value',
        cursor: 'value',
        provider: 'value',
        providers: 'value',
        sources: 'value',
        intent: 'value',
        site: 'value',
        time: 'value',
        lang: 'value',
        fetch: 'value',
        'fetch-chars': 'value',
        format: 'value',
        timeout: 'value',
        'no-cache': 'flag',
        'no-throttle': 'flag',
        'no-memory': 'flag',
      },
    ),
  },
  context: {
    usage: 'context [--limit N] [--no-browser]',
    summary:
      'Inspect active browser context, related tabs, local tasks, frequent domains, recent actions, matching recipes, and site memory in one call.',
    keywords: [
      'context awareness',
      'active tab',
      'workspace summary',
      'recent activity',
      'site memory',
      '上下文感知',
      '当前标签页',
      '浏览器上下文',
      '站点记忆',
    ],
    ...metadata({ task: true, tab: true }, { limit: 'value', 'no-browser': 'flag' }),
  },
  'context memory': {
    usage: 'context memory [--domain HOST] [--verdict browser_required|http_ok] [--limit N]',
    summary:
      'Inspect local site memory used by webfetch and websearch for automatic browser escalation.',
    keywords: [
      'site memory',
      'anti-bot cache',
      'webfetch memory',
      'escalation cache',
      '站点记忆',
      '反爬记忆',
      '域名记忆',
    ],
    ...metadata({}, { domain: 'value', verdict: 'value', limit: 'value' }),
  },
  'context clear': {
    usage: 'context clear [--domain HOST] [--yes]',
    summary:
      'Clear local site memory for one domain or all remembered domains (bulk clear requires --yes).',
    keywords: [
      'clear site memory',
      'reset site memory',
      'forget domain',
      '清空站点记忆',
      '清除反爬记忆',
    ],
    ...metadata({}, { domain: 'value', yes: 'flag' }),
  },
  'context learn start': {
    usage: 'context learn start [--domain HOST]',
    summary: 'Opt into CLI task learning with site exclusions, or scope a new setup to --domain.',
    ...metadata({}, { domain: 'value' }),
  },
  'context learn stop': {
    usage: 'context learn stop',
    summary: 'Stop CLI step learning without deleting the data or changing click capture.',
    ...metadata({}, {}),
  },
  'context learn status': {
    usage: 'context learn status',
    summary: 'Show local learning consent, schedule, retention, and per-site activity counts.',
    keywords: ['local learning', '本地学习', '操作频率'],
    ...metadata({}, {}),
  },
  'context learn run': {
    usage: 'context learn run',
    summary: 'Analyze retained activity locally now without running or activating recipes.',
    ...metadata({}, {}),
  },
  'context learn suggest': {
    usage: 'context learn suggest [--domain HOST] [--brief] [--limit N] [--id SUGGESTION_ID]',
    summary:
      'Triage redacted patterns. After approval and claim, use --id to read the same non-executable evidence packet shown in Options.',
    ...metadata({}, { domain: 'value', limit: 'value', id: 'value', brief: 'flag' }),
  },
  'context learn claim': {
    usage: 'context learn claim SUGGESTION_ID',
    summary:
      'Claim one approved redacted evidence packet as the current Agent. Claims require a connected Host.',
    ...metadata({}, {}),
  },
  'context learn release': {
    usage: 'context learn release BATCH_ID',
    summary: 'Release an unfinished evidence packet for a later attempt by its authorized Agent.',
    ...metadata({}, {}),
  },
  'context learn complete': {
    usage: 'context learn complete BATCH_ID',
    summary: 'Close the current Agent review without creating or activating a capability.',
    ...metadata({}, {}),
  },
  'context learn promote': {
    usage: 'context learn promote SUGGESTION_ID --id NAME',
    summary:
      'Disabled: raw suggestions must be analyzed and curated by an Agent before saving as a learned recipe.',
    ...metadata({}, { id: 'value' }),
  },
  'context learn clear': {
    usage: 'context learn clear --yes',
    summary: 'Delete local learning activity and suggestions without changing saved recipes.',
    ...metadata({}, { yes: 'flag' }),
  },
  screenshot: {
    usage:
      'screenshot [TARGET] [--full] [--resolution PRESET] [--format png|jpeg] [--quality N] [--max-width N] [--max-dimension N] [--max-pixels N] [--high-clarity] [--out FILE] [--overwrite]',
    summary: 'Save an image locally and return its capture ID.',
    keywords: ['screen capture', 'full page screenshot', '截图', '页面截图', '截屏'],
    ...metadata(
      { task: true, tab: true },
      {
        full: 'flag',
        resolution: 'value',
        format: 'value',
        quality: 'value',
        'max-width': 'value',
        'max-dimension': 'value',
        'max-pixels': 'value',
        'high-clarity': 'flag',
        out: 'value',
        overwrite: 'flag',
      },
    ),
  },
  wait: {
    usage:
      'wait [TARGET] [--text TEXT|--url URL|--response PATTERN] [--status CODE] [--gone] [--timeout MS]',
    summary: 'Wait for a target, page text, URL, or tab-scoped HTTP response.',
    keywords: ['等待元素', '等待页面加载', '等待响应'],
    ...metadata(
      { task: true, tab: true, frame: true },
      {
        text: 'value',
        url: 'value',
        response: 'value',
        status: 'value',
        gone: 'flag',
        timeout: 'value',
      },
    ),
  },
  click: {
    usage:
      'click TARGET [--double|--right] [--capture ID] [--wait-network [--network-timeout MS]] [--capture-network]',
    summary: 'Click the target from the current observation or capture.',
    keywords: ['点击按钮', '坐标点击', '双击', '右键'],
    ...metadata(
      { task: true, tab: true, frame: true },
      {
        double: 'flag',
        right: 'flag',
        capture: 'value',
        'wait-network': 'flag',
        'network-timeout': 'value',
        'capture-network': 'flag',
      },
    ),
  },
  fill: {
    usage:
      'fill TARGET TEXT [--append] [--input FILE|-] [--wait-network [--network-timeout MS]] [--capture-network]',
    summary: 'Replace or append text. Use -- before option-like text.',
    keywords: ['form input', 'type into a field', '填写表单', '输入文字'],
    ...metadata(
      { task: true, tab: true, frame: true },
      {
        append: 'flag',
        input: 'value',
        'wait-network': 'flag',
        'network-timeout': 'value',
        'capture-network': 'flag',
      },
    ),
  },
  hover: {
    usage: 'hover TARGET [--capture ID]',
    summary: 'Move the pointer to a target.',
    ...metadata({ task: true, tab: true, frame: true }, { capture: 'value' }),
  },
  press: {
    usage: 'press KEYS [TARGET]',
    summary: 'Send a key sequence, optionally to a strict target.',
    keywords: ['keyboard shortcut', 'hotkey', '快捷键', '键盘按键'],
    ...metadata({ task: true, tab: true, frame: true }, {}),
  },
  drag: {
    usage: 'drag FROM TO [--capture ID]',
    summary: 'Drag between two observed refs or capture coordinates.',
    ...metadata({ task: true, tab: true, frame: true }, { capture: 'value' }),
  },
  upload: {
    usage: 'upload TARGET FILE... [--click]',
    summary: 'Choose local files for a file input or trigger button.',
    keywords: ['file chooser', 'attachment', 'setInputFiles', '上传文件', '上传附件'],
    ...metadata({ task: true, tab: true, frame: true }, { click: 'flag' }),
  },
  dialog: {
    usage: 'dialog accept|dismiss [--id ID] [--text TEXT]',
    summary: 'Handle a dialog from the selected page.',
    ...metadata({ task: true, tab: true }, { id: 'value', text: 'value' }),
  },
  download: {
    usage: 'download [TARGET] [--url URL] [--out DIR] [--timeout MS]',
    keywords: ['下载文件', '下载视频', '直链下载', '保存图片'],
    summary:
      'Trigger and wait for a verified download from this page. --out FILE only applies with --url URL; a <ref> download returns its receipt without a destination path.',
    ...metadata(
      { task: true, tab: true, frame: true },
      { url: 'value', out: 'value', timeout: 'value' },
    ),
  },
  eval: {
    usage:
      'eval [CODE] [--file FILE|-] [--timeout MS] [--max-bytes N] [--observe] [--allow-navigation]',
    summary: 'Evaluate explicit JavaScript in the selected page.',
    keywords: ['execute JavaScript', 'run page script'],
    ...metadata(
      { task: true, tab: true, frame: true },
      {
        file: 'value',
        timeout: 'value',
        'max-bytes': 'value',
        observe: 'flag',
        'allow-navigation': 'flag',
      },
    ),
  },
  fetch: {
    usage: 'fetch URL [--method METHOD] [--header KEY:VALUE]... [--body BODY]',
    summary: 'Send an explicit request from the selected page.',
    ...metadata({ task: true, tab: true }, { method: 'value', header: 'repeat', body: 'value' }),
  },
  cdp: {
    usage: 'cdp METHOD [JSON]',
    summary:
      'Call a supported DevTools command in an explicit tab (--tab ID; disabled in task mode).',
    keywords: ['Chrome DevTools Protocol'],
    ...metadata({ tab: true }, {}),
  },
  'agent state': {
    usage:
      'agent state PHASE (--task ID | --tab ID) [--agent ID] [--role primary|secondary] [--handoff login|verify|choose|confirm] [--retry-key KEY] | agent state done --agent ID',
    summary:
      'Send a short-lived display signal (reading, acting, thinking, waiting, question, retrying, done or error) for a recently used --task or --tab. End a named instance across its recently controlled tabs with done --agent ID. No page action.',
    ...metadata(
      { task: true, tab: true },
      { agent: 'value', role: 'value', handoff: 'value', 'retry-key': 'value' },
    ),
  },
  'ask-human': {
    usage: 'ask-human MESSAGE [--text TEXT|--url URL] [--timeout MS]',
    summary:
      'Request user help and verify the result. Without an expected text or URL, check the page before resuming.',
    ...metadata({ task: true, tab: true }, { timeout: 'value', text: 'value', url: 'value' }),
  },
  'workflow save': {
    usage: 'workflow save FILE|-',
    summary:
      'Save a versioned read workflow definition in the connected profile. Validate dependencies before running.',
    ...metadata({}, {}),
  },
  'workflow list': {
    usage: 'workflow list',
    summary: 'List saved definitions and current workflow runs in this profile.',
    ...metadata({}, {}),
  },
  'workflow run': {
    usage: 'workflow run ID [KEY=VALUE...] [--new-run] [--approve-billing] [--approve-changes]',
    summary:
      'Start a workflow using typed inputs. Reuse the current checkpoint unless an explicit new run is requested after completion or cancellation.',
    ...metadata({}, { 'new-run': 'flag', 'approve-billing': 'flag', 'approve-changes': 'flag' }),
  },
  'workflow status': {
    usage: 'workflow status ID',
    summary: 'Read the current workflow checkpoint, step receipts and verified evidence.',
    ...metadata({}, {}),
  },
  'workflow resume': {
    usage: 'workflow resume ID [--approve-changes]',
    summary: 'Recheck access, versions and unresolved steps without replaying successful actions.',
    ...metadata({}, { 'approve-changes': 'flag' }),
  },
  'workflow cancel': {
    usage: 'workflow cancel ID',
    summary: 'Stop a workflow and prevent late callbacks from resuming it.',
    ...metadata({}, {}),
  },
  'workflow rollback': {
    usage: 'workflow rollback ID',
    summary:
      'Restore the previous definition for future runs without changing the current checkpoint.',
    ...metadata({}, {}),
  },
  'workflow rm': {
    usage: 'workflow rm ID',
    summary: 'Remove a stopped workflow and its saved definitions in this profile.',
    ...metadata({}, {}),
  },
  'task start': {
    usage:
      'task start NAME [--goal TEXT] [--max-pages N] [--allow-domain HOST]... [--deny-domain HOST]...',
    summary: 'Start a durable task and return its ID.',
    ...metadata(
      {},
      { goal: 'value', 'max-pages': 'value', 'allow-domain': 'repeat', 'deny-domain': 'repeat' },
    ),
  },
  'task list': { usage: 'task list', summary: 'List local tasks.', ...metadata({}, {}) },
  'task status': {
    usage: 'task status [ID]',
    summary: 'Inspect task pages, page budget, domain policy, and known and uncertain outcomes.',
    ...metadata({ task: true }, {}),
  },
  'task resume': {
    usage: 'task resume --task ID [--adopt [--observe]]',
    summary:
      'Revalidate task pages. After inspecting the page, use --adopt to accept a recorded pending document.',
    keywords: ['recover task', 'pending navigation', 'document identity', '恢复任务', '文档身份'],
    ...metadata({ task: true }, { adopt: 'flag', observe: 'flag' }),
  },
  'task finish': {
    usage: 'task finish [--keep ID]... [--keep-unknown]',
    summary: 'Close verified owned pages and preserve borrowed pages.',
    ...metadata({ task: true }, { keep: 'repeat', 'keep-unknown': 'flag' }),
  },
  'task cancel': {
    usage: 'task cancel',
    summary: 'Stop the task without rolling back dispatched work.',
    ...metadata({ task: true }, {}),
  },
  'task prune': {
    usage: 'task prune [--older-than HOURS] [--include-stale-active] [--dry-run]',
    summary:
      'Remove aged terminal tasks and orphaned pending creations without touching live pages.',
    keywords: ['cleanup tasks', 'stale tasks', '清理任务'],
    ...metadata(
      {},
      {
        'older-than': 'value',
        'include-stale-active': 'flag',
        'dry-run': 'flag',
      },
    ),
  },
  'task borrow': {
    usage: 'task borrow ID',
    summary: 'Associate an existing user tab with the task.',
    ...metadata({ task: true }, {}),
  },
  'task release': {
    usage: 'task release ID',
    summary: 'Hand an owned tab back to the user.',
    ...metadata({ task: true }, {}),
  },
  batch: {
    usage: 'batch [FILE|-] [--steps JSON]',
    summary:
      'Run JSON argument arrays from a file, stdin (-), or inline --steps JSON in order, stopping at the first failure.',
    ...metadata({ task: true, tab: true }, { steps: 'value' }),
  },
  'recipe list': {
    usage: 'recipe list [--url URL] [--query TEXT] [--all]',
    summary: 'List learned skills and saved workflows under ~/.browserpaw.',
    ...metadata({}, { url: 'value', query: 'value', all: 'flag' }),
  },
  'recipe find': {
    usage: 'recipe find [QUERY...] [--url URL] [--all]',
    summary: 'Match learned skills and workflows by intent or URL.',
    keywords: ['search plugins', '查找插件', '搜索插件', '技能搜索'],
    ...metadata({}, { url: 'value', all: 'flag' }),
  },
  'recipe show': {
    usage: 'recipe show ID [--kind skill|recipe] [--definition]',
    summary: 'Inspect a site reader or saved workflow and its inputs.',
    ...metadata({}, { definition: 'flag', kind: 'value' }),
  },
  'recipe run': {
    usage: 'recipe run ID [KEY=VALUE...] [--kind skill|recipe]',
    summary: 'Run a site reader or workflow with typed inputs. --tab applies to saved workflows.',
    ...metadata({ task: true, tab: true }, { kind: 'value' }),
  },
  'recipe save': {
    usage: 'recipe save FILE|-',
    summary: 'Save a candidate learned workflow or propose a verified skill.',
    ...metadata({}, {}),
  },
  'recipe patch': {
    usage: 'recipe patch ID --step INDEX -- ARGS...',
    summary: 'Replace one candidate recipe step after static validation.',
    ...metadata({}, { step: 'value' }),
  },
  'recipe validate': {
    usage: 'recipe validate ID [KEY=VALUE...] [--kind skill|recipe] [--dry-run]',
    summary:
      'Verify a read-only candidate. Learned workflows need a postcondition after navigation. Skills validate in fresh tasks.',
    ...metadata({ task: true, tab: true }, { 'dry-run': 'flag', kind: 'value' }),
  },
  'recipe lint': {
    usage: 'recipe lint FILE|-|ID',
    summary: 'Check a recipe definition locally without executing it.',
    ...metadata({}, {}),
  },
  'recipe record start': {
    usage: 'recipe record start --task ID',
    summary: 'Start recording verified workflow steps for a task.',
    ...metadata({ task: true }, {}),
  },
  'recipe record stop': {
    usage: 'recipe record stop --task ID',
    summary: 'Discard the current task recording.',
    ...metadata({ task: true }, {}),
  },
  'recipe record': {
    usage: 'recipe record --task ID --id NAME [--title TEXT]',
    summary: 'Save the task recording as a local recipe candidate.',
    ...metadata({ task: true }, { id: 'value', title: 'value' }),
  },
  'recipe export': {
    usage: 'recipe export ID --out FILE [--force]',
    summary: 'Export a locally stored recipe definition.',
    ...metadata({}, { out: 'value', force: 'flag' }),
  },
  'recipe install': {
    usage: 'recipe install FILE',
    summary: 'Check and install a local recipe definition as a candidate.',
    ...metadata({}, {}),
  },
  'recipe rollback': {
    usage: 'recipe rollback ID',
    summary: 'Restore the previous active workflow revision.',
    ...metadata({}, {}),
  },
  'recipe rm': {
    usage: 'recipe rm ID [--kind skill|recipe]',
    summary: 'Remove one saved workflow or disable one site reader.',
    ...metadata({}, { kind: 'value' }),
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

const pageAndDataMetadata: Record<
  string,
  Pick<CommandSpec, 'context'> & { options: Record<string, OptionKind> }
> = {
  tabs: { context: {}, options: { content: 'flag', limit: 'value', windows: 'flag' } },
  'window list': { context: {}, options: {} },
  'window open': {
    context: {},
    options: { width: 'value', height: 'value', background: 'flag' },
  },
  'window focus': { context: {}, options: {} },
  'window close': { context: {}, options: {} },
  'group list': { context: {}, options: { window: 'value', title: 'value' } },
  'group create': {
    context: {},
    options: {
      group: 'value',
      window: 'value',
      title: 'value',
      color: 'value',
      collapsed: 'flag',
    },
  },
  'group update': { context: {}, options: { title: 'value', color: 'value', collapsed: 'flag' } },
  'group ungroup': { context: {}, options: {} },
  'group close': { context: {}, options: {} },
  'tab move': { context: {}, options: { window: 'value' } },
  text: {
    context: { task: true, tab: true, frame: true },
    options: {
      links: 'flag',
      media: 'flag',
      content: 'flag',
      'max-chars': 'value',
      limit: 'value',
    },
  },
  select: { context: { task: true, tab: true, frame: true }, options: { list: 'flag' } },
  scroll: {
    context: { task: true, tab: true },
    options: {
      up: 'flag',
      down: 'flag',
      top: 'flag',
      bottom: 'flag',
      by: 'value',
      until: 'value',
      selector: 'value',
      max: 'value',
      step: 'value',
      timeout: 'value',
      regex: 'flag',
    },
  },
  dismiss: { context: { task: true, tab: true }, options: { max: 'value' } },
  'history search': { context: {}, options: { since: 'value', until: 'value', limit: 'value' } },
  'history visits': { context: {}, options: { since: 'value', until: 'value', limit: 'value' } },
  'history top': { context: {}, options: { since: 'value', until: 'value', limit: 'value' } },
  'history rm': { context: {}, options: { since: 'value', until: 'value', yes: 'flag' } },
  'bookmark tree': { context: {}, options: { folder: 'value' } },
  'bookmark search': { context: {}, options: { limit: 'value' } },
  'bookmark add': { context: {}, options: { title: 'value', folder: 'value' } },
  'bookmark mkdir': { context: {}, options: { folder: 'value' } },
  'bookmark mv': { context: {}, options: { folder: 'value', index: 'value' } },
  'bookmark rename': { context: {}, options: {} },
  'bookmark rm': { context: {}, options: { recursive: 'flag' } },
  'bookmark dedupe': { context: {}, options: { folder: 'value', apply: 'flag' } },
  'bookmark export': {
    context: {},
    options: { out: 'value', folder: 'value', format: 'value' },
  },
  'downloads list': { context: {}, options: { limit: 'value', state: 'value' } },
  'downloads reveal': { context: {}, options: {} },
  'downloads rm': { context: {}, options: { file: 'flag' } },
  'storage get': {
    context: { task: true, tab: true },
    options: { session: 'flag', reveal: 'flag' },
  },
  'storage set': { context: { task: true, tab: true }, options: { session: 'flag' } },
  'storage rm': { context: { task: true, tab: true }, options: { session: 'flag' } },
  'storage clear': { context: { task: true, tab: true }, options: { session: 'flag' } },
  'cookies list': {
    context: {},
    options: { url: 'value', domain: 'value', values: 'flag', limit: 'value', reveal: 'flag' },
  },
  'cookies set': {
    context: {},
    options: {
      path: 'value',
      secure: 'flag',
      'http-only': 'flag',
      'same-site': 'value',
      expires: 'value',
    },
  },
  'cookies rm': { context: {}, options: {} },
  console: {
    context: { task: true, tab: true },
    options: {
      level: 'value',
      grep: 'value',
      limit: 'value',
      clear: 'flag',
      'no-exceptions': 'flag',
    },
  },
  'network start': {
    context: { task: true, tab: true },
    options: {
      filter: 'value',
      bodies: 'flag',
      static: 'flag',
      'max-time': 'value',
      idle: 'value',
    },
  },
  'network stop': {
    context: { task: true, tab: true },
    options: { bodies: 'flag', reveal: 'flag' },
  },
  'network show': {
    context: { task: true, tab: true },
    options: { out: 'value', reveal: 'flag' },
  },
  'network list': {
    context: { task: true, tab: true },
    options: {
      filter: 'value',
      method: 'value',
      status: 'value',
      type: 'value',
      limit: 'value',
      reveal: 'flag',
    },
  },
  'network clear': { context: { task: true, tab: true }, options: {} },
  'perf metrics': { context: { task: true, tab: true }, options: {} },
  'perf trace': {
    context: { task: true, tab: true },
    options: { reload: 'flag', 'auto-stop': 'flag', duration: 'value', out: 'value' },
  },
  emulate: {
    context: { task: true, tab: true },
    options: {
      viewport: 'value',
      dpr: 'value',
      mobile: 'flag',
      'user-agent': 'value',
      'color-scheme': 'value',
      timezone: 'value',
      locale: 'value',
      'cpu-rate': 'value',
      offline: 'flag',
      latency: 'value',
      'download-kbps': 'value',
      'upload-kbps': 'value',
    },
  },
  'emulate reset': { context: { task: true, tab: true }, options: {} },
  pdf: {
    context: { task: true, tab: true },
    options: {
      out: 'value',
      landscape: 'flag',
      'no-background': 'flag',
      paper: 'value',
      margin: 'value',
      scale: 'value',
      header: 'flag',
      footer: 'flag',
    },
  },
};

for (const [name, spec] of Object.entries(pageAndDataMetadata)) {
  const target = COMMANDS[name as CommandName] as CommandSpec;
  if (!target.context && !target.options) {
    Object.assign(target, metadata(spec.context ?? {}, spec.options));
  }
}

function commandSpec(
  name: CommandName,
): Required<Pick<CommandSpec, 'context' | 'options'>> & CommandSpec {
  const spec = COMMANDS[name] as CommandSpec;
  return {
    ...spec,
    context: spec.context ?? {},
    options: spec.options ?? [],
  };
}

export function commandContext(name: string): CommandContext {
  return Object.prototype.hasOwnProperty.call(COMMANDS, name)
    ? commandSpec(name as CommandName).context
    : {};
}

export function isProfileCommand(name: string): boolean {
  return /^(history|bookmark|downloads|cookies|window|group) /.test(name) || name === 'tab move';
}

function normalizeTabId(value: unknown): string | undefined {
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : undefined;
  if (parsed !== undefined && Number.isSafeInteger(parsed) && parsed > 0) return String(parsed);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function explicitTabOperands(
  name: string | undefined,
  operands: readonly string[],
): readonly string[] {
  if (name === 'tab close' || name === 'tab focus') return operands;
  if (name === 'tab move' && operands[0]) return [operands[0]];
  if (name === 'group create' || name === 'group ungroup') return operands;
  return [];
}

export function commandLockKeys(
  options: CommandOptions,
  name?: string,
  operands: readonly string[] = [],
): string[] {
  const keys = new Set<string>();
  if (name && isProfileCommand(name)) keys.add('profile:' + name.split(' ')[0]);
  if (options.task) keys.add(`task:${options.task}`);
  const optionTab = normalizeTabId(options.tab);
  if (optionTab) keys.add(`tab:${optionTab}`);
  for (const operand of explicitTabOperands(name, operands)) {
    const tabId = normalizeTabId(operand);
    if (tabId) keys.add(`tab:${tabId}`);
  }
  return [...keys];
}

const isCommand = (key: string): key is CommandName =>
  Object.prototype.hasOwnProperty.call(COMMANDS, key);

export function parseCommand(argv: readonly string[]): ParsedCommand {
  const subcommand = argv.slice(0, 3).join(' ');
  const qualified = `${argv[0]} ${argv[1]}`;
  const name = isCommand(subcommand) ? subcommand : isCommand(qualified) ? qualified : argv[0];
  if (!isCommand(name)) throw new Error('Unknown command. Run browserpaw help.');
  const command = commandSpec(name);
  // Errors must never echo inline `--option=value` payloads: a mistyped flag can
  // carry a secret (`--token=SECRET`) and CLI failures are logged and persisted.
  const label = (token: string) => {
    const separator = token.indexOf('=');
    return separator === -1 ? token : token.slice(0, separator);
  };
  const contextual: CommandOptionSpec[] = [
    ...(command.context.task ? [{ name: 'task', takesValue: true }] : []),
    ...(command.context.tab ? [{ name: 'tab', takesValue: true }] : []),
    ...(command.context.frame ? [{ name: 'frame', takesValue: true }] : []),
  ];
  const spec = new Map<string, CommandOptionSpec>(
    [...command.options, ...contextual, { name: 'json', takesValue: false }].map((option) => [
      option.name,
      option,
    ]),
  );
  const repeated = new Set(
    command.options.filter((option) => option.repeat).map((option) => option.name),
  );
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
    const option = spec.get(key);
    if (!option) {
      if (key === 'task' || key === 'tab' || key === 'frame')
        throw new Error(`${name} does not accept --${key}.`);
      throw new Error(`Unknown option ${label(token)} for ${name}.`);
    }
    if (options[key] !== undefined && !repeated.has(key))
      throw new Error(`Repeated option ${label(token)}.`);
    if (!option.takesValue) {
      if (inlineValue !== undefined) throw new Error(`Option --${key} does not take a value.`);
      options[key] = true;
      continue;
    }
    const value = inlineValue ?? input[++index];
    if (value === undefined || (inlineValue === undefined && value.startsWith('--')))
      throw new Error(`Missing value for ${label(token)}.`);
    options[key] = repeated.has(key) ? [...((options[key] as string[]) ?? []), value] : value;
  }
  if (
    ['plugin uninstall', 'recipe show', 'recipe run', 'recipe validate', 'recipe rm'].includes(
      name,
    ) &&
    options.kind !== undefined &&
    options.kind !== 'skill' &&
    options.kind !== 'recipe'
  ) {
    throw new Error('--kind must be skill or recipe.');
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
    'search github readme --brief --limit 3',
    'search network response body',
    'search network throttling',
    'search 导出书签 --limit 3 --json',
    'search screenshot -- --full',
  ],
  setup: [
    'setup',
    'setup --skill-scope project',
    'setup --browser chromium --skill-dir ./custom-skills',
    'setup --browser edge --extension-id abcdefghijklmnopabcdefghijklmnop',
  ],
  'host status': ['host status --json'],
  'host stage': ['host stage --check', 'host stage --from-dir ./dist/v5 --version 5.2.0'],
  'host activate': [
    'host activate --wait-idle 5000',
    'host activate --slot 5.2.0-abcdef0123456789',
  ],
  'host rollback': ['host rollback', 'host rollback --slot 5.2.0-abcdef0123456789'],
  'host upgrade-launcher': ['host upgrade-launcher'],
  'profile list': ['profile list --json'],
  open: [
    'open https://example.com --task TASK_ID --observe',
    'open https://example.com --foreground',
  ],
  observe: [
    'observe --task TASK_ID --json',
    'observe --selector main --tab 12',
    'observe --hint "Save changes" --max 8 --task TASK_ID',
  ],
  click: ['click 7 --task TASK_ID --frame 0', 'click @120,240 --capture CAPTURE_ID --tab 12'],
  fill: ['fill label:Email agent@example.com --tab 12', 'fill 8 --task TASK_ID --input draft.txt'],
  select: ['select 19 --tab 12', 'select 19 blue red --tab 12'],
  screenshot: ['screenshot --task TASK_ID --out page.png', 'screenshot --tab 12 --full'],
  batch: [
    'batch steps.json --task TASK_ID',
    'batch - --tab 12',
    'batch --steps \'[["fill","1","hello"],["click","2"]]\' --task TASK_ID',
  ],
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
  webfetch: [
    'webfetch https://example.com/article',
    'webfetch https://example.com/article --format text --max-chars 8000',
    'webfetch https://docs.python.org/3/tutorial/ --crawl 3 --depth 1',
  ],
  websearch: [
    'websearch typescript handbook --limit 5',
    'websearch "chrome mv3 debugger" --fetch 3 --fetch-chars 4000',
  ],
  route: [
    'route https://github.com/vuejs/core --run',
    'route https://x.com/example/status/123 --id x-post-detail --run',
  ],
  context: ['context --json', 'context --limit 8 --no-browser'],
  'context memory': [
    'context memory --json',
    'context memory --verdict browser_required --limit 20',
  ],
  'context clear': ['context clear --domain example.com', 'context clear --yes'],
  cdp: ['cdp Page.getLayoutMetrics "{}" --tab 12'],
  scroll: ['scroll --down --tab 12', 'scroll --until Results --max 10 --tab 12'],
  dismiss: ['dismiss --tab 12'],
};

export const COMMAND_TOPICS: Readonly<Record<string, readonly string[]>> = {
  install: ['setup', 'status', 'doctor', 'host', 'profile list', 'uninstall'],
  page: ['tabs', 'tab', 'window', 'group', 'open', 'nav'],
  read: [
    'observe',
    'text',
    'context',
    'context memory',
    'webfetch',
    'websearch',
    'find',
    'screenshot',
    'wait',
  ],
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
    'download',
  ],
  data: ['history', 'bookmark', 'downloads', 'storage', 'cookies'],
  debug: ['console', 'network', 'perf', 'emulate', 'pdf', 'eval', 'fetch', 'cdp'],
  task: ['task', 'workflow', 'agent state'],
  recipe: [
    'route',
    'plugin install',
    'plugin uninstall',
    'plugin media status',
    'plugin media check',
    'plugin media install',
    'plugin media uninstall',
    'recipe',
  ],
  learn: [
    'context clear',
    'context learn start',
    'context learn stop',
    'context learn status',
    'context learn run',
    'context learn suggest',
    'context learn claim',
    'context learn release',
    'context learn complete',
    'context learn promote',
    'context learn clear',
  ],
};
const commandTopics = COMMAND_TOPICS;
const helpTopicAliases: Readonly<Record<string, string>> = {
  recipes: 'recipe',
  plugins: 'recipe',
  routing: 'route',
  tasks: 'task',
  learning: 'learn',
};
const explicitlyAssignedCommands = new Set(
  Object.values(COMMAND_TOPICS)
    .flat()
    .filter((entry) => Object.prototype.hasOwnProperty.call(COMMANDS, entry)),
);

const exitHelp =
  'Exit codes: 0 success, 1 failure, 2 usage error, 3 disconnected, 4 outcome unknown. Observe before acting again after exit 4.';

const englishStopWords = new Set([
  'a',
  'an',
  'and',
  'for',
  'how',
  'i',
  'in',
  'is',
  'it',
  'my',
  'of',
  'on',
  'the',
  'to',
  'with',
]);
const cjkStopWords = [
  '请问',
  '帮我',
  '如何',
  '怎么',
  '怎样',
  '什么',
  '可以',
  '想要',
  '我要',
  '一下',
];

interface SearchToken {
  text: string;
  weight: number;
}

function latinWords(text: string): string[] {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{Script=Latin}\p{N}]+/gu) ?? []
  ).filter((word) => !englishStopWords.has(word));
}

interface CjkGroup {
  phrase: string;
  tokens: SearchToken[];
}

function cjkGroups(text: string): CjkGroup[] {
  const normalized = text.normalize('NFKC').toLowerCase();
  const groups: CjkGroup[] = [];
  for (const run of normalized.match(/[\p{Script=Han}]+/gu) ?? []) {
    let phrase = run;
    for (const stop of cjkStopWords) phrase = phrase.split(stop).join('');
    if (!phrase) continue;
    const tokens = new Map<string, number>();
    if (phrase.length > 1) tokens.set(phrase, Math.max(tokens.get(phrase) ?? 0, 1));
    for (let index = 0; index + 1 < phrase.length; index++) {
      const bigram = phrase.slice(index, index + 2);
      tokens.set(bigram, Math.max(tokens.get(bigram) ?? 0, 0.72));
    }
    if (phrase.length === 1) tokens.set(phrase, 1);
    groups.push({ phrase, tokens: [...tokens].map(([text, weight]) => ({ text, weight })) });
  }
  return groups;
}

function indexWords(text: string): { words: Set<string>; joined: string } {
  const normalized = text.normalize('NFKC').toLowerCase();
  const words = new Set(
    (normalized.match(/[\p{Script=Latin}\p{N}]+|[\p{Script=Han}]+/gu) ?? []).filter(
      (word) => !englishStopWords.has(word),
    ),
  );
  for (const run of normalized.match(/[\p{Script=Han}]+/gu) ?? []) {
    for (let index = 0; index + 1 < run.length; index++) words.add(run.slice(index, index + 2));
  }
  return { words, joined: normalized };
}

function tokenMatch(token: SearchToken, index: ReturnType<typeof indexWords>): number {
  if (index.words.has(token.text)) return token.weight;
  if (token.text.length < 2) return 0;
  if (index.joined.includes(token.text)) return token.weight * 0.6;
  if ([...index.words].some((word) => word.startsWith(token.text))) return token.weight * 0.8;
  return 0;
}

export function searchCommands(query: string) {
  const words = latinWords(query);
  const terms = [...new Set(words)].map((text) => ({ text, weight: 1 }));
  const cjk = cjkGroups(query);
  const conceptCount = terms.length + cjk.length;
  if (!conceptCount) return [];
  const phrase = [words.join(' '), cjk[0]?.phrase].filter(Boolean).join(' ');
  return (Object.keys(COMMANDS) as CommandName[])
    .flatMap((name) => {
      const spec = commandSpec(name);
      const topic = Object.entries(commandTopics).find(
        ([, members]) => members.includes(name) || members.includes(name.split(' ')[0]),
      )?.[0];
      const fields = [
        { index: indexWords(name), weight: 10 },
        { index: indexWords(spec.keywords?.join(' ') ?? ''), weight: 8 },
        { index: indexWords(spec.summary), weight: 4 },
        { index: indexWords(spec.usage + ' ' + (topic ?? '')), weight: 2 },
      ];
      let score = 0;
      let matchedTokens = 0;
      let matchedTerms = 0;
      let totalTokens = terms.length;
      for (const term of terms) {
        const best = Math.max(
          ...fields.map(({ index, weight }) => tokenMatch(term, index) * weight),
        );
        if (best > 0) {
          matchedTerms++;
          matchedTokens++;
          score += best;
        }
      }
      if (matchedTerms < Math.ceil((terms.length * 2) / 3)) return [];
      for (const group of cjk) {
        totalTokens += group.tokens.length;
        let groupMatched = false;
        for (const token of group.tokens) {
          const best = Math.max(
            ...fields.map(({ index, weight }) => tokenMatch(token, index) * weight),
          );
          if (best > 0) {
            groupMatched = true;
            matchedTokens++;
            score += best;
          }
        }
        if (!groupMatched) return [];
      }
      score *= matchedTokens / totalTokens;
      if (fields[0].index.joined.trim() === phrase.trim()) score += 1000;
      else if (fields[1].index.words.has(phrase.trim())) score += 500;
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
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.item.name.length - b.item.name.length ||
        a.item.name.localeCompare(b.item.name),
    )
    .map(({ item }) => item);
}

export function commandHelp(topic?: string): string {
  if (topic === 'targets') return TARGET_HELP;
  const resolvedTopic = topic ? (helpTopicAliases[topic] ?? topic) : undefined;
  if (resolvedTopic && isCommand(resolvedTopic)) {
    const spec = commandSpec(resolvedTopic);
    const common = [
      ...(spec.context.task ? ['--task ID'] : []),
      ...(spec.context.tab ? ['--tab ID'] : []),
      ...(spec.context.frame ? ['--frame ID'] : []),
      '--json',
      '--progress',
      '--quiet',
    ].join(' ');
    return [
      `browserpaw ${spec.usage}`,
      spec.summary,
      resolvedTopic === 'search'
        ? 'Returns 8 matches by default. Use --brief --limit 3 with an intent or URL for compact suggestions, --json for data, and -- before option keywords. Limits range from 1 to 50.'
        : resolvedTopic === 'emulate'
          ? '--timezone and --locale are not supported by the extension and are ignored in extension mode.'
          : `Common options: ${common}`,
      exitHelp,
      ...(examples[resolvedTopic] ?? []).map((example) => `Example: browserpaw ${example}`),
    ].join('\n');
  }
  if (resolvedTopic) {
    const members = Object.prototype.hasOwnProperty.call(commandTopics, resolvedTopic)
      ? commandTopics[resolvedTopic]
      : undefined;
    const group = Object.entries(COMMANDS).filter(([name]) => {
      if (!members) return name.startsWith(resolvedTopic + ' ');
      return (
        members.includes(name) ||
        (members.includes(name.split(' ')[0]) && !explicitlyAssignedCommands.has(name))
      );
    });
    if (group.length)
      return group.map(([, spec]) => `browserpaw ${spec.usage}\n  ${spec.summary}`).join('\n');
    throw new Error(`Unknown help topic ${topic}.`);
  }
  return [
    'BrowserPaw CLI — control Chrome through the BrowserPaw extension.',
    'Run browserpaw status to verify the connection, or browserpaw setup to install.',
    'Site reader: route URL [--run]. Native: task start → open URL --observe --task ID → act → observe --text-diff → task finish --task ID.',
    'Use --tab ID to select an existing tab, or --task ID for a task page. For scripts, use --json and read the command result under data.',
    'Set BROWSERPAW_TASK=ID to use a task page by default for page commands.',
    'Run browserpaw --version or -V to print the CLI version.',
    'Long commands print a stage heartbeat to stderr after 5 seconds. Pass --progress to start after 1 second, or --quiet to suppress it.',
    exitHelp,
    'Run browserpaw search KEYWORD --brief for commands and plugins; omit --brief for command explanations.',
    'Run browserpaw help GROUP for a list, help COMMAND for usage, or help targets for locator syntax.',
    '',
    ...Object.entries(commandTopics).map(
      ([name, members]) => `  ${name.padEnd(9)} ${members.join(', ')}`,
    ),
  ].join('\n');
}
