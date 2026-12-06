import { computed, ref } from 'vue';
import type { UiLanguagePreference, UiThemePreference } from 'chrome-mcp-shared';

export type ResolvedLanguage = 'zh-CN' | 'en';
export type ResolvedTheme = 'light' | 'dark';

const en = {
  appName: 'BrowserPaw',
  auto: 'Auto',
  chinese: 'Chinese',
  english: 'English',
  light: 'Light',
  dark: 'Dark',
  save: 'Save',
  saved: 'Saved',
  cancel: 'Cancel',
  close: 'Close',
  retry: 'Retry',
  copy: 'Copy',
  copied: 'Copied',
  loading: 'Loading',
  unavailable: 'Unavailable',
  on: 'On',
  off: 'Off',
  none: 'None',
  search: 'Search',
  all: 'All',
  apply: 'Apply',
  back: 'Back',
  next: 'Next',
  finish: 'Finish',
  error: 'Something went wrong.',
  enabled: 'Enabled',
  disabled: 'Disabled',
  active: 'Active',
  installed: 'Installed',
  install: 'Install',
  activate: 'Activate',
  enable: 'Enable',
  disable: 'Disable',
  uninstall: 'Uninstall',
  open: 'Open',
  import: 'Import',
  export: 'Export',
  preview: 'Preview',
  confirm: 'Confirm',
  refresh: 'Refresh',
  clear: 'Clear',
  optional: 'Optional',
  recommended: 'Recommended',
  status: 'Status',
  actions: 'Actions',
  name: 'Name',
  today: 'Today',
  never: 'Never',
  notAvailable: 'Not available',
  commands: 'Commands',
  successes: 'Successes',
  secondsSaved: 'Seconds saved',
  total: 'Total',
  progress: 'Progress',
  days: 'days',
  seconds: 'seconds',
  minutes: 'minutes',
  hours: 'hours',
  navOverview: 'Overview',
  navControl: 'Control',
  navMarketplace: 'Marketplace',
  navBackup: 'Backup',
  navDiagnostics: 'Diagnostics',
  popupStatusChecking: 'Checking',
  popupStatusOnline: 'Connected',
  popupStatusOffline: 'Offline',
  popupStatusUnavailable: 'Unavailable',
  agentControl: 'Agent Control',
  agentCursor: 'Agent Cursor',
  windowMode: 'Window Mode',
  cursorOff: 'Off',
  cursorAuto: 'Auto',
  cursorAlways: 'Always',
  windowTab: 'Tab',
  windowWindow: 'Window',
  pausePersistent: 'Paused across browser restarts.',
  managePause: 'Manage pause',
  pausedSession: 'Paused for this browser session.',
  settingsUnavailable: 'Settings unavailable.',
  saveFailed: "Couldn't save settings.",
  starGithub: 'Star BrowserPaw on GitHub',
  updateAvailable: 'Extension update available. Open release.',
  setupGuide: 'Setup guide',
  copyCommand: 'Copy command',
  copiedCommand: 'Copied',
  selectCommand: 'Select the command to copy it',
  settings: 'Settings',
  connectionHelp: 'Connection help',
  browserSettings: 'Browser settings',
  cursorHint: 'Agent Cursor: virtual mouse pointer for visual browser automation',
  windowHint:
    'Tab: Works quietly in color-grouped tabs in your current window. Window: Opens a separate dedicated OS window for agent tasks.',
  language: 'Language',
  theme: 'Appearance',
  overviewTitle: 'Overview',
  overviewSubtitle: 'A quiet command center for everything BrowserPaw has learned with you.',
  companionDays: 'Companion days',
  streak: 'Current streak',
  timeSaved: 'Time saved',
  activePlugins: 'Active plugins',
  installHost: 'Install host',
  runDoctor: 'Run doctor',
  openWelcome: 'Open setup assistant',
  cliSetup: 'Dual-track CLI setup',
  observability: 'Observability',
  last14Days: '14-day activity pulse',
  heatmap: '8-week contribution heatmap',
  capability: 'Capability spectrum',
  topWorkflows: 'Top workflows',
  topDomains: 'Top domains',
  badges: 'Achievement badges',
  noData: 'No activity yet',
  unlocked: 'Unlocked',
  locked: 'Locked',
  observe: 'Observe',
  interact: 'Interact',
  recipes: 'Recipes',
  tasks: 'Tasks',
  badgeFirstLink: 'First Link',
  badgeCenturion: 'Centurion',
  badgeCurator: 'Curator',
  badgeFirstLinkDesc: 'Complete your first command.',
  badgeCenturionDesc: 'Complete one hundred commands.',
  badgeCuratorDesc: 'Keep three plugins active.',
  controlTitle: 'Control',
  controlSubtitle: 'Decide when BrowserPaw can act, where it can go, and how it appears.',
  sessionControlDesc: 'Allow BrowserPaw to act in this browser session. Syncs live with the popup.',
  sessionControlOn: 'Agent Control is on.',
  sessionControlOff: 'Agent Control is paused for this session.',
  persistentPauseTitle: 'Persistent pause',
  persistentPauseDesc: 'Keep BrowserPaw paused across browser restarts.',
  agentCursorTitle: 'Agent Cursor',
  agentCursorDesc: 'Choose when the visual pointer follows agent actions.',
  windowModeTitle: 'Window Mode',
  windowModeDesc: 'Run tasks in your current window or in a dedicated OS window.',
  pureCoreTitle: 'Pure Core Mode',
  pureCoreDesc: 'Keep the extension focused on essential BrowserPaw capabilities.',
  sitePolicyTitle: 'Site policy',
  sitePolicyHelp:
    'This limits BrowserPaw commands while regular browsing and page traffic continue normally.',
  modeBlocklist: 'Block listed hosts',
  modeAllowlist: 'Allow only listed hosts',
  hosts: 'Hosts',
  hostsHelp:
    'Enter up to 64 bare host names or IP addresses, one per line. An empty allowlist blocks all web hosts.',
  hostsCount: '{count} of 64 host rules',
  policyActive: 'Active {mode} with {count} host rules.',
  policyOff: 'Site policy is off.',
  savePolicy: 'Save policy',
  turnOffPolicy: 'Turn off policy',
  invalidPolicy: 'Replace or clear the invalid saved policy.',
  invalidPause: 'The saved pause setting is invalid.',
  storageUnavailable: 'BrowserPaw could not read its Agent Control settings.',
  settingsSaved: 'Setting saved.',
  settingSaveFailed: 'Could not save the setting. Try again.',
  pauseOn: 'Persistent pause is on.',
  pauseOff: 'Persistent pause is off.',
  policySaved: 'Site policy saved.',
  policyCleared: 'Site policy turned off.',
  marketplaceTitle: 'Marketplace',
  marketplaceSubtitle: 'Install focused BrowserPaw plugins for the sites you use every day.',
  chinaMirror: 'China Mirror Accelerator',
  chinaMirrorDesc: 'Use a faster mirror chain when GitHub is slow or unreliable.',
  mirrorEnabled: 'Accelerate downloads',
  customMirror: 'Custom HTTPS mirror',
  customMirrorPlaceholder: 'https://mirror.example.com/',
  mirrorChain: 'Mirror chain',
  mirrorSaved: 'Mirror preferences saved.',
  mirrorInvalid: 'Enter a valid HTTPS mirror without credentials.',
  searchPlugins: 'Search plugins',
  allCategories: 'All categories',
  social: 'Social',
  code: 'Code',
  video: 'Video',
  community: 'Community',
  research: 'Research',
  noPlugins: 'No plugins match these filters.',
  pluginInstall: 'Install',
  pluginDisable: 'Disable',
  pluginEnable: 'Enable',
  pluginUninstall: 'Uninstall',
  pluginInstalled: 'Plugin installed.',
  pluginActive: 'Plugin activated.',
  pluginDisabled: 'Plugin disabled.',
  installFailed: 'The plugin action failed.',
  uninstallConfirm: 'Uninstall {name}? Its learned recipe will be removed from this browser.',
  customImport: 'Custom JSON import',
  customImportDesc: 'Import a BrowserPaw skill or recipe definition as JSON.',
  importJson: 'JSON definition',
  importPlaceholder: 'Paste a BrowserPaw skill or recipe JSON object here.',
  importPlugin: 'Import plugin',
  importSuccess: 'Plugin imported.',
  importFailed: 'The JSON definition could not be imported.',
  pluginsCount: '{count} plugins',
  domains: 'Domains',
  backupTitle: 'Backup',
  backupSubtitle: 'Take a portable snapshot of your settings, plugins, and custom recipes.',
  backupExportTitle: 'Export full JSON snapshot',
  exportSnapshot: 'Export snapshot',
  exportSuccess: 'Backup exported.',
  exportFailed: 'The backup could not be exported.',
  backupImportTitle: 'Restore from a backup',
  dropFile: 'Drop a backup file here',
  dropFileHint: 'or choose a JSON file from your computer',
  chooseFile: 'Choose file',
  previewBackup: 'Preview backup',
  previewValid: 'Backup is valid and ready to restore.',
  previewInvalid: 'This file is not a valid BrowserPaw backup.',
  settingsCount: 'Extension settings',
  customSkills: 'Custom skills',
  customRecipes: 'Custom recipes',
  hasSitePolicy: 'Site policy included',
  confirmImport: 'Restore backup',
  backupImportSuccess: 'Backup restored.',
  importWarnings: 'Restored with warnings.',
  noBackupSelected: 'Choose a backup file first.',
  backupFormat: 'Format',
  exportedAt: 'Exported',
  diagnosticsTitle: 'Diagnostics',
  diagnosticsSubtitle: 'Live host health, recent redacted events, and cache cleanup.',
  hostStatus: 'Native Host status',
  cliVersion: 'CLI version',
  port: 'Port',
  pid: 'Process ID',
  instanceId: 'Instance ID',
  buildId: 'Extension build',
  extensionVersion: 'Extension version',
  hostRunning: 'Host running',
  extensionConnected: 'Extension connected',
  doctorSuccess: 'Doctor completed.',
  doctorFailed: 'Doctor could not complete.',
  recentEvents: 'Recent redacted events',
  noEvents: 'No recent events.',
  outCache: 'Artifact cache',
  cacheLocation: 'Location',
  cacheBuckets: 'Task buckets',
  activeBuckets: 'Active buckets',
  cleanCache: 'Clean old cache',
  cleanSuccess: 'Removed {buckets} buckets and {files} files.',
  cleanFailed: 'The cache could not be cleaned.',
  refreshDiagnostics: 'Refresh diagnostics',
  welcomeTitle: 'Meet your BrowserPaw',
  welcomeStep1Title: 'Connect the bridge',
  welcomeStep2Title: 'Pin BrowserPaw',
  welcomeStep3Title: 'Choose your starting point',
  pinDetected: 'Pinned to the toolbar',
  pinMissing: 'Not pinned yet',
  pinPolling: 'Checking toolbar pin status',
  doctorRunning: 'Checking the connection',
  starterMode: 'Starting mode',
  pureCore: 'Pure Core',
  starterPack: 'Starter Pack',
  finishSetup: 'Finish setup',
  welcomeSkip: 'Skip for now',
  welcomePauseMotion: 'Pause background animation',
  welcomeOpenAgain: 'Setup guide',
  welcomeStepOf: 'Step {current} of {total}',
  welcomeStart: 'Start setup',
  welcomeContinue: 'Continue',
  managementFailed: 'The management request failed.',
  backupInvalid: 'The backup payload is invalid.',
  addHostPlaceholder: 'Add host, e.g. github.com',
  addHost: 'Add',
  removeHost: 'Remove {host}',
  rawHostList: 'Bulk edit',
  coreOnly: 'Core only',
  fullSuite: 'Full suite',
  less: 'Less',
  more: 'More',
  activeDays: '{count} active days',
  savedShort: 'Saved',
  bridgeBrowser: 'Chrome',
  bridgeHost: 'Native Host',
  toolbarExtensions: 'Extensions',
  starterPluginsBadge: '6 curated plugins',
  pureCoreBadge: 'Zero extra plugins',
  pausedBadge: 'Paused',
  runningBadge: 'Ready',
  policyBlockShort: 'Blocklist',
  policyAllowShort: 'Allowlist',
  companionMilestoneNext: 'Next award: {name} ({progress}/{target})',
  companionAllUnlocked: 'All {count} awards unlocked',
  clearSearch: 'Clear search',
  snapshotSettings: 'Settings',
  snapshotPolicy: 'Site policy',
  snapshotSkills: 'Skills',
  snapshotRecipes: 'Recipes',
  snapshotSanitized: 'Secrets stripped automatically',
  cursorPreviewOff: 'Hidden',
  cursorPreviewAuto: 'On action',
  cursorPreviewAlways: 'Always visible',
  windowPreviewTab: 'Tab group',
  windowPreviewWindow: 'Dedicated window',
  mirrorActive: 'Accelerated',
  mirrorStandby: 'Standby',
  eventsShown: 'Last {count}',
} as const;

export type TranslationKey = keyof typeof en;

const zhCN: Record<TranslationKey, string> = {
  appName: 'BrowserPaw',
  auto: '自动',
  chinese: '中文',
  english: 'EN',
  light: '浅色',
  dark: '深色',
  save: '保存',
  saved: '已保存',
  cancel: '取消',
  close: '关闭',
  retry: '重试',
  copy: '复制',
  copied: '已复制',
  loading: '加载中',
  unavailable: '不可用',
  on: '开',
  off: '关',
  none: '无',
  search: '搜索',
  all: '全部',
  apply: '应用',
  back: '上一步',
  next: '下一步',
  finish: '完成',
  error: '出了点问题。',
  enabled: '已启用',
  disabled: '已禁用',
  active: '运行中',
  installed: '已安装',
  install: '安装',
  activate: '启用',
  enable: '启用',
  disable: '禁用',
  uninstall: '卸载',
  open: '打开',
  import: '导入',
  export: '导出',
  preview: '预览',
  confirm: '确认',
  refresh: '刷新',
  clear: '清除',
  optional: '可选',
  recommended: '推荐',
  status: '状态',
  actions: '操作',
  name: '名称',
  today: '今天',
  never: '从未',
  notAvailable: '不可用',
  commands: '命令',
  successes: '成功',
  secondsSaved: '节省秒数',
  total: '总计',
  progress: '进度',
  days: '天',
  seconds: '秒',
  minutes: '分钟',
  hours: '小时',
  navOverview: '总览',
  navControl: '控制',
  navMarketplace: '插件市场',
  navBackup: '备份',
  navDiagnostics: '诊断',
  popupStatusChecking: '检查中',
  popupStatusOnline: '已连接',
  popupStatusOffline: '离线',
  popupStatusUnavailable: '不可用',
  agentControl: '代理控制',
  agentCursor: '代理光标',
  windowMode: '窗口模式',
  cursorOff: '关闭',
  cursorAuto: '自动',
  cursorAlways: '始终',
  windowTab: '标签页',
  windowWindow: '独立窗口',
  pausePersistent: '已在浏览器重启后保持暂停。',
  managePause: '管理暂停',
  pausedSession: '已暂停当前浏览器会话。',
  settingsUnavailable: '设置不可用。',
  saveFailed: '无法保存设置。',
  starGithub: '在 GitHub 上 Star BrowserPaw',
  updateAvailable: '扩展有可用更新。打开发布页。',
  setupGuide: '设置指南',
  copyCommand: '复制命令',
  copiedCommand: '已复制',
  selectCommand: '请选择命令文本后复制',
  settings: '设置',
  connectionHelp: '连接帮助',
  browserSettings: '浏览器设置',
  cursorHint: '代理光标：用于可视化浏览器自动化的虚拟鼠标指针',
  windowHint:
    '标签页：在当前窗口的颜色分组标签页中安静运行。独立窗口：为代理任务打开一个独立的系统窗口。',
  language: '语言',
  theme: '外观',
  overviewTitle: '总览',
  overviewSubtitle: '一个安静的命令中心，记录 BrowserPaw 与你一起完成的一切。',
  companionDays: '陪伴天数',
  streak: '连续使用',
  timeSaved: '节省时间',
  activePlugins: '活跃插件',
  installHost: '安装 Host',
  runDoctor: '运行诊断',
  openWelcome: '打开设置助手',
  cliSetup: '双轨 CLI 设置',
  observability: '可观测性',
  last14Days: '14 天活动脉冲',
  heatmap: '8 周贡献热力图',
  capability: '能力光谱',
  topWorkflows: '常用工作流',
  topDomains: '常用域名',
  badges: '成就徽章',
  noData: '暂无活动',
  unlocked: '已解锁',
  locked: '未解锁',
  observe: '观察',
  interact: '交互',
  recipes: '配方',
  tasks: '任务',
  badgeFirstLink: '初次连接',
  badgeCenturion: '百次达成',
  badgeCurator: '策展人',
  badgeFirstLinkDesc: '完成第一条命令。',
  badgeCenturionDesc: '完成一百条命令。',
  badgeCuratorDesc: '保持三个插件活跃。',
  controlTitle: '控制',
  controlSubtitle: '决定 BrowserPaw 何时行动、能去哪里，以及如何出现。',
  sessionControlDesc: '允许 BrowserPaw 在当前浏览器会话中操作，与快捷设置实时同步。',
  sessionControlOn: '代理控制已开启。',
  sessionControlOff: '当前会话的代理控制已暂停。',
  persistentPauseTitle: '持续暂停',
  persistentPauseDesc: '让 BrowserPaw 在浏览器重启后仍保持暂停。',
  agentCursorTitle: '代理光标',
  agentCursorDesc: '选择可视化指针何时跟随代理操作。',
  windowModeTitle: '窗口模式',
  windowModeDesc: '在当前窗口或独立的系统窗口中运行任务。',
  pureCoreTitle: '纯核心模式',
  pureCoreDesc: '让扩展专注于 BrowserPaw 的核心能力。',
  sitePolicyTitle: '站点策略',
  sitePolicyHelp: '这只会限制 BrowserPaw 命令，正常浏览和页面流量不受影响。',
  modeBlocklist: '屏蔽列表中的主机',
  modeAllowlist: '仅允许列表中的主机',
  hosts: '主机',
  hostsHelp: '每行一个裸主机名或 IP 地址，最多 64 条。空允许列表会阻止所有网页主机。',
  hostsCount: '已填写 {count} / 64 条主机规则',
  policyActive: '当前为{mode}，共 {count} 条主机规则。',
  policyOff: '站点策略已关闭。',
  savePolicy: '保存策略',
  turnOffPolicy: '关闭策略',
  invalidPolicy: '请替换或清除无效的已保存策略。',
  invalidPause: '已保存的暂停设置无效。',
  storageUnavailable: 'BrowserPaw 无法读取代理控制设置。',
  settingsSaved: '设置已保存。',
  settingSaveFailed: '无法保存设置，请重试。',
  pauseOn: '持续暂停已开启。',
  pauseOff: '持续暂停已关闭。',
  policySaved: '站点策略已保存。',
  policyCleared: '站点策略已关闭。',
  marketplaceTitle: '插件市场',
  marketplaceSubtitle: '为你每天使用的网站安装专注的 BrowserPaw 插件。',
  chinaMirror: '中国镜像加速',
  chinaMirrorDesc: '当 GitHub 较慢或不稳定时，使用更快的镜像链。',
  mirrorEnabled: '加速下载',
  customMirror: '自定义 HTTPS 镜像',
  customMirrorPlaceholder: 'https://mirror.example.com/',
  mirrorChain: '镜像链',
  mirrorSaved: '镜像偏好已保存。',
  mirrorInvalid: '请输入不含凭据的有效 HTTPS 镜像地址。',
  searchPlugins: '搜索插件',
  allCategories: '全部分类',
  social: '社交',
  code: '代码',
  video: '视频',
  community: '社区',
  research: '研究',
  noPlugins: '没有符合筛选条件的插件。',
  pluginInstall: '安装',
  pluginDisable: '禁用',
  pluginEnable: '启用',
  pluginUninstall: '卸载',
  pluginInstalled: '插件已安装。',
  pluginActive: '插件已启用。',
  pluginDisabled: '插件已禁用。',
  installFailed: '插件操作失败。',
  uninstallConfirm: '卸载 {name}？它在本浏览器中学习到的配方也会被移除。',
  customImport: '自定义 JSON 导入',
  customImportDesc: '以 JSON 形式导入 BrowserPaw 技能或配方定义。',
  importJson: 'JSON 定义',
  importPlaceholder: '在此粘贴 BrowserPaw 技能或配方 JSON 对象。',
  importPlugin: '导入插件',
  importSuccess: '插件已导入。',
  importFailed: '无法导入该 JSON 定义。',
  pluginsCount: '{count} 个插件',
  domains: '域名',
  backupTitle: '备份',
  backupSubtitle: '为你的设置、插件和自定义配方创建可移植快照。',
  backupExportTitle: '导出完整 JSON 快照',
  exportSnapshot: '导出快照',
  exportSuccess: '备份已导出。',
  exportFailed: '无法导出备份。',
  backupImportTitle: '从备份恢复',
  dropFile: '将备份文件拖到这里',
  dropFileHint: '或从电脑中选择一个 JSON 文件',
  chooseFile: '选择文件',
  previewBackup: '预览备份',
  previewValid: '备份有效，可以恢复。',
  previewInvalid: '该文件不是有效的 BrowserPaw 备份。',
  settingsCount: '扩展设置',
  customSkills: '自定义技能',
  customRecipes: '自定义配方',
  hasSitePolicy: '包含站点策略',
  confirmImport: '恢复备份',
  backupImportSuccess: '备份已恢复。',
  importWarnings: '已恢复，但包含警告。',
  noBackupSelected: '请先选择备份文件。',
  backupFormat: '格式',
  exportedAt: '导出时间',
  diagnosticsTitle: '诊断',
  diagnosticsSubtitle: '实时 Host 健康状态、最近脱敏事件与缓存清理。',
  hostStatus: 'Native Host 状态',
  cliVersion: 'CLI 版本',
  port: '端口',
  pid: '进程 ID',
  instanceId: '实例 ID',
  buildId: '扩展构建',
  extensionVersion: '扩展版本',
  hostRunning: 'Host 运行中',
  extensionConnected: '扩展已连接',
  doctorSuccess: '诊断已完成。',
  doctorFailed: '诊断未能完成。',
  recentEvents: '最近脱敏事件',
  noEvents: '暂无最近事件。',
  outCache: '产物缓存',
  cacheLocation: '位置',
  cacheBuckets: '任务桶',
  activeBuckets: '活跃桶',
  cleanCache: '清理旧缓存',
  cleanSuccess: '已移除 {buckets} 个任务桶和 {files} 个文件。',
  cleanFailed: '无法清理缓存。',
  refreshDiagnostics: '刷新诊断',
  welcomeTitle: '认识你的 BrowserPaw',
  welcomeStep1Title: '连接桥接',
  welcomeStep2Title: '固定 BrowserPaw',
  welcomeStep3Title: '选择起点',
  pinDetected: '已固定到工具栏',
  pinMissing: '尚未固定',
  pinPolling: '正在检查工具栏固定状态',
  doctorRunning: '正在检查连接',
  starterMode: '起始模式',
  pureCore: '纯核心',
  starterPack: '入门包',
  finishSetup: '完成设置',
  welcomeSkip: '暂时跳过',
  welcomePauseMotion: '暂停背景动效',
  welcomeOpenAgain: '设置引导',
  welcomeStepOf: '第 {current} 步，共 {total} 步',
  welcomeStart: '开始设置',
  welcomeContinue: '继续',
  managementFailed: '管理请求失败。',
  backupInvalid: '备份内容无效。',
  addHostPlaceholder: '输入域名，如 github.com',
  addHost: '添加',
  removeHost: '移除 {host}',
  rawHostList: '批量编辑',
  coreOnly: '仅核心',
  fullSuite: '完整套件',
  less: '少',
  more: '多',
  activeDays: '活跃 {count} 天',
  savedShort: '节省',
  bridgeBrowser: 'Chrome',
  bridgeHost: 'Native Host',
  toolbarExtensions: '扩展程序',
  starterPluginsBadge: '预装 6 个精选插件',
  pureCoreBadge: '零额外插件',
  pausedBadge: '已暂停',
  runningBadge: '就绪',
  policyBlockShort: '黑名单',
  policyAllowShort: '白名单',
  companionMilestoneNext: '下一枚徽章：{name}（{progress}/{target}）',
  companionAllUnlocked: '已点亮全部 {count} 枚徽章',
  clearSearch: '清除搜索',
  snapshotSettings: '扩展设置',
  snapshotPolicy: '站点策略',
  snapshotSkills: '技能插件',
  snapshotRecipes: '工作流配方',
  snapshotSanitized: '自动剥离敏感凭据与密钥',
  cursorPreviewOff: '静默隐藏',
  cursorPreviewAuto: '操作时浮现',
  cursorPreviewAlways: '常驻可见',
  windowPreviewTab: '标签组隔离',
  windowPreviewWindow: '独立任务窗',
  mirrorActive: '已加速',
  mirrorStandby: '未开启',
  eventsShown: '近 {count} 条',
};

const dictionaries: Record<ResolvedLanguage, Record<TranslationKey, string>> = {
  en,
  'zh-CN': zhCN,
};

const uiLanguage = ref<UiLanguagePreference>('auto');
const themePreference = ref<UiThemePreference>('auto');
const systemLanguage = ref<ResolvedLanguage>('en');
const systemTheme = ref<ResolvedTheme>('light');
let initialized = false;

function browserLanguage(): ResolvedLanguage {
  if (typeof navigator === 'undefined') return 'en';
  return navigator.language?.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
}

function deviceTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function isLanguagePreference(value: unknown): value is UiLanguagePreference {
  return value === 'auto' || value === 'zh-CN' || value === 'en';
}

function isThemePreference(value: unknown): value is UiThemePreference {
  return value === 'auto' || value === 'light' || value === 'dark';
}

export function resolveUiLanguage(
  preference: UiLanguagePreference,
  language = browserLanguage(),
): ResolvedLanguage {
  return preference === 'auto' ? language : preference;
}

export function resolveUiTheme(
  preference: UiThemePreference,
  theme = deviceTheme(),
): ResolvedTheme {
  return preference === 'auto' ? theme : preference;
}

export function translateMessage(
  language: ResolvedLanguage,
  key: TranslationKey,
  values?: Record<string, string | number>,
): string {
  const template = dictionaries[language][key] ?? en[key] ?? key;
  if (!values) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match,
  );
}

export function formatDuration(seconds: number, language: ResolvedLanguage): string {
  if (!Number.isFinite(seconds) || seconds <= 0)
    return `0 ${translateMessage(language, 'seconds')}`;
  if (seconds < 60) return `${Math.round(seconds)} ${translateMessage(language, 'seconds')}`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} ${translateMessage(language, 'minutes')}`;
  return `${(seconds / 3600).toFixed(seconds < 36_000 ? 1 : 0)} ${translateMessage(language, 'hours')}`;
}

function applyTheme(theme: ResolvedTheme) {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = theme;
}

function applyLanguage(language: ResolvedLanguage) {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = language;
}

function syncSystemPreferences() {
  systemLanguage.value = browserLanguage();
  systemTheme.value = deviceTheme();
  applyTheme(resolveUiTheme(themePreference.value, systemTheme.value));
}

function handleStorageChanges(changes: Record<string, chrome.storage.StorageChange>, area: string) {
  if (area !== 'local') return;
  if (changes.uiLanguage) {
    uiLanguage.value = isLanguagePreference(changes.uiLanguage.newValue)
      ? changes.uiLanguage.newValue
      : 'auto';
  }
  if (changes.themePreference) {
    themePreference.value = isThemePreference(changes.themePreference.newValue)
      ? changes.themePreference.newValue
      : 'auto';
    applyTheme(resolveUiTheme(themePreference.value, systemTheme.value));
  }
  applyLanguage(resolveUiLanguage(uiLanguage.value, systemLanguage.value));
}

export function initializeUiPreferences(): void {
  if (initialized) return;
  initialized = true;
  syncSystemPreferences();

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      systemTheme.value = media.matches ? 'dark' : 'light';
      applyTheme(resolveUiTheme(themePreference.value, systemTheme.value));
    };
    media.addEventListener?.('change', onChange);
  }

  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    void chrome.storage.local
      .get(['uiLanguage', 'themePreference'])
      .then((values) => {
        uiLanguage.value = isLanguagePreference(values.uiLanguage) ? values.uiLanguage : 'auto';
        themePreference.value = isThemePreference(values.themePreference)
          ? values.themePreference
          : 'auto';
        syncSystemPreferences();
        applyLanguage(resolveUiLanguage(uiLanguage.value, systemLanguage.value));
      })
      .catch(() => {});
    const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) =>
      handleStorageChanges(changes, area);
    chrome.storage.onChanged.addListener(listener);
  }
}

export async function setUiLanguage(preference: UiLanguagePreference): Promise<void> {
  uiLanguage.value = preference;
  applyLanguage(resolveUiLanguage(preference, systemLanguage.value));
  await chrome.storage.local.set({ uiLanguage: preference });
}

export async function setThemePreference(preference: UiThemePreference): Promise<void> {
  themePreference.value = preference;
  applyTheme(resolveUiTheme(preference, systemTheme.value));
  await chrome.storage.local.set({ themePreference: preference });
}

export function useI18n() {
  initializeUiPreferences();
  const language = computed(() => resolveUiLanguage(uiLanguage.value, systemLanguage.value));
  const theme = computed(() => resolveUiTheme(themePreference.value, systemTheme.value));
  const t = (key: TranslationKey, values?: Record<string, string | number>) =>
    translateMessage(language.value, key, values);
  return {
    language,
    languagePreference: uiLanguage,
    theme,
    themePreference,
    t,
    setLanguage: setUiLanguage,
    setTheme: setThemePreference,
  };
}

export { uiLanguage, themePreference };
