<script setup lang="ts">
import { ref, watch } from 'vue';
import { GITHUB_REPO_URL } from 'chrome-mcp-shared';
import SettingsSelect from './components/SettingsSelect.vue';
import AnimatedNumber from './components/AnimatedNumber.vue';
import ViewStack from './components/ViewStack.vue';
import WelcomeModal from './components/WelcomeModal.vue';
import OverviewTab from './components/OverviewTab.vue';
import ControlPolicyTab from './components/ControlPolicyTab.vue';
import LearningTab from './components/LearningTab.vue';
import MarketplaceTab from './components/MarketplaceTab.vue';
import BackupTab from './components/BackupTab.vue';
import DiagnosticsTab from './components/DiagnosticsTab.vue';
import { useOptionsCenter } from './composables/useOptionsCenter';

const {
  t,
  activeTab,
  navigationDirection,
  toast,
  welcomeOpen,
  navItems,
  navGroups,
  appIconUrl,
  version,
  language,
  languagePreference,
  themePreference,
  languageChoices,
  themeChoices,
  setLanguage,
  setTheme,
  installGuide,
  currentSection,
  connectionStatus,
  connectionLabel,
  connectionReason,
  repairCommand,
  copyText,
  outgoingScroll,
  openWelcome,
  closeWelcome,
  handleWelcomeComplete,
  selectTab,
  selectMarketplaceView,
  toggleMarketplaceNav,
  marketplaceView,
  marketplaceNavExpanded,
  marketDetailOpen,
  installedPluginCount,
  insights,
} = useOptionsCenter();
const railOpen = ref(false);
const railButton = ref<HTMLButtonElement>();
watch([activeTab, welcomeOpen], () => {
  railOpen.value = false;
});
function dismissRail(event: KeyboardEvent) {
  if (!railOpen.value || event.defaultPrevented) return;
  event.stopPropagation();
  railOpen.value = false;
  railButton.value?.focus({ preventScroll: true });
}

// Measure actual clientWidth delta when the Marketplace detail overlay locks
// root overflow, compensating Windows classic scrollbar collapse without
// double-compensating browsers that retain scrollbar-gutter: stable.
let preOverlayClientWidth: number | null = null;
watch(
  marketDetailOpen,
  (open) => {
    if (typeof document === 'undefined') return;
    if (
      open &&
      preOverlayClientWidth === null &&
      !document.querySelector('.market-overlay-portal')
    ) {
      document.documentElement.style.removeProperty('--bp-scroll-comp');
      preOverlayClientWidth = document.documentElement.clientWidth;
    }
  },
  { flush: 'sync' },
);
watch(
  marketDetailOpen,
  (open, _prev, onCleanup) => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    if (!open) {
      preOverlayClientWidth = null;
      root.style.removeProperty('--bp-scroll-comp');
      return;
    }
    const delta =
      preOverlayClientWidth !== null ? Math.max(0, root.clientWidth - preOverlayClientWidth) : 0;
    if (delta > 0) root.style.setProperty('--bp-scroll-comp', `${delta}px`);
    else root.style.removeProperty('--bp-scroll-comp');
    onCleanup(() => {
      preOverlayClientWidth = null;
      root.style.removeProperty('--bp-scroll-comp');
    });
  },
  { flush: 'post' },
);
</script>

<template>
  <div class="options-app" :class="{ 'is-overview': activeTab === 'overview' }">
    <aside
      class="sidebar"
      :class="{ 'rail-open': railOpen }"
      @keydown.esc="dismissRail"
      :inert="welcomeOpen || marketDetailOpen"
    >
      <div class="sidebar-brand">
        <div class="brand-lockup">
          <img class="brand-glyph" :src="appIconUrl" alt="" />
          <strong>{{ t('appName') }}</strong>
        </div>
        <small>v{{ version }}</small>
        <button
          v-if="activeTab === 'overview'"
          type="button"
          ref="railButton"
          class="rail-toggle"
          aria-controls="settings-navigation"
          :aria-label="t('settings')"
          :aria-expanded="railOpen"
          @click="railOpen = !railOpen"
          ><i-lucide-x v-if="railOpen" /><i-lucide-menu v-else
        /></button>
      </div>
      <nav id="settings-navigation" class="sidebar-nav" :aria-label="t('settings')">
        <div v-for="group in navGroups" :key="group.id" class="nav-group">
          <span class="nav-group-label">{{ group.label }}</span>
          <div class="nav-items">
            <span
              v-if="group.id !== 'ecosystem' && group.items.includes(activeTab)"
              class="nav-active-pill"
              :style="{ '--nav-index': group.items.indexOf(activeTab) }"
              aria-hidden="true"
            ></span>
            <template v-for="itemId in group.items" :key="itemId">
              <button
                type="button"
                class="nav-item"
                :class="{
                  active: activeTab === itemId,
                  'active-card': group.id === 'ecosystem' && activeTab === itemId,
                }"
                :aria-current="
                  activeTab === itemId && itemId !== 'marketplace' ? 'page' : undefined
                "
                :aria-expanded="itemId === 'marketplace' ? marketplaceNavExpanded : undefined"
                @click="itemId === 'marketplace' ? toggleMarketplaceNav() : selectTab(itemId)"
              >
                <span class="icon-tile" aria-hidden="true">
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
                <i-lucide-chevron-down
                  v-if="itemId === 'marketplace'"
                  class="nav-chevron"
                  :class="{ open: marketplaceNavExpanded }"
                  aria-hidden="true"
                />
                <span
                  v-else-if="itemId === 'diagnostics'"
                  class="nav-dot"
                  :class="connectionStatus"
                  aria-hidden="true"
                ></span>
              </button>
              <div
                v-if="itemId === 'marketplace'"
                class="nav-sub-disclosure"
                :data-open="marketplaceNavExpanded"
                :inert="!marketplaceNavExpanded"
              >
                <div class="nav-sub-inner">
                  <div class="nav-sub-list">
                    <button
                      type="button"
                      class="nav-sub-item"
                      :class="{
                        active: activeTab === 'marketplace' && marketplaceView === 'discover',
                      }"
                      :aria-current="
                        activeTab === 'marketplace' && marketplaceView === 'discover'
                          ? 'page'
                          : undefined
                      "
                      @click="selectMarketplaceView('discover')"
                    >
                      <i-lucide-compass aria-hidden="true" />
                      <span class="nav-label">{{ t('navMarketplaceDiscover') }}</span>
                    </button>
                    <button
                      type="button"
                      class="nav-sub-item"
                      :class="{
                        active: activeTab === 'marketplace' && marketplaceView === 'installed',
                      }"
                      :aria-current="
                        activeTab === 'marketplace' && marketplaceView === 'installed'
                          ? 'page'
                          : undefined
                      "
                      @click="selectMarketplaceView('installed')"
                    >
                      <i-lucide-download aria-hidden="true" />
                      <span class="nav-label">{{ t('navMarketplaceInstalled') }}</span>
                      <span
                        v-if="installedPluginCount > 0 || (insights?.activePluginsCount ?? 0) > 0"
                        class="nav-badge"
                        role="status"
                      >
                        <AnimatedNumber
                          :value="installedPluginCount || insights?.activePluginsCount || 0"
                          :locale="language"
                        />
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            </template>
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
          <a
            class="sidebar-link-row github-star-link"
            :href="GITHUB_REPO_URL"
            target="_blank"
            rel="noopener noreferrer"
            :title="t('starGithub')"
            :aria-label="t('starGithub')"
          >
            <i-lucide-star class="sidebar-link-icon star-icon" aria-hidden="true" />
            <span class="sidebar-link-label">{{ t('sidebarStarGithub') }}</span>
            <i-lucide-arrow-up-right class="sidebar-link-arrow" aria-hidden="true" />
          </a>
          <a
            class="sidebar-link-row"
            :href="installGuide"
            target="_blank"
            rel="noopener noreferrer"
            :title="t('setupGuide')"
          >
            <i-lucide-book-open class="sidebar-link-icon" aria-hidden="true" />
            <span class="sidebar-link-label">{{ t('setupGuide') }}</span>
            <i-lucide-arrow-up-right class="sidebar-link-arrow" aria-hidden="true" />
          </a>
        </div>
      </div>
    </aside>

    <main
      class="main-content"
      @pointerdown="railOpen = false"
      @focusin="railOpen = false"
      :inert="welcomeOpen || marketDetailOpen"
    >
      <header class="page-header">
        <ViewStack
          id="options-title"
          class="page-heading"
          tabindex="-1"
          heading
          :backward="navigationDirection === 'backward'"
          :scroll-offset="outgoingScroll"
        >
          <div :key="activeTab">
            <h1>{{ currentSection.title }}</h1>
            <p class="page-summary" :title="currentSection.subtitle">{{
              currentSection.subtitle
            }}</p>
          </div>
        </ViewStack>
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

      <ViewStack
        class="workspace-views"
        :backward="navigationDirection === 'backward'"
        :scroll-offset="outgoingScroll"
      >
        <OverviewTab v-if="activeTab === 'overview'" key="overview" />
        <ControlPolicyTab v-else-if="activeTab === 'control'" key="control" />
        <LearningTab v-else-if="activeTab === 'learning'" key="learning" />
        <MarketplaceTab v-else-if="activeTab === 'marketplace'" key="marketplace" />
        <BackupTab v-else-if="activeTab === 'backup'" key="backup" />
        <DiagnosticsTab v-else key="diagnostics" />
      </ViewStack>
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
