export type UiLanguagePreference = 'auto' | 'zh-CN' | 'en';
export type UiThemePreference = 'auto' | 'light' | 'dark';

export type MediaDependencyTool = 'yt-dlp' | 'ffmpeg' | 'gallery-dl';
export type MediaResourceKind =
  'video' | 'audio' | 'stream' | 'subtitle' | 'image' | 'canvas' | 'document';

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

export interface MarketplaceStatePayload {
  preferences: NativePreferences;
  plugins: MarketplacePluginView[];
  mirrorChain: string[];
}

export interface MarketplaceMutationPayload {
  plugin?: MarketplacePluginView;
  installSource?: 'mirror' | 'github' | 'bundled' | 'custom';
  warnings?: string[];
  state: MarketplaceStatePayload;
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

export interface LearningStatus {
  settings: LearningSettings;
  eventCount: number;
  suggestionCount: number;
  suggestions?: Array<{ id: string; host: string; count: number; commands: string[] }>;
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
  | 'marketplace_install'
  | 'marketplace_install_media'
  | 'marketplace_toggle'
  | 'marketplace_uninstall'
  | 'marketplace_import'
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
  | 'learning.tick';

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
