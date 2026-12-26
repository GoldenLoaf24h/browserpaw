import {
  computed,
  inject,
  nextTick,
  onMounted,
  onUnmounted,
  provide,
  ref,
  watch,
  type InjectionKey,
} from 'vue';
import { GITHUB_REPO_URL } from 'chrome-mcp-shared';
import type {
  BackupImportResult,
  BackupPreviewPayload,
  BrowserPawBackupBundle,
  ChromeProfileEntry,
  CleanOutResultPayload,
  DiagnosticsSummaryPayload,
  InsightsPayload,
  MarketplaceCategory,
  MarketplaceImportPreviewPayload,
  MarketplaceMutationPayload,
  MarketplacePluginView,
  MarketplaceSourceLabel,
  MarketplaceStatePayload,
  NativePreferences,
  SearchCoreApiProvider,
  SearchCoreConfigView,
  SearchCoreProviderName,
  SearchCoreResponse,
  XiaohongshuQrHandoffUserSurface,
} from 'chrome-mcp-shared';
import { normalizeAgentSitePolicy } from '@/common/agent-policy';
import { useConnectionStatus } from '@/common/connection-status';
import { callManagement } from '@/common/management-client';
import { formatDuration } from '@/common/i18n';
import type { SelectSwatch } from '../components/select-types';
import { useOptionsI18n } from '../i18n';
import { groupPlugins, pluginSite, pluginSourceLabel } from '../plugin-sites';

export type TabId = 'overview' | 'control' | 'learning' | 'marketplace' | 'backup' | 'diagnostics';
export type MarketplaceView = 'discover' | 'installed';
export type MarketplaceSourceFilter = 'all' | 'official' | 'learned' | 'custom' | 'third-party';
export type CombinedSearchIntent = 'auto' | 'research' | 'site' | 'url';

export interface LocalManagementStatusView {
  listenHost: string;
  port: number | null;
  manageUrl: string | null;
  remoteTransportEnabled: false;
  remoteTransportInterface: string;
  tokenRequired: boolean;
}

export interface SelectedChromeProfileView {
  profileDirectory: string;
  profileName: string;
  updatedAt: string;
}

export interface CombinedSearchOutput {
  ok?: boolean;
  selectedPath?: 'native_http' | 'search_core' | 'site_plugin' | 'browser_escalation';
  durationMs?: number;
  partial?: boolean;
  cached?: boolean;
  staleAgeMs?: number;
  pages?: Array<{
    title?: string;
    finalUrl: string;
    content: string;
    depth: number;
    chars: number;
    truncated: boolean;
  }>;
  failures?: Array<{ code: string }>;
  stopReason?: string;
  attemptedSources?: SearchCoreResponse['attemptedSources'];
  pluginResult?: { pluginId: string; capability: string; domain: string; coverage: string };
  citations?: SearchCoreResponse['citations'];
  providersUsed?: string[];
  pluginCapabilityUsed?: { pluginId: string; capability: string; domain: string; coverage: string };
  results?: SearchCoreResponse['results'];
  searchResult?: SearchCoreResponse;
  url?: string;
  title?: string;
  content?: string;
  coverage?: string;
  error?: string;
  recoveryCommand?: string;
  escalation?: {
    recommended: true;
    reason: string;
    code?: string;
    suggestedCommand?: string;
  };
}

type NavGroupId = 'insights' | 'control' | 'ecosystem';

export type OptionsCenterContext = ReturnType<typeof createOptionsCenter>;

const optionsCenterKey: InjectionKey<OptionsCenterContext> = Symbol('options-center');

function createOptionsCenter() {
  const { t, language, languagePreference, themePreference, setLanguage, setTheme } =
    useOptionsI18n();
  const {
    status: connectionStatus,
    reason: connectionReason,
    repairCommand,
  } = useConnectionStatus();
  const manifest = chrome.runtime.getManifest();
  const version = manifest.version_name ?? manifest.version;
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
    readonly {
      value: 'auto' | 'zh-CN' | 'en';
      label: string;
      swatch: SelectSwatch;
      badge: string;
    }[]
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
  const searchCoreConfig = ref<SearchCoreConfigView | null>(null);
  const searchCoreLoading = ref(false);
  const searchCoreError = ref('');
  const localManagementStatus = ref<LocalManagementStatusView | null>(null);
  const combinedSearchQuery = ref('');
  const combinedSearchIntent = ref<CombinedSearchIntent>('auto');
  const combinedSearchSite = ref('');
  const researchDomain = ref('');
  const crawlPages = ref(1);
  const combinedSearchRunning = ref(false);
  const combinedSearchCancelled = ref(false);
  const combinedSearchError = ref('');
  const combinedSearchResult = ref<CombinedSearchOutput | null>(null);
  let combinedSearchSeq = 0;
  let activeSearchId: string | undefined;
  watch(
    [combinedSearchQuery, combinedSearchIntent, combinedSearchSite, researchDomain, crawlPages],
    () => {
      if (combinedSearchRunning.value) cancelCombinedSearch();
      combinedSearchCancelled.value = false;
      combinedSearchError.value = '';
      combinedSearchResult.value = null;
    },
    { flush: 'sync' },
  );
  const chromeProfiles = ref<ChromeProfileEntry[]>([]);
  const selectedProfiles = ref<Record<string, SelectedChromeProfileView>>({});
  const profilesLoading = ref(false);
  const profilesSaving = ref(false);
  const profilesError = ref('');
  const xhsHandoff = ref<XiaohongshuQrHandoffUserSurface | null>(null);
  const xhsHandoffLoading = ref(false);
  const marketplace = ref<MarketplaceStatePayload | null>(null);
  const marketplaceLoading = ref(false);
  const refreshingCatalog = ref(false);
  const marketplaceBusy = ref('');
  const marketplaceError = ref('');
  const marketplaceRecoveryCommand = ref('');
  const mirrorEnabled = ref(false);
  const customMirrorBase = ref('');
  const savingMirror = ref(false);
  const searchQuery = ref('');
  const searchField = ref<HTMLInputElement>();
  const installedFirst = ref(false);
  const categoryFilter = ref<'all' | MarketplaceCategory>('all');
  const marketplaceView = ref<MarketplaceView>('discover');
  const marketplaceNavExpanded = ref(false);
  const sourceFilter = ref<MarketplaceSourceFilter>('all');
  const showImportPanel = ref(false);
  const importText = ref('');
  const importGithubUrl = ref('');
  const importPreview = ref<MarketplaceImportPreviewPayload | null>(null);
  const previewingImport = ref(false);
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
    ],
  );
  const categoryCounts = computed<Record<string, number>>(() => {
    const plugins = marketplace.value?.plugins ?? [];
    const scoped =
      marketplaceView.value === 'installed'
        ? plugins.filter((plugin) => plugin.installed)
        : plugins;
    const groups = groupPlugins(scoped.filter(matchesSourceFilter));
    const counts: Record<string, number> = { all: groups.length };
    for (const group of groups) {
      for (const category of new Set(group.plugins.map((plugin) => plugin.category))) {
        counts[category] = (counts[category] ?? 0) + 1;
      }
    }
    return counts;
  });

  function matchesSourceFilter(plugin: MarketplacePluginView): boolean {
    if (sourceFilter.value === 'all') return true;
    const label: MarketplaceSourceLabel = pluginSourceLabel(plugin);
    if (sourceFilter.value === 'official') return label === 'official';
    if (sourceFilter.value === 'learned') return label === 'learned';
    if (sourceFilter.value === 'custom') return label === 'custom';
    return label === 'reviewed-third-party' || label === 'imported-third-party';
  }

  const installedPluginCount = computed(
    () => (marketplace.value?.plugins ?? []).filter((plugin) => plugin.installed).length,
  );

  const featuredSites = computed(() => {
    const plugins = (marketplace.value?.plugins ?? []).filter(matchesSourceFilter);
    return groupPlugins(plugins)
      .filter((site) => site.plugins.some((plugin) => plugin.featured))
      .slice(0, 4);
  });

  const filteredPlugins = computed(() => {
    const plugins = marketplace.value?.plugins ?? [];
    const query = searchQuery.value.trim().toLowerCase();
    const matches = plugins.filter((plugin) => {
      if (marketplaceView.value === 'installed' && !plugin.installed) return false;
      if (!matchesSourceFilter(plugin)) return false;
      if (categoryFilter.value !== 'all' && plugin.category !== categoryFilter.value) return false;
      if (!query) return true;
      const site = pluginSite(plugin);
      return [
        site.name,
        site.nameZh,
        plugin.id,
        plugin.name,
        plugin.nameZh,
        plugin.description,
        plugin.descriptionZh,
        plugin.author ?? '',
        ...plugin.domains,
      ]
        .join(' ')
        .toLowerCase()
        .includes(query);
    });
    const groups = groupPlugins(matches);
    return installedFirst.value
      ? groups.sort(
          (left, right) =>
            Number(right.plugins.some((item) => item.installed)) -
            Number(left.plugins.some((item) => item.installed)),
        )
      : groups;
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
  const hostCapacityPercent = computed(() =>
    Math.min(100, Math.round((hostCount.value / 64) * 100)),
  );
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
    if (activeTab.value === 'marketplace' && marketplace.value) void refreshCatalog();
  }

  async function refreshCatalog(force = false) {
    if (refreshingCatalog.value || marketplaceLoading.value || !marketplace.value) return;
    refreshingCatalog.value = true;
    const response = await callManagement<{
      state: MarketplaceStatePayload;
      stale: boolean;
      staleFeeds?: Array<'official' | 'community'>;
    }>('marketplace_refresh', { force });
    refreshingCatalog.value = false;
    if (response.ok && response.data) {
      marketplace.value = {
        ...marketplace.value,
        plugins: response.data.state.plugins,
        catalogUpdatedAt: response.data.state.catalogUpdatedAt,
      };
    }
    if (!force) return;
    const data = response.ok && response.data;
    if (!data || !data.stale) notify(t(data ? 'catalogUpdated' : 'catalogOffline'));
    else if (data.staleFeeds?.length === 1) {
      notify(
        t(data.staleFeeds[0] === 'community' ? 'catalogOfficialOnly' : 'catalogCommunityOnly'),
      );
    } else notify(t('catalogOffline'));
  }

  async function runPluginAction(
    action: 'marketplace_install' | 'marketplace_toggle' | 'marketplace_uninstall',
    plugin: MarketplacePluginView,
    enabled?: boolean,
  ) {
    marketplaceBusy.value = plugin.id;
    marketplaceError.value = '';
    marketplaceRecoveryCommand.value = '';
    const params: Record<string, unknown> = { id: plugin.id };
    if (action === 'marketplace_install' && plugin.sha256) params.sha256 = plugin.sha256;
    if (enabled !== undefined) params.enabled = enabled;
    const response = await callManagement<MarketplaceMutationPayload>(action, params);
    if (response.ok && response.data) {
      applyMarketplaceState(response.data.state);
      const removed = response.data.removed;
      const clearedLearnedTotal = removed
        ? removed.clearedLearningSites +
          removed.clearedLearningTraces +
          removed.clearedLearningSuggestions
        : 0;
      notify(
        action === 'marketplace_install'
          ? t('pluginInstalled')
          : action === 'marketplace_uninstall'
            ? clearedLearnedTotal > 0
              ? t('pluginRemovedWithLearned', { records: clearedLearnedTotal })
              : t('pluginRemoved')
            : enabled
              ? t('pluginActive')
              : t('pluginDisabled'),
      );
      void loadInsights();
    } else {
      marketplaceError.value = responseError(response, t('installFailed'));
      if (action === 'marketplace_uninstall')
        marketplaceRecoveryCommand.value = `browserpaw plugin uninstall ${plugin.id} --yes`;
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

  async function activateLearnedCapability(plugin: MarketplacePluginView) {
    marketplaceBusy.value = plugin.id;
    marketplaceError.value = '';
    marketplaceRecoveryCommand.value = '';
    const kind = plugin.sourceType === 'recipe' ? 'recipe' : 'skill';
    const response = await callManagement<{ state?: MarketplaceStatePayload }>(
      'learning.activate',
      { id: plugin.id, kind },
    );
    if (response.ok && response.data?.state) {
      applyMarketplaceState(response.data.state);
      notify(t('learningActivatedNotice', { id: plugin.id }));
      void loadInsights();
    } else {
      marketplaceError.value = responseError(response, t('managementFailed'));
      if (response.code === 'verification_required') {
        marketplaceRecoveryCommand.value =
          kind === 'recipe'
            ? `browserpaw recipe validate ${plugin.id}`
            : `browserpaw skill test ${plugin.id}`;
      }
    }
    marketplaceBusy.value = '';
  }

  async function rollbackLearnedCapability(plugin: MarketplacePluginView) {
    marketplaceBusy.value = plugin.id;
    marketplaceError.value = '';
    marketplaceRecoveryCommand.value = '';
    const kind = plugin.sourceType === 'recipe' ? 'recipe' : 'skill';
    const response = await callManagement<{ state?: MarketplaceStatePayload }>(
      'learning.rollback',
      { id: plugin.id, kind },
    );
    if (response.ok && response.data?.state) {
      applyMarketplaceState(response.data.state);
      notify(t('learningRolledBackNotice', { id: plugin.id }));
      void loadInsights();
    } else {
      marketplaceError.value = responseError(response, t('managementFailed'));
    }
    marketplaceBusy.value = '';
  }

  function clearImportPreview() {
    importPreview.value = null;
  }

  async function previewImportPlugin() {
    if (previewingImport.value) return;
    const githubUrl = importGithubUrl.value.trim();
    const jsonText = importText.value.trim();
    if (!githubUrl && !jsonText) return;
    previewingImport.value = true;
    marketplaceError.value = '';
    const params = githubUrl ? { githubUrl } : { jsonText };
    const response = await callManagement<MarketplaceImportPreviewPayload>(
      'marketplace_preview_import',
      params,
    );
    if (githubUrl !== importGithubUrl.value.trim() || jsonText !== importText.value.trim()) {
      previewingImport.value = false;
      return;
    }
    if (response.ok && response.data) {
      importPreview.value = response.data;
    } else {
      importPreview.value = null;
      marketplaceError.value = responseError(response, t('importFailed'));
    }
    previewingImport.value = false;
  }

  async function importPlugin() {
    const githubUrl = importGithubUrl.value.trim();
    const jsonText = importText.value.trim();
    if ((!githubUrl && !jsonText) || importingPlugin.value || !importPreview.value?.sha256) return;
    importingPlugin.value = true;
    marketplaceError.value = '';
    const params: Record<string, unknown> = githubUrl ? { githubUrl } : { jsonText };
    params.expectedSha256 = importPreview.value.sha256;
    const response = await callManagement<MarketplaceMutationPayload>('marketplace_import', params);
    if (response.ok && response.data) {
      applyMarketplaceState(response.data.state);
      importText.value = '';
      importGithubUrl.value = '';
      importPreview.value = null;
      showImportPanel.value = false;
      notify(t('importSuccess'));
      void loadInsights();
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

  function handleStorageChange(
    changes: Record<string, chrome.storage.StorageChange>,
    area: string,
  ) {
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
    const label = pluginSourceLabel(plugin);
    if (label === 'official') return t('sourceLabelOfficial');
    if (label === 'learned') return t('sourceLabelLearned');
    if (label === 'custom') return t('sourceLabelCustom');
    if (label === 'reviewed-third-party') return t('sourceLabelReviewedThirdParty');
    return t('sourceLabelImportedThirdParty');
  }

  async function loadSearchCoreConfig() {
    searchCoreLoading.value = true;
    searchCoreError.value = '';
    const configRes = await callManagement<SearchCoreConfigView>('search_config_get');
    if (configRes.ok && configRes.data) {
      searchCoreConfig.value = configRes.data;
      if (configRes.data.localManagement) {
        localManagementStatus.value = {
          listenHost: configRes.data.localManagement.listenHost,
          port: localManagementStatus.value?.port ?? null,
          manageUrl: localManagementStatus.value?.manageUrl ?? null,
          remoteTransportEnabled: configRes.data.localManagement.remoteTransportEnabled,
          remoteTransportInterface: configRes.data.localManagement.remoteTransportInterface,
          tokenRequired: true,
        };
      }
    } else {
      searchCoreError.value = responseError(configRes, t('settingSaveFailed'));
      const statusRes = await callManagement<LocalManagementStatusView>('local_management_status');
      if (statusRes.ok && statusRes.data) {
        localManagementStatus.value = statusRes.data;
      }
    }
    searchCoreLoading.value = false;
  }

  async function toggleSearchProvider(provider: SearchCoreProviderName, enabled: boolean) {
    searchCoreError.value = '';
    const response = await callManagement<SearchCoreConfigView>('search_provider_set', {
      provider,
      enabled,
    });
    if (response.ok && response.data) {
      searchCoreConfig.value = response.data;
      notify(t('settingsSaved'));
    } else {
      searchCoreError.value = responseError(response, t('settingSaveFailed'));
    }
  }

  async function addSearchApiKey(
    provider: SearchCoreApiProvider,
    label: string,
    secret: string,
  ): Promise<boolean> {
    searchCoreError.value = '';
    const response = await callManagement<{ config: SearchCoreConfigView }>('search_key_add', {
      provider,
      label,
      secret,
    });
    if (response.ok && response.data?.config) {
      searchCoreConfig.value = response.data.config;
      notify(t('searchHubKeyAdded'));
      return true;
    }
    searchCoreError.value = responseError(response, t('settingSaveFailed'));
    return false;
  }

  async function toggleSearchApiKey(keyId: string, enabled: boolean) {
    searchCoreError.value = '';
    const response = await callManagement<{ config: SearchCoreConfigView }>('search_key_toggle', {
      id: keyId,
      enabled,
    });
    if (response.ok && response.data?.config) {
      searchCoreConfig.value = response.data.config;
      notify(t('settingsSaved'));
    } else {
      searchCoreError.value = responseError(response, t('settingSaveFailed'));
    }
  }

  async function removeSearchApiKey(keyId: string) {
    searchCoreError.value = '';
    const response = await callManagement<{ config: SearchCoreConfigView }>('search_key_remove', {
      id: keyId,
    });
    if (response.ok && response.data?.config) {
      searchCoreConfig.value = response.data.config;
      notify(t('searchHubKeyRemoved'));
    } else {
      searchCoreError.value = responseError(response, t('settingSaveFailed'));
    }
  }

  async function resetSearchProvider(provider: SearchCoreApiProvider) {
    searchCoreError.value = '';
    const response = await callManagement<{ config: SearchCoreConfigView }>(
      'search_provider_reset',
      { provider, confirm: true },
    );
    if (response.ok && response.data?.config) {
      searchCoreConfig.value = response.data.config;
      notify(t('settingsSaved'));
    } else {
      searchCoreError.value = responseError(response, t('settingSaveFailed'));
    }
  }

  async function setAutoAddResearchPlugins(enabled: boolean) {
    searchCoreError.value = '';
    const response = await callManagement<SearchCoreConfigView>('search_config_set', {
      autoAddResearchPlugins: enabled,
    });
    if (response.ok && response.data) {
      searchCoreConfig.value = response.data;
      notify(t('settingsSaved'));
    } else {
      searchCoreError.value = responseError(response, t('settingSaveFailed'));
    }
  }

  async function toggleResearchPlugin(pluginId: string, enabled: boolean) {
    searchCoreError.value = '';
    const response = await callManagement<SearchCoreConfigView>('search_config_set', {
      togglePluginId: pluginId,
      togglePluginEnabled: enabled,
    });
    if (response.ok && response.data) {
      searchCoreConfig.value = response.data;
      if (marketplace.value) {
        marketplace.value = {
          ...marketplace.value,
          plugins: marketplace.value.plugins.map((item) =>
            item.id === pluginId ? { ...item, researchEnabled: enabled } : item,
          ),
        };
      }
      notify(t('settingsSaved'));
    } else {
      searchCoreError.value = responseError(response, t('settingSaveFailed'));
    }
  }

  async function runCombinedSearch() {
    return executeCombinedSearch(false);
  }

  async function refreshCombinedSearch() {
    return executeCombinedSearch(true);
  }

  async function executeCombinedSearch(noCache: boolean) {
    const query = combinedSearchQuery.value.trim();
    if (!query || combinedSearchRunning.value) return;
    const searchId = crypto.randomUUID();
    activeSearchId = searchId;
    const seq = ++combinedSearchSeq;
    combinedSearchRunning.value = true;
    combinedSearchCancelled.value = false;
    combinedSearchError.value = '';

    const intent = combinedSearchIntent.value;
    const site =
      intent === 'site'
        ? combinedSearchSite.value.trim()
        : intent === 'research'
          ? researchDomain.value.trim()
          : undefined;
    const crawl = intent === 'url' && crawlPages.value > 1 ? crawlPages.value : undefined;
    const isUrlLike = /^https?:\/\//i.test(query);
    const useWebfetch = intent !== 'research';

    const response = useWebfetch
      ? await callManagement<CombinedSearchOutput>('webfetch_execute', {
          ...(isUrlLike ? { url: query } : { input: query }),
          searchId,
          noCache,
          intent,
          ...(site ? { site } : {}),
          allowSearch: intent !== 'url',
          allowPlugin: intent !== 'url',
          ...(crawl ? { crawl, depth: crawl <= 3 ? 1 : crawl <= 5 ? 2 : 3 } : { limit: 6 }),
        })
      : await callManagement<CombinedSearchOutput>('search_execute', {
          query,
          searchId,
          noCache,
          intent,
          ...(site ? { site } : {}),
          limit: 6,
        });

    if (seq !== combinedSearchSeq) return;
    activeSearchId = undefined;
    combinedSearchRunning.value = false;
    if (response.ok && response.data) {
      combinedSearchResult.value = response.data;
      const configAtStart = searchCoreConfig.value;
      void callManagement<SearchCoreConfigView>('search_config_get').then((config) => {
        if (
          seq === combinedSearchSeq &&
          config.ok &&
          config.data &&
          configAtStart === searchCoreConfig.value
        )
          searchCoreConfig.value = config.data;
      });
    } else {
      combinedSearchResult.value = null;
      combinedSearchError.value = responseError(response, t('searchHubNoResults'));
    }
  }

  function cancelCombinedSearch() {
    if (!combinedSearchRunning.value) return;
    combinedSearchSeq += 1;
    if (activeSearchId) void callManagement('search_cancel', { searchId: activeSearchId });
    activeSearchId = undefined;
    combinedSearchRunning.value = false;
    combinedSearchCancelled.value = true;
  }

  async function loadChromeProfiles() {
    profilesLoading.value = true;
    profilesError.value = '';
    const response = await callManagement<{
      profiles: ChromeProfileEntry[];
      selectedProfiles: Record<string, SelectedChromeProfileView>;
    }>('profiles_list');
    if (response.ok && response.data) {
      chromeProfiles.value = Array.isArray(response.data.profiles) ? response.data.profiles : [];
      selectedProfiles.value = response.data.selectedProfiles ?? {};
    } else {
      profilesError.value = responseError(response, t('settingSaveFailed'));
    }
    profilesLoading.value = false;
  }

  async function savePluginProfile(site: string, profileDirectory: string | null) {
    profilesSaving.value = true;
    profilesError.value = '';
    const response = await callManagement<{
      site: string;
      selection: SelectedChromeProfileView | null;
      selectedProfiles: Record<string, SelectedChromeProfileView>;
      state?: MarketplaceStatePayload;
    }>('plugin_profile_set', {
      site,
      profileDirectory,
    });
    if (response.ok && response.data) {
      selectedProfiles.value = response.data.selectedProfiles ?? {};
      if (response.data.state) {
        applyMarketplaceState(response.data.state);
      }
      notify(
        response.data.selection
          ? t('xhsProfileSaved', {
              profile: `${response.data.selection.profileName} (${response.data.selection.profileDirectory})`,
            })
          : t('xhsProfileCleared'),
      );
    } else {
      profilesError.value = responseError(response, t('settingSaveFailed'));
    }
    profilesSaving.value = false;
  }

  async function loadXhsHandoff(handoffId?: string) {
    xhsHandoffLoading.value = true;
    const response = await callManagement<{ handoff: XiaohongshuQrHandoffUserSurface | null }>(
      'xhs_qr_handoff_get',
      handoffId ? { handoffId } : {},
    );
    if (response.ok && response.data) {
      xhsHandoff.value = response.data.handoff ?? null;
    }
    xhsHandoffLoading.value = false;
  }

  async function dismissXhsHandoff(handoffId?: string) {
    const response = await callManagement<{ dismissed: boolean; remaining: number }>(
      'xhs_qr_handoff_dismiss',
      handoffId ? { handoffId } : {},
    );
    if (response.ok) {
      xhsHandoff.value = null;
      notify(t('xhsHandoffDismissed'));
    } else {
      profilesError.value = responseError(response, t('settingSaveFailed'));
    }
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
    await Promise.all([
      readSettings(),
      loadMarketplace(),
      loadInsights(),
      loadSearchCoreConfig(),
      loadChromeProfiles(),
    ]);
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
    void Promise.all([loadInsights(), loadMarketplace(), loadSearchCoreConfig()]);
  }

  const outgoingScroll = ref(0);

  function selectTab(tab: TabId, writeHash = true) {
    if (tab !== activeTab.value) {
      const indexOf = (id: TabId) => navItems.value.findIndex((item) => item.id === id);
      navigationDirection.value = indexOf(tab) > indexOf(activeTab.value) ? 'forward' : 'backward';
      outgoingScroll.value = window.scrollY;
      activeTab.value = tab;
      if (outgoingScroll.value) window.scrollTo({ top: 0, behavior: 'instant' });
    }
    if (tab === 'marketplace') {
      marketplaceNavExpanded.value = true;
    }
    const targetHash =
      tab === 'marketplace' ? `#marketplace/${marketplaceView.value}` : TAB_HASH[tab];
    if (writeHash && targetHash !== window.location.hash) {
      window.history.replaceState(
        {},
        '',
        window.location.pathname + window.location.search + targetHash,
      );
    }
  }

  function selectMarketplaceView(view: MarketplaceView, writeHash = true) {
    marketplaceView.value = view;
    marketplaceNavExpanded.value = true;
    selectTab('marketplace', writeHash);
  }

  function toggleMarketplaceNav() {
    if (activeTab.value !== 'marketplace') {
      marketplaceNavExpanded.value = true;
      selectTab('marketplace');
      return;
    }
    marketplaceNavExpanded.value = !marketplaceNavExpanded.value;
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
    if (tab === 'marketplace' && !marketplaceLoading.value) {
      if (marketplace.value) void refreshCatalog();
      else void loadMarketplace();
    }
    if (tab !== 'marketplace') showImportPanel.value = false;
  });

  function syncTabFromHash() {
    const hash = window.location.hash;
    if (hash === '#site-policy') {
      selectTab('control', false);
      void nextTick(() =>
        document.getElementById('site-policy')?.scrollIntoView({ block: 'start' }),
      );
      return;
    }
    if (hash === '#marketplace/installed') {
      marketplaceView.value = 'installed';
      marketplaceNavExpanded.value = true;
      selectTab('marketplace', false);
      return;
    }
    if (hash === '#marketplace/discover' || hash === '#marketplace') {
      marketplaceView.value = 'discover';
      marketplaceNavExpanded.value = true;
      selectTab('marketplace', false);
      return;
    }
    const match = (Object.entries(TAB_HASH) as Array<[TabId, string]>).find(
      ([, value]) => value === hash,
    );
    if (match) selectTab(match[0], false);
    else if (!hash) selectTab('overview', false);
  }

  onMounted(() => {
    chrome.storage.onChanged.addListener(handleStorageChange);
    void Promise.all([loadInsights(), loadMarketplace(), loadSearchCoreConfig(), readSettings()]);
    void maybeOpenWelcome();
    syncTabFromHash();
    window.addEventListener('hashchange', syncTabFromHash);
  });

  onUnmounted(() => {
    cancelCombinedSearch();
    chrome.storage.onChanged.removeListener(handleStorageChange);
    window.removeEventListener('hashchange', syncTabFromHash);
    clearTimeout(toastTimer);
    clearTimeout(copiedCommandTimer);
  });

  return {
    t,
    language,
    languagePreference,
    themePreference,
    setLanguage,
    setTheme,
    connectionStatus,
    connectionReason,
    repairCommand,
    version,
    installGuide,
    activeTab,
    navigationDirection,
    toast,
    welcomeOpen,
    navItems,
    navGroups,
    navIconTone,
    appIconUrl,
    languageChoices,
    themeChoices,
    policyChoices,
    currentSection,
    currentGroup,
    connectionLabel,
    commands,
    insights,
    insightsLoading,
    searchCoreConfig,
    searchCoreLoading,
    searchCoreError,
    localManagementStatus,
    combinedSearchQuery,
    combinedSearchIntent,
    combinedSearchSite,
    researchDomain,
    crawlPages,
    combinedSearchRunning,
    combinedSearchCancelled,
    combinedSearchError,
    combinedSearchResult,
    chromeProfiles,
    selectedProfiles,
    profilesLoading,
    profilesSaving,
    profilesError,
    xhsHandoff,
    xhsHandoffLoading,
    marketplace,
    marketplaceLoading,
    refreshingCatalog,
    refreshCatalog,
    marketplaceBusy,
    marketplaceError,
    marketplaceRecoveryCommand,
    mirrorEnabled,
    customMirrorBase,
    savingMirror,
    searchQuery,
    searchField,
    installedFirst,
    categoryFilter,
    marketplaceView,
    marketplaceNavExpanded,
    sourceFilter,
    installedPluginCount,
    featuredSites,
    showImportPanel,
    importText,
    importGithubUrl,
    importPreview,
    previewingImport,
    importingPlugin,
    copiedCommand,
    newHostInput,
    categoryFilters,
    categoryCounts,
    filteredPlugins,
    persistentPaused,
    sessionPaused,
    persistentPauseInvalid,
    sessionControlInvalid,
    invalidPause,
    agentControlEnabled,
    cursorMode,
    windowMode,
    pureCore,
    savingPureCore,
    policyMode,
    policyEditor,
    policyHosts,
    savedPolicy,
    reading,
    saving,
    storageUnavailable,
    invalidPolicy,
    settingsError,
    statusMessage,
    parsedHosts,
    hostCount,
    policyDirty,
    hostCapacityPercent,
    savedDurationParts,
    cacheFillPercent,
    mirrorChain,
    backupText,
    backupFileName,
    backupPreview,
    backupResult,
    backupBusy,
    backupNotice,
    backupInput,
    dragActive,
    diagnostics,
    diagnosticsLoading,
    doctorLoading,
    cleaningCache,
    diagnosticsNotice,
    diagnosticsFailed,
    doctorData,
    notify,
    responseError,
    copyText,
    copyCliCommand,
    loadInsights,
    loadSearchCoreConfig,
    toggleSearchProvider,
    addSearchApiKey,
    toggleSearchApiKey,
    removeSearchApiKey,
    resetSearchProvider,
    setAutoAddResearchPlugins,
    toggleResearchPlugin,
    runCombinedSearch,
    refreshCombinedSearch,
    cancelCombinedSearch,
    loadChromeProfiles,
    savePluginProfile,
    loadXhsHandoff,
    dismissXhsHandoff,
    applyMarketplaceState,
    loadMarketplace,
    runPluginAction,
    installPlugin,
    togglePlugin,
    uninstallPlugin,
    activateLearnedCapability,
    rollbackLearnedCapability,
    clearImportPreview,
    previewImportPlugin,
    importPlugin,
    saveMirrorPreferences,
    readSettings,
    handleStorageChange,
    applySavedPolicy,
    saveSettings,
    toggleAgentControl,
    togglePersistentPause,
    saveSegmentedSetting,
    saveSitePolicy,
    clearSitePolicy,
    togglePureCore,
    pluginDisplayName,
    pluginDescription,
    pluginStatus,
    pluginSource,
    clearSearch,
    exportBackup,
    readBackupFile,
    handleFileInput,
    handleDrop,
    previewBackup,
    confirmBackupImport,
    loadDiagnostics,
    runDoctor,
    cleanOutCache,
    formatBytes,
    formatEventTime,
    maybeOpenWelcome,
    openWelcome,
    closeWelcome,
    handleWelcomeComplete,
    selectTab,
    selectMarketplaceView,
    toggleMarketplaceNav,
    TAB_HASH,
    syncTabFromHash,
    outgoingScroll,
    addHostChip,
    removeHostChip,
    editPolicyAs,
  };
}

export function useOptionsCenter(): OptionsCenterContext {
  const center = createOptionsCenter();
  provide(optionsCenterKey, center);
  return center;
}

export function useOptionsCenterContext(): OptionsCenterContext {
  const center = inject(optionsCenterKey);
  if (!center) throw new Error('Options center was not provided');
  return center;
}
