<script setup lang="ts">
import CategoryGlyph from './CategoryGlyph.vue';
import { useOptionsCenterContext } from '../composables/useOptionsCenter';

const {
  t,
  mirrorEnabled,
  customMirrorBase,
  savingMirror,
  marketplaceLoading,
  saveMirrorPreferences,
  mirrorChain,
  showImportPanel,
  importText,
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
  pluginDisplayName,
  pluginStatus,
  pluginDescription,
  marketplaceBusy,
  installPlugin,
  togglePlugin,
  uninstallPlugin,
  pluginSource,
} = useOptionsCenterContext();
</script>

<template>
  <section class="card-stack">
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
            <label class="field-label" for="custom-plugin-json">{{ t('importJson') }}</label>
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
              <button class="secondary-button" type="button" @click="showImportPanel = false">{{
                t('cancel')
              }}</button>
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
            <i-lucide-arrow-down-up aria-hidden="true" />{{ t('marketplaceInstalledFirst') }}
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
      <div v-else-if="!filteredPlugins.length" class="empty-state">{{ t('noPlugins') }}</div>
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
                >{{ t(plugin.category === 'custom' ? 'pluginSourceCustom' : plugin.category) }} ·
                v{{ plugin.version }}</span
              >
            </div>
            <span v-if="plugin.installed" class="plugin-status" :class="{ active: plugin.active }">
              <i v-if="plugin.active"></i>{{ pluginStatus(plugin) }}
            </span>
          </div>
          <p class="plugin-desc">{{ pluginDescription(plugin) }}</p>
          <div v-if="plugin.domains.length" class="domain-pills">
            <span v-for="domain in plugin.domains.slice(0, 4)" :key="domain">{{ domain }}</span>
            <details v-if="plugin.domains.length > 4" class="extra-domains reveal-details">
              <summary>
                <i-lucide-chevron-right aria-hidden="true" />
                {{ t('pluginDomainsMore', { count: plugin.domains.length - 4 }) }}
              </summary>
              <div class="domain-pills">
                <span v-for="domain in plugin.domains.slice(4)" :key="domain">{{ domain }}</span>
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
</template>
