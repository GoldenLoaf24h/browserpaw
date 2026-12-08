<script setup lang="ts">
import { GITHUB_REPO_URL } from 'chrome-mcp-shared';
import SettingsSelect from './components/SettingsSelect.vue';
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
  navIconTone,
  appIconUrl,
  version,
  languagePreference,
  themePreference,
  languageChoices,
  themeChoices,
  setLanguage,
  setTheme,
  installGuide,
  currentGroup,
  currentSection,
  connectionStatus,
  connectionLabel,
  connectionReason,
  repairCommand,
  copyText,
  setViewInert,
  openWelcome,
  closeWelcome,
  handleWelcomeComplete,
  selectTab,
  insights,
} = useOptionsCenter();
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
          <OverviewTab v-if="activeTab === 'overview'" key="overview" />
          <ControlPolicyTab v-else-if="activeTab === 'control'" key="control" />
          <LearningTab v-else-if="activeTab === 'learning'" key="learning" />
          <MarketplaceTab v-else-if="activeTab === 'marketplace'" key="marketplace" />
          <BackupTab v-else-if="activeTab === 'backup'" key="backup" />
          <DiagnosticsTab v-else key="diagnostics" />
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
