<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  GITHUB_REPO_URL,
  type CapabilityStableSource,
  type MarketplacePluginView,
  type MarketplaceSourceLabel,
} from 'chrome-mcp-shared';
import CategoryGlyph from './CategoryGlyph.vue';
import { cycleDialogFocus } from '../dialog-focus';
import SiteIcon from './SiteIcon.vue';
import ViewStack from './ViewStack.vue';
import AnimatedNumber from './AnimatedNumber.vue';
import MediaDependency from './MediaDependency.vue';
import XiaohongshuProfilePanel from './XiaohongshuProfilePanel.vue';
import {
  siteCapabilityPreview,
  hasMediaExport,
  pluginMediaTools,
  pluginSourceLabel,
  summarizeSiteBlock,
  type PluginSite,
} from '../plugin-sites';
import {
  useOptionsCenterContext,
  type MarketplaceSourceFilter,
} from '../composables/useOptionsCenter';

const {
  t,
  language,
  mirrorEnabled,
  customMirrorBase,
  savingMirror,
  marketplaceLoading,
  marketplace,
  refreshingCatalog,
  refreshCatalog,
  saveMirrorPreferences,
  mirrorChain,
  autoDiscoverOfficialPlugins,
  savingAutoDiscover,
  preferencesLoaded,
  preferencesError,
  choicesError,
  toggleAutoDiscoverOfficialPlugins,
  marketplaceView,
  requestedMarketplaceSite,
  marketDetailOpen,
  selectMarketplaceView,
  sourceFilter,
  allMarketplaceSites,
  featuredSites,
  installedPluginCount,
  showImportPanel,
  importText,
  importGithubUrl,
  importPreview,
  previewingImport,
  clearImportPreview,
  previewImportPlugin,
  importingPlugin,
  importPlugin,
  searchField,
  searchQuery,
  clearSearch,
  filteredPlugins,
  installedFirst,
  categoryFilters,
  categoryFilter,
  categoryCounts,
  marketplaceError,
  marketplaceRecoveryCommand,
  marketplaceRecoveryKind,
  pluginDisplayName,
  pluginStatus,
  pluginDescription,
  marketplaceBusy,
  installPlugin,
  reinstallOfficialPlugin,
  togglePlugin,
  uninstallPlugin,
  activateLearnedCapability,
  rollbackLearnedCapability,
  searchCoreConfig,
  toggleResearchPlugin,
  copyText,
} = useOptionsCenterContext();

const stageRef = ref<HTMLElement>();
const importDialog = ref<HTMLDialogElement>();
const refreshTitle = computed(() => {
  const updated = marketplace.value?.catalogUpdatedAt;
  return updated
    ? `${t('catalogRefresh')} · ${new Date(updated).toLocaleString(language.value)}`
    : t('catalogRefresh');
});
const recoveryGuide = computed(() =>
  marketplaceRecoveryKind.value === 'verify' ? t('pluginVerifyGuide') : t('uninstallGuide'),
);
const recoveryActionLabel = computed(() =>
  marketplaceRecoveryKind.value === 'verify' ? t('pluginVerifyCommand') : t('uninstallCommand'),
);
function isOfficialCatalogPlugin(plugin: MarketplacePluginView): boolean {
  return (
    plugin.trustTier === 'official' &&
    plugin.sourceType !== 'recipe' &&
    (plugin.stableSource ?? pluginSourceLabel(plugin)) === 'official'
  );
}
watch(
  showImportPanel,
  (open) => {
    marketplaceError.value = '';
    marketplaceRecoveryCommand.value = '';
    marketplaceRecoveryKind.value = '';
    if (open) importDialog.value?.showModal();
    else importDialog.value?.close();
  },
  { flush: 'post' },
);
const scrimRef = ref<HTMLElement>();
const detailPanelRef = ref<HTMLElement>();
const detailBodyRef = ref<HTMLElement>();
const activeSiteKey = ref('');
const detailScope = ref<'matched' | 'all'>('matched');
const isClosing = ref(false);
const pendingReader = ref('');
const showCustomMirror = ref(false);
const recoveryCopied = ref(false);
let recoveryCopyTimer: ReturnType<typeof setTimeout> | undefined;
const stageBounds = ref({ top: 0, left: 0, width: 0, height: 0 });

async function copyRecoveryCommand(cmd: string) {
  if (!(await copyText(cmd, t('copied')))) return;
  recoveryCopied.value = true;
  if (recoveryCopyTimer !== undefined) clearTimeout(recoveryCopyTimer);
  recoveryCopyTimer = setTimeout(() => {
    recoveryCopyTimer = undefined;
    recoveryCopied.value = false;
  }, 1600);
}
const pluginDevDocsUrl = `${GITHUB_REPO_URL}/blob/main/docs/development/SITE_PLUGINS.md`;

const sourceFilters = computed<Array<{ value: MarketplaceSourceFilter; label: string }>>(() => [
  { value: 'all', label: t('marketplaceSourceAll') },
  { value: 'official', label: t('marketplaceSourceOfficial') },
  { value: 'learned', label: t('marketplaceSourceLearned') },
  { value: 'custom', label: t('marketplaceSourceCustom') },
  { value: 'third-party', label: t('marketplaceSourceThirdParty') },
]);

const showFeaturedStrip = computed(
  () =>
    marketplaceView.value === 'discover' &&
    !searchQuery.value.trim() &&
    categoryFilter.value === 'all' &&
    (sourceFilter.value === 'all' || sourceFilter.value === 'official') &&
    featuredSites.value.length > 0,
);

let activeAnimations: Animation[] = [];
let modalRunId = 0;
let lastTriggerButton: HTMLElement | null = null;

const matchedActiveSite = computed<PluginSite | null>(
  () =>
    filteredPlugins.value.find((site) => site.key === activeSiteKey.value) ??
    featuredSites.value.find((site) => site.key === activeSiteKey.value) ??
    null,
);

const fullActiveSite = computed<PluginSite | null>(
  () => allMarketplaceSites.value.find((site) => site.key === activeSiteKey.value) ?? null,
);

const hasSiteScopeSwitch = computed(() =>
  Boolean(
    matchedActiveSite.value &&
    fullActiveSite.value &&
    fullActiveSite.value.plugins.length > matchedActiveSite.value.plugins.length,
  ),
);

const activeSite = computed<PluginSite | null>(() => {
  if (!activeSiteKey.value) return null;
  if (detailScope.value === 'all' && fullActiveSite.value) return fullActiveSite.value;
  return matchedActiveSite.value ?? fullActiveSite.value;
});

const activeSummary = computed(() => activeSite.value && summarizeSiteBlock(activeSite.value));

const sharedReader = computed(() => {
  const readers = activeSite.value?.plugins.filter(hasMediaExport) ?? [];
  if (readers.length < 2) return undefined;
  const tools = pluginMediaTools(readers[0]).join(',');
  return readers.every((reader) => pluginMediaTools(reader).join(',') === tools)
    ? readers[0]
    : undefined;
});

function sourceBadgeFor(label: MarketplaceSourceLabel | CapabilityStableSource): {
  label: string;
  tone: string;
} {
  if (label === 'official') return { label: t('sourceLabelOfficial'), tone: 'official' };
  if (label === 'learned') return { label: t('sourceLabelLearned'), tone: 'learned' };
  if (label === 'custom') return { label: t('sourceLabelCustom'), tone: 'custom' };
  if (label === 'reviewed-third-party')
    return { label: t('sourceLabelReviewedThirdParty'), tone: 'reviewed' };
  return { label: t('sourceLabelImportedThirdParty'), tone: 'imported' };
}

function siteSourceBadges(
  labels: MarketplaceSourceLabel[],
): Array<{ key: string; label: string; tone: string }> {
  if (sourceFilter.value === 'all' && labels.length > 1) {
    return [
      {
        key: 'multi',
        label: t('marketMultiSources', { count: labels.length }),
        tone: 'multi',
      },
    ];
  }
  if (sourceFilter.value === 'all' && labels[0] && labels[0] !== 'official') {
    return [{ key: labels[0], ...sourceBadgeFor(labels[0]) }];
  }
  return [];
}

function cardContent(site: PluginSite) {
  const summary = summarizeSiteBlock(site);
  const actions = siteCapabilityPreview(site, site.plugins.map(pluginDisplayName), language.value);
  const research = site.plugins.some((plugin) => plugin.active && isPluginInResearch(plugin));
  const eligible = site.plugins.some((plugin) => plugin.active && plugin.researchCapable);
  const readyToEnable = site.plugins.some(
    (plugin) =>
      (plugin.officialCatalogMatch || plugin.activeOfficialCatalogMatch) && !plugin.active,
  );
  const needsOfficialReinstall = site.plugins.some(
    (plugin) =>
      plugin.installed &&
      !plugin.active &&
      !plugin.officialCatalogMatch &&
      isOfficialCatalogPlugin(plugin) &&
      !plugin.activeOfficialCatalogMatch,
  );
  const officialUpdate = site.plugins.some(
    (plugin) =>
      plugin.active &&
      (plugin.officialCatalogMatch ||
        (isOfficialCatalogPlugin(plugin) && !plugin.activeOfficialCatalogMatch)),
  );
  const needsCheck = site.plugins.some(
    (plugin) =>
      plugin.verificationState === 'candidate' &&
      !plugin.officialCatalogMatch &&
      (plugin.hasCandidate || !plugin.disabled || pluginSourceLabel(plugin) !== 'official'),
  );
  const pending =
    needsCheck ||
    site.plugins.some((plugin) => plugin.hasCandidate && !plugin.officialCatalogMatch);
  const publicFeed = site.plugins.some(
    (plugin) => plugin.id === 'hackernews-top-stories' && pluginSourceLabel(plugin) === 'official',
  );
  const hint =
    needsOfficialReinstall || officialUpdate
      ? t('marketCardOfficialReinstall')
      : pending
        ? t(needsCheck ? 'marketCardCheck' : 'marketCardCandidate')
        : research
          ? t('marketCardReady')
          : summary.hasLoginRequired
            ? t('marketCardLogin')
            : summary.hasProfileRequired
              ? t('siteProfileRequired')
              : eligible
                ? t('marketCardEligible')
                : summary.mediaTools.length
                  ? t('marketCardMedia')
                  : publicFeed
                    ? t('marketCardPublic')
                    : site.domain;
  const state =
    marketplaceView.value === 'installed'
      ? t('marketCardInstalled', { installed: summary.installedCount, active: summary.activeCount })
      : summary.activeCount
        ? t('marketCardActive', { active: summary.activeCount, total: summary.totalCount })
        : readyToEnable
          ? t('marketCardEnableReady')
          : summary.installedCount
            ? t('marketCardPaused')
            : t('marketCardAvailable', { count: summary.totalCount });
  return {
    site,
    summary,
    ...actions,
    hint,
    state,
    pending,
    updateReady: needsOfficialReinstall || officialUpdate,
    research,
    badges: siteSourceBadges(summary.sourceLabels),
  };
}

const siteCards = computed(() => filteredPlugins.value.map(cardContent));
const featuredCards = computed(() => featuredSites.value.map(cardContent));

function isPluginInResearch(plugin: MarketplacePluginView): boolean {
  return (
    plugin.researchEnabled === true ||
    (searchCoreConfig.value?.researchPluginIds ?? []).includes(plugin.id)
  );
}

function pluginStatusTone(plugin: MarketplacePluginView): string {
  if (plugin.installed && plugin.active) return 'active';
  if (plugin.installed && !plugin.active) return 'disabled';
  if (plugin.userChoice === 'uninstalled') return 'warning';
  if (plugin.discoverable) return 'discoverable';
  return 'neutral';
}

function verificationBadgeLabel(plugin: MarketplacePluginView): string {
  if (plugin.verificationState === 'verified') return t('verificationStateVerified');
  if (plugin.verificationState === 'candidate') return t('verificationStateCandidate');
  return t('verificationStateUnverified');
}

function cancelAnimations() {
  for (const anim of activeAnimations) {
    try {
      anim.cancel();
    } catch {}
  }
  activeAnimations = [];
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

function updateStageBounds() {
  if (!activeSiteKey.value) return;
  const stageEl = stageRef.value;
  const container = (stageEl?.closest('.main-content') as HTMLElement | null) ?? stageEl;
  if (!container) return;
  const rect = container.getBoundingClientRect();
  const top = Math.max(0, Math.round(rect.top));
  const bottom = Math.min(window.innerHeight, Math.round(rect.bottom));
  const left = Math.max(0, Math.round(rect.left));
  const right = Math.min(window.innerWidth, Math.round(rect.right));
  stageBounds.value = {
    top,
    left,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

function computeFlipDelta(originRect: DOMRect, targetRect: DOMRect) {
  const dx = originRect.left + originRect.width / 2 - (targetRect.left + targetRect.width / 2);
  const dy = originRect.top + originRect.height / 2 - (targetRect.top + targetRect.height / 2);
  const sx = originRect.width / Math.max(1, targetRect.width);
  const sy = originRect.height / Math.max(1, targetRect.height);
  const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value));
  const tiltY = clamp(dx / 72, 4.5);
  const tiltX = clamp(-dy / 72, 3.5);
  return { dx, dy, sx, sy, tiltX, tiltY };
}

async function openSite(siteKey: string, event?: Event) {
  requestedMarketplaceSite.value = '';
  if (activeSiteKey.value === siteKey && !isClosing.value) return;
  marketplaceError.value = '';
  marketplaceRecoveryCommand.value = '';
  marketplaceRecoveryKind.value = '';
  cancelAnimations();
  const runId = ++modalRunId;
  isClosing.value = false;
  const trigger =
    event?.currentTarget instanceof HTMLElement
      ? event.currentTarget
      : (stageRef.value?.querySelector<HTMLElement>(
          `[aria-controls="capabilities-${CSS.escape(siteKey)}"]`,
        ) ??
        searchField.value ??
        null);
  lastTriggerButton = trigger;
  const originRect = trigger?.getBoundingClientRect();

  activeSiteKey.value = siteKey;
  detailScope.value = event ? 'matched' : 'all';
  updateStageBounds();
  pendingReader.value = '';
  await nextTick();
  if (runId !== modalRunId) return;

  const panelEl = detailPanelRef.value;
  const scrimEl = scrimRef.value;
  const bodyEl = detailBodyRef.value;
  if (!panelEl) return;

  if (!prefersReducedMotion() && originRect && typeof panelEl.animate === 'function') {
    const targetRect = panelEl.getBoundingClientRect();
    const { dx, dy, sx, sy, tiltX, tiltY } = computeFlipDelta(originRect, targetRect);
    if (scrimEl) {
      activeAnimations.push(
        scrimEl.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: 420,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'both',
        }),
      );
    }
    activeAnimations.push(
      panelEl.animate(
        [
          {
            transform: `perspective(1200px) translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy}) rotateX(${tiltX}deg) rotateY(${tiltY}deg)`,
            opacity: 0,
          },
          {
            transform:
              'perspective(1200px) translate3d(0px, 0px, 0) scale(1, 1) rotateX(0deg) rotateY(0deg)',
            opacity: 1,
          },
        ],
        {
          duration: 450,
          easing: 'cubic-bezier(0.24, 0.72, 0.24, 1)',
        },
      ),
    );
    if (bodyEl) {
      activeAnimations.push(
        bodyEl.animate(
          [
            { opacity: 0, transform: 'translate3d(0, 8px, 0)' },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
          ],
          {
            duration: 300,
            delay: 90,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            fill: 'both',
          },
        ),
      );
    }
  }
  panelEl.focus({ preventScroll: true });
}

async function closeSite() {
  if (!activeSiteKey.value || isClosing.value) return;
  marketplaceError.value = '';
  marketplaceRecoveryCommand.value = '';
  marketplaceRecoveryKind.value = '';
  const runId = ++modalRunId;
  isClosing.value = true;
  const panelEl = detailPanelRef.value;
  const scrimEl = scrimRef.value;
  const originRect = lastTriggerButton?.isConnected && lastTriggerButton.getBoundingClientRect();

  if (!prefersReducedMotion() && panelEl && originRect && typeof panelEl.animate === 'function') {
    const { transform, opacity } = getComputedStyle(panelEl);
    const scrimOpacity = scrimEl ? getComputedStyle(scrimEl).opacity : '0';
    const bodyOpacity = detailBodyRef.value ? getComputedStyle(detailBodyRef.value).opacity : '0';
    cancelAnimations();
    const targetRect = panelEl.getBoundingClientRect();
    const { dx, dy, sx, sy, tiltX, tiltY } = computeFlipDelta(originRect, targetRect);
    for (const child of panelEl.children) {
      activeAnimations.push(
        child.animate(
          [{ opacity: child === detailBodyRef.value ? bodyOpacity : 1 }, { opacity: 0 }],
          { duration: 110, fill: 'forwards' },
        ),
      );
    }
    if (scrimEl) {
      activeAnimations.push(
        scrimEl.animate([{ opacity: scrimOpacity }, { opacity: 0 }], {
          duration: 220,
          easing: 'ease-out',
          fill: 'forwards',
        }),
      );
    }
    const panelAnim = panelEl.animate(
      [
        { transform, opacity },
        {
          transform: `perspective(1200px) translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy}) rotateX(${tiltX}deg) rotateY(${tiltY}deg)`,
          opacity: 0,
        },
      ],
      {
        duration: 250,
        easing: 'cubic-bezier(0.32, 0.04, 0.28, 1)',
        fill: 'forwards',
      },
    );
    activeAnimations.push(panelAnim);
    await panelAnim.finished.catch(() => undefined);
  }

  if (runId !== modalRunId) return;
  cancelAnimations();
  activeSiteKey.value = '';
  pendingReader.value = '';
  isClosing.value = false;
  await nextTick();
  lastTriggerButton?.focus({ preventScroll: true });
  lastTriggerButton = null;
}

function handleGlobalKey(event: KeyboardEvent) {
  if (event.defaultPrevented || !activeSiteKey.value) return;
  cycleDialogFocus(event, detailPanelRef.value);
  if (event.key === 'Escape' && activeSiteKey.value) {
    event.preventDefault();
    void closeSite();
  }
}

watch(activeSite, (site) => {
  marketDetailOpen.value = !!site;
  if (!site && activeSiteKey.value && !isClosing.value) {
    activeSiteKey.value = '';
  }
});

function openRequestedSite() {
  const siteKey = requestedMarketplaceSite.value;
  if (!siteKey || !stageRef.value) return;
  if (allMarketplaceSites.value.some((site) => site.key === siteKey)) void openSite(siteKey);
  else if (!marketplaceLoading.value) requestedMarketplaceSite.value = '';
}
watch([requestedMarketplaceSite, allMarketplaceSites, marketplaceLoading], openRequestedSite, {
  flush: 'post',
});

let stageResizeObserver: ResizeObserver | null = null;

onMounted(() => {
  openRequestedSite();
  window.addEventListener('keydown', handleGlobalKey);
  window.addEventListener('resize', updateStageBounds, { passive: true });
  window.addEventListener('scroll', updateStageBounds, { passive: true });
  if (typeof ResizeObserver === 'function') {
    const target =
      (stageRef.value?.closest('.main-content') as HTMLElement | null) ?? stageRef.value;
    if (target) {
      stageResizeObserver = new ResizeObserver(updateStageBounds);
      stageResizeObserver.observe(target);
    }
  }
});

onUnmounted(() => {
  marketDetailOpen.value = false;
  modalRunId++;
  cancelAnimations();
  if (recoveryCopyTimer !== undefined) {
    clearTimeout(recoveryCopyTimer);
    recoveryCopyTimer = undefined;
  }
  stageResizeObserver?.disconnect();
  stageResizeObserver = null;
  window.removeEventListener('keydown', handleGlobalKey);
  window.removeEventListener('resize', updateStageBounds);
  window.removeEventListener('scroll', updateStageBounds);
});

function capabilityKey(plugin: MarketplacePluginView) {
  return `${plugin.sourceType === 'recipe' ? 'recipe' : 'skill'}:${plugin.id}`;
}

function install(plugin: MarketplacePluginView) {
  if (hasMediaExport(plugin) && pendingReader.value !== capabilityKey(plugin)) {
    pendingReader.value = capabilityKey(plugin);
    return;
  }
  pendingReader.value = '';
  void installPlugin(plugin);
}

function handleImportFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    importGithubUrl.value = '';
    importText.value = typeof reader.result === 'string' ? reader.result : '';
    clearImportPreview();
  };
  reader.readAsText(file, 'utf-8');
  input.value = '';
}
</script>

<template>
  <section ref="stageRef" class="card-stack marketplace-stage">
    <section class="surface-card" :inert="!!activeSite">
      <div class="market-top-bar">
        <div class="market-subtabs" role="tablist" :aria-label="t('marketplaceTitle')">
          <button
            type="button"
            role="tab"
            class="market-subtab"
            :class="{ active: marketplaceView === 'discover' }"
            :aria-selected="marketplaceView === 'discover'"
            @click="selectMarketplaceView('discover')"
          >
            <i-lucide-compass aria-hidden="true" />
            <span>{{ t('navMarketplaceDiscover') }}</span>
          </button>
          <button
            type="button"
            role="tab"
            class="market-subtab"
            :class="{ active: marketplaceView === 'installed' }"
            :aria-selected="marketplaceView === 'installed'"
            @click="selectMarketplaceView('installed')"
          >
            <i-lucide-download aria-hidden="true" />
            <span>{{ t('navMarketplaceInstalled') }}</span>
            <small v-if="installedPluginCount > 0" class="market-count" role="status">
              <AnimatedNumber :value="installedPluginCount" :locale="language" />
            </small>
          </button>
        </div>

        <div class="market-top-controls">
          <div
            class="mirror-compact-pill"
            :title="
              preferencesError
                ? t('autoDiscoverUnavailable')
                : choicesError
                  ? t('choicesUnavailable')
                  : t('autoDiscoverDesc')
            "
          >
            <span class="mirror-compact-text">{{ t('autoDiscoverTitle') }}</span>
            <button
              type="button"
              class="toggle compact-toggle"
              :class="{ on: autoDiscoverOfficialPlugins }"
              role="switch"
              :aria-label="t('autoDiscoverTitle')"
              :aria-checked="autoDiscoverOfficialPlugins"
              :disabled="
                savingAutoDiscover ||
                !preferencesLoaded ||
                Boolean(preferencesError) ||
                Boolean(choicesError)
              "
              @click="toggleAutoDiscoverOfficialPlugins"
            >
              <span></span>
            </button>
          </div>
          <div class="mirror-compact-pill" :title="t('mirrorCompactHint')">
            <span class="mirror-compact-text">{{ t('mirrorCompactLabel') }}</span>
            <button
              type="button"
              class="toggle compact-toggle"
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
            <button
              v-if="mirrorEnabled || customMirrorBase"
              type="button"
              class="mirror-gear-btn"
              :aria-expanded="showCustomMirror"
              :aria-label="t('mirrorAdvanced')"
              :title="t('mirrorAdvanced')"
              @click="showCustomMirror = !showCustomMirror"
            >
              <i-lucide-sliders-horizontal aria-hidden="true" />
            </button>
          </div>
          <button
            class="icon-button catalog-refresh"
            type="button"
            :title="refreshTitle"
            :aria-label="refreshTitle"
            :aria-busy="refreshingCatalog"
            :disabled="refreshingCatalog || marketplaceLoading"
            @click="refreshCatalog(true)"
          >
            <i-lucide-refresh-cw aria-hidden="true" />
          </button>
          <button
            class="secondary-button small"
            type="button"
            aria-haspopup="dialog"
            aria-controls="plugin-import-panel"
            @click="showImportPanel = true"
          >
            <i-lucide-upload aria-hidden="true" />
            {{ t('customImport') }}
          </button>
        </div>
      </div>

      <div
        class="card-resize-disclosure"
        :data-open="showCustomMirror && (mirrorEnabled || Boolean(customMirrorBase))"
        :inert="!showCustomMirror || (!mirrorEnabled && !customMirrorBase)"
      >
        <div class="card-resize-inner">
          <div class="mirror-compact-drawer">
            <p class="muted-copy">{{ t('mirrorCompactHint') }}</p>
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
                class="secondary-button small"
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

      <dialog
        ref="importDialog"
        id="plugin-import-panel"
        class="upload-dialog"
        aria-labelledby="upload-plugin-heading"
        @cancel.prevent="showImportPanel = false"
        @click.self="showImportPanel = false"
      >
        <div class="import-panel">
          <div class="import-head">
            <div>
              <h2 id="upload-plugin-heading">{{ t('customImport') }}</h2>
              <p class="muted-copy">{{ t('thirdPartyHubDesc') }}</p>
            </div>
            <a
              class="learn-hover-btn import-docs-link"
              :href="pluginDevDocsUrl"
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>{{ t('pluginDevDocs') }}</span>
              <span class="learn-arrow" aria-hidden="true">
                <svg
                  viewBox="0 0 14 14"
                  width="12"
                  height="12"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.6"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path class="learn-arrow-shaft" d="M2.5 7h8.5" />
                  <path class="learn-arrow-top" d="M7.5 3.5L11 7" />
                  <path class="learn-arrow-bottom" d="M7.5 10.5L11 7" />
                </svg>
              </span>
            </a>
          </div>
          <label class="field-label" for="custom-plugin-github">{{ t('importGithubUrl') }}</label>
          <input
            id="custom-plugin-github"
            v-model="importGithubUrl"
            type="url"
            inputmode="url"
            :placeholder="t('importGithubPlaceholder')"
            :disabled="importingPlugin"
            @input="
              importText = '';
              clearImportPreview();
            "
          />
          <label class="field-label" for="custom-plugin-json">{{ t('importJson') }}</label>
          <textarea
            id="custom-plugin-json"
            v-model="importText"
            rows="5"
            spellcheck="false"
            :placeholder="t('importPlaceholder')"
            :disabled="importingPlugin"
            @input="
              importGithubUrl = '';
              clearImportPreview();
            "
          ></textarea>
          <div v-if="importPreview" class="import-preview-card pop-in-text" role="status">
            <div class="import-preview-head">
              <strong>{{ importPreview.name }}</strong>
              <code>{{ importPreview.id }} · v{{ importPreview.version }}</code>
            </div>
            <p class="muted-copy">
              {{
                t('importPreviewReady', {
                  kind: importPreview.kind,
                  steps: importPreview.stepCount,
                  digest: importPreview.sha256.slice(0, 12),
                })
              }}
            </p>
            <div v-if="importPreview.domains.length" class="domain-pills">
              <span v-for="domain in importPreview.domains" :key="domain">{{ domain }}</span>
            </div>
            <p v-for="warn in importPreview.warnings" :key="warn" class="import-warning">
              {{ warn }}
            </p>
          </div>
          <p v-if="marketplaceError" class="form-error" role="alert">{{ marketplaceError }}</p>
          <div class="site-actions">
            <button
              v-if="!importPreview"
              class="primary-button small"
              type="button"
              :disabled="previewingImport || (!importText.trim() && !importGithubUrl.trim())"
              @click="previewImportPlugin"
            >
              {{ previewingImport ? t('loading') : t('previewImport') }}
            </button>
            <button
              v-else
              class="primary-button small"
              type="button"
              :disabled="importingPlugin"
              @click="importPlugin"
            >
              {{ importingPlugin ? t('loading') : t('confirmPluginImport') }}
            </button>
            <label class="secondary-button small file-pick-label">
              {{ t('chooseFile') }}
              <input
                type="file"
                :disabled="importingPlugin"
                accept=".json,application/json"
                hidden
                @change="handleImportFile"
              />
            </label>
            <button class="secondary-button" type="button" @click="showImportPanel = false">{{
              t('cancel')
            }}</button>
          </div>
          <footer class="publish-plugin">
            <p>{{ t('publishPluginHint') }}</p>
            <a :href="`${GITHUB_REPO_URL}/compare`" target="_blank" rel="noopener noreferrer">
              {{ t('publishPlugin') }} <i-lucide-arrow-up-right aria-hidden="true" />
            </a>
          </footer>
        </div>
      </dialog>

      <div class="market-view-body">
        <div class="featured-fold" :data-open="showFeaturedStrip" :inert="!showFeaturedStrip">
          <section class="featured-strip" :aria-label="t('marketplaceFeatured')">
            <div class="featured-head">
              <strong>{{ t('marketplaceFeatured') }}</strong>
              <span>{{ t('marketplaceFeaturedHint') }}</span>
            </div>
            <div class="featured-grid">
              <article
                v-for="{ site, highlight, full } in featuredCards"
                :key="`featured:${site.key}`"
                class="featured-card"
              >
                <button type="button" class="featured-btn" @click="openSite(site.key, $event)">
                  <SiteIcon :site="site" />
                  <div class="featured-copy">
                    <strong>{{ language === 'zh-CN' ? site.nameZh : site.name }}</strong>
                    <small :title="full">{{ highlight }}</small>
                  </div>
                  <i-lucide-chevron-right class="featured-more" aria-hidden="true" />
                </button>
              </article>
            </div>
          </section>
        </div>
        <div class="market-browser">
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
              <div class="source-filter-pills" role="group" :aria-label="t('marketplaceSourceAll')">
                <button
                  v-for="option in sourceFilters"
                  :key="option.value"
                  type="button"
                  class="source-pill"
                  :aria-pressed="sourceFilter === option.value"
                  @click="sourceFilter = option.value"
                >
                  {{ option.label }}
                </button>
              </div>
              <span class="plugin-count" role="status">
                <AnimatedNumber :value="filteredPlugins.length" :locale="language" />
                <span>{{ t('marketSitesLabel', { count: filteredPlugins.length }) }}</span>
              </span>
              <div class="sort-slot" :inert="marketplaceView !== 'discover'">
                <button
                  class="secondary-button small sort-toggle"
                  type="button"
                  :aria-pressed="installedFirst"
                  @click="installedFirst = !installedFirst"
                >
                  <i-lucide-arrow-down-up aria-hidden="true" />{{ t('marketplaceInstalledFirst') }}
                </button>
              </div>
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

          <p v-if="marketplaceError && !showImportPanel" class="form-error" role="alert">{{
            marketplaceError
          }}</p>
          <div v-if="marketplaceRecoveryCommand && !showImportPanel" class="market-recovery">
            <span>{{ recoveryGuide }}</span>
            <code>{{ marketplaceRecoveryCommand }}</code>
            <button
              type="button"
              class="secondary-button small"
              @click="copyRecoveryCommand(marketplaceRecoveryCommand)"
            >
              <Transition name="icon-swap" mode="out-in">
                <i-lucide-check v-if="recoveryCopied" key="ok" aria-hidden="true" />
                <i-lucide-copy v-else key="cp" aria-hidden="true" />
              </Transition>
              {{ recoveryCopied ? t('copied') : `${recoveryActionLabel} · ${t('copy')}` }}
            </button>
          </div>
          <ViewStack motion="soft" :backward="marketplaceView === 'discover'">
            <div :key="marketplaceView" class="market-grid-region">
              <p v-if="marketplaceLoading" class="muted-copy">{{ t('loading') }}</p>
              <div
                v-else-if="!filteredPlugins.length && marketplaceView === 'installed'"
                class="empty-state installed-empty"
              >
                <strong>{{ t('installedEmptyTitle') }}</strong>
                <p>{{ t('installedEmptyDesc') }}</p>
                <button
                  type="button"
                  class="primary-button small learn-hover-btn"
                  @click="selectMarketplaceView('discover')"
                >
                  <span>{{ t('goToDiscover') }}</span>
                  <span class="learn-arrow" aria-hidden="true">
                    <svg
                      viewBox="0 0 14 14"
                      width="12"
                      height="12"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.6"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    >
                      <path class="learn-arrow-shaft" d="M2.5 7h8.5" />
                      <path class="learn-arrow-top" d="M7.5 3.5L11 7" />
                      <path class="learn-arrow-bottom" d="M7.5 10.5L11 7" />
                    </svg>
                  </span>
                </button>
              </div>
              <div v-else-if="!filteredPlugins.length" class="empty-state">{{
                t('noPlugins')
              }}</div>
              <div v-else class="plugin-grid">
                <article
                  v-for="{
                    site,
                    summary,
                    preview,
                    more,
                    full,
                    badges,
                    state,
                    hint,
                    pending,
                    updateReady,
                    research,
                  } in siteCards"
                  :key="site.key"
                  class="plugin-card site-card"
                  :data-installed="summary.installedCount > 0"
                >
                  <button
                    type="button"
                    class="site-head"
                    :aria-expanded="activeSiteKey === site.key"
                    :aria-controls="`capabilities-${site.key}`"
                    @click="openSite(site.key, $event)"
                  >
                    <span class="site-name-row">
                      <SiteIcon :site="site" />
                      <strong :title="language === 'zh-CN' ? site.nameZh : site.name">{{
                        language === 'zh-CN' ? site.nameZh : site.name
                      }}</strong>
                      <span
                        v-for="badge in badges"
                        :key="badge.key"
                        class="trust-pill"
                        :data-tone="badge.tone"
                        >{{ badge.label }}</span
                      >
                      <i-lucide-arrow-up-right class="site-open-icon" aria-hidden="true" />
                    </span>
                    <span class="site-card-preview" :title="full">
                      <span class="site-card-line2">{{ preview }}</span>
                      <span v-if="more" class="site-more">{{
                        t('marketCardMore', { count: more })
                      }}</span>
                    </span>
                    <span class="site-card-meta">
                      <span class="site-activation" :class="{ active: summary.activeCount > 0 }"
                        ><i aria-hidden="true"></i>{{ state }}</span
                      >
                      <span
                        v-if="hint"
                        class="site-hint"
                        :title="hint"
                        :class="{ pending, update: updateReady }"
                      >
                        <i-lucide-refresh-cw v-if="updateReady" aria-hidden="true" />
                        <i-lucide-shield-alert v-else-if="pending" aria-hidden="true" />
                        <i-lucide-search v-else-if="research" aria-hidden="true" />
                        <i-lucide-key-round
                          v-else-if="summary.hasLoginRequired"
                          aria-hidden="true"
                        />
                        <span>{{ hint }}</span>
                      </span>
                    </span>
                  </button>
                </article>
              </div>
            </div>
          </ViewStack>
        </div>
      </div>
    </section>

    <Teleport to="body">
      <div
        v-if="activeSite"
        class="market-overlay-portal"
        :style="{
          top: `${stageBounds.top}px`,
          left: `${stageBounds.left}px`,
          width: `${stageBounds.width}px`,
          height: `${stageBounds.height}px`,
        }"
      >
        <div ref="scrimRef" class="market-scrim" @click="closeSite"></div>
        <article
          :id="`capabilities-${activeSite.key}`"
          ref="detailPanelRef"
          class="site-modal-panel"
          role="dialog"
          aria-modal="true"
          :aria-label="language === 'zh-CN' ? activeSite.nameZh : activeSite.name"
          tabindex="-1"
        >
          <header class="site-modal-head">
            <SiteIcon :site="activeSite" />
            <div class="site-modal-title">
              <h2>{{ language === 'zh-CN' ? activeSite.nameZh : activeSite.name }}</h2>
              <p class="plugin-meta">
                {{ t('siteCapabilities', { count: activeSite.plugins.length }) }}
                <template v-if="activeSummary?.installedCount">
                  ·
                  {{
                    t('marketCardInstalled', {
                      installed: activeSummary.installedCount,
                      active: activeSummary.activeCount,
                    })
                  }}
                </template>
              </p>
            </div>
            <button
              type="button"
              class="icon-button site-modal-close"
              :aria-label="t('close')"
              @click="closeSite"
            >
              <i-lucide-x aria-hidden="true" />
            </button>
          </header>
          <div ref="detailBodyRef" class="site-modal-body">
            <div
              v-if="hasSiteScopeSwitch && matchedActiveSite && fullActiveSite"
              class="site-scope-bar"
            >
              <div class="source-filter-pills" role="group">
                <button
                  type="button"
                  class="source-pill"
                  :aria-pressed="detailScope === 'matched'"
                  @click="detailScope = 'matched'"
                >
                  {{ t('marketScopeMatched', { count: matchedActiveSite.plugins.length }) }}
                </button>
                <button
                  type="button"
                  class="source-pill"
                  :aria-pressed="detailScope === 'all'"
                  @click="detailScope = 'all'"
                >
                  {{ t('marketScopeAll', { count: fullActiveSite.plugins.length }) }}
                </button>
              </div>
            </div>
            <p class="muted-copy route-hint"
              ><i-lucide-route aria-hidden="true" />{{ t('pluginRouting') }}</p
            >
            <p v-if="marketplaceError" class="form-error" role="alert">{{ marketplaceError }}</p>
            <div v-if="marketplaceRecoveryCommand" class="market-recovery">
              <span>{{ recoveryGuide }}</span>
              <code>{{ marketplaceRecoveryCommand }}</code>
              <button
                type="button"
                class="secondary-button small"
                @click="copyRecoveryCommand(marketplaceRecoveryCommand)"
              >
                <Transition name="icon-swap" mode="out-in">
                  <i-lucide-check v-if="recoveryCopied" key="ok" aria-hidden="true" />
                  <i-lucide-copy v-else key="cp" aria-hidden="true" />
                </Transition>
                {{ recoveryCopied ? t('copied') : `${recoveryActionLabel} · ${t('copy')}` }}
              </button>
            </div>
            <MediaDependency
              v-if="sharedReader"
              class="shared-tools"
              :id="sharedReader.id"
              :tools="pluginMediaTools(sharedReader)"
              :prompt="!!pendingReader"
            />
            <XiaohongshuProfilePanel
              v-if="activeSite.plugins.some((item) => item.profileRequired)"
              class="shared-tools"
            />
            <section
              v-for="plugin in activeSite.plugins"
              :key="capabilityKey(plugin)"
              class="capability"
            >
              <div class="setting-title-row">
                <div class="capability-title-group">
                  <h3>{{ pluginDisplayName(plugin) }}</h3>
                  <span
                    class="trust-pill"
                    :data-tone="
                      sourceBadgeFor(plugin.stableSource ?? pluginSourceLabel(plugin)).tone
                    "
                  >
                    {{ sourceBadgeFor(plugin.stableSource ?? pluginSourceLabel(plugin)).label }}
                  </span>
                  <span
                    v-if="
                      plugin.verificationState &&
                      (plugin.verificationState !== 'verified' ||
                        (plugin.stableSource ?? pluginSourceLabel(plugin)) !== 'official')
                    "
                    class="site-mini-tag"
                  >
                    {{ verificationBadgeLabel(plugin) }}
                  </span>
                </div>
                <span
                  v-if="
                    plugin.installed || plugin.discoverable || plugin.userChoice === 'uninstalled'
                  "
                  class="plugin-status"
                  :class="pluginStatusTone(plugin)"
                >
                  <i v-if="plugin.active"></i>{{ pluginStatus(plugin) }}
                </span>
              </div>
              <code class="plugin-meta">
                {{ plugin.id }} ·
                {{
                  plugin.installed &&
                  plugin.installedVersion &&
                  plugin.installedVersion !== plugin.version
                    ? `v${plugin.installedVersion} → v${plugin.version}`
                    : `v${plugin.version}`
                }}
              </code>
              <p class="muted-copy">{{ pluginDescription(plugin) }}</p>
              <p
                v-if="!plugin.installed && plugin.userChoice === 'uninstalled'"
                class="muted-copy"
                role="note"
              >
                {{ t('pluginUninstalledNote') }}
              </p>
              <div class="domain-pills">
                <span v-for="domain in plugin.domains" :key="domain">{{ domain }}</span>
                <span v-if="plugin.loginRequired">{{ t('siteLoginRequired') }}</span>
                <span v-if="plugin.profileRequired">{{ t('siteProfileRequired') }}</span>
                <span v-if="plugin.selectedProfileDirectory">
                  {{ t('xhsProfileSelected', { profile: plugin.selectedProfileDirectory }) }}
                </span>
              </div>
              <label
                v-if="plugin.installed && plugin.researchCapable !== false"
                class="capability-research-toggle"
              >
                <input
                  class="paw-checkbox"
                  type="checkbox"
                  :checked="isPluginInResearch(plugin)"
                  @change="
                    toggleResearchPlugin(plugin.id, ($event.target as HTMLInputElement).checked)
                  "
                />
                <span>{{ t('siteResearchCandidateToggle') }}</span>
              </label>
              <MediaDependency
                v-if="!sharedReader && hasMediaExport(plugin)"
                :id="plugin.id"
                :tools="pluginMediaTools(plugin)"
                :prompt="pendingReader === capabilityKey(plugin)"
              />
              <div class="plugin-actions">
                <button
                  v-if="!plugin.installed"
                  class="primary-button small"
                  type="button"
                  :disabled="!!marketplaceBusy"
                  @click="install(plugin)"
                >
                  {{
                    t(
                      pendingReader === capabilityKey(plugin)
                        ? 'mediaContinue'
                        : plugin.userChoice === 'uninstalled'
                          ? 'pluginReinstall'
                          : 'pluginInstall',
                    )
                  }}
                </button>
                <button
                  v-if="plugin.installed && plugin.officialCatalogMatch && !plugin.active"
                  class="primary-button small"
                  type="button"
                  :disabled="!!marketplaceBusy"
                  @click="install(plugin)"
                >
                  {{ t('pluginEnable') }}
                </button>
                <button
                  v-else-if="
                    plugin.installed &&
                    !plugin.active &&
                    !plugin.officialCatalogMatch &&
                    isOfficialCatalogPlugin(plugin) &&
                    !plugin.activeOfficialCatalogMatch
                  "
                  class="primary-button small"
                  type="button"
                  :disabled="!!marketplaceBusy"
                  @click="reinstallOfficialPlugin(plugin)"
                >
                  {{ t('pluginReinstallOfficial') }}
                </button>
                <button
                  v-else-if="
                    plugin.installed &&
                    !plugin.active &&
                    plugin.hasCandidate &&
                    !plugin.activeOfficialCatalogMatch
                  "
                  class="primary-button small"
                  type="button"
                  :disabled="!!marketplaceBusy"
                  @click="activateLearnedCapability(plugin)"
                >
                  {{ t('learningActivateButton') }}
                </button>
                <button
                  v-else-if="
                    plugin.installed &&
                    plugin.active &&
                    plugin.hasCandidate &&
                    !plugin.officialCatalogMatch &&
                    !isOfficialCatalogPlugin(plugin)
                  "
                  class="secondary-button small"
                  type="button"
                  :disabled="!!marketplaceBusy"
                  @click="activateLearnedCapability(plugin)"
                >
                  {{ t('learningActivateButton') }}
                </button>
                <button
                  v-if="plugin.installed && plugin.active && plugin.officialCatalogMatch"
                  class="secondary-button small"
                  type="button"
                  :disabled="!!marketplaceBusy"
                  @click="reinstallOfficialPlugin(plugin)"
                >
                  {{ t('pluginUpdateOfficial') }}
                </button>
                <button
                  v-else-if="
                    plugin.installed &&
                    !plugin.officialCatalogMatch &&
                    isOfficialCatalogPlugin(plugin) &&
                    plugin.active &&
                    !plugin.activeOfficialCatalogMatch
                  "
                  class="secondary-button small"
                  type="button"
                  :disabled="!!marketplaceBusy"
                  @click="reinstallOfficialPlugin(plugin)"
                >
                  {{ t('pluginReinstallOfficial') }}
                </button>
                <button
                  v-if="
                    plugin.installed &&
                    (plugin.active ||
                      (!plugin.officialCatalogMatch &&
                        (plugin.activeOfficialCatalogMatch ||
                          (!plugin.hasCandidate && !isOfficialCatalogPlugin(plugin)))))
                  "
                  class="secondary-button small"
                  type="button"
                  :disabled="!!marketplaceBusy"
                  @click="togglePlugin(plugin)"
                >
                  {{ plugin.active ? t('pluginDisable') : t('pluginEnable') }}
                </button>
                <button
                  v-if="plugin.installed && plugin.canRollback"
                  class="secondary-button small"
                  type="button"
                  :disabled="!!marketplaceBusy"
                  @click="rollbackLearnedCapability(plugin)"
                >
                  {{ t('learningRollbackButton') }}
                </button>
                <button
                  v-if="plugin.installed"
                  class="text-button danger small"
                  type="button"
                  :disabled="!!marketplaceBusy"
                  @click="uninstallPlugin(plugin)"
                >
                  {{ t('pluginUninstall') }}
                </button>
              </div>
            </section>
          </div>
        </article>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
.marketplace-stage {
  position: relative;
}
.route-hint {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-5) 0;
}
.shared-tools {
  margin: var(--space-3) var(--space-5) 0;
}
.route-hint svg {
  color: var(--accent-text);
  flex: none;
}
.market-recovery {
  display: grid;
  gap: var(--space-2);
  margin: var(--space-3) 0;
  padding: var(--space-3);
  border: 1px solid color-mix(in srgb, var(--warning-fill) 35%, var(--line));
  border-radius: var(--r-control);
  color: var(--warning-text);
  background: var(--warning-tint);
}
.market-recovery code {
  overflow-x: auto;
  padding: 6px 8px;
  border-radius: var(--r-chip);
  color: var(--ink);
  background: var(--surface-raised);
  white-space: nowrap;
}
@keyframes catalog-spin {
  to {
    transform: rotate(360deg);
  }
}
.upload-dialog {
  width: min(560px, calc(100vw - 32px));
  max-height: calc(100dvh - 48px);
  margin: auto;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: var(--r-panel);
  color: var(--ink);
  background: var(--surface-raised);
  box-shadow: var(--shadow-overlay);
  opacity: 0;
  transform: translateY(12px) scale(0.97);
}
.upload-dialog[open] {
  opacity: 1;
  transform: none;
}
.upload-dialog::backdrop {
  background: transparent;
}
.upload-dialog[open]::backdrop {
  background: rgb(12 19 37 / 35%);
}
@media (prefers-reduced-motion: no-preference) {
  .catalog-refresh[aria-busy='true'] svg {
    animation: catalog-spin 1s linear infinite;
  }
  .upload-dialog,
  .upload-dialog::backdrop {
    transition:
      opacity 200ms ease,
      transform 280ms var(--ease-smooth-out),
      background-color 200ms ease,
      display 280ms allow-discrete,
      overlay 280ms allow-discrete;
  }
  @starting-style {
    .upload-dialog[open] {
      opacity: 0;
      transform: translateY(12px) scale(0.97);
    }
    .upload-dialog[open]::backdrop {
      background: transparent;
    }
  }
}
.upload-dialog .import-panel {
  margin: 0;
  padding: clamp(16px, 4vw, 26px);
  border: 0;
  background: transparent;
  grid-template-columns: minmax(0, 1fr);
  overflow-wrap: anywhere;
}
.import-head h2 {
  margin-bottom: 6px;
  font-size: 20px;
}
.publish-plugin {
  display: grid;
  gap: var(--space-2);
  margin-top: var(--space-2);
  padding-top: var(--space-3);
  border-top: 1px solid var(--line);
}
.publish-plugin a {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--accent-text);
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
}
.market-top-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  margin-bottom: var(--space-4);
}
.market-subtabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border-radius: var(--r-control);
  background: var(--surface-sunken);
  border: 1px solid var(--line);
}
.market-subtab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--ink-secondary);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  transition:
    background-color var(--duration-fast) var(--ease-smooth-out),
    color var(--duration-fast) var(--ease-smooth-out),
    box-shadow var(--duration-fast) var(--ease-smooth-out);
}
.market-subtab svg {
  width: 14px;
  height: 14px;
}
.market-subtab small {
  display: inline-flex;
  align-items: center;
  min-width: 20px;
  justify-content: center;
  padding: 0 6px;
  border-radius: var(--r-pill);
  background: var(--accent-tint);
  color: var(--accent-text);
  font-size: 11px;
  font-weight: var(--weight-semibold);
  font-variant-numeric: tabular-nums;
}
.market-count .animated-number {
  min-width: 1ch;
}
.market-subtab.active {
  background: var(--surface-raised);
  color: var(--ink);
  font-weight: var(--weight-semibold);
  box-shadow: var(--shadow-lift);
}
.market-top-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.mirror-compact-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 10px 0 12px;
  border: 1px solid var(--line);
  border-radius: var(--r-pill);
  background: var(--surface-sunken);
}
.mirror-compact-text {
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  color: var(--ink-secondary);
  white-space: nowrap;
}
.compact-toggle {
  transform: scale(0.84);
  transform-origin: center;
}
.mirror-gear-btn {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: var(--r-pill);
  background: transparent;
  color: var(--ink-secondary);
  cursor: pointer;
}
.mirror-gear-btn:hover {
  background: var(--surface-hover);
  color: var(--ink);
}
.mirror-gear-btn svg {
  width: 13px;
  height: 13px;
}
.mirror-compact-drawer {
  display: grid;
  gap: var(--space-2);
  margin-bottom: var(--space-4);
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--line);
  border-radius: var(--r-panel);
  background: var(--surface-sunken);
}
.import-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
  margin-bottom: var(--space-2);
}
.import-docs-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  color: var(--accent-text);
  text-decoration: none;
}
.import-preview-card {
  display: grid;
  gap: 6px;
  padding: var(--space-3);
  border: 1px solid color-mix(in srgb, var(--accent) 28%, var(--line));
  border-radius: var(--r-control);
  background: var(--surface-raised);
}
.import-preview-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}
.import-warning {
  font-size: var(--text-xs);
  color: var(--warning-text);
}
.file-pick-label {
  cursor: pointer;
}
.featured-fold {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 320ms cubic-bezier(0.38, 0, 0.23, 1);
}
.featured-fold[data-open='true'] {
  grid-template-rows: 1fr;
}
.featured-strip {
  container-type: inline-size;
  display: grid;
  min-height: 0;
  overflow: clip;
  overflow-clip-margin: 10px;
  opacity: 0;
  transform: translateY(-8px);
  transition:
    opacity 170ms ease-out,
    transform 260ms ease-out;
  gap: var(--space-2);
}
.featured-fold[data-open='true'] .featured-strip {
  opacity: 1;
  transform: none;
  transition-delay: 70ms, 0ms;
}
.sort-slot {
  interpolate-size: allow-keywords;
  width: max-content;
  overflow: clip;
  overflow-clip-margin: 4px;
  transition:
    opacity 160ms ease,
    width 320ms cubic-bezier(0.38, 0, 0.23, 1),
    margin-inline-start 320ms cubic-bezier(0.38, 0, 0.23, 1);
}
.sort-slot[inert] {
  opacity: 0;
  width: 0;
  margin-inline-start: calc(-1 * var(--space-3));
}
.market-results {
  max-width: 100%;
  min-width: 0;
  flex-wrap: wrap;
  row-gap: var(--space-2);
}
@media (prefers-reduced-motion: reduce) {
  .featured-fold,
  .featured-strip,
  .sort-slot {
    transition: none;
    transition-delay: 0ms;
  }
}
.featured-head {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
}
.featured-head strong {
  font-size: var(--text-sm);
  font-weight: var(--weight-bold);
}
.featured-head span {
  font-size: var(--text-xs);
  color: var(--ink-tertiary);
}
.featured-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--space-3);
  padding-bottom: var(--space-4);
}
.featured-more {
  width: 14px;
  height: 14px;
  color: var(--ink-tertiary);
  flex: none;
}
@container (max-width: 760px) {
  .featured-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
}
@container (max-width: 390px) {
  .featured-card .featured-btn {
    padding-inline: 8px;
    gap: 6px;
  }
  .featured-card .featured-more {
    display: none;
  }
  .featured-card .featured-btn {
    --site-icon-size: 24px;
  }
}
@container (max-width: 300px) {
  .featured-grid .featured-card {
    height: 78px;
  }
  .featured-card .featured-btn {
    flex-direction: column;
    justify-content: center;
    gap: 4px;
    padding: 6px 3px;
    text-align: center;
  }
  .featured-card .featured-copy {
    flex: none;
    min-width: 0;
    max-width: 100%;
    line-height: 1.22;
  }
  .featured-card .featured-copy strong {
    font-size: 12px;
  }
}
.featured-card {
  height: 56px;
  --site-icon-size: 32px;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--r-panel);
  background: var(--surface-raised);
  box-shadow: 0 1px 3px rgb(15 23 42 / 4%);
  transition:
    transform var(--duration-fast) var(--ease-smooth-out),
    box-shadow var(--duration-fast) var(--ease-smooth-out),
    border-color var(--duration-fast) var(--ease-smooth-out);
}
@media (hover: hover) and (pointer: fine) {
  .featured-card:hover {
    transform: translateY(-2px);
    border-color: var(--line-strong);
    box-shadow: 0 4px 12px rgb(15 23 42 / 7%);
  }
}
.featured-btn {
  width: 100%;
  height: 100%;
  border: 0;
  background: transparent;
  padding: 8px 12px;
  display: flex;
  align-items: center;
  gap: 10px;
  text-align: start;
  cursor: pointer;
  overflow: hidden;
}
.featured-copy {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 2px;
}
.featured-copy strong {
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  color: var(--ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.featured-copy small {
  font-size: 11px;
  color: var(--ink-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.source-filter-pills {
  display: inline-flex;
  flex-wrap: wrap;
  max-width: 100%;
  min-width: 0;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--r-chip);
  background: var(--surface-sunken);
  border: 1px solid var(--line);
}
.plugin-count {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  min-width: 104px;
  color: var(--ink-secondary);
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.plugin-count .animated-number {
  color: var(--ink);
  font-weight: var(--weight-bold);
}
.source-pill {
  white-space: nowrap;
  height: 26px;
  padding: 0 9px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--ink-secondary);
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  cursor: pointer;
  transition:
    background-color var(--duration-fast) var(--ease-smooth-out),
    color var(--duration-fast) var(--ease-smooth-out);
}
.source-pill[aria-pressed='true'] {
  background: var(--surface-raised);
  color: var(--ink);
  font-weight: var(--weight-semibold);
  box-shadow: var(--shadow-lift);
}
.site-name-row {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 8px;
  min-width: 0;
  overflow: hidden;
}
.site-name-row strong {
  font-size: var(--text-sm);
  letter-spacing: -0.015em;
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.site-source-badges {
  display: inline-flex;
  flex: 0 0 auto;
  flex-wrap: nowrap;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
}
.site-mini-tag {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: var(--r-chip);
  background: var(--surface-sunken);
  color: var(--ink-secondary);
  font-size: 10.5px;
  font-weight: var(--weight-medium);
}
.site-mini-tag.accent {
  background: var(--accent-tint);
  color: var(--accent-text);
}
.capability-title-group {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.capability-research-toggle {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-xs);
  color: var(--ink-secondary);
  cursor: pointer;
}
.trust-pill {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: var(--r-pill);
  font-size: 10px;
  font-weight: var(--weight-semibold);
  background: var(--surface-sunken);
  color: var(--ink-secondary);
}
.trust-pill[data-tone='official'] {
  background: var(--accent-tint);
  color: var(--accent-text);
}
.trust-pill[data-tone='learned'] {
  background: var(--violet-tint);
  color: var(--violet);
}
.trust-pill[data-tone='custom'] {
  background: var(--warning-tint);
  color: var(--warning-text);
}
.trust-pill[data-tone='reviewed'] {
  background: var(--success-tint);
  color: var(--success-text);
}
.trust-pill[data-tone='imported'] {
  background: var(--surface-sunken);
  color: var(--ink);
  border: 1px solid var(--line-strong);
}
.trust-pill[data-tone='multi'] {
  background: var(--surface-sunken);
  color: var(--ink-secondary);
  border: 1px solid var(--line);
}
.installed-empty {
  display: grid;
  justify-items: center;
  gap: var(--space-2);
  padding: var(--space-8) var(--space-4);
}
.site-card {
  align-self: stretch;
  min-height: 104px;
  box-shadow: 0 1px 3px rgb(15 23 42 / 4%);
  --site-icon-size: 30px;
  display: flex;
  overflow: hidden;
  gap: 0;
  padding: 0;
  transition:
    transform var(--duration-fast) var(--ease-smooth-out),
    box-shadow var(--duration-hover-in) var(--ease-smooth-out),
    border-color var(--duration-hover-in) var(--ease-smooth-out),
    opacity var(--duration-quick) var(--ease-out);
}
.plugin-grid {
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 220px), 1fr));
  gap: 12px;
  contain: layout;
  grid-auto-rows: 1fr;
}
.market-grid-region {
  container: site-grid / inline-size;
  min-width: 0;
}
@media (hover: hover) and (pointer: fine) {
  .site-card:hover {
    transform: translateY(-1px);
    box-shadow: 0 4px 12px rgb(15 23 42 / 7%);
  }
}
.site-head {
  background: transparent;
  border: 0;
  width: 100%;
  height: 100%;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: 30px 20px auto;
  gap: 6px;
  align-items: center;
  text-align: start;
  border-radius: inherit;
  padding: 12px;
  overflow: hidden;
}
.site-card-preview,
.site-card-meta,
.site-activation,
.site-hint {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 6px;
}
.site-card-meta {
  justify-content: space-between;
  font-size: 11px;
  color: var(--ink-secondary);
  line-height: 16px;
  font-variant-numeric: tabular-nums;
}
.site-more {
  flex: none;
  font-size: 11px;
  color: var(--ink-tertiary);
}
.site-hint {
  gap: 4px;
  overflow: hidden;
  color: var(--ink-tertiary);
}
.site-hint.pending {
  color: var(--warning-text);
}
.site-hint.update {
  color: var(--accent-text);
}
.site-hint svg {
  width: 12px;
  height: 12px;
  flex: none;
}
.site-hint span {
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
}
.site-card-line2 {
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ink-secondary);
  font-size: var(--text-xs);
  line-height: 18px;
}
.site-activation {
  flex: none;
}
.site-activation i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
  background: var(--ink-tertiary);
}
.site-activation.active {
  color: var(--success-text);
}
.site-activation.active i {
  background: var(--success-fill);
}
.site-scope-bar {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  padding: var(--space-3) var(--space-5) 0;
}
.site-open-icon {
  margin-left: auto;
  flex: none;
  width: 16px;
  height: 16px;
  color: var(--ink-tertiary);
  transition:
    color var(--duration-hover-in) var(--ease-smooth-out),
    transform var(--duration-hover-in) var(--ease-smooth-out);
}
@media (hover: hover) and (pointer: fine) {
  .site-card:hover .site-open-icon {
    color: var(--accent-text);
    transform: translate3d(1px, -1px, 0);
  }
}
.market-overlay-portal {
  position: fixed;
  z-index: 16;
  display: grid;
  place-items: center;
  padding: var(--space-5);
  pointer-events: auto;
}
.market-scrim {
  position: absolute;
  inset: 0;
  background: var(--surface-scrim);
  backdrop-filter: blur(5px);
}
.site-modal-panel {
  position: relative;
  z-index: 1;
  width: min(560px, 100%);
  max-height: min(82vh, calc(100% - 16px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--line-strong);
  border-radius: 26px;
  background: var(--surface-raised);
  box-shadow:
    inset 0 1px 0 var(--specular-line),
    var(--shadow-overlay);
  outline: none;
  transform-origin: center center;
}
.site-modal-head {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-4) var(--space-5);
  border-bottom: 1px solid var(--line);
}
.site-modal-title {
  min-width: 0;
  display: grid;
  gap: 2px;
}
.site-modal-title h2 {
  font-size: var(--text-md);
  font-weight: var(--weight-bold);
  letter-spacing: -0.02em;
}
.site-modal-close {
  border-radius: var(--r-pill);
}
.site-modal-body {
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.capability {
  display: grid;
  gap: var(--space-2);
  padding: var(--space-4) var(--space-5);
  overflow-wrap: anywhere;
}
.capability + .capability {
  border-top: 1px solid var(--line);
}
@media (prefers-reduced-transparency: reduce) {
  .market-scrim {
    backdrop-filter: none;
  }
}
</style>
