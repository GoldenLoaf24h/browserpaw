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
import { GITHUB_REPO_URL, NativeMessageType } from 'chrome-mcp-shared';
import type {
  BackupImportResult,
  BackupPreviewPayload,
  BrowserPawBackupBundle,
  ChromeProfileEntry,
  CrossSiteWorkflowView,
  DiagnosticNodeStatus,
  DiagnosticsCacheClearPayload,
  DiagnosticsCachePreviewPayload,
  DiagnosticsDoctorPayload,
  DiagnosticsSummaryPayload,
  DiagnosticsTaskFilesDeletePayload,
  DiagnosticsTaskFilesPreviewPayload,
  GatewayPermissionScope,
  GatewayStatusPayload,
  GatewayTailscaleMode,
  InsightsPayload,
  LearningStatus,
  MarketplaceCapabilitySummary,
  MarketplaceCategory,
  MarketplaceImportPreviewPayload,
  MarketplaceMutationPayload,
  MarketplacePluginView,
  MarketplaceSourceLabel,
  MarketplaceStatePayload,
  NativePreferences,
  OverviewCanvasSlotView,
  OverviewCanvasSnapshot,
  RebuildableCacheCategoryId,
  SearchCoreApiProvider,
  SearchCoreApiProviderId,
  SearchCoreConfigView,
  SearchCoreProviderId,
  SearchProviderConfigView,
  CustomSearchApiAuthMode,
  CustomSearchApiFieldMapping,
  CustomSearchApiIcon,
  CustomSearchApiTemplateId,
  XiaohongshuQrHandoffUserSurface,
} from 'chrome-mcp-shared';
import { assertAgentSiteUrl, normalizeAgentSitePolicy } from '@/common/agent-policy';
import { useConnectionStatus } from '@/common/connection-status';
import { callManagement } from '@/common/management-client';
import type { SelectSwatch } from '../components/select-types';
import { useOptionsI18n } from '../i18n';
import { groupPlugins, pluginSite, pluginSourceLabel } from '../plugin-sites';
import {
  invalidateSiteIconCache,
  setSiteIconProfileScope,
  siteIconMemoryCount,
} from '../site-icon-resolver';
import { clearSiteColorCache, setSiteColorProfileScope } from '../site-color';

export type TabId = 'overview' | 'control' | 'learning' | 'marketplace' | 'backup' | 'diagnostics';
export type MarketplaceView = 'discover' | 'installed';
export type MarketplaceSourceFilter = 'all' | 'official' | 'learned' | 'custom' | 'third-party';

export interface DerivedDiagnosticNode {
  id: 'extension' | 'nativeHost' | 'cli';
  status: DiagnosticNodeStatus;
  evidenceSource: 'measured' | 'fallback' | 'unchecked';
  detail?: string;
}

export interface DiagnosticsPrimaryIssue {
  kind:
    'settings_invalid' | 'offline' | 'build_mismatch' | 'doctor_failed' | 'healthy' | 'checking';
  severity: 'ok' | 'degraded' | 'failed' | 'checking';
  locationNode: 'extension' | 'nativeHost' | 'cli' | null;
  title: string;
  impact: string;
  nextStep: string;
  needsRepair: boolean;
}

export interface SelectedChromeProfileView {
  profileDirectory: string;
  profileName: string;
  updatedAt: string;
}

export interface GatewayGrantInput {
  name: string;
  scopes: GatewayPermissionScope[];
  mcpEnabled: boolean;
  allowedDomains?: string[];
  allowedTaskIds?: string[];
  allowedProfileScopes?: string[];
  allowedWorkflowIds?: string[];
}

export interface CreatedGatewayClientToken {
  clientId: string;
  clientName: string;
  token: string;
}

export const TOAST_DURATION_MS = 3_000;

export function formatToastMessage(message: string): string {
  return message
    .trim()
    .replace(/。+(?=\S)/g, '，')
    .replace(/[。.]+$/g, '');
}

export function isSearchProviderReady(item: SearchProviderConfigView): boolean {
  if (!item.enabled || item.circuitState === 'open' || item.verificationStatus === 'failed')
    return false;
  if (item.kind === 'keyless') return true;
  if (item.requiresKey === false) return item.verificationStatus === 'verified';
  if (item.effectiveKeySource === 'none' || item.effectiveKeySource === 'unknown') return false;
  if (item.keys.length) return item.keys.some((key) => key.enabled && key.health === 'healthy');
  return item.envVarStatus === 'present' || item.effectiveKeySource === 'env_var';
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
  const overviewCanvas = ref<OverviewCanvasSnapshot | null>(null);
  const overviewCanvasLoading = ref(false);
  const canvasUnsupported = ref(false);
  const workflowUnsupported = ref(false);
  const overviewPanel = ref<'sources' | 'gateway' | 'work' | null>(null);
  const inspectedWorkflowId = ref<string | null>(null);
  const overviewOffline = computed(
    () =>
      connectionStatus.value === 'offline' ||
      connectionStatus.value === 'unavailable' ||
      overviewCanvas.value?.connected === false,
  );
  const highlightedWorkflowId = ref<string | null>(null);
  const protectedCanvasTaskIds = ref<string[]>([]);
  let overviewPanelTrigger: HTMLElement | null = null;
  let overviewSnapshotSeq = 0;
  let insightsSeq = 0;
  let insightsRevision: number | undefined;
  const lastInsightsSync = ref(0);
  let workflowRevision = 0;
  const OVERVIEW_INVALIDATION_COALESCE_MS = 80;
  let pollInFlight = false;
  let overviewNeedsCatchUp = false;
  let pendingOverviewRevoked = false;
  let gatewayRevision = 0;
  let overviewCanvasTimer: ReturnType<typeof setTimeout> | undefined;
  const workflows = ref<CrossSiteWorkflowView[]>([]);
  const pinnedWorkflowId = ref<string | null>(null);
  const workflowsLoading = ref(false);
  const workflowBusy = ref('');
  const gatewayStatus = ref<GatewayStatusPayload | null>(null);
  const gatewayLoading = ref(false);
  const gatewayBusy = ref(false);
  const gatewayError = ref('');
  const latestGatewayToken = ref<CreatedGatewayClientToken | null>(null);
  const searchCoreConfig = ref<SearchCoreConfigView | null>(null);
  const searchCoreLoading = ref(false);
  const searchCoreError = ref('');
  const searchProviderErrors = ref<Record<string, string>>({});
  const verifyingProvider = ref('');
  const learningSummary = ref<{ patterns: number; review: number; processing: number } | null>(
    null,
  );
  const lastLearningSync = ref(0);
  const lastMarketSync = ref(0);
  const chromeProfiles = ref<ChromeProfileEntry[]>([]);
  const selectedProfiles = ref<Record<string, SelectedChromeProfileView>>({});
  const selectedProfileStatuses = ref<
    Record<string, { ok: boolean; code?: string; message?: string }>
  >({});
  const profilesLoading = ref(false);
  const profilesSaving = ref(false);
  const profilesError = ref('');
  const xhsHandoff = ref<XiaohongshuQrHandoffUserSurface | null>(null);
  const xhsHandoffLoading = ref(false);
  const marketplace = ref<MarketplaceStatePayload | null>(null);
  const activePluginCount = computed(() => {
    if (insights.value && lastInsightsSync.value > lastMarketSync.value)
      return insights.value.activePluginsCount;
    return (
      marketplace.value?.plugins.filter((plugin) => plugin.active).length ??
      insights.value?.activePluginsCount
    );
  });
  const marketplaceLoading = ref(false);
  const refreshingCatalog = ref(false);
  const marketplaceBusy = ref('');
  const marketplaceError = ref('');
  const marketplaceRecoveryCommand = ref('');
  const marketplaceRecoveryKind = ref<'' | 'uninstall' | 'verify'>('');
  let marketplaceMutationSeq = 0;
  const mirrorEnabled = ref(false);
  const customMirrorBase = ref('');
  const savingMirror = ref(false);
  const searchQuery = ref('');
  const searchField = ref<HTMLInputElement>();
  const installedFirst = ref(false);
  const categoryFilter = ref<'all' | MarketplaceCategory>('all');
  const marketplaceView = ref<MarketplaceView>('discover');
  const requestedMarketplaceSite = ref('');
  const marketplaceNavExpanded = ref(false);
  const marketDetailOpen = ref(false);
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
    () => (marketplace.value?.plugins ?? []).filter((plugin) => plugin.installed === true).length,
  );

  const allMarketplaceSites = computed(() => groupPlugins(marketplace.value?.plugins ?? []));

  const readySearchSourceCount = computed(
    () => (searchCoreConfig.value?.providers ?? []).filter(isSearchProviderReady).length,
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
  const autoDiscoverOfficialPlugins = ref(true);
  const savingAutoDiscover = ref(false);
  const preferencesLoaded = ref(false);
  const preferencesError = ref('');
  const choicesError = ref('');
  const sitePolicyDrawerRequested = ref(0);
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
  const checkingBackup = ref(false);
  let backupRevision = 0;
  let reviewedBackup = '';
  const backupInput = ref<HTMLInputElement>();
  const dragActive = ref(false);

  const diagnostics = ref<DiagnosticsSummaryPayload | null>(null);
  const checkedAt = ref(0);
  const diagnosticsLoading = ref(false);
  const doctorLoading = ref(false);
  const diagnosticsNotice = ref('');
  const diagnosticsFailed = ref(false);
  const diagnosticsStale = ref(false);
  const doctorData = ref<Record<string, unknown> | null>(null);
  const doctorResult = ref<DiagnosticsDoctorPayload | null>(null);
  const cachePreview = ref<DiagnosticsCachePreviewPayload | null>(null);
  const cachePreviewLoading = ref(false);
  const cacheClearing = ref(false);
  const cacheError = ref('');
  const cacheClearResult = ref<DiagnosticsCacheClearPayload | null>(null);
  const storageHostUpgradeNeeded = ref(false);
  const taskFilesPreview = ref<DiagnosticsTaskFilesPreviewPayload | null>(null);
  const taskFilesLoading = ref(false);
  const taskFilesDeleting = ref(false);
  const taskFilesError = ref('');
  const taskFilesDeleteResult = ref<DiagnosticsTaskFilesDeletePayload | null>(null);
  const selectedTaskFileIds = ref<string[]>([]);
  const memoryIconCacheEntries = computed(
    () => (cachePreview.value?.memoryCache?.entries ?? 0) + siteIconMemoryCount.value,
  );
  let diagnosticsSeq = 0;
  let cachePreviewSeq = 0;
  let taskFilesSeq = 0;
  let profileScope = '';

  function summaryTime(value: number) {
    return new Intl.DateTimeFormat(language.value, {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(value);
  }

  function offlineSummary(value: number) {
    const prefix = t('pageSummaryOverviewOffline');
    return Number.isFinite(value) && value > 0
      ? prefix + ' · ' + t('canvasLastSynced', { time: summaryTime(value) })
      : prefix;
  }

  const sectionCopy = computed<Record<TabId, { title: string; subtitle: string }>>(() => {
    const actors = overviewCanvas.value?.actors ?? [];
    const canvasTabs = overviewCanvas.value?.tabs ?? [];
    const slots = overviewCanvas.value?.slots ?? [];
    const allSlots: OverviewCanvasSlotView[] = [
      ...slots,
      ...(overviewCanvas.value?.extraTasks ?? []),
    ].flatMap((slot) => [slot, ...(slot.stackedTasks ?? [])]);
    const recentCount = (category: 'search' | 'extract') =>
      allSlots.reduce(
        (count, slot) =>
          slot.rootKind === 'local' && slot.category === category && slot.status === 'completed'
            ? count + 1 + (slot.stackedResults?.length ?? 0)
            : count,
        0,
      );
    const searches = recentCount('search');
    const fetches = recentCount('extract');
    const liveSlotCount = allSlots.filter(
      (slot) => slot.isLive && slot.status === 'running',
    ).length;
    const waitingSlotCount = allSlots.filter(
      (slot) =>
        slot.kind === 'task' && (slot.status === 'needs_handoff' || slot.status === 'blocked'),
    ).length;
    const handoffCount = workflows.value.filter(
      (item) => item.status === 'needs_handoff' || item.status === 'blocked',
    ).length;
    let overviewSummary: string;
    if (overviewOffline.value) {
      overviewSummary = offlineSummary(
        Date.parse(overviewCanvas.value?.lastSyncedAt || overviewCanvas.value?.updatedAt || ''),
      );
    } else if (canvasUnsupported.value) {
      overviewSummary = t('hostFeatureUpdate');
    } else if (overviewCanvasLoading.value && !overviewCanvas.value) {
      overviewSummary = t('loading');
    } else if (liveSlotCount > 0 || waitingSlotCount > 0) {
      overviewSummary = t('canvasPageOverviewSlots', {
        live: liveSlotCount,
        handoff: waitingSlotCount,
      });
    } else if (actors.length > 0 && canvasTabs.length > 0) {
      overviewSummary = t('pageSummaryOverviewActive', {
        agents: actors.length,
        tabs: canvasTabs.length,
      });
    } else if (handoffCount > 0) {
      overviewSummary = t('pageSummaryOverviewHandoff', { count: handoffCount });
    } else if (searches + fetches > 0) {
      overviewSummary = t('boardReviewCount', { searches, fetches });
    } else if (!searchCoreConfig.value || (!marketplace.value && !insights.value)) {
      overviewSummary = t('canvasHistoryUnavailable');
    } else {
      overviewSummary = t('pageSummaryOverviewIdle', {
        plugins: activePluginCount.value ?? 0,
        sources: readySearchSourceCount.value,
      });
    }

    const offline =
      connectionStatus.value === 'offline' || connectionStatus.value === 'unavailable';
    const policy = savedPolicy.value;
    let controlSubtitle = t('pageSummaryControlIdle');
    if (invalidPolicy.value || storageUnavailable.value || invalidPause.value)
      controlSubtitle = t('searchCardUnknown');
    else if (!reading.value) {
      if (!agentControlEnabled.value) controlSubtitle = t('pausedBadge');
      else if (!policy?.hosts.length)
        controlSubtitle =
          policy?.mode === 'allowlist' ? t('pageSummaryControlNone') : t('pageSummaryControlOpen');
      else
        controlSubtitle = t('pageSummaryControl', {
          mode: policy.mode,
          rules: policy.hosts.length,
        });
    }
    const learningMeta = learningSummary.value;
    const marketPlugins = marketplace.value?.plugins;
    const preview = backupPreview.value;
    const issue = derivedDiagnostics.value.primaryIssue;
    const diagnosticsSubtitle =
      issue.kind === 'checking'
        ? t('pageSummaryChecking')
        : issue.kind === 'healthy'
          ? derivedDiagnostics.value.checkedAtLabel
            ? t('pageSummaryDiagnostics', {
                time: derivedDiagnostics.value.checkedAtLabel,
                status: t('pageSummaryHealthy'),
              })
            : t('pageSummaryHealthy')
          : t('pageSummaryAttention');
    return {
      overview: { title: t('overviewTitle'), subtitle: overviewSummary },
      control: { title: t('controlTitle'), subtitle: controlSubtitle },
      learning: {
        title: t('navLearning'),
        subtitle: offline
          ? offlineSummary(lastLearningSync.value)
          : learningMeta
            ? t('pageSummaryLearning', learningMeta)
            : t('pageSummaryLearningIdle'),
      },
      marketplace: {
        title: t('marketplaceTitle'),
        subtitle: offline
          ? offlineSummary(lastMarketSync.value)
          : !marketPlugins
            ? t('pageSummaryMarketplaceIdle')
            : marketplaceView.value === 'installed'
              ? t('pageSummaryMarketplaceInstalled', {
                  installed: installedPluginCount.value,
                  active: marketPlugins.filter((plugin) => plugin.installed && plugin.active)
                    .length,
                })
              : t('pageSummaryMarketplace', {
                  sites: allMarketplaceSites.value.length,
                  count: marketPlugins.length,
                }),
      },
      backup: {
        title: t('backupTitle'),
        subtitle: checkingBackup.value
          ? t('pageSummaryBackupBusy')
          : preview?.valid
            ? t('pageSummaryBackupPreview', {
                settings: preview.settingsCount,
                plugins:
                  preview.builtinSkillIds.length +
                  preview.customSkillIds.length +
                  preview.customRecipeIds.length,
              })
            : t('pageSummaryBackup'),
      },
      diagnostics: { title: t('diagnosticsTitle'), subtitle: diagnosticsSubtitle },
    };
  });
  const currentSection = computed(() => sectionCopy.value[activeTab.value]);
  const currentGroup = computed(() =>
    navGroups.value.find((group) => group.items.includes(activeTab.value)),
  );

  function syncLearningSummary(next: LearningStatus) {
    lastLearningSync.value = Date.now();
    const processing = next.claimSummary?.activeCount ?? 0;
    learningSummary.value = {
      patterns:
        next.suggestions?.filter(
          (item) =>
            !item.reviews?.length && item.handoff !== 'claimed' && item.handoff !== 'completed',
        ).length ?? Math.max(0, next.suggestionCount - processing),
      processing,
      review:
        next.capabilities?.filter(
          (item) =>
            (item.status === 'candidate' && item.verificationState !== 'verified') ||
            (item.hasCandidate && !item.candidateVerified),
        ).length ?? 0,
    };
  }

  function notify(message: string) {
    toast.value = formatToastMessage(message);
    if (toastTimer !== undefined) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.value = '';
      toastTimer = undefined;
    }, TOAST_DURATION_MS);
  }

  function unsupported(response: { code?: string }): boolean {
    return ['unknown_action', 'unsupported_action', 'capability_unavailable'].includes(
      response.code ?? '',
    );
  }

  function responseError(response: { error?: string; code?: string }, fallback: string): string {
    return unsupported(response) ? t('hostFeatureUpdate') : response.error || fallback;
  }

  function setMarketplaceRecovery(kind: '' | 'uninstall' | 'verify', command = '') {
    marketplaceRecoveryKind.value = kind;
    marketplaceRecoveryCommand.value = command;
  }

  function setPluginActionFailure(
    plugin: MarketplacePluginView,
    response: { error?: string; code?: string },
    fallback: string,
  ) {
    setMarketplaceRecovery('');
    switch (response.code) {
      case 'verification_required': {
        const kind = plugin.sourceType === 'recipe' ? 'recipe' : 'skill';
        marketplaceError.value = t('pluginVerificationRequired', {
          name: pluginDisplayName(plugin),
        });
        setMarketplaceRecovery('verify', `browserpaw recipe validate ${plugin.id} --kind ${kind}`);
        return;
      }
      case 'agent_curation_required':
        marketplaceError.value = t('pluginNeedsCuration');
        return;
      case 'candidate_not_found':
        marketplaceError.value = t('pluginNoNewRevision');
        return;
      case 'revision_not_found':
        marketplaceError.value = t('pluginNoRollbackRevision');
        return;
      case 'checksum_mismatch':
        marketplaceError.value = t('pluginCatalogChanged');
        return;
      case 'unknown_plugin':
        marketplaceError.value = t('pluginNotFound');
        return;
      default:
        marketplaceError.value = responseError(response, fallback);
    }
  }

  async function copyText(text: string, success = t('copied')) {
    try {
      await navigator.clipboard.writeText(text);
      notify(success);
      return true;
    } catch {
      notify(t('gatewayCopyFailed'));
      return false;
    }
  }

  async function copyCliCommand(command: string) {
    if (!(await copyText(command))) {
      copiedCommand.value = '';
      return false;
    }
    copiedCommand.value = command;
    if (copiedCommandTimer !== undefined) clearTimeout(copiedCommandTimer);
    copiedCommandTimer = setTimeout(() => {
      copiedCommand.value = '';
      copiedCommandTimer = undefined;
    }, 1600);
    return true;
  }

  async function loadInsights(silent = false) {
    const seq = ++insightsSeq;
    const revision = overviewCanvas.value?.insightsRevision;
    const startedAt = Date.now();
    if (!silent) insightsLoading.value = true;
    const response = await callManagement<InsightsPayload>('get_insights');
    if (seq !== insightsSeq) return;
    if (response.ok && response.data) {
      insights.value = response.data;
      lastInsightsSync.value = startedAt;
      insightsRevision = revision ?? overviewCanvas.value?.insightsRevision;
    } else if (!response.ok && !silent) notify(responseError(response, t('managementFailed')));
    insightsLoading.value = false;
  }

  function applyMarketplaceState(state: MarketplaceStatePayload) {
    marketplaceMutationSeq += 1;
    marketplace.value = state;
    lastMarketSync.value = Date.now();
    mirrorEnabled.value = state.preferences.mirrorEnabled;
    customMirrorBase.value = state.preferences.customMirrorBase ?? '';
    autoDiscoverOfficialPlugins.value = resolveAutoDiscover(state.preferences);
    preferencesLoaded.value = true;
    preferencesError.value = state.preferencesError ?? '';
    choicesError.value = state.choicesError ?? '';
  }

  function resolveAutoDiscover(prefs: NativePreferences | undefined): boolean {
    if (typeof prefs?.autoDiscoverOfficialPlugins === 'boolean')
      return prefs.autoDiscoverOfficialPlugins;
    return !prefs?.pureCore;
  }

  async function loadMarketplace() {
    marketplaceMutationSeq += 1;
    marketplaceLoading.value = true;
    marketplaceError.value = '';
    setMarketplaceRecovery('');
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
    setMarketplaceRecovery('');
    const seq = marketplaceMutationSeq;
    const response = await callManagement<{
      state: MarketplaceStatePayload;
      stale: boolean;
      staleFeeds?: Array<'official' | 'community'>;
    }>('marketplace_refresh', { force });
    refreshingCatalog.value = false;
    if (seq !== marketplaceMutationSeq) return;
    if (response.ok && response.data) {
      lastMarketSync.value = Date.now();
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
    marketplaceMutationSeq += 1;
    marketplaceBusy.value = plugin.id;
    marketplaceError.value = '';
    setMarketplaceRecovery('');
    const params: Record<string, unknown> = {
      id: plugin.id,
      source: plugin.stableSource ?? pluginSourceLabel(plugin),
    };
    const kind = plugin.sourceType === 'recipe' ? 'recipe' : 'skill';
    if (action !== 'marketplace_install') params.kind = kind;
    if (action === 'marketplace_install' && plugin.sha256) params.sha256 = plugin.sha256;
    if (action === 'marketplace_install' && plugin.userChoice === 'uninstalled')
      params.reinstall = true;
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
      if (action === 'marketplace_uninstall') {
        marketplaceError.value = responseError(response, t('installFailed'));
        setMarketplaceRecovery(
          'uninstall',
          `browserpaw plugin uninstall ${plugin.id} --kind ${kind} --yes`,
        );
      } else {
        setPluginActionFailure(plugin, response, t('installFailed'));
      }
    }
    marketplaceBusy.value = '';
  }

  function installPlugin(plugin: MarketplacePluginView) {
    return runPluginAction(
      plugin.installed && !plugin.officialCatalogMatch
        ? 'marketplace_toggle'
        : 'marketplace_install',
      plugin,
      true,
    );
  }

  function reinstallOfficialPlugin(plugin: MarketplacePluginView) {
    return runPluginAction('marketplace_install', plugin, true);
  }

  function togglePlugin(plugin: MarketplacePluginView) {
    return runPluginAction('marketplace_toggle', plugin, !plugin.active);
  }

  function uninstallPlugin(plugin: MarketplacePluginView) {
    if (!window.confirm(t('uninstallConfirm', { name: pluginDisplayName(plugin) }))) return;
    return runPluginAction('marketplace_uninstall', plugin);
  }

  async function activateLearnedCapability(plugin: MarketplacePluginView) {
    marketplaceMutationSeq += 1;
    marketplaceBusy.value = plugin.id;
    marketplaceError.value = '';
    setMarketplaceRecovery('');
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
      setPluginActionFailure(plugin, response, t('managementFailed'));
    }
    marketplaceBusy.value = '';
  }

  async function rollbackLearnedCapability(plugin: MarketplacePluginView) {
    marketplaceMutationSeq += 1;
    marketplaceBusy.value = plugin.id;
    marketplaceError.value = '';
    setMarketplaceRecovery('');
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
      setPluginActionFailure(plugin, response, t('managementFailed'));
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
    setMarketplaceRecovery('');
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
    marketplaceMutationSeq += 1;
    importingPlugin.value = true;
    marketplaceError.value = '';
    setMarketplaceRecovery('');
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
    setMarketplaceRecovery('');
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
      if (revision === readRevision) reading.value = false;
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
      overviewSnapshotSeq++;
      overviewCanvasLoading.value = false;
      workflowRevision++;
      overviewCanvas.value = null;
      applyWorkflows([], null);
      setProtectedCanvasTaskIds([]);
      workflowBusy.value = '';
      invalidateSiteIconCache(true);
      clearSiteColorCache();
      try {
        savedPolicy.value = normalizeAgentSitePolicy(changes.agentSitePolicy.newValue);
        invalidPolicy.value = false;
        applySavedPolicy();
        if (activeTab.value === 'overview' && document.visibilityState === 'visible')
          void loadOverviewCanvas();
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

  async function toggleAutoDiscoverOfficialPlugins() {
    if (
      !preferencesLoaded.value ||
      Boolean(preferencesError.value) ||
      savingAutoDiscover.value ||
      marketplaceLoading.value
    )
      return;
    marketplaceMutationSeq += 1;
    savingAutoDiscover.value = true;
    const previous = autoDiscoverOfficialPlugins.value;
    const next = !previous;
    autoDiscoverOfficialPlugins.value = next;
    const response = await callManagement<{
      preferences: NativePreferences;
      capabilitySummary?: MarketplaceCapabilitySummary;
    }>('preferences_set', {
      autoDiscoverOfficialPlugins: next,
      pureCore: !next,
    });
    if (response.ok && response.data) {
      if (marketplace.value) {
        marketplace.value = {
          ...marketplace.value,
          preferences: response.data.preferences,
          ...(response.data.capabilitySummary
            ? { capabilitySummary: response.data.capabilitySummary }
            : {}),
        };
      }
      autoDiscoverOfficialPlugins.value = resolveAutoDiscover(response.data.preferences);
      notify(t('settingsSaved'));
    } else {
      autoDiscoverOfficialPlugins.value = previous;
      notify(responseError(response, t('settingSaveFailed')));
    }
    savingAutoDiscover.value = false;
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
    if (plugin.installed && plugin.active) return t('active');
    if (plugin.installed && !plugin.active) return t('disabled');
    if (plugin.userChoice === 'uninstalled') return t('pluginStatusUninstalled');
    if (plugin.discoverable) return t('pluginStatusDiscoverable');
    return t('pluginStatusNeverInstalled');
  }

  let searchConfigRequest = 0;
  function applySearchConfig(config: SearchCoreConfigView) {
    searchConfigRequest++;
    searchCoreLoading.value = false;
    searchCoreConfig.value = config;
  }

  async function loadSearchCoreConfig() {
    const request = ++searchConfigRequest;
    searchCoreLoading.value = true;
    searchCoreError.value = '';
    const configRes = await callManagement<SearchCoreConfigView>('search_config_get');
    if (request !== searchConfigRequest) return;
    if (configRes.ok && configRes.data) {
      applySearchConfig(configRes.data);
    } else {
      searchCoreError.value = responseError(configRes, t('settingSaveFailed'));
    }
    searchCoreLoading.value = false;
  }

  function setSearchProviderError(provider: string, message: string) {
    if (!message) {
      if (!(provider in searchProviderErrors.value)) return;
      const next = { ...searchProviderErrors.value };
      delete next[provider];
      searchProviderErrors.value = next;
      return;
    }
    searchProviderErrors.value = { ...searchProviderErrors.value, [provider]: message };
  }

  function clearSearchCoreError(provider?: string) {
    if (provider) setSearchProviderError(provider, '');
    else searchCoreError.value = '';
  }

  async function verifySearchProvider(provider: SearchCoreProviderId) {
    if (verifyingProvider.value) return;
    verifyingProvider.value = provider;
    setSearchProviderError(provider, '');
    const response = await callManagement<{
      config?: SearchCoreConfigView;
      verified?: boolean;
      error?: string;
    }>('search_provider_verify', { provider });
    verifyingProvider.value = '';
    if (response.ok && response.data?.config) applySearchConfig(response.data.config);
    if (response.ok && response.data?.verified === true) {
      setSearchProviderError(provider, '');
      notify(t('searchVerifiedOk'));
    } else {
      setSearchProviderError(
        provider,
        (response.ok && response.data?.error) || responseError(response, t('searchVerifiedFail')),
      );
    }
  }

  function applyWorkflows(items: CrossSiteWorkflowView[], pinned?: string | null) {
    workflowsLoading.value = false;
    workflows.value = items;
    const requested = pinned === undefined ? pinnedWorkflowId.value : pinned;
    pinnedWorkflowId.value = items.some((item) => item.id === requested) ? requested : null;
    if (!items.some((item) => item.id === inspectedWorkflowId.value))
      inspectedWorkflowId.value = null;
  }

  function dropLiveState() {
    workflowsLoading.value = false;
    gatewayRevision++;
    gatewayStatus.value = null;
    gatewayLoading.value = false;
    dismissGatewayToken();
    if (overviewPanel.value) openOverviewPanel(null);
    const current = overviewCanvas.value;
    const freeze = (slots: OverviewCanvasSnapshot['slots']): OverviewCanvasSnapshot['slots'] =>
      slots?.map((slot) => ({
        ...slot,
        stackedTasks: freeze(slot.stackedTasks),
        isLive: false,
        actors: undefined,
        tabId: undefined,
        windowId: undefined,
        documentId: undefined,
        actorPhase: undefined,
        previewDataUrl: undefined,
        favIconUrl: undefined,
        url: undefined,
      }));
    overviewCanvas.value = {
      updatedAt: current?.updatedAt ?? '',
      ...current,
      connected: false,
      actors: [],
      tabs: [],
      workflows: current?.workflows ?? [],
      slots: freeze(current?.slots),
      extraTasks: freeze(current?.extraTasks),
    };
  }

  async function loadOverviewCanvas(silent = false) {
    const seq = ++overviewSnapshotSeq;
    const revision = workflowRevision;
    const protectedIds = protectedCanvasTaskIds.value;
    if (!silent) overviewCanvasLoading.value = true;
    const params: Record<string, unknown> = {};
    if (protectedCanvasTaskIds.value.length > 0) {
      params.protectedTaskIds = protectedCanvasTaskIds.value;
    }
    const response = await callManagement<OverviewCanvasSnapshot>(
      'overview_canvas_snapshot',
      params,
    );
    if (seq !== overviewSnapshotSeq) return;
    overviewCanvasLoading.value = false;
    if (workflowBusy.value || workflowRevision !== revision) return;
    if (protectedIds !== protectedCanvasTaskIds.value) {
      void loadOverviewCanvas(true);
      return;
    }
    canvasUnsupported.value = unsupported(response);
    if (response.ok && response.data) {
      const reconnecting = overviewCanvas.value?.connected === false;
      const previousSlots = overviewCanvas.value?.slots;
      const nextSlots = Array.isArray(response.data.slots) ? response.data.slots : [];
      const previousCompleted = new Set(
        previousSlots
          ?.flatMap((slot) => [slot, ...(slot.stackedTasks ?? [])])
          .filter((slot) => slot.status === 'completed')
          .map((slot) => slot.taskId),
      );
      if (
        previousSlots &&
        response.data.connected &&
        nextSlots
          .flatMap((slot) => [slot, ...(slot.stackedTasks ?? [])])
          .some(
            (slot) =>
              slot.status === 'completed' &&
              slot.rootKind === 'task' &&
              !previousCompleted.has(slot.taskId),
          )
      ) {
        void checkLearningNotice();
      }
      overviewCanvas.value = response.data;
      const nextScope = response.data.profileScope;
      if (nextScope && nextScope !== profileScope) {
        const scopeChanged = profileScope !== '';
        profileScope = nextScope;
        setSiteIconProfileScope(profileScope);
        setSiteColorProfileScope(profileScope);
        if (scopeChanged) invalidateDiagnosticsState(false);
      }
      if (Array.isArray(response.data.workflows)) {
        workflowUnsupported.value = false;
        applyWorkflows(response.data.workflows, response.data.pinnedWorkflowId);
      } else if (!silent && !workflowsLoading.value && response.data.connected) {
        void loadWorkflows();
      }
      if (overviewOffline.value) dropLiveState();
      else {
        if (reconnecting) void loadGatewayStatus();
        const nextRevision = response.data.insightsRevision;
        if (
          reconnecting ||
          (!insightsLoading.value &&
            nextRevision !== undefined &&
            (insightsRevision !== nextRevision || !insights.value))
        )
          void loadInsights(true);
      }
    } else if (response.code === 'canvas_access_denied') {
      overviewCanvas.value = null;
      applyWorkflows([], null);
      setProtectedCanvasTaskIds([]);
      invalidateSiteIconCache(true);
      clearSiteColorCache();
    } else if (canvasUnsupported.value) {
      overviewCanvas.value = null;
      applyWorkflows([], null);
      void loadWorkflows();
    } else {
      dropLiveState();
    }
  }

  function setProtectedCanvasTaskIds(ids: string[]) {
    const next = [...new Set(ids.filter(Boolean))].slice(0, 12);
    if (
      next.length !== protectedCanvasTaskIds.value.length ||
      next.some((id, index) => id !== protectedCanvasTaskIds.value[index])
    )
      protectedCanvasTaskIds.value = next;
  }

  function openOverviewPanel(
    panel: 'sources' | 'gateway' | 'work' | null,
    trigger?: EventTarget | null,
    refocus = false,
    workflowId?: string,
  ) {
    if (overviewPanel.value === 'gateway') dismissGatewayToken();
    inspectedWorkflowId.value = panel === 'work' ? (workflowId ?? null) : null;
    if (panel === null || overviewPanel.value === panel) {
      overviewPanel.value = null;
      if (refocus && overviewPanelTrigger) {
        const el = overviewPanelTrigger;
        overviewPanelTrigger = null;
        void nextTick(() => el.focus({ preventScroll: true }));
      } else {
        overviewPanelTrigger = null;
      }
      return;
    }
    if (trigger instanceof HTMLElement) {
      overviewPanelTrigger = trigger;
    }
    overviewPanel.value = panel;
    if (panel === 'sources') void loadSearchCoreConfig();
  }

  function setHighlightedWorkflowId(id: string | null) {
    highlightedWorkflowId.value = id;
  }

  async function focusCanvasTab(slot: OverviewCanvasSlotView) {
    if (!slot.isLive || overviewOffline.value || slot.tabId === undefined || !slot.domain) return;
    try {
      const [tab, frame] = await Promise.all([
        chrome.tabs.get(slot.tabId),
        chrome.webNavigation.getFrame({ tabId: slot.tabId, frameId: 0 }),
      ]);
      const url = new URL(tab.url || '');
      if (savedPolicy.value) assertAgentSiteUrl(savedPolicy.value, tab.url);
      if (
        invalidPolicy.value ||
        !slot.documentId ||
        slot.documentId !== frame?.documentId ||
        tab.url !== frame.url ||
        (frame.documentLifecycle && frame.documentLifecycle !== 'active') ||
        tab.incognito ||
        tab.pendingUrl ||
        !['https:', 'http:'].includes(url.protocol) ||
        url.hostname.replace(/^www\./, '') !== slot.domain.replace(/^www\./, '') ||
        (slot.windowId !== undefined && tab.windowId !== slot.windowId)
      )
        throw new Error('Target changed');
      await chrome.tabs.update(slot.tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch {
      notify(t('canvasTargetChanged'));
      void loadOverviewCanvas(true);
    }
  }

  async function loadWorkflows() {
    const revision = ++workflowRevision;
    workflowsLoading.value = true;
    const response = await callManagement<{
      workflows: CrossSiteWorkflowView[];
      pinnedWorkflowId?: string | null;
    }>('workflow_list');
    if (revision !== workflowRevision) return;
    workflowUnsupported.value = unsupported(response);
    if (response.ok && Array.isArray(response.data?.workflows)) {
      applyWorkflows(response.data.workflows, response.data.pinnedWorkflowId);
    }
    workflowsLoading.value = false;
  }

  async function pinWorkflow(id: string | null) {
    if (workflowBusy.value) return;
    const revision = ++workflowRevision;
    workflowBusy.value = id ?? 'unpin';
    const response = await callManagement<{
      workflows?: CrossSiteWorkflowView[];
      pinnedWorkflowId?: string | null;
    }>('workflow_pin', { id });
    if (revision !== workflowRevision) return;
    workflowRevision++;
    if (response.ok && response.data) {
      applyWorkflows(
        response.data.workflows ?? workflows.value,
        response.data.pinnedWorkflowId === undefined ? id : response.data.pinnedWorkflowId,
      );
      notify(id ? t('boardPinned') : t('settingsSaved'));
      if (id && overviewPanel.value === 'work' && pinnedWorkflowId.value === id)
        openOverviewPanel(null, null, true);
    } else {
      notify(responseError(response, t('settingSaveFailed')));
    }
    workflowBusy.value = '';
    void loadOverviewCanvas(true);
  }

  async function changeWorkflowExecution(
    id: string,
    action: 'workflow_resume' | 'workflow_cancel',
  ) {
    if (workflowBusy.value && !(workflowBusy.value === id && action === 'workflow_cancel')) return;
    const revision = ++workflowRevision;
    workflowBusy.value = id;
    const response = await callManagement<{
      workflow?: CrossSiteWorkflowView;
      workflows?: CrossSiteWorkflowView[];
    }>(action, { id });
    if (revision !== workflowRevision) return;
    workflowRevision++;
    if (response.ok && response.data) {
      if (Array.isArray(response.data.workflows)) {
        workflows.value = response.data.workflows;
      } else if (response.data.workflow) {
        const updated = response.data.workflow;
        workflows.value = workflows.value.map((item) => (item.id === updated.id ? updated : item));
      }
      if (action === 'workflow_cancel') notify(t('workflowStopped'));
    } else {
      notify(responseError(response, t('settingSaveFailed')));
    }
    workflowBusy.value = '';
    void loadOverviewCanvas(true);
  }
  const resumeWorkflow = (id: string) => changeWorkflowExecution(id, 'workflow_resume');
  const cancelWorkflow = (id: string) => changeWorkflowExecution(id, 'workflow_cancel');

  async function deleteWorkflow(id: string) {
    if (workflowBusy.value) return;
    const revision = ++workflowRevision;
    workflowBusy.value = id;
    const response = await callManagement<{
      workflows?: CrossSiteWorkflowView[];
      pinnedWorkflowId?: string | null;
    }>('workflow_delete', { id });
    if (revision !== workflowRevision) return;
    workflowRevision++;
    if (response.ok && response.data) {
      applyWorkflows(
        response.data.workflows ?? workflows.value.filter((item) => item.id !== id),
        response.data.pinnedWorkflowId,
      );
      notify(t('settingsSaved'));
    } else {
      notify(responseError(response, t('settingSaveFailed')));
    }
    workflowBusy.value = '';
    void loadOverviewCanvas(true);
  }

  async function loadGatewayStatus() {
    const revision = ++gatewayRevision;
    gatewayLoading.value = true;
    gatewayError.value = '';
    const response = await callManagement<GatewayStatusPayload>('gateway_status');
    if (revision !== gatewayRevision) return;
    if (response.ok && response.data && !overviewOffline.value) {
      gatewayStatus.value = response.data;
    } else {
      gatewayStatus.value = null;
      gatewayError.value = responseError(response, t('managementFailed'));
    }
    gatewayLoading.value = false;
  }

  async function mutateGateway(
    action:
      | 'gateway_client_create'
      | 'gateway_client_update'
      | 'gateway_client_revoke'
      | 'gateway_configure'
      | 'gateway_tailscale_configure',
    params: Record<string, unknown>,
  ) {
    if (gatewayBusy.value || overviewOffline.value) return false;
    const revision = ++gatewayRevision;
    gatewayLoading.value = false;
    gatewayBusy.value = true;
    gatewayError.value = '';
    try {
      const response = await callManagement<
        | GatewayStatusPayload
        | { client?: { id: string; name: string }; token?: string; status?: GatewayStatusPayload }
      >(action, params);
      if (revision !== gatewayRevision || overviewOffline.value) return false;
      if (!response.ok || !response.data) {
        gatewayError.value = responseError(response, t('settingSaveFailed'));
        return false;
      }
      const data = response.data;
      const status = 'clients' in data ? data : data.status;
      if (!status) {
        gatewayError.value = t('settingSaveFailed');
        return false;
      }
      gatewayStatus.value = {
        currentProfileScope: gatewayStatus.value?.currentProfileScope,
        ...status,
      };
      if (
        action === 'gateway_client_create' &&
        'token' in data &&
        data.token &&
        data.client &&
        overviewPanel.value === 'gateway'
      ) {
        latestGatewayToken.value = {
          clientId: data.client.id,
          clientName: data.client.name,
          token: data.token,
        };
      } else if (
        action === 'gateway_client_revoke' &&
        latestGatewayToken.value?.clientId === params.id
      )
        dismissGatewayToken();
      notify(t('settingsSaved'));
      return true;
    } finally {
      gatewayBusy.value = false;
    }
  }

  const createGatewayClient = (input: GatewayGrantInput) =>
    mutateGateway('gateway_client_create', { ...input });
  const updateGatewayClient = (id: string, patch: Partial<GatewayGrantInput>) =>
    mutateGateway('gateway_client_update', { id, ...patch });
  const revokeGatewayClient = (id: string) => mutateGateway('gateway_client_revoke', { id });
  const configureGatewayAccess = (enabled: boolean) =>
    mutateGateway('gateway_configure', { enabled });
  const configureGatewayTailscale = (mode: GatewayTailscaleMode, servePort?: number) =>
    mutateGateway('gateway_tailscale_configure', {
      mode,
      ...(servePort !== undefined ? { servePort } : {}),
    });

  function dismissGatewayToken() {
    if (latestGatewayToken.value?.token === copiedCommand.value) copiedCommand.value = '';
    latestGatewayToken.value = null;
  }

  function stopOverviewPolling() {
    if (overviewCanvasTimer !== undefined) {
      clearTimeout(overviewCanvasTimer);
      overviewCanvasTimer = undefined;
    }
  }

  function triggerOverviewRefresh(revoked: boolean) {
    if (canvasUnsupported.value) return;
    if (activeTab.value !== 'overview' || document.visibilityState !== 'visible') {
      overviewNeedsCatchUp = true;
      if (revoked) pendingOverviewRevoked = true;
      return;
    }
    if (pollInFlight || workflowBusy.value || overviewCanvasLoading.value) {
      overviewNeedsCatchUp = true;
      if (revoked) pendingOverviewRevoked = true;
      return;
    }
    overviewNeedsCatchUp = false;
    pendingOverviewRevoked = false;
    pollInFlight = true;
    void loadOverviewCanvas(true).finally(() => {
      pollInFlight = false;
      if (
        activeTab.value === 'overview' &&
        document.visibilityState === 'visible' &&
        (pendingOverviewRevoked || overviewNeedsCatchUp)
      ) {
        const nextRevoked = pendingOverviewRevoked;
        triggerOverviewRefresh(nextRevoked);
      }
    });
  }

  function handleOverviewInvalidation(
    message: { type?: string; payload?: { revoked?: boolean; profileScope?: string } },
    sender: chrome.runtime.MessageSender,
  ) {
    if (
      sender.tab ||
      sender.id !== chrome.runtime.id ||
      message?.type !== NativeMessageType.OVERVIEW_INVALIDATED
    )
      return;
    const payload = message.payload;
    if (payload?.profileScope && profileScope && payload.profileScope !== profileScope) return;
    const revoked = Boolean(payload?.revoked);
    if (activeTab.value !== 'overview' || document.visibilityState !== 'visible') {
      overviewNeedsCatchUp = true;
      if (revoked) pendingOverviewRevoked = true;
      return;
    }
    if (revoked) {
      stopOverviewPolling();
      triggerOverviewRefresh(true);
      return;
    }
    if (overviewCanvasTimer !== undefined) return;
    overviewCanvasTimer = setTimeout(() => {
      overviewCanvasTimer = undefined;
      triggerOverviewRefresh(false);
    }, OVERVIEW_INVALIDATION_COALESCE_MS);
  }

  function syncOverviewPolling() {
    if (activeTab.value !== 'overview' || document.visibilityState !== 'visible') {
      stopOverviewPolling();
    }
  }

  let checkingLearningNotice = false;
  let showLearningNotice = false;
  async function checkLearningNotice() {
    if (
      checkingLearningNotice ||
      document.visibilityState !== 'visible' ||
      welcomeOpen.value ||
      connectionStatus.value !== 'online'
    )
      return;
    checkingLearningNotice = true;
    try {
      if (!showLearningNotice) {
        const response = await callManagement<{ pendingReview?: boolean }>('learning.status', {
          noticeOnly: true,
        });
        showLearningNotice = response.ok && response.data?.pendingReview === true;
      }
      if (
        showLearningNotice &&
        document.visibilityState === 'visible' &&
        !welcomeOpen.value &&
        connectionStatus.value === 'online'
      ) {
        showLearningNotice = false;
        notify(t('learningNewEvidence'));
      }
    } finally {
      checkingLearningNotice = false;
    }
  }

  function handleVisibilityChange() {
    void checkLearningNotice();
    if (document.visibilityState === 'visible' && activeTab.value === 'overview') {
      overviewNeedsCatchUp = false;
      pendingOverviewRevoked = false;
      stopOverviewPolling();
      void loadOverviewCanvas(true);
      if (connectionStatus.value === 'online') void loadSearchCoreConfig();
    }
    syncOverviewPolling();
  }

  async function toggleSearchProvider(provider: SearchCoreProviderId, enabled: boolean) {
    searchCoreError.value = '';
    setSearchProviderError(provider, '');
    const response = await callManagement<SearchCoreConfigView>('search_provider_set', {
      provider,
      enabled,
    });
    if (response.ok && response.data) {
      applySearchConfig(response.data);
      notify(t('settingsSaved'));
    } else {
      const message = responseError(response, t('settingSaveFailed'));
      const isApi = searchCoreConfig.value?.providers.some(
        (item) => item.provider === provider && item.kind === 'api',
      );
      if (isApi) setSearchProviderError(provider, message);
      else searchCoreError.value = message;
    }
  }

  async function addSearchApiKey(
    provider: SearchCoreApiProviderId | SearchCoreApiProvider,
    label: string,
    secret: string,
  ): Promise<boolean> {
    setSearchProviderError(provider, '');
    const response = await callManagement<{ config: SearchCoreConfigView }>('search_key_add', {
      provider,
      label,
      secret,
    });
    if (response.ok && response.data?.config) {
      applySearchConfig(response.data.config);
      notify(t('searchHubKeyAdded'));
      return true;
    }
    setSearchProviderError(provider, responseError(response, t('settingSaveFailed')));
    return false;
  }

  async function toggleSearchApiKey(keyId: string, enabled: boolean, provider?: string) {
    if (provider) setSearchProviderError(provider, '');
    else searchCoreError.value = '';
    const response = await callManagement<{ config: SearchCoreConfigView }>('search_key_toggle', {
      id: keyId,
      enabled,
    });
    if (response.ok && response.data?.config) {
      applySearchConfig(response.data.config);
      notify(t('settingsSaved'));
    } else {
      const message = responseError(response, t('settingSaveFailed'));
      if (provider) setSearchProviderError(provider, message);
      else searchCoreError.value = message;
    }
  }

  async function removeSearchApiKey(keyId: string, provider?: string) {
    if (provider) setSearchProviderError(provider, '');
    else searchCoreError.value = '';
    const response = await callManagement<{ config: SearchCoreConfigView }>('search_key_remove', {
      id: keyId,
    });
    if (response.ok && response.data?.config) {
      applySearchConfig(response.data.config);
      notify(t('searchHubKeyRemoved'));
    } else {
      const message = responseError(response, t('settingSaveFailed'));
      if (provider) setSearchProviderError(provider, message);
      else searchCoreError.value = message;
    }
  }

  async function resetSearchProvider(provider: SearchCoreApiProviderId | SearchCoreApiProvider) {
    setSearchProviderError(provider, '');
    const response = await callManagement<{ config: SearchCoreConfigView }>(
      'search_provider_reset',
      { provider, confirm: true },
    );
    if (response.ok && response.data?.config) {
      applySearchConfig(response.data.config);
      notify(t('settingsSaved'));
    } else {
      setSearchProviderError(provider, responseError(response, t('settingSaveFailed')));
    }
  }

  async function saveCustomSearchApi(input: {
    id?: string;
    name: string;
    templateId?: CustomSearchApiTemplateId;
    icon?: CustomSearchApiIcon;
    endpointUrl: string;
    method: 'GET' | 'POST';
    authMode: CustomSearchApiAuthMode;
    authHeaderName?: string;
    authQueryParam?: string;
    authBodyField?: string;
    authPrefix?: string;
    queryParamName?: string;
    limitParamName?: string;
    pageParamName?: string;
    staticQueryParams?: Record<string, string>;
    headers?: Record<string, string>;
    bodyTemplate?: string;
    mapping: CustomSearchApiFieldMapping;
  }): Promise<{ ok: true; provider: string } | { ok: false; error: string }> {
    const response = await callManagement<{
      provider?: { id: string };
      config?: SearchCoreConfigView;
    }>('search_custom_api_save', input);
    if (response.ok && response.data?.config && response.data.provider?.id) {
      applySearchConfig(response.data.config);
      setSearchProviderError(response.data.provider.id, '');
      notify(t('searchCustomSaved'));
      return { ok: true, provider: response.data.provider.id };
    }
    return { ok: false, error: responseError(response, t('settingSaveFailed')) };
  }

  async function deleteCustomSearchApi(provider: string): Promise<boolean> {
    setSearchProviderError(provider, '');
    const response = await callManagement<{ deleted?: boolean; config?: SearchCoreConfigView }>(
      'search_custom_api_delete',
      { provider },
    );
    if (response.ok && response.data?.config) {
      applySearchConfig(response.data.config);
      setSearchProviderError(provider, '');
      notify(t('searchCustomDeleted'));
      return true;
    }
    setSearchProviderError(provider, responseError(response, t('settingSaveFailed')));
    return false;
  }

  async function setAutoAddResearchPlugins(enabled: boolean) {
    searchCoreError.value = '';
    const response = await callManagement<SearchCoreConfigView>('search_config_set', {
      autoAddResearchPlugins: enabled,
    });
    if (response.ok && response.data) {
      applySearchConfig(response.data);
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
      applySearchConfig(response.data);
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

  async function loadChromeProfiles() {
    profilesLoading.value = true;
    profilesError.value = '';
    const response = await callManagement<{
      profiles: ChromeProfileEntry[];
      selectedProfiles: Record<string, SelectedChromeProfileView>;
      profileStatuses?: Record<string, { ok: boolean; code?: string; message?: string }>;
    }>('profiles_list');
    if (response.ok && response.data) {
      chromeProfiles.value = Array.isArray(response.data.profiles) ? response.data.profiles : [];
      selectedProfiles.value = response.data.selectedProfiles ?? {};
      selectedProfileStatuses.value = response.data.profileStatuses ?? {};
    } else {
      profilesError.value = responseError(response, t('settingSaveFailed'));
    }
    profilesLoading.value = false;
  }

  async function savePluginProfile(site: string, profileDirectory: string | null) {
    marketplaceMutationSeq += 1;
    profilesSaving.value = true;
    profilesError.value = '';
    const response = await callManagement<{
      site: string;
      selection: SelectedChromeProfileView | null;
      selectedProfiles: Record<string, SelectedChromeProfileView>;
      profileStatuses?: Record<string, { ok: boolean; code?: string; message?: string }>;
      state?: MarketplaceStatePayload;
    }>('plugin_profile_set', {
      site,
      profileDirectory,
    });
    if (response.ok && response.data) {
      selectedProfiles.value = response.data.selectedProfiles ?? {};
      selectedProfileStatuses.value = response.data.profileStatuses ?? {};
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
    if (backupBusy.value) return;
    backupBusy.value = true;
    backupNotice.value = '';
    try {
      const extensionSettings = await chrome.storage.local.get([
        'uiLanguage',
        'themePreference',
        'agentCursorMode',
        'agentWindowMode',
        'agentPausePersistent',
        'agentSitePolicy',
      ]);
      const response = await callManagement<BrowserPawBackupBundle>('backup_export', {
        extensionSettings,
      });
      if (!response.ok || !response.data) {
        backupNotice.value = responseError(response, t('exportFailed'));
        return;
      }
      const blob = new Blob([JSON.stringify(response.data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `browserpaw-backup-${new Date().toISOString().slice(0, 10)}.json`;
        anchor.click();
      } finally {
        URL.revokeObjectURL(url);
      }
      backupNotice.value = t('exportSuccess');
    } catch {
      backupNotice.value = t('exportFailed');
    } finally {
      backupBusy.value = false;
    }
  }

  async function readBackupFile(file: File) {
    if (backupBusy.value && !checkingBackup.value) return;
    const revision = ++backupRevision;
    backupResult.value = null;
    backupPreview.value = null;
    backupFileName.value = file.name;
    backupText.value = '';
    reviewedBackup = '';
    backupNotice.value = '';
    backupBusy.value = checkingBackup.value = true;
    try {
      if (file.size > 2 * 1024 * 1024) {
        backupNotice.value = t('backupInvalid');
        return;
      }
      const json = await file.text();
      if (revision !== backupRevision) return;
      backupText.value = json;
      await previewBackup();
    } catch {
      if (revision === backupRevision) backupNotice.value = t('backupInvalid');
    } finally {
      if (revision === backupRevision) backupBusy.value = checkingBackup.value = false;
    }
  }

  function handleFileInput(event: Event) {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) void readBackupFile(file);
    (event.target as HTMLInputElement).value = '';
  }

  function handleDrop(event: DragEvent) {
    dragActive.value = false;
    const file = event.dataTransfer?.files?.[0];
    if (file) void readBackupFile(file);
  }

  async function previewBackup() {
    if (backupBusy.value && !checkingBackup.value) return;
    const revision = ++backupRevision;
    const jsonText = backupText.value;
    reviewedBackup = '';
    backupPreview.value = null;
    backupBusy.value = checkingBackup.value = true;
    try {
      if (!jsonText.trim()) {
        backupNotice.value = t('noBackupSelected');
        return;
      }
      const response = await callManagement<BackupPreviewPayload>('backup_preview', { jsonText });
      if (revision !== backupRevision || jsonText !== backupText.value) return;
      if (response.ok && response.data?.valid) {
        backupPreview.value = response.data;
        reviewedBackup = jsonText;
        backupNotice.value = t('previewValid');
      } else backupNotice.value = responseError(response, t('previewInvalid'));
    } finally {
      if (revision === backupRevision) backupBusy.value = checkingBackup.value = false;
    }
  }

  async function confirmBackupImport() {
    if (backupBusy.value) return;
    if (!backupPreview.value?.valid || !reviewedBackup || reviewedBackup !== backupText.value) {
      backupNotice.value = t('previewInvalid');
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
    try {
      if (Object.keys(payload).length) await chrome.storage.local.set(payload);
      await Promise.all([
        readSettings(),
        loadMarketplace(),
        loadInsights(),
        loadSearchCoreConfig(),
        loadChromeProfiles(),
      ]);
      const skipped = response.data.skippedConflicts?.length ?? 0;
      const warnings = response.data.warnings.length;
      backupNotice.value =
        skipped > 0
          ? [t('backupSkippedSummary', { count: skipped }), warnings ? t('importWarnings') : '']
              .filter(Boolean)
              .join(' · ')
          : warnings
            ? t('importWarnings')
            : t('backupImportSuccess');
    } catch {
      backupNotice.value = t('importFailed');
    } finally {
      backupBusy.value = false;
    }
  }

  function invalidateDiagnosticsState(clearDoctor: boolean) {
    diagnosticsSeq += 1;
    cachePreviewSeq += 1;
    taskFilesSeq += 1;
    diagnosticsStale.value = true;
    diagnosticsLoading.value = false;
    doctorLoading.value = false;
    cachePreviewLoading.value = false;
    cacheClearing.value = false;
    taskFilesLoading.value = false;
    taskFilesDeleting.value = false;
    selectedTaskFileIds.value = [];
    taskFilesPreview.value = null;
    if (clearDoctor) {
      doctorResult.value = null;
      doctorData.value = null;
    }
  }

  async function loadDiagnostics() {
    if (diagnosticsLoading.value || doctorLoading.value) return;
    const seq = ++diagnosticsSeq;
    diagnosticsLoading.value = true;
    diagnosticsNotice.value = '';
    diagnosticsFailed.value = false;
    const response = await callManagement<DiagnosticsSummaryPayload>('diagnostics_summary');
    if (seq !== diagnosticsSeq) return;
    if (response.ok && response.data) {
      diagnostics.value = response.data;
      checkedAt.value = Date.now();
      diagnosticsStale.value = false;
    } else {
      diagnosticsFailed.value = true;
      diagnosticsNotice.value = responseError(response, t('managementFailed'));
      invalidateDiagnosticsState(false);
    }
    diagnosticsLoading.value = false;
  }

  async function runDoctor() {
    if (doctorLoading.value || diagnosticsLoading.value) return;
    const seq = ++diagnosticsSeq;
    doctorLoading.value = true;
    diagnosticsNotice.value = '';
    diagnosticsFailed.value = false;
    const response = await callManagement<DiagnosticsDoctorPayload>('diagnostics_doctor');
    if (seq !== diagnosticsSeq) return;
    if (response.ok && response.data) {
      doctorResult.value = response.data;
      doctorData.value = response.data.doctor;
      diagnostics.value = response.data.diagnostics;
      checkedAt.value = Date.now();
      diagnosticsStale.value = false;
      if (response.data.connectionOk === false) {
        diagnosticsFailed.value = true;
        diagnosticsNotice.value = t('doctorConnectionIssue');
      } else if (response.data.healthy === false) {
        diagnosticsNotice.value = response.data.buildMismatch
          ? t('doctorBuildMismatch')
          : t('doctorIssuesFound');
      } else {
        diagnosticsNotice.value = t('doctorSuccess');
      }
    } else {
      doctorResult.value = null;
      doctorData.value = null;
      diagnosticsFailed.value = true;
      diagnosticsNotice.value = responseError(response, t('doctorFailed'));
      invalidateDiagnosticsState(false);
    }
    doctorLoading.value = false;
  }

  async function loadCachePreview() {
    if (cachePreviewLoading.value || cacheClearing.value) return;
    const seq = ++cachePreviewSeq;
    cachePreviewLoading.value = true;
    cacheError.value = '';
    const response = await callManagement<DiagnosticsCachePreviewPayload>(
      'diagnostics_cache_preview',
    );
    if (seq !== cachePreviewSeq) return;
    cachePreviewLoading.value = false;
    if (unsupported(response)) {
      storageHostUpgradeNeeded.value = true;
      return;
    }
    if (response.ok && response.data) {
      cachePreview.value = response.data;
      return;
    }
    cacheError.value = responseError(response, t('managementFailed'));
  }

  async function clearRebuildableCache(categories: RebuildableCacheCategoryId[]) {
    if (cacheClearing.value || !categories.length) return;
    const seq = ++cachePreviewSeq;
    cachePreviewLoading.value = false;
    cacheClearing.value = true;
    cacheError.value = '';
    const response = await callManagement<DiagnosticsCacheClearPayload>('diagnostics_cache_clear', {
      categories,
    });
    if (seq !== cachePreviewSeq) return;
    cacheClearing.value = false;
    if (response.ok && response.data) {
      cachePreview.value = response.data.preview;
      cacheClearResult.value = response.data;
      if (categories.includes('site_icons')) {
        invalidateSiteIconCache(true);
        clearSiteColorCache();
      }
      return;
    }
    if (unsupported(response)) storageHostUpgradeNeeded.value = true;
    cacheError.value = responseError(response, t('managementFailed'));
  }

  async function loadTaskFilesPreview() {
    if (taskFilesLoading.value || taskFilesDeleting.value) return;
    const seq = ++taskFilesSeq;
    taskFilesLoading.value = true;
    taskFilesError.value = '';
    selectedTaskFileIds.value = [];
    const response = await callManagement<DiagnosticsTaskFilesPreviewPayload>(
      'diagnostics_task_files_preview',
    );
    if (seq !== taskFilesSeq) return;
    taskFilesLoading.value = false;
    if (unsupported(response)) {
      storageHostUpgradeNeeded.value = true;
      return;
    }
    if (response.ok && response.data) {
      taskFilesPreview.value = response.data;
      return;
    }
    taskFilesError.value = responseError(response, t('managementFailed'));
  }

  function resetTaskFilesSelection() {
    selectedTaskFileIds.value = [];
  }

  async function deleteSelectedTaskFiles(confirmed: boolean) {
    const preview = taskFilesPreview.value;
    const selected = [...selectedTaskFileIds.value];
    if (taskFilesDeleting.value || confirmed !== true || !selected.length || !preview?.previewId)
      return;
    const deletable = new Set(
      preview.items.filter((item) => item.deletable).map((item) => item.opaqueId),
    );
    if (selected.some((id) => !deletable.has(id))) return;
    const seq = ++taskFilesSeq;
    taskFilesLoading.value = false;
    taskFilesDeleting.value = true;
    taskFilesError.value = '';
    const response = await callManagement<DiagnosticsTaskFilesDeletePayload>(
      'diagnostics_task_files_delete',
      {
        previewId: preview.previewId,
        opaqueIds: selected,
        confirmed: true,
      },
    );
    if (seq !== taskFilesSeq) return;
    taskFilesDeleting.value = false;
    if (response.ok && response.data) {
      taskFilesPreview.value = response.data.preview;
      taskFilesDeleteResult.value = response.data;
      selectedTaskFileIds.value = [];
      return;
    }
    if (unsupported(response)) storageHostUpgradeNeeded.value = true;
    taskFilesError.value = responseError(response, t('managementFailed'));
  }

  const derivedDiagnostics = computed(() => {
    const offline =
      connectionStatus.value === 'offline' || connectionStatus.value === 'unavailable';
    const summary = diagnostics.value;
    const doctor = doctorResult.value;
    const buildMismatch =
      doctor?.buildMismatch === true ||
      doctor?.buildComparison === 'mismatch' ||
      summary?.buildMismatch === true ||
      summary?.buildComparison === 'mismatch';

    let extensionStatus: DiagnosticNodeStatus = 'ok';
    if (storageUnavailable.value || invalidPolicy.value || invalidPause.value)
      extensionStatus = 'failed';
    else if (buildMismatch) extensionStatus = 'degraded';

    let nativeHostStatus: DiagnosticNodeStatus;
    if (
      offline ||
      diagnosticsFailed.value ||
      summary?.hostRunning === false ||
      summary?.extensionConnected === false ||
      doctor?.connectionOk === false
    )
      nativeHostStatus = 'failed';
    else if (buildMismatch || doctor?.healthy === false) nativeHostStatus = 'degraded';
    else if (
      connectionStatus.value === 'online' &&
      summary?.hostRunning === true &&
      summary?.extensionConnected === true
    )
      nativeHostStatus = 'ok';
    else nativeHostStatus = 'unchecked';

    const nodes: DerivedDiagnosticNode[] = [
      {
        id: 'extension',
        status: extensionStatus,
        evidenceSource: extensionStatus === 'ok' ? 'measured' : 'fallback',
      },
      {
        id: 'nativeHost',
        status: nativeHostStatus,
        evidenceSource:
          nativeHostStatus === 'unchecked'
            ? 'unchecked'
            : offline || diagnosticsFailed.value
              ? 'fallback'
              : 'measured',
      },
    ];

    const cliProbe = (doctor?.nodes ?? summary?.nodes)?.find((node) => node.id === 'cli');
    const hasMeasuredCli =
      nativeHostStatus !== 'failed' &&
      nativeHostStatus !== 'unchecked' &&
      cliProbe?.evidenceSource === 'measured';
    nodes.push(
      hasMeasuredCli
        ? {
            id: 'cli',
            status: cliProbe.status,
            evidenceSource: 'measured',
            ...(cliProbe.summary ? { detail: cliProbe.summary } : {}),
          }
        : { id: 'cli', status: 'unchecked', evidenceSource: 'unchecked' },
    );

    let primaryIssue: DiagnosticsPrimaryIssue;
    if (storageUnavailable.value || invalidPolicy.value || invalidPause.value) {
      primaryIssue = {
        kind: 'settings_invalid',
        severity: 'failed',
        locationNode: 'extension',
        title: t('diagIssueSettingsInvalidTitle'),
        impact: t('diagIssueSettingsInvalidImpact'),
        nextStep: storageUnavailable.value
          ? t('storageUnavailable')
          : invalidPolicy.value
            ? t('invalidPolicy')
            : t('invalidPause'),
        needsRepair: true,
      };
    } else if (offline || diagnosticsFailed.value || nativeHostStatus === 'failed') {
      primaryIssue = {
        kind: 'offline',
        severity: 'failed',
        locationNode: 'nativeHost',
        title: t('diagIssueOfflineTitle'),
        impact: t('diagIssueOfflineImpact'),
        nextStep: repairCommand.value || t('runDoctor'),
        needsRepair: true,
      };
    } else if (buildMismatch) {
      primaryIssue = {
        kind: 'build_mismatch',
        severity: 'degraded',
        locationNode: 'extension',
        title: t('diagIssueBuildMismatchTitle'),
        impact: t('diagIssueBuildMismatchImpact'),
        nextStep: t('updateHost'),
        needsRepair: true,
      };
    } else if (doctor?.healthy === false) {
      primaryIssue = {
        kind: 'doctor_failed',
        severity: 'degraded',
        locationNode: 'nativeHost',
        title: t('diagIssueDoctorFailTitle'),
        impact: t('diagIssueDoctorFailImpact'),
        nextStep: repairCommand.value || t('runDoctor'),
        needsRepair: true,
      };
    } else if (nativeHostStatus === 'ok') {
      primaryIssue = {
        kind: 'healthy',
        severity: 'ok',
        locationNode: null,
        title: t('diagIssueHealthyTitle'),
        impact: t('diagIssueHealthyImpact'),
        nextStep: '',
        needsRepair: false,
      };
    } else {
      primaryIssue = {
        kind: 'checking',
        severity: 'checking',
        locationNode: null,
        title: t('pageSummaryChecking'),
        impact: '',
        nextStep: '',
        needsRepair: false,
      };
    }

    const userNotes: string[] = [];
    if (!invalidPause.value && !storageUnavailable.value && !agentControlEnabled.value)
      userNotes.push(t('diagIssuePausedNote'));
    if (!storageUnavailable.value && cursorMode.value === 'off')
      userNotes.push(t('diagIssueCursorOffNote'));

    return {
      nodes,
      primaryIssue,
      userNotes,
      checkedAtLabel: checkedAt.value ? summaryTime(checkedAt.value) : '',
      diagnosticsStale: diagnosticsStale.value,
    };
  });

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
    void Promise.all([
      loadInsights(),
      loadMarketplace(),
      loadSearchCoreConfig(),
      loadOverviewCanvas(),
      loadGatewayStatus(),
    ]);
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

  function selectMarketplaceView(view: MarketplaceView, writeHash = true, siteKey = '') {
    requestedMarketplaceSite.value = siteKey;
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

  function syncDiagnosticsOnOpen() {
    if (!diagnostics.value || diagnosticsStale.value) void loadDiagnostics();
    void loadCachePreview();
  }

  watch(connectionStatus, (status, previous) => {
    if (status === 'online') void checkLearningNotice();
    if (status === 'offline' || status === 'unavailable') {
      overviewSnapshotSeq++;
      insightsSeq++;
      insightsLoading.value = false;
      workflowRevision++;
      workflowBusy.value = '';
      overviewCanvasLoading.value = false;
      invalidateSiteIconCache(false);
      dropLiveState();
      invalidateDiagnosticsState(true);
    } else if (status === 'online' && previous !== 'checking') {
      canvasUnsupported.value = false;
      workflowUnsupported.value = false;
      void loadGatewayStatus();
      void loadOverviewCanvas();
      void loadSearchCoreConfig();
      void loadMarketplace();
      if (activeTab.value === 'diagnostics') syncDiagnosticsOnOpen();
    }
  });

  watch(activeTab, (tab) => {
    if (tab === 'learning') void checkLearningNotice();
    if (tab !== 'overview') openOverviewPanel(null);
    if (tab === 'overview') {
      if (connectionStatus.value === 'online') void loadSearchCoreConfig();
      void loadOverviewCanvas(true);
      void loadGatewayStatus();
    }
    if (tab === 'diagnostics') syncDiagnosticsOnOpen();
    if (tab === 'marketplace' && !marketplaceLoading.value) {
      if (marketplace.value) void refreshCatalog();
      else void loadMarketplace();
    }
    if (tab !== 'marketplace') {
      showImportPanel.value = false;
      requestedMarketplaceSite.value = '';
    }
    syncOverviewPolling();
  });

  function openSitePolicyRules() {
    selectTab('control', false);
    window.history.replaceState(
      {},
      '',
      window.location.pathname + window.location.search + '#site-policy',
    );
    sitePolicyDrawerRequested.value += 1;
    void nextTick(() => document.getElementById('site-policy')?.scrollIntoView({ block: 'start' }));
  }

  function syncTabFromHash() {
    const hash = window.location.hash;
    if (hash === '#site-policy') {
      selectTab('control', false);
      sitePolicyDrawerRequested.value += 1;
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
    chrome.runtime.onMessage.addListener(handleOverviewInvalidation);
    void Promise.all([
      loadInsights(),
      loadMarketplace(),
      loadSearchCoreConfig(),
      loadOverviewCanvas(),
      loadGatewayStatus(),
      readSettings(),
    ]);
    void maybeOpenWelcome().then(checkLearningNotice);
    syncTabFromHash();
    window.addEventListener('hashchange', syncTabFromHash);
    window.addEventListener('focus', checkLearningNotice);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    syncOverviewPolling();
  });

  onUnmounted(() => {
    stopOverviewPolling();
    insightsSeq++;
    overviewSnapshotSeq++;
    chrome.storage.onChanged.removeListener(handleStorageChange);
    chrome.runtime.onMessage.removeListener(handleOverviewInvalidation);
    window.removeEventListener('hashchange', syncTabFromHash);
    window.removeEventListener('focus', checkLearningNotice);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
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
    overviewCanvas,
    overviewCanvasLoading,
    canvasUnsupported,
    workflowUnsupported,
    overviewOffline,
    inspectedWorkflowId,
    overviewPanel,
    highlightedWorkflowId,
    protectedCanvasTaskIds,
    workflows,
    pinnedWorkflowId,
    workflowsLoading,
    workflowBusy,
    gatewayStatus,
    gatewayLoading,
    gatewayBusy,
    gatewayError,
    latestGatewayToken,
    searchCoreConfig,
    searchCoreLoading,
    searchCoreError,
    searchProviderErrors,
    verifyingProvider,
    readySearchSourceCount,
    learningSummary,
    syncLearningSummary,
    chromeProfiles,
    selectedProfiles,
    selectedProfileStatuses,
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
    marketplaceRecoveryKind,
    mirrorEnabled,
    customMirrorBase,
    savingMirror,
    searchQuery,
    searchField,
    installedFirst,
    categoryFilter,
    marketplaceView,
    marketplaceNavExpanded,
    requestedMarketplaceSite,
    marketDetailOpen,
    sourceFilter,
    installedPluginCount,
    activePluginCount,
    allMarketplaceSites,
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
    autoDiscoverOfficialPlugins,
    savingAutoDiscover,
    preferencesLoaded,
    preferencesError,
    choicesError,
    sitePolicyDrawerRequested,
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
    diagnosticsNotice,
    diagnosticsFailed,
    diagnosticsStale,
    doctorData,
    doctorResult,
    derivedDiagnostics,
    cachePreview,
    cachePreviewLoading,
    cacheClearing,
    cacheError,
    cacheClearResult,
    storageHostUpgradeNeeded,
    taskFilesPreview,
    taskFilesLoading,
    taskFilesDeleting,
    taskFilesError,
    taskFilesDeleteResult,
    selectedTaskFileIds,
    memoryIconCacheEntries,
    notify,
    responseError,
    copyText,
    copyCliCommand,
    loadInsights,
    loadOverviewCanvas,
    setProtectedCanvasTaskIds,
    openOverviewPanel,
    setHighlightedWorkflowId,
    focusCanvasTab,
    loadWorkflows,
    pinWorkflow,
    resumeWorkflow,
    cancelWorkflow,
    deleteWorkflow,
    loadGatewayStatus,
    createGatewayClient,
    configureGatewayAccess,
    configureGatewayTailscale,
    updateGatewayClient,
    revokeGatewayClient,
    dismissGatewayToken,
    loadSearchCoreConfig,
    clearSearchCoreError,
    toggleSearchProvider,
    addSearchApiKey,
    toggleSearchApiKey,
    removeSearchApiKey,
    resetSearchProvider,
    verifySearchProvider,
    saveCustomSearchApi,
    deleteCustomSearchApi,
    setAutoAddResearchPlugins,
    toggleResearchPlugin,
    loadChromeProfiles,
    savePluginProfile,
    loadXhsHandoff,
    dismissXhsHandoff,
    applyMarketplaceState,
    loadMarketplace,
    runPluginAction,
    installPlugin,
    reinstallOfficialPlugin,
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
    toggleAutoDiscoverOfficialPlugins,
    pluginDisplayName,
    pluginDescription,
    pluginStatus,
    clearSearch,
    exportBackup,
    readBackupFile,
    handleFileInput,
    handleDrop,
    previewBackup,
    confirmBackupImport,
    loadDiagnostics,
    runDoctor,
    loadCachePreview,
    clearRebuildableCache,
    loadTaskFilesPreview,
    resetTaskFilesSelection,
    deleteSelectedTaskFiles,
    formatBytes,
    formatEventTime,
    maybeOpenWelcome,
    openWelcome,
    closeWelcome,
    handleWelcomeComplete,
    selectTab,
    openSitePolicyRules,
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
