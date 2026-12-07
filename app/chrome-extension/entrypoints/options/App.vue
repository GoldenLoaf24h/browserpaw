<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { GITHUB_REPO_URL } from 'chrome-mcp-shared';
import type {
  BackupImportResult,
  BackupPreviewPayload,
  BrowserPawBackupBundle,
  CleanOutResultPayload,
  DiagnosticsSummaryPayload,
  InsightsPayload,
  MarketplaceCategory,
  MarketplaceMutationPayload,
  MarketplacePluginView,
  MarketplaceStatePayload,
  NativePreferences,
} from 'chrome-mcp-shared';
import { normalizeAgentSitePolicy } from '@/common/agent-policy';
import { useConnectionStatus } from '@/common/connection-status';
import { callManagement } from '@/common/management-client';
import { formatDuration } from '@/common/i18n';
import CategoryGlyph from './components/CategoryGlyph.vue';
import InsightCharts from './components/InsightCharts.vue';
import LearningPanel from './components/LearningPanel.vue';
import WelcomeModal from './components/WelcomeModal.vue';
import SettingsSelect, { type SelectSwatch } from './components/SettingsSelect.vue';
import { useOptionsI18n } from './i18n';

type TabId = 'overview' | 'control' | 'learning' | 'marketplace' | 'backup' | 'diagnostics';

const { t, language, languagePreference, themePreference, setLanguage, setTheme } =
  useOptionsI18n();
const { status: connectionStatus, reason: connectionReason, repairCommand } = useConnectionStatus();
const version = chrome.runtime.getManifest().version;
const installGuide = GITHUB_REPO_URL + '/blob/main/INSTALL.md';
const activeTab = ref<TabId>('overview');
const navigationDirection = ref<'forward' | 'backward'>('forward');
const toast = ref('');
let toastTimer: ReturnType<typeof setTimeout> | undefined;
const welcomeOpen = ref(false);
let welcomeTrigger: HTMLElement | undefined;

const navItems = computed<Array<{ id: TabId; label: string }>>(() => [
  { id: 'overview', label: t('navOverview') },
  { id: 'control', label: t('navControl') },
  { id: 'learning', label: t('navLearning') },
  { id: 'marketplace', label: t('navMarketplace') },
  { id: 'backup', label: t('navBackup') },
  { id: 'diagnostics', label: t('navDiagnostics') },
]);
type NavGroupId = 'insights' | 'control' | 'ecosystem';
const navGroups = computed<Array<{ id: NavGroupId; label: string; items: TabId[] }>>(() => [
  { id: 'insights', label: t('navGroupInsights'), items: ['overview'] },
  { id: 'control', label: t('navGroupControl'), items: ['control', 'learning'] },
  {
    id: 'ecosystem',
    label: t('navGroupEcosystem'),
    items: ['marketplace', 'backup', 'diagnostics'],
  },
]);
const navIconTone: Record<TabId, string> = {
  overview: 'accent',
  control: 'success',
  learning: 'violet',
  marketplace: 'indigo',
  backup: 'warning',
  diagnostics: 'danger',
};
const appIconUrl = chrome.runtime.getURL('icon/48.png');
const languageChoices = computed<
  readonly { value: 'auto' | 'zh-CN' | 'en'; label: string; swatch: SelectSwatch; badge: string }[]
>(() => [
  { value: 'auto', label: t('auto'), swatch: 'lang-auto', badge: 'A' },
  { value: 'zh-CN', label: t('chinese'), swatch: 'lang-zh', badge: '中' },
  { value: 'en', label: t('english'), swatch: 'lang-en', badge: 'EN' },
]);
const themeChoices = computed<
  readonly { value: 'auto' | 'light' | 'dark'; label: string; swatch: SelectSwatch }[]
>(() => [
  { value: 'auto', label: t('auto'), swatch: 'auto' },
  { value: 'light', label: t('light'), swatch: 'light' },
  { value: 'dark', label: t('dark'), swatch: 'dark' },
]);
const policyChoices = computed<
  readonly { value: 'blocklist' | 'allowlist'; label: string; swatch: SelectSwatch }[]
>(() => [
  { value: 'blocklist', label: t('modeBlocklist'), swatch: 'blocklist' },
  { value: 'allowlist', label: t('modeAllowlist'), swatch: 'allowlist' },
]);
const sectionCopy = computed<Record<TabId, { title: string; subtitle: string }>>(() => ({
  overview: { title: t('overviewTitle'), subtitle: t('overviewSubtitle') },
  control: { title: t('controlTitle'), subtitle: t('controlSubtitle') },
  learning: { title: t('learningTitle'), subtitle: t('learningSubtitle') },
  marketplace: { title: t('marketplaceTitle'), subtitle: t('marketplaceSubtitle') },
  backup: { title: t('backupTitle'), subtitle: t('backupSubtitle') },
  diagnostics: { title: t('diagnosticsTitle'), subtitle: t('diagnosticsSubtitle') },
}));
const currentSection = computed(() => sectionCopy.value[activeTab.value]);
const currentGroup = computed(() =>
  navGroups.value.find((group) => group.items.includes(activeTab.value)),
);
const connectionLabel = computed(
  () =>
    ({
      checking: t('popupStatusChecking'),
      online: t('popupStatusOnline'),
      offline: t('popupStatusOffline'),
      unavailable: t('popupStatusUnavailable'),
    })[connectionStatus.value],
);
const commands = computed(() => [
  { name: t('installHost'), command: 'browserpaw setup' },
  { name: t('runDoctor'), command: 'browserpaw doctor --fix' },
]);

const insights = ref<InsightsPayload | null>(null);
const insightsLoading = ref(true);
const marketplace = ref<MarketplaceStatePayload | null>(null);
const marketplaceLoading = ref(false);
const marketplaceBusy = ref('');
const marketplaceError = ref('');
const mirrorEnabled = ref(false);
const customMirrorBase = ref('');
const savingMirror = ref(false);
const searchQuery = ref('');
const searchField = ref<HTMLInputElement>();
const installedFirst = ref(false);
const categoryFilter = ref<'all' | MarketplaceCategory>('all');
const showImportPanel = ref(false);
const importText = ref('');
const importingPlugin = ref(false);
const copiedCommand = ref('');
let copiedCommandTimer: ReturnType<typeof setTimeout> | undefined;
const newHostInput = ref('');

const categoryFilters = computed<Array<{ value: 'all' | MarketplaceCategory; label: string }>>(
  () => [
    { value: 'all', label: t('allCategories') },
    { value: 'social', label: t('social') },
    { value: 'code', label: t('code') },
    { value: 'video', label: t('video') },
    { value: 'community', label: t('community') },
    { value: 'research', label: t('research') },
    { value: 'custom', label: t('pluginSourceCustom') },
  ],
);
const categoryCounts = computed<Record<string, number>>(() => {
  const plugins = marketplace.value?.plugins ?? [];
  const counts: Record<string, number> = { all: plugins.length };
  for (const plugin of plugins) {
    counts[plugin.category] = (counts[plugin.category] ?? 0) + 1;
  }
  return counts;
});
const companionMilestone = computed(() => {
  const badges = insights.value?.badges ?? [];
  if (!badges.length) return null;
  const nextBadge = badges.find((badge) => !badge.unlocked);
  if (!nextBadge) {
    return {
      allUnlocked: true,
      percent: 100,
      label: t('companionAllUnlocked', { count: badges.length }),
    };
  }
  const name =
    nextBadge.id === 'first-link'
      ? t('badgeFirstLink')
      : nextBadge.id === 'centurion'
        ? t('badgeCenturion')
        : t('badgeCurator');
  const percent =
    nextBadge.target > 0
      ? Math.min(100, Math.round((nextBadge.progress / nextBadge.target) * 100))
      : 0;
  return {
    allUnlocked: false,
    percent,
    label: t('companionMilestoneNext', {
      name,
      progress: nextBadge.progress,
      target: nextBadge.target,
    }),
  };
});
const filteredPlugins = computed(() => {
  const plugins = marketplace.value?.plugins ?? [];
  const query = searchQuery.value.trim().toLowerCase();
  const matches = plugins.filter((plugin) => {
    if (categoryFilter.value !== 'all' && plugin.category !== categoryFilter.value) return false;
    if (!query) return true;
    return [plugin.name, plugin.nameZh, plugin.description, plugin.descriptionZh, ...plugin.domains]
      .join(' ')
      .toLowerCase()
      .includes(query);
  });
  return installedFirst.value
    ? matches.sort((left, right) => Number(right.installed) - Number(left.installed))
    : matches;
});

const persistentPaused = ref(false);
const sessionPaused = ref(false);
const persistentPauseInvalid = ref(false);
const sessionControlInvalid = ref(false);
const invalidPause = computed(() => persistentPauseInvalid.value || sessionControlInvalid.value);
const agentControlEnabled = computed(() => !sessionPaused.value && !persistentPaused.value);
const cursorMode = ref<'off' | 'auto' | 'always'>('always');
const windowMode = ref<'tab' | 'window'>('tab');
const pureCore = ref(false);
const savingPureCore = ref(false);
const policyMode = ref<'blocklist' | 'allowlist'>('blocklist');
const policyEditor = ref<'chips' | 'bulk'>('chips');
const policyHosts = ref('');
const savedPolicy = ref<ReturnType<typeof normalizeAgentSitePolicy>>();
const reading = ref(true);
const saving = ref(false);
const storageUnavailable = ref(false);
const invalidPolicy = ref(false);
const settingsError = ref('');
const statusMessage = ref('');
let readRevision = 0;

const parsedHosts = computed(() =>
  policyHosts.value
    .split(/\r?\n/)
    .map((host) => host.trim())
    .filter(Boolean),
);
const hostCount = computed(() => parsedHosts.value.length);
const policyDirty = computed(
  () =>
    policyMode.value !== (savedPolicy.value?.mode ?? 'blocklist') ||
    parsedHosts.value.join('\n') !== (savedPolicy.value?.hosts.join('\n') ?? '') ||
    (policyEditor.value === 'chips' && Boolean(newHostInput.value.trim())),
);
const hostCapacityPercent = computed(() => Math.min(100, Math.round((hostCount.value / 64) * 100)));
const savedDurationParts = computed(() => {
  const formatted = formatDuration(insights.value?.estimatedSecondsSaved ?? 0, language.value);
  const match = formatted.match(/^(\S+)\s+(.+)$/);
  return match ? { value: match[1], unit: match[2] } : { value: formatted, unit: '' };
});
const cacheFillPercent = computed(() => {
  const bytes = diagnostics.value?.outCache.totalBytes ?? 0;
  if (bytes <= 0) return 0;
  return Math.max(4, Math.min(100, Math.round((bytes / (50 * 1024 * 1024)) * 100)));
});

function addHostChip() {
  const raw = newHostInput.value.trim();
  if (!raw) return;
  const incoming = raw
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (!incoming.length) return;
  const existing = new Set(parsedHosts.value);
  const merged = [...parsedHosts.value];
  for (const host of incoming) {
    if (!existing.has(host)) {
      existing.add(host);
      merged.push(host);
    }
  }
  policyHosts.value = merged.join('\n');
  newHostInput.value = '';
}

function removeHostChip(target: string) {
  policyHosts.value = parsedHosts.value.filter((host) => host !== target).join('\n');
}

function editPolicyAs(mode: 'chips' | 'bulk') {
  if (mode === 'bulk') addHostChip();
  policyEditor.value = mode;
}
const mirrorChain = computed(() => marketplace.value?.mirrorChain ?? []);

const backupText = ref('');
const backupFileName = ref('');
const backupPreview = ref<BackupPreviewPayload | null>(null);
const backupResult = ref<BackupImportResult | null>(null);
const backupBusy = ref(false);
const backupNotice = ref('');
const backupInput = ref<HTMLInputElement>();
const dragActive = ref(false);

const diagnostics = ref<DiagnosticsSummaryPayload | null>(null);
const diagnosticsLoading = ref(false);
const doctorLoading = ref(false);
const cleaningCache = ref(false);
const diagnosticsNotice = ref('');
const diagnosticsFailed = ref(false);
const doctorData = ref<Record<string, unknown> | null>(null);

function notify(message: string) {
  toast.value = message;
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.value = '';
    toastTimer = undefined;
  }, 4200);
}

function responseError(response: { error?: string }, fallback: string): string {
  return response.error || fallback;
}

async function copyText(text: string, success = t('copied')) {
  try {
    await navigator.clipboard.writeText(text);
    notify(success);
  } catch {
    notify(text);
  }
}

async function copyCliCommand(command: string) {
  await copyText(command);
  copiedCommand.value = command;
  if (copiedCommandTimer !== undefined) clearTimeout(copiedCommandTimer);
  copiedCommandTimer = setTimeout(() => {
    copiedCommand.value = '';
    copiedCommandTimer = undefined;
  }, 1600);
}

async function loadInsights() {
  insightsLoading.value = true;
  const response = await callManagement<InsightsPayload>('get_insights');
  if (response.ok && response.data) {
    insights.value = response.data;
  } else if (!response.ok) {
    notify(responseError(response, t('managementFailed')));
  }
  insightsLoading.value = false;
}

function applyMarketplaceState(state: MarketplaceStatePayload) {
  marketplace.value = state;
  mirrorEnabled.value = state.preferences.mirrorEnabled;
  customMirrorBase.value = state.preferences.customMirrorBase ?? '';
  pureCore.value = state.preferences.pureCore;
}

async function loadMarketplace() {
  marketplaceLoading.value = true;
  marketplaceError.value = '';
  const response = await callManagement<MarketplaceStatePayload>('marketplace_list');
  if (response.ok && response.data) {
    applyMarketplaceState(response.data);
  } else {
    marketplaceError.value = responseError(response, t('managementFailed'));
  }
  marketplaceLoading.value = false;
}

async function runPluginAction(
  action: 'marketplace_install' | 'marketplace_toggle' | 'marketplace_uninstall',
  plugin: MarketplacePluginView,
  enabled?: boolean,
) {
  marketplaceBusy.value = plugin.id;
  marketplaceError.value = '';
  const params: Record<string, unknown> = { id: plugin.id };
  if (enabled !== undefined) params.enabled = enabled;
  const response = await callManagement<MarketplaceMutationPayload>(action, params);
  if (response.ok && response.data) {
    applyMarketplaceState(response.data.state);
    notify(
      action === 'marketplace_install'
        ? t('pluginInstalled')
        : action === 'marketplace_uninstall'
          ? t('pluginActive')
          : enabled
            ? t('pluginActive')
            : t('pluginDisabled'),
    );
    void loadInsights();
  } else {
    marketplaceError.value = responseError(response, t('installFailed'));
  }
  marketplaceBusy.value = '';
}

function installPlugin(plugin: MarketplacePluginView) {
  return runPluginAction(
    plugin.installed ? 'marketplace_toggle' : 'marketplace_install',
    plugin,
    true,
  );
}

function togglePlugin(plugin: MarketplacePluginView) {
  return runPluginAction('marketplace_toggle', plugin, !plugin.active);
}

function uninstallPlugin(plugin: MarketplacePluginView) {
  if (!window.confirm(t('uninstallConfirm', { name: pluginDisplayName(plugin) }))) return;
  return runPluginAction('marketplace_uninstall', plugin);
}

async function importPlugin() {
  if (!importText.value.trim() || importingPlugin.value) return;
  importingPlugin.value = true;
  marketplaceError.value = '';
  const response = await callManagement<MarketplaceMutationPayload>('marketplace_import', {
    jsonText: importText.value,
  });
  if (response.ok && response.data) {
    applyMarketplaceState(response.data.state);
    importText.value = '';
    showImportPanel.value = false;
    notify(t('importSuccess'));
  } else {
    marketplaceError.value = responseError(response, t('importFailed'));
  }
  importingPlugin.value = false;
}

async function saveMirrorPreferences() {
  if (savingMirror.value) return;
  savingMirror.value = true;
  marketplaceError.value = '';
  const response = await callManagement<{ preferences: NativePreferences }>('preferences_set', {
    mirrorEnabled: mirrorEnabled.value,
    customMirrorBase: customMirrorBase.value.trim(),
  });
  if (response.ok && response.data) {
    if (marketplace.value) marketplace.value.preferences = response.data.preferences;
    mirrorEnabled.value = response.data.preferences.mirrorEnabled;
    customMirrorBase.value = response.data.preferences.customMirrorBase ?? '';
    notify(t('mirrorSaved'));
  } else {
    mirrorEnabled.value = marketplace.value?.preferences.mirrorEnabled ?? false;
    marketplaceError.value = responseError(response, t('mirrorInvalid'));
  }
  savingMirror.value = false;
}

async function readSettings(resetPolicy = true, silent = false) {
  const revision = ++readRevision;
  if (!silent) reading.value = true;
  try {
    const [settings, session] = await Promise.all([
      chrome.storage.local.get([
        'agentPausePersistent',
        'agentSitePolicy',
        'agentCursorMode',
        'agentWindowMode',
      ]),
      chrome.storage.session?.get('agentControlEnabled') ?? Promise.resolve({}),
    ]);
    if (revision !== readRevision) return;
    const pause = settings.agentPausePersistent;
    const sessionControl = session.agentControlEnabled;
    persistentPauseInvalid.value = pause !== undefined && typeof pause !== 'boolean';
    sessionControlInvalid.value =
      sessionControl !== undefined && typeof sessionControl !== 'boolean';
    persistentPaused.value = pause === true || persistentPauseInvalid.value;
    sessionPaused.value = sessionControl === false || sessionControlInvalid.value;
    cursorMode.value =
      settings.agentCursorMode === 'off' || settings.agentCursorMode === 'auto'
        ? settings.agentCursorMode
        : 'always';
    windowMode.value = settings.agentWindowMode === 'window' ? 'window' : 'tab';
    try {
      savedPolicy.value = normalizeAgentSitePolicy(settings.agentSitePolicy);
      invalidPolicy.value = false;
    } catch {
      savedPolicy.value = undefined;
      invalidPolicy.value = true;
    }
    storageUnavailable.value = false;
    if (resetPolicy) applySavedPolicy();
  } catch {
    if (revision === readRevision) storageUnavailable.value = true;
  } finally {
    if (revision === readRevision && !silent) reading.value = false;
  }
}

function handleStorageChange(changes: Record<string, chrome.storage.StorageChange>, area: string) {
  if (area === 'session' && changes.agentControlEnabled) {
    const next = changes.agentControlEnabled.newValue;
    sessionControlInvalid.value = next !== undefined && typeof next !== 'boolean';
    sessionPaused.value = next === false || sessionControlInvalid.value;
    storageUnavailable.value = false;
    return;
  }
  if (area !== 'local') return;
  if (changes.agentCursorMode) {
    const next = changes.agentCursorMode.newValue;
    cursorMode.value = next === 'off' || next === 'auto' ? next : 'always';
    storageUnavailable.value = false;
  }
  if (changes.agentWindowMode) {
    const next = changes.agentWindowMode.newValue;
    windowMode.value = next === 'window' ? 'window' : 'tab';
    storageUnavailable.value = false;
  }
  if (changes.agentPausePersistent) {
    const next = changes.agentPausePersistent.newValue;
    persistentPauseInvalid.value = next !== undefined && typeof next !== 'boolean';
    persistentPaused.value = next === true || persistentPauseInvalid.value;
    storageUnavailable.value = false;
  }
  if (changes.agentSitePolicy) {
    try {
      savedPolicy.value = normalizeAgentSitePolicy(changes.agentSitePolicy.newValue);
      invalidPolicy.value = false;
      applySavedPolicy();
    } catch {
      savedPolicy.value = undefined;
      invalidPolicy.value = true;
    }
    storageUnavailable.value = false;
  }
}

function applySavedPolicy() {
  policyMode.value = savedPolicy.value?.mode ?? 'blocklist';
  policyHosts.value = savedPolicy.value?.hosts.join('\n') ?? '';
}

async function saveSettings(
  write: () => Promise<void>,
  successMessage: string,
  changesPolicy = false,
) {
  if (reading.value || saving.value || storageUnavailable.value) return;
  saving.value = true;
  if (changesPolicy) {
    settingsError.value = '';
    statusMessage.value = '';
  }
  try {
    await write();
    await readSettings(changesPolicy, true);
    if (!storageUnavailable.value) {
      if (changesPolicy) statusMessage.value = successMessage;
      else notify(successMessage);
    }
  } catch {
    if (changesPolicy) settingsError.value = t('settingSaveFailed');
    else notify(t('settingSaveFailed'));
  } finally {
    saving.value = false;
  }
}

async function toggleAgentControl() {
  if (reading.value || saving.value || storageUnavailable.value || persistentPaused.value) return;
  const next = !agentControlEnabled.value;
  sessionPaused.value = !next;
  sessionControlInvalid.value = false;
  try {
    await chrome.storage.session.set({ agentControlEnabled: next });
    notify(next ? t('sessionControlOn') : t('sessionControlOff'));
  } catch {
    await readSettings(false, true);
    notify(t('settingSaveFailed'));
  }
}

function togglePersistentPause() {
  const next = !persistentPaused.value;
  return saveSettings(
    () => chrome.storage.local.set({ agentPausePersistent: next }),
    next ? t('pauseOn') : t('pauseOff'),
  );
}

async function saveSegmentedSetting(
  key: 'agentCursorMode' | 'agentWindowMode',
  value: 'off' | 'auto' | 'always' | 'tab' | 'window',
) {
  if (reading.value || storageUnavailable.value) return;
  if (key === 'agentCursorMode') {
    if (cursorMode.value === value) return;
    cursorMode.value = value as 'off' | 'auto' | 'always';
  } else {
    if (windowMode.value === value) return;
    windowMode.value = value as 'tab' | 'window';
  }
  try {
    await chrome.storage.local.set({ [key]: value });
    notify(t('settingsSaved'));
  } catch {
    await readSettings(false, true);
    notify(t('settingSaveFailed'));
  }
}

function saveSitePolicy() {
  if (reading.value || saving.value || storageUnavailable.value) return;
  if (policyEditor.value === 'chips') addHostChip();
  const hosts = parsedHosts.value;
  if (hosts.length > 64) {
    statusMessage.value = '';
    settingsError.value = t('hostsHelp');
    return;
  }
  try {
    const policy = normalizeAgentSitePolicy({ mode: policyMode.value, hosts });
    return saveSettings(
      () => chrome.storage.local.set({ agentSitePolicy: policy }),
      t('policySaved'),
      true,
    );
  } catch (error) {
    statusMessage.value = '';
    settingsError.value = error instanceof Error ? error.message : t('invalidPolicy');
  }
}

function clearSitePolicy() {
  return saveSettings(
    () => chrome.storage.local.remove('agentSitePolicy'),
    t('policyCleared'),
    true,
  );
}

async function togglePureCore() {
  if (savingPureCore.value || marketplaceLoading.value) return;
  savingPureCore.value = true;
  const next = !pureCore.value;
  pureCore.value = next;
  const response = await callManagement<{ preferences: NativePreferences }>('preferences_set', {
    pureCore: next,
  });
  if (response.ok && response.data) {
    if (marketplace.value) marketplace.value.preferences = response.data.preferences;
    pureCore.value = response.data.preferences.pureCore;
    notify(t('settingsSaved'));
  } else {
    pureCore.value = !next;
    notify(responseError(response, t('settingSaveFailed')));
  }
  savingPureCore.value = false;
}

function pluginDisplayName(plugin: MarketplacePluginView): string {
  return language.value === 'zh-CN' ? plugin.nameZh || plugin.name : plugin.name || plugin.nameZh;
}

function pluginDescription(plugin: MarketplacePluginView): string {
  return language.value === 'zh-CN'
    ? plugin.descriptionZh || plugin.description
    : plugin.description || plugin.descriptionZh;
}

function pluginStatus(plugin: MarketplacePluginView): string {
  if (plugin.active) return t('active');
  if (plugin.installed) return t('disabled');
  return t('notAvailable');
}

function pluginSource(plugin: MarketplacePluginView): string {
  if (plugin.sourceType === 'builtin') return t('pluginSourceBuiltin');
  if (plugin.category === 'custom' || plugin.installSource === 'custom')
    return t('pluginSourceCustom');
  return t('pluginSourceMarketplace');
}

function clearSearch() {
  searchQuery.value = '';
  searchField.value?.focus();
}

async function exportBackup() {
  backupBusy.value = true;
  backupNotice.value = '';
  const response = await callManagement<BrowserPawBackupBundle>('backup_export');
  if (!response.ok || !response.data) {
    backupNotice.value = responseError(response, t('exportFailed'));
    backupBusy.value = false;
    return;
  }
  const blob = new Blob([JSON.stringify(response.data, null, 2)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `browserpaw-backup-${new Date().toISOString().slice(0, 10)}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
  backupNotice.value = t('exportSuccess');
  backupBusy.value = false;
}

async function readBackupFile(file: File) {
  backupResult.value = null;
  backupPreview.value = null;
  backupNotice.value = '';
  if (file.size > 2 * 1024 * 1024) {
    backupNotice.value = t('backupInvalid');
    return;
  }
  backupFileName.value = file.name;
  backupText.value = await file.text();
  await previewBackup();
}

function handleFileInput(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (file) void readBackupFile(file);
}

function handleDrop(event: DragEvent) {
  dragActive.value = false;
  const file = event.dataTransfer?.files?.[0];
  if (file) void readBackupFile(file);
}

async function previewBackup() {
  if (!backupText.value.trim()) {
    backupNotice.value = t('noBackupSelected');
    return;
  }
  backupBusy.value = true;
  const response = await callManagement<BackupPreviewPayload>('backup_preview', {
    jsonText: backupText.value,
  });
  if (response.ok && response.data) {
    backupPreview.value = response.data;
    backupNotice.value = t('previewValid');
  } else {
    backupPreview.value = null;
    backupNotice.value = responseError(response, t('previewInvalid'));
  }
  backupBusy.value = false;
}

async function confirmBackupImport() {
  if (!backupText.value.trim()) {
    backupNotice.value = t('noBackupSelected');
    return;
  }
  backupBusy.value = true;
  const response = await callManagement<BackupImportResult>('backup_import', {
    jsonText: backupText.value,
  });
  if (!response.ok || !response.data) {
    backupNotice.value = responseError(response, t('importFailed'));
    backupBusy.value = false;
    return;
  }
  backupResult.value = response.data;
  const applied = response.data.appliedExtensionSettings ?? {};
  const payload = Object.fromEntries(
    Object.entries(applied).filter(([, value]) => value !== undefined),
  );
  if (Object.keys(payload).length) {
    await chrome.storage.local.set(payload);
  }
  await Promise.all([readSettings(), loadMarketplace(), loadInsights()]);
  backupNotice.value = response.data.warnings.length
    ? t('importWarnings')
    : t('backupImportSuccess');
  backupBusy.value = false;
}

async function loadDiagnostics() {
  if (diagnosticsLoading.value || doctorLoading.value || cleaningCache.value) return;
  diagnosticsLoading.value = true;
  diagnosticsNotice.value = '';
  diagnosticsFailed.value = false;
  const response = await callManagement<DiagnosticsSummaryPayload>('diagnostics_summary');
  if (response.ok && response.data) {
    diagnostics.value = response.data;
  } else {
    diagnosticsFailed.value = true;
    diagnosticsNotice.value = responseError(response, t('managementFailed'));
  }
  diagnosticsLoading.value = false;
}

async function runDoctor() {
  if (doctorLoading.value || diagnosticsLoading.value || cleaningCache.value) return;
  doctorLoading.value = true;
  diagnosticsNotice.value = '';
  diagnosticsFailed.value = false;
  const response = await callManagement<{
    doctor: Record<string, unknown>;
    diagnostics: DiagnosticsSummaryPayload;
  }>('diagnostics_doctor');
  if (response.ok && response.data) {
    doctorData.value = response.data.doctor;
    diagnostics.value = response.data.diagnostics;
    diagnosticsNotice.value = t('doctorSuccess');
  } else {
    diagnosticsFailed.value = true;
    diagnosticsNotice.value = responseError(response, t('doctorFailed'));
  }
  doctorLoading.value = false;
}

async function cleanOutCache() {
  if (cleaningCache.value || diagnosticsLoading.value || doctorLoading.value) return;
  cleaningCache.value = true;
  diagnosticsNotice.value = '';
  diagnosticsFailed.value = false;
  const response = await callManagement<CleanOutResultPayload>('diagnostics_clean_out');
  if (response.ok && response.data) {
    if (diagnostics.value)
      diagnostics.value = { ...diagnostics.value, outCache: response.data.outCache };
    diagnosticsNotice.value = t('cleanSuccess', {
      buckets: response.data.removedBuckets,
      files: response.data.removedFiles,
    });
  } else {
    diagnosticsFailed.value = true;
    diagnosticsNotice.value = responseError(response, t('cleanFailed'));
  }
  cleaningCache.value = false;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function formatEventTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(language.value === 'zh-CN' ? 'zh-CN' : 'en', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

async function maybeOpenWelcome() {
  const query = new URLSearchParams(window.location.search);
  if (query.get('welcome') === '1') {
    welcomeOpen.value = true;
    return;
  }
  try {
    const values = await chrome.storage.local.get(['welcomeCompleted']);
    if (!values.welcomeCompleted && !window.location.hash) welcomeOpen.value = true;
  } catch {
    welcomeOpen.value = false;
  }
}

function openWelcome(event: MouseEvent) {
  if (event.currentTarget instanceof HTMLElement) welcomeTrigger = event.currentTarget;
  welcomeOpen.value = true;
}

function closeWelcome() {
  welcomeOpen.value = false;
  if (new URLSearchParams(window.location.search).has('welcome')) {
    window.history.replaceState({}, '', window.location.pathname + window.location.hash);
  }
  void nextTick(() => {
    (welcomeTrigger ?? document.getElementById('options-title'))?.focus({ preventScroll: true });
    welcomeTrigger = undefined;
  });
}

function handleWelcomeComplete() {
  void Promise.all([loadInsights(), loadMarketplace()]);
}

function selectTab(tab: TabId, writeHash = true) {
  if (tab !== activeTab.value) {
    const indexOf = (id: TabId) => navItems.value.findIndex((item) => item.id === id);
    navigationDirection.value = indexOf(tab) > indexOf(activeTab.value) ? 'forward' : 'backward';
    activeTab.value = tab;
    window.scrollTo({ top: 0 });
  }
  if (writeHash && TAB_HASH[tab] !== window.location.hash) {
    window.history.replaceState(
      {},
      '',
      window.location.pathname + window.location.search + TAB_HASH[tab],
    );
  }
}

const TAB_HASH: Record<TabId, string> = {
  overview: '#overview',
  control: '#agent-control-settings',
  learning: '#learning',
  marketplace: '#marketplace',
  backup: '#backup',
  diagnostics: '#diagnostics',
};

watch(activeTab, (tab) => {
  if (tab === 'diagnostics' && !diagnostics.value) void loadDiagnostics();
  if (tab === 'marketplace' && !marketplace.value && !marketplaceLoading.value)
    void loadMarketplace();
});

function syncTabFromHash() {
  const hash = window.location.hash;
  if (hash === '#site-policy') {
    selectTab('control', false);
    void nextTick(() => document.getElementById('site-policy')?.scrollIntoView({ block: 'start' }));
    return;
  }
  const match = (Object.entries(TAB_HASH) as Array<[TabId, string]>).find(
    ([, value]) => value === hash,
  );
  if (match) selectTab(match[0], false);
  else if (!hash) selectTab('overview', false);
}

function setViewInert(element: Element, inert: boolean) {
  element.toggleAttribute('inert', inert);
}

onMounted(() => {
  chrome.storage.onChanged.addListener(handleStorageChange);
  void Promise.all([loadInsights(), loadMarketplace(), readSettings()]);
  void maybeOpenWelcome();
  syncTabFromHash();
  window.addEventListener('hashchange', syncTabFromHash);
});

onUnmounted(() => {
  chrome.storage.onChanged.removeListener(handleStorageChange);
  window.removeEventListener('hashchange', syncTabFromHash);
  clearTimeout(toastTimer);
  clearTimeout(copiedCommandTimer);
});
</script>

<template>
  <div class="options-app">
    <aside class="sidebar" :inert="welcomeOpen">
      <div class="sidebar-brand">
        <div class="brand-lockup">
          <img class="brand-glyph" :src="appIconUrl" alt="" />
          <strong>{{ t('appName') }}</strong>
        </div>
        <small>v{{ version }}</small>
      </div>
      <nav class="sidebar-nav" :aria-label="t('settings')">
        <div v-for="group in navGroups" :key="group.id" class="nav-group">
          <span class="nav-group-label">{{ group.label }}</span>
          <div class="nav-items">
            <span
              v-if="group.items.includes(activeTab)"
              class="nav-active-pill"
              :style="{ '--nav-index': group.items.indexOf(activeTab) }"
              aria-hidden="true"
            ></span>
            <button
              v-for="itemId in group.items"
              :key="itemId"
              type="button"
              class="nav-item"
              :class="{ active: activeTab === itemId }"
              :aria-current="activeTab === itemId ? 'page' : undefined"
              @click="selectTab(itemId)"
            >
              <span class="icon-tile" :class="navIconTone[itemId]" aria-hidden="true">
                <i-lucide-layout-dashboard v-if="itemId === 'overview'" />
                <i-lucide-shield-check v-else-if="itemId === 'control'" />
                <i-lucide-layers v-else-if="itemId === 'learning'" />
                <i-lucide-store v-else-if="itemId === 'marketplace'" />
                <i-lucide-archive v-else-if="itemId === 'backup'" />
                <i-lucide-activity v-else />
              </span>
              <span class="nav-label">{{
                navItems.find((item) => item.id === itemId)?.label
              }}</span>
              <span
                v-if="itemId === 'marketplace' && (insights?.activePluginsCount ?? 0) > 0"
                class="nav-badge"
              >
                {{ insights?.activePluginsCount }}
              </span>
              <span
                v-else-if="itemId === 'diagnostics'"
                class="nav-dot"
                :class="connectionStatus"
                aria-hidden="true"
              ></span>
            </button>
          </div>
        </div>
      </nav>
      <div class="sidebar-footer">
        <SettingsSelect
          id="settings-language"
          :label="t('language')"
          :model-value="languagePreference"
          :options="languageChoices"
          opens-up
          @update:model-value="setLanguage"
        />
        <SettingsSelect
          id="settings-theme"
          :label="t('theme')"
          :model-value="themePreference"
          :options="themeChoices"
          opens-up
          @update:model-value="setTheme"
        />
        <div class="sidebar-links">
          <a :href="GITHUB_REPO_URL" target="_blank" rel="noopener noreferrer">{{
            t('starGithub')
          }}</a>
          <a :href="installGuide" target="_blank" rel="noopener noreferrer">{{
            t('setupGuide')
          }}</a>
        </div>
      </div>
    </aside>

    <main class="main-content" :inert="welcomeOpen">
      <header class="page-header">
        <div>
          <p class="page-kicker">{{ currentGroup?.label }}</p>
          <h1 id="options-title" tabindex="-1">{{ currentSection.title }}</h1>
          <p>{{ currentSection.subtitle }}</p>
        </div>
        <div class="header-actions">
          <button class="secondary-button" type="button" @click="openWelcome">
            {{ t('welcomeOpenAgain') }}
          </button>
          <span class="status-pill" :class="connectionStatus" role="status">
            <i></i>{{ connectionLabel }}
          </span>
        </div>
      </header>

      <section
        v-if="connectionReason"
        class="connection-alert"
        role="region"
        :aria-label="t('connectionHelp')"
      >
        <div class="connection-alert-copy">
          <p role="status">{{ connectionReason }}</p>
          <code>{{ repairCommand }}</code>
        </div>
        <button class="secondary-button" type="button" @click="copyText(repairCommand)">
          {{ t('copyCommand') }}
        </button>
      </section>

      <div class="workspace-views" :data-direction="navigationDirection">
        <Transition
          name="workspace"
          @before-leave="setViewInert($event, true)"
          @before-enter="setViewInert($event, false)"
        >
          <section v-if="activeTab === 'overview'" key="overview" class="card-stack">
            <section class="card-stack" :aria-label="t('observability')">
              <div class="kpi-strip">
                <div class="kpi-card">
                  <span class="icon-tile lg accent" aria-hidden="true"><i-lucide-calendar /></span>
                  <div class="kpi-body">
                    <span class="kpi-value">{{ insights?.companionDays ?? 0 }}</span>
                    <small>{{ t('metricCompanionDays') }}</small>
                  </div>
                </div>
                <div class="kpi-card">
                  <span class="icon-tile lg success" aria-hidden="true"><i-lucide-flame /></span>
                  <div class="kpi-body">
                    <span class="kpi-value">{{ insights?.streakDays ?? 0 }}</span>
                    <small>{{ t('metricStreak') }}</small>
                  </div>
                </div>
                <div class="kpi-card">
                  <span class="icon-tile lg violet" aria-hidden="true"><i-lucide-clock /></span>
                  <div class="kpi-body">
                    <span class="kpi-value">
                      {{ savedDurationParts.value }}
                      <em v-if="savedDurationParts.unit" class="kpi-unit">{{
                        savedDurationParts.unit
                      }}</em>
                    </span>
                    <small>{{ t('metricTimeSaved') }}</small>
                  </div>
                </div>
                <div class="kpi-card">
                  <span class="icon-tile lg warning" aria-hidden="true"><i-lucide-box /></span>
                  <div class="kpi-body">
                    <span class="kpi-value">{{ insights?.activePluginsCount ?? 0 }}</span>
                    <small>{{ t('metricActivePlugins') }}</small>
                  </div>
                </div>
              </div>
              <div
                v-if="companionMilestone"
                class="milestone-rail"
                :class="{ complete: companionMilestone.allUnlocked }"
              >
                <span
                  class="icon-tile lg"
                  :class="companionMilestone.allUnlocked ? 'success' : 'accent'"
                  aria-hidden="true"
                >
                  <i-lucide-award v-if="companionMilestone.allUnlocked" />
                  <i-lucide-target v-else />
                </span>
                <div class="milestone-copy">
                  <span>{{ companionMilestone.label }}</span>
                  <svg
                    class="meter-bar"
                    viewBox="0 0 100 6"
                    preserveAspectRatio="none"
                    aria-hidden="true"
                  >
                    <rect class="meter-track" x="0" y="0" width="100" height="6" rx="3" />
                    <rect
                      class="meter-fill"
                      :class="{ success: companionMilestone.allUnlocked }"
                      x="0"
                      y="0"
                      :width="companionMilestone.percent"
                      height="6"
                      rx="3"
                    />
                  </svg>
                </div>
                <strong class="milestone-pct">{{ companionMilestone.percent }}%</strong>
              </div>
            </section>

            <InsightCharts :insights="insights" :loading="insightsLoading" />

            <section class="surface-card quick-card">
              <div class="card-heading">
                <div>
                  <h2>{{ t('cliSetup') }}</h2>
                </div>
                <a class="text-link" :href="installGuide" target="_blank" rel="noopener noreferrer">
                  INSTALL.md
                </a>
              </div>
              <ul class="command-list">
                <li v-for="entry in commands" :key="entry.command">
                  <div>
                    <span>{{ entry.name }}</span>
                    <code>{{ entry.command }}</code>
                  </div>
                  <button
                    class="icon-button"
                    :class="{ copied: copiedCommand === entry.command }"
                    type="button"
                    :aria-label="t('copyCommand')"
                    @click="copyCliCommand(entry.command)"
                  >
                    <Transition name="icon-swap" mode="out-in">
                      <i-lucide-check
                        v-if="copiedCommand === entry.command"
                        key="ok"
                        aria-hidden="true"
                      />
                      <i-lucide-copy v-else key="cp" aria-hidden="true" />
                    </Transition>
                  </button>
                </li>
              </ul>
            </section>
          </section>

          <div v-else-if="activeTab === 'control'" key="control" class="workbench">
            <div class="card-stack">
              <section id="agent-control-settings" class="surface-card">
                <div class="card-heading">
                  <div>
                    <h2>{{ t('agentControl') }}</h2>
                  </div>
                  <span class="status-pill" :class="agentControlEnabled ? 'online' : 'offline'">
                    <i></i>{{ agentControlEnabled ? t('runningBadge') : t('pausedBadge') }}
                  </span>
                </div>
                <p v-if="storageUnavailable" class="form-error" role="alert">
                  {{ t('storageUnavailable') }}
                  <button
                    class="text-button"
                    type="button"
                    :disabled="reading || saving"
                    @click="readSettings()"
                  >
                    {{ t('retry') }}
                  </button>
                </p>
                <div class="setting-row">
                  <div class="setting-copy">
                    <strong>{{ t('agentControl') }}</strong>
                    <p>
                      {{
                        persistentPaused
                          ? t('pausePersistent')
                          : sessionPaused
                            ? t('pausedSession')
                            : t('sessionControlDesc')
                      }}
                    </p>
                  </div>
                  <button
                    id="agent-control-toggle"
                    type="button"
                    class="toggle"
                    :class="{ on: agentControlEnabled }"
                    role="switch"
                    :aria-label="t('agentControl')"
                    :aria-checked="agentControlEnabled"
                    :disabled="reading || saving || storageUnavailable || persistentPaused"
                    @click="toggleAgentControl"
                  >
                    <span></span>
                  </button>
                </div>
                <div class="setting-row">
                  <div class="setting-copy">
                    <strong>{{ t('persistentPauseTitle') }}</strong>
                    <p>{{ t('persistentPauseDesc') }}</p>
                    <p v-if="invalidPause" class="form-error" role="alert">{{
                      t('invalidPause')
                    }}</p>
                  </div>
                  <button
                    id="persistent-pause-toggle"
                    type="button"
                    class="toggle"
                    :class="{ on: persistentPaused }"
                    role="switch"
                    :aria-label="t('persistentPauseTitle')"
                    :aria-checked="persistentPaused"
                    :disabled="reading || saving || storageUnavailable"
                    @click="togglePersistentPause"
                  >
                    <span></span>
                  </button>
                </div>
                <div class="setting-row">
                  <div class="setting-copy">
                    <div class="setting-title-row">
                      <strong>{{ t('agentCursorTitle') }}</strong>
                      <span
                        class="visual-chip cursor-preview"
                        :data-mode="cursorMode"
                        aria-hidden="true"
                      >
                        <i class="cursor-beacon"></i>
                        {{
                          cursorMode === 'off'
                            ? t('cursorPreviewOff')
                            : cursorMode === 'auto'
                              ? t('cursorPreviewAuto')
                              : t('cursorPreviewAlways')
                        }}
                      </span>
                    </div>
                    <p>{{ t('agentCursorDesc') }}</p>
                  </div>
                  <div class="segmented" role="group" :aria-label="t('agentCursorTitle')">
                    <span
                      class="segment-label"
                      :data-position="cursorMode"
                      aria-hidden="true"
                    ></span>
                    <button
                      v-for="option in ['off', 'auto', 'always'] as const"
                      :key="option"
                      type="button"
                      :aria-pressed="cursorMode === option"
                      :disabled="reading || saving || storageUnavailable"
                      @click="saveSegmentedSetting('agentCursorMode', option)"
                    >
                      {{
                        option === 'off'
                          ? t('cursorOff')
                          : option === 'auto'
                            ? t('cursorAuto')
                            : t('cursorAlways')
                      }}
                    </button>
                  </div>
                </div>
                <div class="setting-row">
                  <div class="setting-copy">
                    <div class="setting-title-row">
                      <strong>{{ t('windowModeTitle') }}</strong>
                      <span
                        class="visual-chip window-preview"
                        :data-mode="windowMode"
                        aria-hidden="true"
                      >
                        <span class="mini-chrome">
                          <i class="mini-pane a"></i>
                          <i class="mini-pane b"></i>
                        </span>
                        {{
                          windowMode === 'tab' ? t('windowPreviewTab') : t('windowPreviewWindow')
                        }}
                      </span>
                    </div>
                    <p>{{ t('windowModeDesc') }}</p>
                  </div>
                  <div class="segmented two" role="group" :aria-label="t('windowModeTitle')">
                    <span
                      class="segment-label"
                      :data-position="windowMode"
                      aria-hidden="true"
                    ></span>
                    <button
                      v-for="option in ['tab', 'window'] as const"
                      :key="option"
                      type="button"
                      :aria-pressed="windowMode === option"
                      :disabled="reading || saving || storageUnavailable"
                      @click="saveSegmentedSetting('agentWindowMode', option)"
                    >
                      {{ option === 'tab' ? t('windowTab') : t('windowWindow') }}
                    </button>
                  </div>
                </div>
                <div class="setting-row">
                  <div class="setting-copy">
                    <div class="setting-title-row">
                      <strong>{{ t('pureCoreTitle') }}</strong>
                      <span class="visual-chip" :class="{ accented: pureCore }">
                        {{ pureCore ? t('coreOnly') : t('fullSuite') }}
                      </span>
                    </div>
                    <p>{{ t('pureCoreDesc') }}</p>
                  </div>
                  <button
                    type="button"
                    class="toggle"
                    :class="{ on: pureCore }"
                    role="switch"
                    :aria-label="t('pureCoreTitle')"
                    :aria-checked="pureCore"
                    :disabled="savingPureCore || marketplaceLoading"
                    @click="togglePureCore"
                  >
                    <span></span>
                  </button>
                </div>
              </section>

              <form id="site-policy" class="surface-card" @submit.prevent="saveSitePolicy">
                <div class="card-heading">
                  <div>
                    <h2>{{ t('sitePolicyTitle') }}</h2>
                  </div>
                  <span class="status-pill" :class="savedPolicy ? 'online' : 'muted'">
                    <i></i>
                    {{
                      savedPolicy
                        ? savedPolicy.mode === 'allowlist'
                          ? t('policyAllowShort')
                          : t('policyBlockShort')
                        : t('off')
                    }}
                  </span>
                </div>
                <fieldset :disabled="reading || saving || storageUnavailable">
                  <p id="site-policy-help" class="policy-lead">{{ t('sitePolicyHelp') }}</p>
                  <p v-if="invalidPolicy" class="form-error" role="alert">{{
                    t('invalidPolicy')
                  }}</p>
                  <p v-else-if="!reading && !storageUnavailable" class="muted-copy">
                    {{
                      savedPolicy
                        ? t('policyActive', {
                            mode:
                              savedPolicy.mode === 'allowlist'
                                ? t('modeAllowlist')
                                : t('modeBlocklist'),
                            count: savedPolicy.hosts.length,
                          })
                        : t('policyOff')
                    }}
                  </p>
                  <div class="site-fields">
                    <div class="policy-top-bar">
                      <SettingsSelect
                        id="site-policy-mode"
                        v-model="policyMode"
                        :label="t('policyModeLabel')"
                        :options="policyChoices"
                        described-by="site-policy-help"
                        :disabled="reading || saving || storageUnavailable"
                      />
                      <div class="capacity-meter">
                        <div class="capacity-head">
                          <span>{{ t('hosts') }}</span>
                          <small class="host-count">{{
                            t('hostsCount', { count: hostCount })
                          }}</small>
                        </div>
                        <svg
                          class="meter-bar"
                          viewBox="0 0 100 5"
                          preserveAspectRatio="none"
                          aria-hidden="true"
                        >
                          <rect class="meter-track" x="0" y="0" width="100" height="5" rx="2.5" />
                          <rect
                            class="meter-fill"
                            :class="{ warn: hostCount >= 52 }"
                            x="0"
                            y="0"
                            :width="hostCapacityPercent"
                            height="5"
                            rx="2.5"
                          />
                        </svg>
                      </div>
                    </div>

                    <div class="editor-tabs" role="group" :aria-label="t('hosts')">
                      <button
                        type="button"
                        :aria-pressed="policyEditor === 'chips'"
                        @click="editPolicyAs('chips')"
                      >
                        {{ t('policyEditorChips') }}
                      </button>
                      <button
                        type="button"
                        :aria-pressed="policyEditor === 'bulk'"
                        @click="editPolicyAs('bulk')"
                      >
                        {{ t('policyEditorBulk') }}
                      </button>
                    </div>
                    <div v-if="policyEditor === 'chips'" class="host-chip-builder">
                      <div class="inline-field">
                        <input
                          v-model="newHostInput"
                          type="text"
                          spellcheck="false"
                          :aria-label="t('addHostPlaceholder')"
                          :placeholder="t('addHostPlaceholder')"
                          @keydown.enter.prevent="addHostChip"
                        />
                        <button
                          class="secondary-button"
                          type="button"
                          :disabled="!newHostInput.trim()"
                          @click="addHostChip"
                        >
                          <i-lucide-plus aria-hidden="true" />
                          {{ t('addHost') }}
                        </button>
                      </div>
                      <TransitionGroup
                        v-if="parsedHosts.length"
                        name="chip"
                        tag="div"
                        class="host-chips"
                      >
                        <span v-for="host in new Set(parsedHosts)" :key="host" class="host-chip">
                          <i-lucide-globe aria-hidden="true" />
                          <span>{{ host }}</span>
                          <button
                            type="button"
                            class="chip-remove"
                            :aria-label="t('removeHost', { host })"
                            @click="removeHostChip(host)"
                          >
                            <i-lucide-x aria-hidden="true" />
                          </button>
                        </span>
                      </TransitionGroup>
                    </div>

                    <template v-else>
                      <label for="site-policy-hosts">{{ t('rawHostList') }}</label>
                      <textarea
                        id="site-policy-hosts"
                        v-model="policyHosts"
                        aria-describedby="site-hosts-help"
                        rows="5"
                        maxlength="16384"
                        spellcheck="false"
                      ></textarea>
                    </template>
                    <small id="site-hosts-help">{{ t('hostsHelp') }}</small>
                  </div>
                </fieldset>
              </form>
            </div>
            <aside class="workbench-aside">
              <section class="surface-card control-summary" aria-labelledby="control-summary-title">
                <div class="card-heading">
                  <div class="section-label">
                    <span class="icon-tile accent" aria-hidden="true"
                      ><i-lucide-shield-check
                    /></span>
                    <h2 id="control-summary-title">{{ t('summaryRailTitle') }}</h2>
                  </div>
                </div>
                <dl class="aside-list">
                  <div class="aside-row">
                    <dt>{{ t('agentControl') }}</dt>
                    <dd>{{
                      reading || storageUnavailable
                        ? '—'
                        : agentControlEnabled
                          ? t('runningBadge')
                          : t('pausedBadge')
                    }}</dd>
                  </div>
                  <div class="aside-row">
                    <dt>{{ t('sitePolicyTitle') }}</dt>
                    <dd>{{
                      savedPolicy
                        ? t(
                            savedPolicy.mode === 'allowlist'
                              ? 'policyAllowShort'
                              : 'policyBlockShort',
                          )
                        : invalidPolicy || storageUnavailable || reading
                          ? '—'
                          : t('off')
                    }}</dd>
                  </div>
                  <div class="aside-row">
                    <dt>{{ t('hosts') }}</dt>
                    <dd>{{
                      reading || storageUnavailable || invalidPolicy
                        ? '—'
                        : (savedPolicy?.hosts.length ?? 0)
                    }}</dd>
                  </div>
                </dl>
                <div class="summary-actions" role="group" :aria-label="t('summaryRailActions')">
                  <p
                    class="muted-copy"
                    v-if="
                      !storageUnavailable &&
                      !reading &&
                      !invalidPolicy &&
                      !statusMessage &&
                      !settingsError
                    "
                  >
                    {{ policyDirty ? t('summaryPendingChanges') : t('summaryAllSaved') }}
                  </p>
                  <div class="site-actions">
                    <button
                      class="primary-button"
                      type="submit"
                      form="site-policy"
                      :disabled="reading || saving || storageUnavailable"
                    >
                      {{ t('savePolicy') }}
                    </button>
                    <button
                      id="site-policy-clear"
                      class="secondary-button"
                      type="button"
                      :disabled="
                        reading || saving || storageUnavailable || (!savedPolicy && !invalidPolicy)
                      "
                      @click="clearSitePolicy"
                    >
                      {{ t('turnOffPolicy') }}
                    </button>
                  </div>
                  <p v-if="statusMessage" class="form-success" role="status">{{ statusMessage }}</p>
                  <p v-if="settingsError" class="form-error" role="alert">{{ settingsError }}</p>
                </div>
              </section>
            </aside>
          </div>

          <LearningPanel v-else-if="activeTab === 'learning'" key="learning" />

          <section v-else-if="activeTab === 'marketplace'" key="marketplace" class="card-stack">
            <section class="surface-card mirror-banner">
              <div class="mirror-header">
                <span class="icon-tile lg accent" aria-hidden="true"><i-lucide-zap /></span>
                <div class="mirror-title-copy">
                  <div class="setting-title-row">
                    <h2>{{ t('chinaMirror') }}</h2>
                    <span class="status-pill" :class="mirrorEnabled ? 'online' : 'muted'">
                      <i></i>{{ mirrorEnabled ? t('mirrorActive') : t('mirrorStandby') }}
                    </span>
                  </div>
                  <p>{{ t('chinaMirrorDesc') }}</p>
                </div>
                <button
                  type="button"
                  class="toggle"
                  :class="{ on: mirrorEnabled }"
                  role="switch"
                  :aria-label="t('chinaMirror')"
                  :aria-checked="mirrorEnabled"
                  :disabled="savingMirror || marketplaceLoading"
                  @click="
                    mirrorEnabled = !mirrorEnabled;
                    saveMirrorPreferences();
                  "
                >
                  <span></span>
                </button>
              </div>
              <div
                class="disclosure"
                :data-open="mirrorEnabled || Boolean(customMirrorBase)"
                :inert="!mirrorEnabled && !customMirrorBase"
              >
                <div class="disclosure-inner">
                  <div class="mirror-drawer">
                    <label class="field-label" for="custom-mirror">{{ t('customMirror') }}</label>
                    <div class="inline-field">
                      <input
                        id="custom-mirror"
                        v-model="customMirrorBase"
                        type="url"
                        inputmode="url"
                        :placeholder="t('customMirrorPlaceholder')"
                        :disabled="savingMirror || !mirrorEnabled"
                      />
                      <button
                        class="secondary-button"
                        type="button"
                        :disabled="savingMirror || marketplaceLoading"
                        @click="saveMirrorPreferences"
                      >
                        {{ t('save') }}
                      </button>
                    </div>
                    <div class="mirror-pills">
                      <span v-for="mirror in mirrorChain" :key="mirror">{{ mirror }}</span>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            <section class="surface-card">
              <div class="card-heading">
                <div>
                  <h2>{{ t('marketplaceTitle') }}</h2>
                </div>
                <button
                  class="secondary-button"
                  type="button"
                  :aria-expanded="showImportPanel"
                  aria-controls="plugin-import-panel"
                  @click="showImportPanel = !showImportPanel"
                >
                  <i-lucide-plus aria-hidden="true" />
                  {{ t('customImport') }}
                </button>
              </div>

              <div
                id="plugin-import-panel"
                class="disclosure"
                :data-open="showImportPanel"
                :inert="!showImportPanel"
              >
                <div class="disclosure-inner">
                  <div class="import-panel">
                    <p>{{ t('customImportDesc') }}</p>
                    <label class="field-label" for="custom-plugin-json">{{
                      t('importJson')
                    }}</label>
                    <textarea
                      id="custom-plugin-json"
                      v-model="importText"
                      rows="7"
                      spellcheck="false"
                      :placeholder="t('importPlaceholder')"
                    ></textarea>
                    <div class="site-actions">
                      <button
                        class="primary-button"
                        type="button"
                        :disabled="importingPlugin || !importText.trim()"
                        @click="importPlugin"
                      >
                        {{ importingPlugin ? t('loading') : t('importPlugin') }}
                      </button>
                      <button
                        class="secondary-button"
                        type="button"
                        @click="showImportPanel = false"
                        >{{ t('cancel') }}</button
                      >
                    </div>
                  </div>
                </div>
              </div>

              <div class="market-toolbar">
                <div class="search-field" role="search">
                  <i-lucide-search aria-hidden="true" />
                  <input
                    ref="searchField"
                    v-model="searchQuery"
                    type="search"
                    :placeholder="t('searchPlugins')"
                    :aria-label="t('searchPlugins')"
                  />
                  <span class="search-clear-slot">
                    <Transition name="clear">
                      <button
                        v-if="searchQuery"
                        type="button"
                        class="search-clear"
                        :aria-label="t('clearSearch')"
                        @click="clearSearch"
                      >
                        <i-lucide-x aria-hidden="true" />
                      </button>
                    </Transition>
                  </span>
                </div>
                <div class="market-results">
                  <span class="plugin-count" role="status">{{
                    t('pluginsCount', { count: filteredPlugins.length })
                  }}</span>
                  <button
                    class="secondary-button small sort-toggle"
                    type="button"
                    :aria-pressed="installedFirst"
                    @click="installedFirst = !installedFirst"
                  >
                    <i-lucide-arrow-down-up aria-hidden="true" />{{
                      t('marketplaceInstalledFirst')
                    }}
                  </button>
                </div>
              </div>
              <div class="category-row" role="group" :aria-label="t('allCategories')">
                <button
                  v-for="category in categoryFilters"
                  :key="category.value"
                  type="button"
                  class="category-chip"
                  :aria-pressed="categoryFilter === category.value"
                  @click="categoryFilter = category.value"
                >
                  <CategoryGlyph :category="category.value" />
                  <span>{{ category.label }}</span>
                  <small>{{ categoryCounts[category.value] ?? 0 }}</small>
                </button>
              </div>

              <p v-if="marketplaceError" class="form-error" role="alert">{{ marketplaceError }}</p>
              <p v-if="marketplaceLoading" class="muted-copy">{{ t('loading') }}</p>
              <div v-else-if="!filteredPlugins.length" class="empty-state">{{
                t('noPlugins')
              }}</div>
              <div v-else class="plugin-grid">
                <article
                  v-for="plugin in filteredPlugins"
                  :key="plugin.id"
                  class="plugin-card"
                  :class="{ installed: plugin.installed, active: plugin.active }"
                >
                  <div class="plugin-head">
                    <CategoryGlyph class="icon-tile lg" :category="plugin.category" />
                    <div class="plugin-title-stack">
                      <h3>{{ pluginDisplayName(plugin) }}</h3>
                      <span class="plugin-meta"
                        >{{
                          t(plugin.category === 'custom' ? 'pluginSourceCustom' : plugin.category)
                        }}
                        · v{{ plugin.version }}</span
                      >
                    </div>
                    <span
                      v-if="plugin.installed"
                      class="plugin-status"
                      :class="{ active: plugin.active }"
                    >
                      <i v-if="plugin.active"></i>{{ pluginStatus(plugin) }}
                    </span>
                  </div>
                  <p class="plugin-desc">{{ pluginDescription(plugin) }}</p>
                  <div v-if="plugin.domains.length" class="domain-pills">
                    <span v-for="domain in plugin.domains.slice(0, 4)" :key="domain">{{
                      domain
                    }}</span>
                    <details v-if="plugin.domains.length > 4" class="extra-domains">
                      <summary>{{
                        t('pluginDomainsMore', { count: plugin.domains.length - 4 })
                      }}</summary>
                      <div class="domain-pills">
                        <span v-for="domain in plugin.domains.slice(4)" :key="domain">{{
                          domain
                        }}</span>
                      </div>
                    </details>
                  </div>
                  <div class="plugin-actions">
                    <button
                      v-if="!plugin.installed"
                      class="primary-button small"
                      type="button"
                      :disabled="marketplaceBusy === plugin.id"
                      @click="installPlugin(plugin)"
                    >
                      {{ t('pluginInstall') }}
                    </button>
                    <button
                      v-else
                      class="secondary-button small"
                      type="button"
                      :disabled="marketplaceBusy === plugin.id"
                      @click="togglePlugin(plugin)"
                    >
                      {{ plugin.active ? t('pluginDisable') : t('pluginEnable') }}
                    </button>
                    <button
                      v-if="plugin.installed"
                      class="text-button danger small"
                      type="button"
                      :disabled="marketplaceBusy === plugin.id"
                      @click="uninstallPlugin(plugin)"
                    >
                      {{ t('pluginUninstall') }}
                    </button>
                    <span class="plugin-source">{{ pluginSource(plugin) }}</span>
                  </div>
                </article>
              </div>
            </section>
          </section>

          <section v-else-if="activeTab === 'backup'" key="backup" class="backup-grid">
            <section class="surface-card">
              <div class="card-heading">
                <div>
                  <h2>{{ t('backupExportTitle') }}</h2>
                </div>
                <span class="visual-chip accented">JSON · v1</span>
              </div>
              <div class="snapshot-manifest" aria-hidden="true">
                <div class="manifest-item"
                  ><i-lucide-sliders-horizontal /><span>{{ t('snapshotSettings') }}</span></div
                >
                <div class="manifest-item"
                  ><i-lucide-shield-check /><span>{{ t('snapshotPolicy') }}</span></div
                >
                <div class="manifest-item"
                  ><i-lucide-box /><span>{{ t('snapshotSkills') }}</span></div
                >
                <div class="manifest-item"
                  ><i-lucide-layers /><span>{{ t('snapshotRecipes') }}</span></div
                >
              </div>
              <div class="backup-shield-note">
                <i-lucide-shield aria-hidden="true" />
                <span>{{ t('snapshotSanitized') }}</span>
              </div>
              <button
                class="primary-button"
                type="button"
                :disabled="backupBusy"
                @click="exportBackup"
              >
                <i-lucide-download aria-hidden="true" />
                {{ backupBusy ? t('loading') : t('exportSnapshot') }}
              </button>
            </section>

            <section class="surface-card">
              <div class="card-heading">
                <div>
                  <h2>{{ t('backupImportTitle') }}</h2>
                </div>
              </div>
              <div
                class="file-drop"
                :class="{ active: dragActive }"
                @dragover.prevent="dragActive = true"
                @dragleave.prevent="dragActive = false"
                @drop.prevent="handleDrop"
                @click="backupInput?.click()"
              >
                <span class="drop-icon-circle" aria-hidden="true">
                  <i-lucide-upload />
                </span>
                <strong>{{ t('dropFile') }}</strong>
                <span>{{ t('dropFileHint') }}</span>
                <button
                  class="secondary-button small"
                  type="button"
                  @click.stop="backupInput?.click()"
                  >{{ t('chooseFile') }}</button
                >
                <input
                  ref="backupInput"
                  type="file"
                  accept=".json,application/json"
                  hidden
                  @change="handleFileInput"
                />
              </div>
              <p v-if="backupFileName" class="selected-file">{{ backupFileName }}</p>
              <div class="site-actions">
                <button
                  class="secondary-button"
                  type="button"
                  :disabled="backupBusy || !backupText"
                  @click="previewBackup"
                >
                  {{ t('previewBackup') }}
                </button>
                <button
                  class="primary-button"
                  type="button"
                  :disabled="backupBusy || !backupPreview?.valid"
                  @click="confirmBackupImport"
                >
                  {{ t('confirmImport') }}
                </button>
              </div>
              <Transition name="tooltip">
                <div v-if="backupPreview" class="kv-grid preview-grid">
                  <div
                    ><span>{{ t('backupFormat') }}</span
                    ><strong>{{ backupPreview.appVersion }}</strong></div
                  >
                  <div
                    ><span>{{ t('exportedAt') }}</span
                    ><strong>{{ formatEventTime(backupPreview.exportedAt) }}</strong></div
                  >
                  <div
                    ><span>{{ t('settingsCount') }}</span
                    ><strong>{{ backupPreview.settingsCount }}</strong></div
                  >
                  <div
                    ><span>{{ t('customSkills') }}</span
                    ><strong>{{ backupPreview.customSkillIds.length }}</strong></div
                  >
                  <div
                    ><span>{{ t('customRecipes') }}</span
                    ><strong>{{ backupPreview.customRecipeIds.length }}</strong></div
                  >
                  <div
                    ><span>{{ t('hasSitePolicy') }}</span
                    ><strong>{{ backupPreview.hasSitePolicy ? t('on') : t('off') }}</strong></div
                  >
                </div>
              </Transition>
              <p v-if="backupNotice" class="muted-copy" role="status">{{ backupNotice }}</p>
              <ul v-if="backupResult?.warnings.length" class="warning-list">
                <li v-for="warning in backupResult.warnings" :key="warning">{{ warning }}</li>
              </ul>
            </section>
          </section>

          <section v-else key="diagnostics" class="card-stack">
            <section class="surface-card">
              <div class="card-heading">
                <div>
                  <h2>{{ t('hostStatus') }}</h2>
                </div>
                <div class="inline-actions">
                  <button
                    class="primary-button small"
                    type="button"
                    :disabled="doctorLoading || diagnosticsLoading || cleaningCache"
                    @click="runDoctor"
                  >
                    <i-lucide-stethoscope aria-hidden="true" />
                    {{ doctorLoading ? t('doctorRunning') : t('runDoctor') }}
                  </button>
                  <button
                    class="secondary-button small"
                    type="button"
                    :disabled="doctorLoading || diagnosticsLoading || cleaningCache"
                    @click="loadDiagnostics"
                  >
                    <i-lucide-refresh-cw aria-hidden="true" />
                    {{ t('refreshDiagnostics') }}
                  </button>
                </div>
              </div>
              <div class="kv-grid" :aria-busy="diagnosticsLoading || doctorLoading">
                <div
                  ><span>{{ t('cliVersion') }}</span
                  ><strong>{{ diagnostics?.cliVersion ?? '—' }}</strong></div
                >
                <div
                  ><span>{{ t('port') }}</span
                  ><strong>{{ diagnostics?.port || '—' }}</strong></div
                >
                <div
                  ><span>{{ t('pid') }}</span
                  ><strong>{{ diagnostics?.pid || '—' }}</strong></div
                >
                <div
                  ><span>{{ t('instanceId') }}</span
                  ><strong>{{ diagnostics?.instanceId ?? '—' }}</strong></div
                >
                <div
                  ><span>{{ t('buildId') }}</span
                  ><strong>{{ diagnostics?.extensionBuildId ?? '—' }}</strong></div
                >
                <div
                  ><span>{{ t('extensionVersion') }}</span
                  ><strong>{{ diagnostics?.extensionVersion ?? '—' }}</strong></div
                >
                <div>
                  <span>{{ t('hostRunning') }}</span>
                  <strong class="diag-state" :class="diagnostics?.hostRunning ? 'ok' : 'off'">
                    <i></i>{{ diagnostics?.hostRunning ? t('on') : t('off') }}
                  </strong>
                </div>
                <div>
                  <span>{{ t('extensionConnected') }}</span>
                  <strong
                    class="diag-state"
                    :class="diagnostics?.extensionConnected ? 'ok' : 'off'"
                  >
                    <i></i>{{ diagnostics?.extensionConnected ? t('on') : t('off') }}
                  </strong>
                </div>
              </div>
              <p
                v-if="diagnosticsNotice"
                :class="diagnosticsFailed ? 'form-error' : 'form-success'"
                :role="diagnosticsFailed ? 'alert' : 'status'"
                >{{ diagnosticsNotice }}</p
              >
              <div
                v-if="doctorLoading || doctorData"
                class="doctor-scan"
                :class="{ scanning: doctorLoading }"
              >
                <p v-if="doctorLoading" class="muted-copy" role="status">{{
                  t('doctorScanRunning')
                }}</p>
                <details v-if="doctorData" class="doctor-report">
                  <summary>{{ t('doctorReportTitle') }}</summary>
                  <pre class="doctor-output">{{ JSON.stringify(doctorData, null, 2) }}</pre>
                </details>
              </div>
            </section>

            <div class="diagnostic-columns">
              <section class="surface-card">
                <div class="card-heading">
                  <div>
                    <h2>{{ t('recentEvents') }}</h2>
                  </div>
                  <span v-if="diagnostics?.events.length" class="panel-chip">
                    {{ t('eventsShown', { count: Math.min(12, diagnostics.events.length) }) }}
                  </span>
                </div>
                <div v-if="diagnostics?.events.length" class="event-list">
                  <div
                    v-for="event in diagnostics.events.slice(-12).reverse()"
                    :key="event.ts + event.type"
                    class="event-row"
                  >
                    <span class="event-dot" :class="{ ok: event.ok }" aria-hidden="true"></span>
                    <div class="event-body">
                      <div class="event-main">
                        <strong>{{ event.command || event.type }}</strong>
                        <span class="event-time">{{ formatEventTime(event.ts) }}</span>
                      </div>
                      <small>{{ event.status || event.code || event.domain || event.type }}</small>
                    </div>
                    <span class="event-result" :class="{ ok: event.ok }">{{
                      event.ok ? t('successes') : t('status')
                    }}</span>
                  </div>
                </div>
                <p v-else class="muted-copy">{{ t('noEvents') }}</p>
              </section>

              <section class="surface-card">
                <div class="card-heading">
                  <div>
                    <h2>{{ t('outCache') }}</h2>
                  </div>
                  <strong class="cache-size-badge">{{
                    formatBytes(diagnostics?.outCache.totalBytes ?? 0)
                  }}</strong>
                </div>
                <svg
                  class="meter-bar cache-meter"
                  viewBox="0 0 100 6"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  <rect class="meter-track" x="0" y="0" width="100" height="6" rx="3" />
                  <rect
                    class="meter-fill"
                    x="0"
                    y="0"
                    :width="cacheFillPercent"
                    height="6"
                    rx="3"
                  />
                </svg>
                <div class="kv-grid cache-card">
                  <div
                    ><span>{{ t('cacheLocation') }}</span
                    ><code>{{ diagnostics?.outCache.directory ?? '~/.browserpaw/out' }}</code></div
                  >
                  <div
                    ><span>{{ t('cacheBuckets') }}</span
                    ><strong>{{ diagnostics?.outCache.bucketCount ?? 0 }}</strong></div
                  >
                  <div
                    ><span>{{ t('activeBuckets') }}</span
                    ><strong>{{ diagnostics?.outCache.activeTaskBuckets ?? 0 }}</strong></div
                  >
                </div>
                <button
                  class="secondary-button"
                  type="button"
                  :disabled="cleaningCache || doctorLoading || diagnosticsLoading"
                  @click="cleanOutCache"
                >
                  <i-lucide-trash-2 aria-hidden="true" />
                  {{ cleaningCache ? t('loading') : t('cleanCache') }}
                </button>
              </section>
            </div>
          </section>
        </Transition>
      </div>
    </main>

    <Transition name="toast">
      <div v-if="toast" class="toast" role="status">{{ toast }}</div>
    </Transition>

    <WelcomeModal
      :open="welcomeOpen"
      :connection-status="connectionStatus"
      @close="closeWelcome"
      @complete="handleWelcomeComplete"
    />
  </div>
</template>
