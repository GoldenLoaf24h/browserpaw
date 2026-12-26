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
  'xiaohongshu-visible-search': ['gallery-dl', 'yt-dlp'],
  'xiaohongshu-dots-search': ['gallery-dl', 'yt-dlp'],
  'xiaohongshu-note-detail': ['gallery-dl', 'yt-dlp'],
  'xiaohongshu-author-summary': ['gallery-dl', 'yt-dlp'],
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
  sha256?: string;
  installed: boolean;
  active: boolean;
  disabled: boolean;
  sourceType: 'builtin' | 'agent' | 'recipe';
  installSource?: 'mirror' | 'github' | 'bundled' | 'custom';
  trustTier?: MarketplaceTrustTier;
  sourceLabel?: MarketplaceSourceLabel;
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
}

export interface RemovedCapabilitySummary {
  id: string;
  skillRemoved: boolean;
  recipeFilesRemoved: Array<'active' | 'candidate' | 'previous'>;
  provenanceRemoved: boolean;
  researchCandidateRemoved: boolean;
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

export interface DiagnosticsDoctorPayload {
  doctor: Record<string, unknown>;
  diagnostics: DiagnosticsSummaryPayload;
  connectionOk: boolean;
  healthy: boolean;
  latencyMs?: number;
  serverStatus?: 'connected' | 'unreachable' | 'offline' | 'unknown';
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

export interface BrowserPawBackupBundle {
  format: 'browserpaw-backup';
  schemaVersion: 1;
  appVersion: string;
  exportedAt: string;
  extensionSettings: ExtensionSettingsBackup;
  nativePreferences: NativePreferences;
  installedSkillIds: string[];
  customSkills: Array<{ id: string; record: unknown }>;
  customRecipes: Array<{ id: string; recipe: unknown }>;
}

export interface BackupPreviewPayload {
  valid: boolean;
  appVersion: string;
  exportedAt: string;
  settingsCount: number;
  builtinSkillIds: string[];
  customSkillIds: string[];
  customRecipeIds: string[];
  hasSitePolicy: boolean;
  mirrorEnabled?: boolean;
}

export interface BackupImportResult {
  appliedExtensionSettings: ExtensionSettingsBackup;
  restoredBuiltins: string[];
  restoredCustomSkills: string[];
  restoredCustomRecipes: string[];
  warnings: string[];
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

export interface DiagnosticsSummaryPayload {
  cliVersion: string;
  port: number;
  pid: number;
  instanceId?: string;
  hostRunning: boolean;
  extensionConnected: boolean;
  extensionVersion?: string;
  extensionBuildId?: string;
  events: DiagnosticEventEntry[];
  outCache: {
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
  outCache: DiagnosticsSummaryPayload['outCache'];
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

export interface LearningSettings {
  cliEnabled: boolean;
  clicksEnabled: boolean;
  hosts: string[];
  excludedHosts?: string[];
  schedule: 'off' | 'nightly' | 'custom';
  customTime: string;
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
}

export interface LearningStatus {
  settings: LearningSettings;
  eventCount: number;
  suggestionCount: number;
  suggestions?: Array<{ id: string; host: string; count: number; commands: string[] }>;
  capabilities?: LearnedCapabilityView[];
  lastRunAt?: string;
  sites: Array<{
    host: string;
    clickCount: number;
    cliCount: number;
    topClicks: Array<{ role: string; count: number }>;
  }>;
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
  | 'diagnostics_doctor'
  | 'learning.status'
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
  | 'search_execute'
  | 'search_cancel'
  | 'webfetch_execute'
  | 'profiles_list'
  | 'plugin_profile_set'
  | 'xhs_login_status'
  | 'xhs_qr_handoff_get'
  | 'xhs_qr_handoff_dismiss'
  | 'local_management_status';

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
