<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { MarketplacePluginView } from 'chrome-mcp-shared';
import CategoryGlyph from './CategoryGlyph.vue';
import SiteIcon from './SiteIcon.vue';
import MediaDependency from './MediaDependency.vue';
import { hasMediaExport } from '../plugin-sites';
import { useOptionsCenterContext } from '../composables/useOptionsCenter';

const {
  t,
  language,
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

const expanded = ref('');
const pendingReader = ref('');
const grid = ref<HTMLElement>();
const columnCount = ref(1);
watch(grid, (element, _, onCleanup) => {
  if (!element) return;
  const observer = new ResizeObserver(([entry]) => {
    columnCount.value = Math.max(1, Math.floor((entry.contentRect.width + 12) / 296));
  });
  observer.observe(element);
  onCleanup(() => observer.disconnect());
});
const columns = computed(() =>
  Array.from({ length: columnCount.value }, (_, column) =>
    filteredPlugins.value.filter((_, index) => index % columnCount.value === column),
  ),
);

function install(plugin: MarketplacePluginView) {
  if (hasMediaExport(plugin) && pendingReader.value !== plugin.id) {
    pendingReader.value = plugin.id;
    return;
  }
  pendingReader.value = '';
  void installPlugin(plugin);
}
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
      <div v-else ref="grid" class="plugin-grid">
        <div v-for="(column, index) in columns" :key="index" class="site-stack">
          <article
            v-for="site in column"
            :key="site.key"
            class="plugin-card site-card"
            :class="{ active: site.plugins.some((item) => item.active) }"
          >
            <button
              type="button"
              class="site-head"
              :aria-expanded="expanded === site.key"
              :aria-controls="`capabilities-${site.key}`"
              @click="expanded = expanded === site.key ? '' : site.key"
            >
              <SiteIcon :site="site" />
              <span class="plugin-title-stack">
                <strong>{{ language === 'zh-CN' ? site.nameZh : site.name }}</strong>
                <span class="plugin-meta"
                  >{{ t('siteCapabilities', { count: site.plugins.length }) }}
                  <template v-if="site.plugins.some((item) => item.active)">
                    ·
                    {{
                      t('siteEnabled', { count: site.plugins.filter((item) => item.active).length })
                    }}
                  </template>
                </span>
              </span>
              <i-lucide-chevron-down class="site-chevron" aria-hidden="true" />
            </button>
            <div
              :id="`capabilities-${site.key}`"
              class="disclosure"
              :data-open="expanded === site.key"
              :inert="expanded !== site.key"
            >
              <div class="disclosure-inner">
                <section v-for="plugin in site.plugins" :key="plugin.id" class="capability">
                  <div class="setting-title-row">
                    <h3>{{ pluginDisplayName(plugin) }}</h3>
                    <span
                      v-if="plugin.installed"
                      class="plugin-status"
                      :class="{ active: plugin.active }"
                    >
                      <i v-if="plugin.active"></i>{{ pluginStatus(plugin) }}
                    </span>
                  </div>
                  <code class="plugin-meta">{{ plugin.id }} · v{{ plugin.version }}</code>
                  <p class="muted-copy">{{ pluginDescription(plugin) }}</p>
                  <div class="domain-pills">
                    <span v-for="domain in plugin.domains" :key="domain">{{ domain }}</span>
                  </div>
                  <MediaDependency
                    v-if="hasMediaExport(plugin)"
                    :id="plugin.id"
                    :prompt="pendingReader === plugin.id"
                  />
                  <div class="plugin-actions">
                    <button
                      v-if="!plugin.installed"
                      class="primary-button small"
                      type="button"
                      :disabled="!!marketplaceBusy"
                      @click="install(plugin)"
                    >
                      {{ t(pendingReader === plugin.id ? 'mediaContinue' : 'pluginInstall') }}
                    </button>
                    <button
                      v-else
                      class="secondary-button small"
                      type="button"
                      :disabled="!!marketplaceBusy"
                      @click="togglePlugin(plugin)"
                    >
                      {{ plugin.active ? t('pluginDisable') : t('pluginEnable') }}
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
                    <span class="plugin-source">{{ pluginSource(plugin) }}</span>
                  </div>
                </section>
              </div>
            </div>
          </article>
        </div>
      </div>
    </section>
  </section>
</template>

<style scoped>
.site-stack {
  display: grid;
  align-content: start;
  gap: var(--space-3);
  min-width: 0;
}
.site-card {
  align-self: start;
  gap: 0;
  padding: 0;
}
.site-head {
  background: transparent;
  border: 0;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: var(--space-3);
  align-items: center;
  text-align: start;
  border-radius: inherit;
  padding: var(--space-4);
}
.site-head[aria-expanded='true'] {
  background: var(--accent-tint);
  color: var(--accent-text);
}
.plugin-title-stack {
  display: grid;
  gap: var(--space-1);
  overflow-wrap: anywhere;
}
.site-chevron {
  color: var(--ink-secondary);
  transition: transform var(--duration-fast) var(--ease-smooth-out);
}
[aria-expanded='true'] .site-chevron {
  transform: rotate(180deg);
}
.capability {
  display: grid;
  gap: var(--space-2);
  border-top: 1px solid var(--line);
  padding: var(--space-4);
  overflow-wrap: anywhere;
  transition:
    opacity var(--duration-fast) var(--ease-out),
    transform var(--duration-fast) var(--ease-smooth-out);
}
[data-open='false'] .capability {
  opacity: 0;
  transform: translateY(calc(-1 * var(--distance-small)));
}
</style>
