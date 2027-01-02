export type UiLanguagePreference = 'auto' | 'zh-CN' | 'en';
export type UiThemePreference = 'auto' | 'light' | 'dark';

export type MediaDependencyTool = 'yt-dlp' | 'ffmpeg' | 'gallery-dl';
export type MediaResourceKind =
  'video' | 'audio' | 'stream' | 'subtitle' | 'image' | 'canvas' | 'document';

export interface MediaToolDescriptor {
  tool: MediaDependencyTool;
  label: string;
  summary: string;
  summaryZh: string;
  whenNeeded: string;
  whenNeededZh: string;
  commandHint: string;
}

export const MEDIA_TOOL_DESCRIPTORS: Record<MediaDependencyTool, MediaToolDescriptor> = {
  'yt-dlp': {
    tool: 'yt-dlp',
    label: 'yt-dlp',
    summary: 'Video, audio & subtitle extraction',
    summaryZh: '视频、音频与字幕下载',
    whenNeeded: 'When direct file links are unavailable or subtitles/HLS streams are needed',
    whenNeededZh: '普通直链无法满足，或需要提取字幕、流媒体时',
    commandHint: 'python -m yt_dlp --skip-download --write-subs "URL"',
  },
  ffmpeg: {
    tool: 'ffmpeg',
    label: 'FFmpeg',
    summary: 'Mux split audio/video & remux streams',
    summaryZh: '音视频合并与封装格式处理',
    whenNeeded:
      'When high-res streams split audio/video tracks or need remuxing (pairs with yt-dlp)',
    whenNeededZh: '高画质分离音视频轨合并，或流媒体转封装时（常与 yt-dlp 配合）',
    commandHint: 'ffmpeg -i "STREAM_URL" -c copy output.mp4',
  },
  'gallery-dl': {
    tool: 'gallery-dl',
    label: 'gallery-dl',
    summary: 'Batch image & gallery export',
    summaryZh: '图片与图集批量下载',
    whenNeeded: 'When exporting full image sets, albums, or multi-photo posts',
    whenNeededZh: '需要批量导出多图帖、相册或高清图集时',
    commandHint: 'python -m gallery_dl "URL"',
  },
};

export const MEDIA_CAPABLE_PLUGINS: Record<string, readonly MediaDependencyTool[]> = {
  'youtube-video-read': ['yt-dlp', 'ffmpeg'],
  'youtube-search-videos': ['yt-dlp', 'ffmpeg'],
  'bilibili-video-detail': ['yt-dlp', 'ffmpeg'],
  'bilibili-popular-videos': ['yt-dlp', 'ffmpeg'],
  'x-post-detail': ['yt-dlp', 'gallery-dl'],
  'xiaohongshu-media-discovery': ['gallery-dl', 'yt-dlp'],
};

export function pluginMediaToolsFor(
  id: string,
  category?: MarketplaceCategory,
): MediaDependencyTool[] {
  const explicit = MEDIA_CAPABLE_PLUGINS[id];
  if (explicit) return [...explicit];
  if (category === 'video') return ['yt-dlp', 'ffmpeg'];
  return [];
}

export type MarketplaceTrustTier = 'official' | 'reviewed-third-party' | 'imported-third-party';

export type MarketplaceSourceLabel =
  'official' | 'learned' | 'custom' | 'reviewed-third-party' | 'imported-third-party';

export type MarketplaceCategory = 'social' | 'code' | 'video' | 'community' | 'research' | 'custom';

export type CapabilityStableSource =
  'official' | 'reviewed-third-party' | 'imported-third-party' | 'learned' | 'custom';

export type CapabilityUserChoiceState = 'disabled' | 'uninstalled';

export interface CapabilityChoiceRecord {
  source: CapabilityStableSource;
  capabilityId: string;
  state: CapabilityUserChoiceState;
  updatedAt: string;
}

export interface OfficialDiscoveryInputSpec {
  name: string;
  required?: boolean;
  fromUrl?: boolean;
  defaultValue?: string | number | boolean;
}

export interface OfficialDiscoveryMetadata {
  urlPatterns: string[];
  inputs?: OfficialDiscoveryInputSpec[];
  readOnly: boolean;
}

export interface MarketplaceCatalogEntry {
  id: string;
  name: string;
  nameZh: string;
  description: string;
  descriptionZh: string;
  category: Exclude<MarketplaceCategory, 'custom'>;
  iconKey: string;
  domains: string[];
  version: string;
  sha256: string;
  recipePath: string;
  discovery?: OfficialDiscoveryMetadata;
}

export interface MarketplacePluginView {
  id: string;
  name: string;
  nameZh: string;
  description: string;
  descriptionZh: string;
  category: MarketplaceCategory;
  iconKey: string;
  domains: string[];
  version: string;
  installedVersion?: string;
  updateAvailable?: boolean;
  sha256?: string;
  installed: boolean;
  active: boolean;
  disabled: boolean;
  sourceType: 'builtin' | 'agent' | 'recipe';
  installSource?: 'mirror' | 'github' | 'bundled' | 'custom';
  trustTier?: MarketplaceTrustTier;
  sourceLabel?: MarketplaceSourceLabel;
  stableSource?: CapabilityStableSource;
  userChoice?: CapabilityUserChoiceState;
  discoverable?: boolean;
  discovery?: OfficialDiscoveryMetadata;
  author?: string;
  sourceUrl?: string;
  featured?: boolean;
  mediaTools?: MediaDependencyTool[];
  researchCapable?: boolean;
  researchEnabled?: boolean;
  loginRequired?: boolean;
  profileRequired?: boolean;
  selectedProfileDirectory?: string;
  verificationState?: 'verified' | 'candidate' | 'unverified';
  learnedId?: string;
  hasCandidate?: boolean;
  officialCatalogMatch?: boolean;
  activeOfficialCatalogMatch?: boolean;
  canRollback?: boolean;
  activeVersionNumber?: number;
  candidateVersionNumber?: number;
  previousVersionNumber?: number;
}

export function resolveMarketplaceSourceLabel(
  plugin: Pick<
    MarketplacePluginView,
    'sourceType' | 'installSource' | 'trustTier' | 'category' | 'sourceLabel'
  >,
): MarketplaceSourceLabel {
  if (plugin.trustTier === 'reviewed-third-party') return 'reviewed-third-party';
  if (plugin.trustTier === 'imported-third-party') return 'imported-third-party';
  if (plugin.sourceType === 'agent') return 'learned';
  if (plugin.installSource === 'custom' || plugin.category === 'custom') return 'custom';
  if (plugin.trustTier === 'official' || plugin.sourceType === 'builtin') return 'official';
  return plugin.sourceLabel === 'official' ? 'custom' : (plugin.sourceLabel ?? 'custom');
}

export interface NativePreferences {
  autoDiscoverOfficialPlugins?: boolean;
  pureCore: boolean;
  mirrorEnabled: boolean;
  customMirrorBase?: string;
}

export interface DailyInsightPoint {
  date: string;
  commands: number;
  tasks: number;
  successes: number;
  secondsSaved: number;
}

export interface HeatmapCell {
  date: string;
  count: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface CategoryInsightShare {
  key: 'observe' | 'interact' | 'recipes' | 'tasks';
  count: number;
  share: number;
}

export interface AchievementBadgeView {
  id: 'first-link' | 'centurion' | 'curator';
  unlocked: boolean;
  progress: number;
  target: number;
}

export interface InsightsPayload {
  firstSeenAt: string;
  companionDays: number;
  usageDays?: number;
  estimatedTokensSaved?: number;
  totalCommands: number;
  successfulCommands: number;
  totalTasks: number;
  activePluginsCount: number;
  estimatedSecondsSaved: number;
  streakDays: number;
  daily14: DailyInsightPoint[];
  heatmap56: HeatmapCell[];
  categories: CategoryInsightShare[];
  topWorkflows: Array<{ id: string; name: string; count: number }>;
  topDomains: Array<{ domain: string; count: number }>;
  badges: AchievementBadgeView[];
}

export interface MarketplaceCapabilitySummary {
  autoDiscoverOfficialPlugins?: boolean;
  pureCore: boolean;
  bundledEnabled: boolean;
  nativeFallback: string;
  activeWorkflowCount: number;
  routableWorkflowCount: number;
  protocolRange: { min: number; max: number };
  cliHostCapabilities: string[];
  nativeCapabilities?: string[];
}

export interface MarketplaceStatePayload {
  preferences: NativePreferences;
  plugins: MarketplacePluginView[];
  mirrorChain: string[];
  catalogUpdatedAt?: number;
  capabilitySummary?: MarketplaceCapabilitySummary;
  preferencesError?: string;
  choicesError?: string;
}

export interface RemovedCapabilitySummary {
  id: string;
  skillRemoved: boolean;
  recipeFilesRemoved: Array<'active' | 'candidate' | 'previous'>;
  provenanceRemoved: boolean;
  researchCandidateRemoved: boolean;
  affectedWorkflowIds?: string[];
  clearedLearningSites: number;
  clearedLearningTraces: number;
  clearedLearningSuggestions: number;
}

export interface MarketplaceMutationPayload {
  plugin?: MarketplacePluginView;
  installSource?: 'mirror' | 'github' | 'bundled' | 'custom';
  warnings?: string[];
  removed?: RemovedCapabilitySummary;
  state: MarketplaceStatePayload;
}

export interface MediaToolStatusItem {
  tool: MediaDependencyTool;
  installed: boolean;
  version?: string;
  executable?: string;
  source?: 'system' | 'winget' | 'python' | 'missing';
}

export interface MediaToolsStatusPayload {
  tools: MediaToolStatusItem[];
}

export interface MediaInstallProgress {
  tool: MediaDependencyTool;
  stage: 'checking' | 'resolving' | 'downloading' | 'installing' | 'verifying';
  installer?: 'pip' | 'uv' | 'winget';
  percent?: number;
}

export interface MarketplaceImportPreviewPayload {
  valid: boolean;
  id: string;
  name: string;
  description: string;
  version: string;
  author?: string;
  domains: string[];
  kind: 'skill' | 'recipe';
  stepCount: number;
  mediaTools: MediaDependencyTool[];
  trustTier: 'imported-third-party';
  sha256: string;
  sourceUrl?: string;
  existingInstalled: boolean;
  existingVersion?: string;
  warnings: string[];
}

export interface SiteIconFetchPayload {
  domain: string;
  dataUrl?: string;
  mimeType?: string;
  source?: 'homepage' | 'favicon' | 'none';
}

export type DiagnosticNodeStatus = 'ok' | 'degraded' | 'failed' | 'unchecked';

export interface DiagnosticNodeProbe {
  id: 'extension' | 'nativeHost' | 'cli';
  status: DiagnosticNodeStatus;
  evidenceSource: 'measured' | 'fallback' | 'unchecked';
  checkedAt?: string;
  summary?: string;
  code?: string;
}

export interface DiagnosticsDoctorPayload {
  doctor: Record<string, unknown>;
  diagnostics: DiagnosticsSummaryPayload;
  connectionOk: boolean;
  healthy: boolean;
  checksPassed?: boolean;
  failedChecks?: string[];
  buildComparison?: 'match' | 'mismatch' | 'store' | 'unavailable';
  expectedBuildId?: string;
  buildMismatch?: boolean;
  latencyMs?: number;
  serverStatus?: 'connected' | 'unreachable' | 'offline' | 'unknown';
  serverStatusMeasured?: boolean;
  nodes?: DiagnosticNodeProbe[];
  checkedAt?: string;
}

export interface ExtensionSettingsBackup {
  uiLanguage?: UiLanguagePreference;
  themePreference?: UiThemePreference;
  agentCursorMode?: 'off' | 'auto' | 'always';
  agentWindowMode?: 'tab' | 'window';
  agentPausePersistent?: boolean;
  agentSitePolicy?: {
    mode: 'blocklist' | 'allowlist';
    hosts: string[];
  };
}

export interface BackupConflictItem {
  source: CapabilityStableSource;
  capabilityId: string;
  localChoice: CapabilityUserChoiceState;
  backupAction: 'install' | 'enable' | 'restore_custom' | 'apply_choice';
  reason: string;
}

export interface BrowserPawBackupBundle {
  format: 'browserpaw-backup';
  schemaVersion: 1 | 2;
  appVersion: string;
  exportedAt: string;
  extensionSettings: ExtensionSettingsBackup;
  nativePreferences: NativePreferences;
  installedSkillIds: string[];
  customSkills: Array<{ id: string; record: unknown }>;
  customRecipes: Array<{ id: string; recipe: unknown }>;
  userChoices?: CapabilityChoiceRecord[];
}

export interface BackupPreviewPayload {
  valid: boolean;
  schemaVersion?: 1 | 2;
  appVersion: string;
  exportedAt: string;
  settingsCount: number;
  builtinSkillIds: string[];
  customSkillIds: string[];
  customRecipeIds: string[];
  hasSitePolicy: boolean;
  mirrorEnabled?: boolean;
  userChoicesCount?: number;
  conflicts?: BackupConflictItem[];
  willRestoreBuiltins?: string[];
  willRestoreCustomSkills?: string[];
  willRestoreCustomRecipes?: string[];
}

export interface BackupImportResult {
  appliedExtensionSettings: ExtensionSettingsBackup;
  restoredBuiltins: string[];
  restoredCustomSkills: string[];
  restoredCustomRecipes: string[];
  warnings: string[];
  skippedConflicts?: BackupConflictItem[];
  appliedChoices?: number;
}

export interface DiagnosticEventEntry {
  ts: string;
  type: string;
  command?: string;
  ok?: boolean;
  status?: string;
  code?: string;
  taskId?: string;
  workflowId?: string;
  domain?: string;
}

export type RebuildableCacheCategoryId = 'site_icons' | 'marketplace_catalog';

export interface CacheCategoryPreviewItem {
  id: RebuildableCacheCategoryId;
  count: number;
  countUnit: 'entries' | 'files';
  diskBytes: number;
  clearable: boolean;
  reason?: string;
  scope: 'profile' | 'global';
}

export interface DiagnosticsCachePreviewPayload {
  profileScope: string;
  generatedAt: string;
  totalDiskBytes: number;
  categories: CacheCategoryPreviewItem[];
  memoryCache: {
    entries: number;
    excludedFromDisk: true;
  };
}

export interface CacheCategoryClearOutcome {
  id: RebuildableCacheCategoryId;
  freedBytes: number;
  removedFiles: number;
  clearedEntries?: number;
  skippedReason?: string;
  error?: string;
}

export interface DiagnosticsCacheClearPayload {
  freedBytes: number;
  removedFiles: number;
  categories: CacheCategoryClearOutcome[];
  preview: DiagnosticsCachePreviewPayload;
}

export interface TaskFilesPreviewItem {
  opaqueId: string;
  taskId?: string;
  status: string;
  createdAt?: string;
  updatedAt?: string;
  fileTypes: string[];
  fileCount: number;
  bytes: number;
  deletable: boolean;
  protectedReason?: string;
}

export interface DiagnosticsTaskFilesPreviewPayload {
  previewId: string;
  profileScope: string;
  generatedAt: string;
  totalDiskBytes: number;
  deletableBytes: number;
  protectedBytes: number;
  items: TaskFilesPreviewItem[];
  ledgerUnavailable?: boolean;
  scanIncomplete?: boolean;
}

export interface TaskFilesDeleteItemOutcome {
  opaqueId: string;
  taskId?: string;
  freedBytes: number;
  removedFiles: number;
  reason?: string;
  error?: string;
}

export interface DiagnosticsTaskFilesDeletePayload {
  freedBytes: number;
  removedFiles: number;
  deleted: TaskFilesDeleteItemOutcome[];
  skipped: TaskFilesDeleteItemOutcome[];
  failed: TaskFilesDeleteItemOutcome[];
  preview: DiagnosticsTaskFilesPreviewPayload;
}

export interface DiagnosticsSummaryPayload {
  cliVersion: string;
  port: number;
  pid: number;
  instanceId?: string;
  hostRunning: boolean;
  extensionConnected: boolean;
  extensionVersion?: string;
  extensionBuildId?: string;
  expectedBuildId?: string;
  buildComparison?: 'match' | 'mismatch' | 'store' | 'unavailable';
  buildMismatch?: boolean;
  hostFingerprint?: string;
  protocol?: string;
  doctorHealthy?: boolean;
  serverStatusMeasured?: boolean;
  checkedAt?: string;
  nodes?: DiagnosticNodeProbe[];
  events: DiagnosticEventEntry[];
  outCache?: {
    directory: string;
    totalBytes: number;
    bucketCount: number;
    fileCount: number;
    activeTaskBuckets: number;
  };
}

export interface CleanOutResultPayload {
  removedBuckets: number;
  removedFiles: number;
  freedBytes: number;
  skippedActiveBuckets: number;
  outCache?: DiagnosticsSummaryPayload['outCache'];
}

export const LEARNING_CLICK_ROLES = ['button', 'link', 'tab', 'menuitem', 'summary'] as const;
export const MAX_LEARNING_HOSTS = 64;

export function normalizeLearningHost(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const host = value.trim().toLowerCase().replace(/\.$/, '');
  if (!host || host.length > 253) return undefined;
  return host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    ? host
    : undefined;
}

export type LearningClickRole = (typeof LEARNING_CLICK_ROLES)[number];

export type LearningHandoffMode = 'confirm' | 'manual' | 'idle_auto';

export interface LearningSettings {
  cliEnabled: boolean;
  clicksEnabled: boolean;
  hosts: string[];
  excludedHosts?: string[];
  schedule: 'off' | 'nightly' | 'custom';
  customTime: string;
  handoffMode?: LearningHandoffMode;
  retention: 'day' | 'week' | 'month' | 'year' | 'forever';
}

export function learningHostAllowed(
  policy: Pick<LearningSettings, 'hosts' | 'excludedHosts'>,
  hostname: string,
): boolean {
  const host = normalizeLearningHost(hostname);
  if (!host) return false;
  if (!policy.excludedHosts) return policy.hosts.includes(host);
  return !policy.excludedHosts.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export interface LearnedCapabilityView {
  id: string;
  kind: 'skill' | 'recipe';
  name: string;
  domains: string[];
  sourceLabel: MarketplaceSourceLabel;
  status: 'active' | 'candidate' | 'disabled';
  verificationState: 'verified' | 'candidate' | 'unverified';
  hasCandidate: boolean;
  candidateVerified: boolean;
  canRollback: boolean;
  activeVersion?: number;
  candidateVersion?: number;
  previousVersion?: number;
  verifyCommand?: string;
  affectedWorkflows?: Array<{ id: string; title: string }>;
}

export interface LearningEvidence {
  id: string;
  revision: string;
  stage: 'evidence';
  executable: false;
  host: string;
  sites: string[];
  source: 'agent-cli';
  navigationOnly: boolean;
  distinctTasks: number;
  finishedTasks: number;
  observedEnds: number;
  outcomes: { successful: number; failed: number; unknown: number };
  failures: Array<{ step: number; command: string; tasks: number }>;
  continuations: Array<{ command: string; tasks: number }>;
  verification: Array<{ step: number; verifiedTasks: number }>;
  risk: 'interactive' | 'read-only';
  gaps: string[];
  steps: Array<{
    command: string;
    site: string;
    dependsOn: number[];
    flags?: string[];
    slots?: string[];
    targetKind?: string;
    targetRole?: string;
    result?: string;
    requiresConfirmation?: boolean;
  }>;
  sameSite: Array<{ id: string; kind: string; status: string }>;
  review: string[];
}

export interface LearningClaimSummary {
  activeCount: number;
  idleAutoAuthorized: boolean;
  claimedBatchIds: string[];
  autoScope?: { agentId: string; sites: string[] };
}

export interface LearningStatus {
  settings: LearningSettings;
  eventCount: number;
  suggestionCount: number;
  coverage?: { eligibleTasks: number; interruptedTraces: number; minimumTasks: number };
  claimSummary?: LearningClaimSummary;
  suggestions?: Array<{
    id: string;
    host: string;
    count: number;
    commands: string[];
    sites?: string[];
    handoff?: 'authorized' | 'claimed' | 'completed';
    automatic?: boolean;
    outcomes?: LearningEvidence['outcomes'];
    failures?: LearningEvidence['failures'];
    risk?: 'interactive' | 'read-only';
    observedEnds?: number;
    finishedTasks?: number;
    navigationOnly?: boolean;
    reviews?: Array<{ id: string; kind?: 'skill' | 'recipe'; status: 'active' | 'candidate' }>;
  }>;
  capabilities?: LearnedCapabilityView[];
  lastRunAt?: string;
  sites: Array<{
    host: string;
    clickCount: number;
    cliCount: number;
    topClicks: Array<{ role: string; count: number }>;
  }>;
}

export type CanvasTabVisualState =
  'collaborating' | 'loading' | 'no_preview' | 'login' | 'error' | 'idle';

export type WorkflowStepStatus =
  'pending' | 'running' | 'completed' | 'blocked' | 'skipped' | 'failed';

export type WorkflowStepExecutionState =
  | 'pending'
  | 'running'
  | 'waiting_user'
  | 'blocked_by_dependency'
  | 'needs_agent_judgment'
  | 'verified'
  | 'failed'
  | 'cancelled'
  | 'unknown_outcome';

export interface WorkflowEvidenceItem {
  id: string;
  url?: string;
  title?: string;
  source?: string;
  capturedAt?: string;
}

export interface WorkflowStepReceipt {
  receiptId: string;
  runId: string;
  stepId: string;
  attempt: number;
  startedAt: string;
  finishedAt?: string;
  outcome: 'running' | 'verified' | 'failed' | 'cancelled' | 'waiting_user' | 'unknown_outcome';
  postConditionVerified: boolean;
  resultFingerprint?: string;
  itemCount?: number;
  errorCode?: string;
  message?: string;
}

export interface WorkflowHandoffGroup {
  reason: string;
  stepIds: string[];
  sites: string[];
}

export interface WorkflowCheckpoint {
  checkpointId: string;
  runId: string;
  stepId: string;
  state: WorkflowStepExecutionState;
  at: string;
  receiptId?: string;
}

export interface WorkflowInputSpec {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'url';
  required?: boolean;
  description?: string;
  defaultValue?: string | number | boolean;
}

export interface WorkflowStepView {
  id: string;
  label: string;
  site?: string;
  pluginId?: string;
  kind?: 'skill' | 'recipe';
  pluginVersion?: string;
  tabId?: number;
  exclusiveKey?: string;
  dependsOn?: string[];
  status: WorkflowStepStatus;
  executionState?: WorkflowStepExecutionState;
  blockedReason?: string;
  errorCode?: string;
  handoffRequired?: boolean;
  siteRestricted?: boolean;
  retryable?: boolean;
  requiredScopes?: GatewayPermissionScope[];
  billingRequired?: boolean;
  verifyCondition?: string;
  outputKey?: string;
  itemCount?: number;
  attempts?: number;
  receipt?: WorkflowStepReceipt;
  evidenceItems?: WorkflowEvidenceItem[];
  accountFingerprint?: string;
  summary?: string;
  updatedAt?: string;
}

export interface CrossSiteWorkflowView {
  id: string;
  name: string;
  description?: string;
  definitionVersion?: number;
  runId?: string;
  executionPolicy?: 'continue_independent_auto_resume';
  inputs?: Record<string, WorkflowInputSpec>;
  inputValues?: Record<string, string | number | boolean>;
  outputs?: string[];
  grantedScopes?: GatewayPermissionScope[];
  billingApproved?: boolean;
  accountFingerprint?: string;
  pluginVersions?: Record<string, string>;
  status: 'needs_handoff' | 'blocked' | 'running' | 'completed' | 'idle';
  actorIds: string[];
  steps: WorkflowStepView[];
  collectedCount?: number;
  restrictedStepCount?: number;
  handoffGroups?: WorkflowHandoffGroup[];
  checkpoints?: WorkflowCheckpoint[];
  stopReason?: string;
  cancelledAt?: string;
  origin: 'agent_learned' | 'custom' | 'official';
  pinned?: boolean;
  lastSummary?: string;
  createdAt: string;
  updatedAt: string;
}

const WORKFLOW_PRIORITY: Record<CrossSiteWorkflowView['status'], number> = {
  needs_handoff: 5,
  blocked: 4,
  running: 3,
  completed: 2,
  idle: 1,
};

export function selectHeroWorkflow(
  workflows: readonly CrossSiteWorkflowView[],
  pinnedWorkflowId?: string | null,
): CrossSiteWorkflowView | null {
  const pinned = workflows.find((item) =>
    pinnedWorkflowId === undefined ? item.pinned : item.id === pinnedWorkflowId,
  );
  if (pinned) return pinned;
  const candidates = workflows.filter((item) => item.status !== 'idle');
  candidates.sort((left, right) => {
    const priority = WORKFLOW_PRIORITY[right.status] - WORKFLOW_PRIORITY[left.status];
    const recent = Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
    return priority || recent || left.id.localeCompare(right.id);
  });
  return candidates[0] ?? null;
}

export interface OverviewCanvasActorView {
  agentId: string;
  label: string;
  color: string;
  role: 'primary' | 'secondary';
  phase: 'reading' | 'acting' | 'thinking' | 'waiting' | 'question' | 'retrying' | 'done' | 'error';
  note?: string;
  tabId?: number;
  x?: number;
  y?: number;
  updatedAt: string;
}

export interface OverviewCanvasTabView {
  tabId: number;
  windowId?: number;
  title: string;
  url: string;
  domain: string;
  favIconUrl?: string;
  previewDataUrl?: string;
  state: CanvasTabVisualState;
  actors: OverviewCanvasActorView[];
  active: boolean;
  updatedAt: string;
}

export type CanvasTaskCategory =
  'note' | 'social' | 'code' | 'doc' | 'search' | 'extract' | 'general';

export type CanvasSlotStatus =
  'needs_handoff' | 'blocked' | 'running' | 'completed' | 'failed' | 'cancelled' | 'idle' | 'empty';

export interface OverviewCanvasSlotView {
  slotIndex: 0 | 1 | 2;
  kind: 'task' | 'empty';
  taskId?: string;
  rootKind?: 'workflow' | 'task' | 'local';
  title?: string;
  domain?: string;
  url?: string;
  favIconUrl?: string;
  category?: CanvasTaskCategory;
  status: CanvasSlotStatus;
  isLive: boolean;
  actionLabel?: string;
  summary?: string;
  endReason?: string;
  relativeTimeAt?: string;
  finishedAt?: string;
  updatedAt?: string;
  tabId?: number;
  windowId?: number;
  documentId?: string;
  workflowId?: string;
  actorId?: string;
  actorLabel?: string;
  actorColor?: string;
  actorPhase?: OverviewCanvasActorView['phase'];
  collaboratorCount?: number;
  actors?: OverviewCanvasActorView[];
  handoffReason?: string;
  previewDataUrl?: string;
  emptyHint?: boolean;
  resultCount?: number;
  stackedResults?: Array<{ taskId: string; finishedAt: string; resultCount?: number }>;
  stackedTasks?: Array<Omit<OverviewCanvasSlotView, 'stackedTasks' | 'stackedResults'>>;
}

export interface OverviewCanvasSnapshot {
  updatedAt: string;
  connected: boolean;
  tabs: OverviewCanvasTabView[];
  actors: OverviewCanvasActorView[];
  workflows: CrossSiteWorkflowView[];
  pinnedWorkflowId?: string | null;
  slots?: OverviewCanvasSlotView[];
  extraTasks?: OverviewCanvasSlotView[];
  extraTaskCount?: number;
  extraHandoffCount?: number;
  insightsRevision?: number;
  lastSyncedAt?: string;
  profileScope?: string;
  historyUnavailable?: boolean;
  restrictionsApplied?: boolean;
}

export const GATEWAY_PERMISSION_SCOPES = [
  'observe',
  'interact',
  'search',
  'webfetch',
  'plugins',
  'workflows',
  'learning',
  'mcp',
] as const;
export type GatewayPermissionScope = (typeof GATEWAY_PERMISSION_SCOPES)[number];

export interface GatewayClientView {
  id: string;
  name: string;
  scopes: GatewayPermissionScope[];
  mcpEnabled: boolean;
  allowedDomains?: string[];
  allowedProfileScopes?: string[];
  allowedWorkflowIds?: string[];
  allowedTaskIds?: string[];
  tokenHint: string;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export type GatewayTailscaleMode = 'disabled' | 'tailnet_ip' | 'serve';

export interface GatewayTailscaleStatus {
  enabled: boolean;
  mode: GatewayTailscaleMode;
  cliAvailable: boolean;
  connected: boolean;
  backendState?: string;
  tailscaleIp?: string;
  dnsName?: string;
  bindAddress?: string;
  activeListenHost?: string;
  remoteApiBaseUrl?: string;
  remoteMcpEndpointUrl?: string;
  serveHttpsUrl?: string;
  restartRequired?: boolean;
  firewallHint?: string;
  warning?: string;
  error?: string;
  requireClientToken: true;
}

export interface GatewayStatusPayload {
  listenHost: string;
  port: number;
  externalEnabled?: boolean;
  currentProfileScope?: string;
  running: boolean;
  apiBaseUrl: string;
  mcpEndpointUrl: string;
  remoteTransportEnabled: boolean;
  remoteTransportInterface: 'reserved_v1' | 'tailscale_v1';
  tailscale?: GatewayTailscaleStatus;
  clients: GatewayClientView[];
}

export type ManagementAction =
  | 'get_insights'
  | 'marketplace_list'
  | 'marketplace_refresh'
  | 'marketplace_install'
  | 'marketplace_media_status'
  | 'marketplace_install_media'
  | 'marketplace_uninstall_media'
  | 'marketplace_toggle'
  | 'marketplace_uninstall'
  | 'marketplace_preview_import'
  | 'marketplace_import'
  | 'site_icon_fetch'
  | 'preferences_get'
  | 'preferences_set'
  | 'backup_export'
  | 'backup_preview'
  | 'backup_import'
  | 'diagnostics_summary'
  | 'diagnostics_clean_out'
  | 'diagnostics_cache_preview'
  | 'diagnostics_cache_clear'
  | 'diagnostics_task_files_preview'
  | 'diagnostics_task_files_delete'
  | 'diagnostics_doctor'
  | 'learning.status'
  | 'learning.preview'
  | 'learning.authorize'
  | 'learning.revoke'
  | 'learning.configure'
  | 'learning.run'
  | 'learning.clear'
  | 'learning.capture'
  | 'learning.tick'
  | 'learning.activate'
  | 'learning.rollback'
  | 'learning.delete'
  | 'search_config_get'
  | 'search_config_set'
  | 'search_provider_set'
  | 'search_key_add'
  | 'search_key_toggle'
  | 'search_key_remove'
  | 'search_provider_reset'
  | 'search_provider_verify'
  | 'search_custom_api_save'
  | 'search_custom_api_delete'
  | 'search_execute'
  | 'search_cancel'
  | 'webfetch_execute'
  | 'profiles_list'
  | 'plugin_profile_set'
  | 'xhs_login_status'
  | 'xhs_qr_handoff_get'
  | 'xhs_qr_handoff_dismiss'
  | 'local_management_status'
  | 'overview_canvas_snapshot'
  | 'workflow_list'
  | 'workflow_pin'
  | 'workflow_resume'
  | 'workflow_cancel'
  | 'workflow_delete'
  | 'gateway_status'
  | 'gateway_configure'
  | 'gateway_tailscale_configure'
  | 'gateway_client_create'
  | 'gateway_client_update'
  | 'gateway_client_revoke';

export interface ManagementRequestPayload {
  action: ManagementAction;
  params?: Record<string, unknown>;
}

export interface ManagementResponseEnvelope<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  code?: string;
}
