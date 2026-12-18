<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import type { MarketplacePluginView } from 'chrome-mcp-shared';
import CategoryGlyph from './CategoryGlyph.vue';
import SiteIcon from './SiteIcon.vue';
import MediaDependency from './MediaDependency.vue';
import { hasMediaExport, pluginMediaTools, type PluginSite } from '../plugin-sites';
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

const stageRef = ref<HTMLElement>();
const scrimRef = ref<HTMLElement>();
const detailPanelRef = ref<HTMLElement>();
const detailBodyRef = ref<HTMLElement>();
const cardElements = new Map<string, HTMLElement>();
const activeSiteKey = ref('');
const isClosing = ref(false);
const pendingReader = ref('');
const stageBounds = ref({ top: 0, left: 0, width: 0, height: 0 });

let activeAnimations: Animation[] = [];
let modalRunId = 0;
let lastTriggerButton: HTMLElement | null = null;

const activeSite = computed<PluginSite | null>(
  () => filteredPlugins.value.find((site) => site.key === activeSiteKey.value) ?? null,
);

function setCardRef(key: string, el: unknown) {
  if (el instanceof HTMLElement) cardElements.set(key, el);
  else cardElements.delete(key);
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
  const sx = Math.max(0.24, originRect.width / Math.max(1, targetRect.width));
  const sy = Math.max(0.16, originRect.height / Math.max(1, targetRect.height));
  return { dx, dy, sx, sy };
}

async function openSite(siteKey: string, event?: Event) {
  if (activeSiteKey.value === siteKey && !isClosing.value) return;
  cancelAnimations();
  const runId = ++modalRunId;
  isClosing.value = false;
  const trigger = event?.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  lastTriggerButton = trigger;
  const originEl = cardElements.get(siteKey);
  const originRect = originEl?.getBoundingClientRect();

  updateStageBounds();
  activeSiteKey.value = siteKey;
  pendingReader.value = '';
  await nextTick();
  if (runId !== modalRunId) return;

  const panelEl = detailPanelRef.value;
  const scrimEl = scrimRef.value;
  const bodyEl = detailBodyRef.value;
  if (!panelEl) return;

  if (!prefersReducedMotion() && originRect && typeof panelEl.animate === 'function') {
    const targetRect = panelEl.getBoundingClientRect();
    const { dx, dy, sx, sy } = computeFlipDelta(originRect, targetRect);
    if (scrimEl) {
      activeAnimations.push(
        scrimEl.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: 280,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'both',
        }),
      );
    }
    activeAnimations.push(
      panelEl.animate(
        [
          {
            transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
            borderRadius: '18px',
            opacity: 0.72,
          },
          {
            transform: 'translate3d(0px, 0px, 0) scale(1, 1)',
            borderRadius: '26px',
            opacity: 1,
          },
        ],
        {
          duration: 360,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'both',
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
            duration: 240,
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
  cancelAnimations();
  const runId = ++modalRunId;
  isClosing.value = true;
  pendingReader.value = '';

  const keyToClose = activeSiteKey.value;
  const panelEl = detailPanelRef.value;
  const scrimEl = scrimRef.value;
  const bodyEl = detailBodyRef.value;
  const originEl = cardElements.get(keyToClose);
  const originRect = originEl?.getBoundingClientRect();

  if (!prefersReducedMotion() && panelEl && originRect && typeof panelEl.animate === 'function') {
    updateStageBounds();
    const targetRect = panelEl.getBoundingClientRect();
    const { dx, dy, sx, sy } = computeFlipDelta(originRect, targetRect);
    const animations: Animation[] = [];
    if (bodyEl) {
      animations.push(
        bodyEl.animate(
          [
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
            { opacity: 0, transform: 'translate3d(0, 4px, 0)' },
          ],
          {
            duration: 130,
            easing: 'cubic-bezier(0.4, 0, 1, 1)',
            fill: 'both',
          },
        ),
      );
    }
    if (scrimEl) {
      animations.push(
        scrimEl.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: 250,
          easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
          fill: 'both',
        }),
      );
    }
    const panelAnim = panelEl.animate(
      [
        {
          transform: 'translate3d(0px, 0px, 0) scale(1, 1)',
          borderRadius: '26px',
          opacity: 1,
        },
        {
          transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
          borderRadius: '18px',
          opacity: 0.45,
        },
      ],
      {
        duration: 270,
        easing: 'cubic-bezier(0.32, 0, 0.36, 1)',
        fill: 'both',
      },
    );
    animations.push(panelAnim);
    activeAnimations = animations;
    await panelAnim.finished.catch(() => undefined);
  }

  if (runId !== modalRunId) return;
  cancelAnimations();
  activeSiteKey.value = '';
  isClosing.value = false;
  await nextTick();
  lastTriggerButton?.focus({ preventScroll: true });
  lastTriggerButton = null;
}

function handleGlobalKey(event: KeyboardEvent) {
  if (event.key === 'Escape' && activeSiteKey.value) {
    event.preventDefault();
    void closeSite();
  }
}

watch(activeSite, (site) => {
  if (!site && activeSiteKey.value && !isClosing.value) {
    activeSiteKey.value = '';
  }
});

onMounted(() => {
  window.addEventListener('keydown', handleGlobalKey);
  window.addEventListener('resize', updateStageBounds, { passive: true });
  window.addEventListener('scroll', updateStageBounds, { passive: true });
});

onUnmounted(() => {
  cancelAnimations();
  window.removeEventListener('keydown', handleGlobalKey);
  window.removeEventListener('resize', updateStageBounds);
  window.removeEventListener('scroll', updateStageBounds);
});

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
  <section ref="stageRef" class="card-stack marketplace-stage">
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
          v-for="site in filteredPlugins"
          :key="site.key"
          :ref="(el) => setCardRef(site.key, el)"
          class="plugin-card site-card"
          :class="{
            active: site.plugins.some((item) => item.active),
            'is-lifted': activeSiteKey === site.key,
          }"
        >
          <button
            type="button"
            class="site-head"
            :aria-expanded="activeSiteKey === site.key"
            :aria-controls="`capabilities-${site.key}`"
            @click="openSite(site.key, $event)"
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
            <i-lucide-arrow-up-right class="site-open-icon" aria-hidden="true" />
          </button>
        </article>
      </div>
    </section>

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
              <template v-if="activeSite.plugins.some((item) => item.active)">
                ·
                {{
                  t('siteEnabled', {
                    count: activeSite.plugins.filter((item) => item.active).length,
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
          <section v-for="plugin in activeSite.plugins" :key="plugin.id" class="capability">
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
              :tools="pluginMediaTools(plugin)"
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
      </article>
    </div>
  </section>
</template>

<style scoped>
.marketplace-stage {
  position: relative;
}
.site-card {
  align-self: start;
  gap: 0;
  padding: 0;
  transition:
    transform var(--duration-fast) var(--ease-smooth-out),
    box-shadow var(--duration-hover-in) var(--ease-smooth-out),
    border-color var(--duration-hover-in) var(--ease-smooth-out),
    opacity var(--duration-quick) var(--ease-out);
}
@media (hover: hover) and (pointer: fine) {
  .site-card:hover {
    transform: translateY(-1px);
    box-shadow: var(--shadow-lift);
  }
}
.site-card.is-lifted {
  opacity: 0.14;
  transform: scale(0.97);
  pointer-events: none;
}
.site-head {
  background: transparent;
  border: 0;
  width: 100%;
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
.site-open-icon {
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
  border-radius: var(--r-card);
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
  will-change: transform, opacity;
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
