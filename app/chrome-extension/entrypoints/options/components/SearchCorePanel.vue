<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import {
  isSearchCoreApiProvider,
  type SearchCoreProviderName,
  type SearchKeyHealthState,
} from 'chrome-mcp-shared';
import {
  useOptionsCenterContext,
  type CombinedSearchIntent,
} from '../composables/useOptionsCenter';
import { pluginSourceLabel } from '../plugin-sites';

const {
  t,
  searchCoreConfig,
  searchCoreLoading,
  searchCoreError,
  localManagementStatus,
  combinedSearchQuery,
  combinedSearchIntent,
  combinedSearchSite,
  combinedSearchRunning,
  combinedSearchCancelled,
  combinedSearchError,
  combinedSearchResult,
  marketplace,
  copiedCommand,
  copyCliCommand,
  pluginDisplayName,
  toggleSearchProvider,
  addSearchApiKey,
  toggleSearchApiKey,
  removeSearchApiKey,
  resetSearchProvider,
  setAutoAddResearchPlugins,
  toggleResearchPlugin,
  runCombinedSearch,
  cancelCombinedSearch,
} = useOptionsCenterContext();

const settingsOpen = ref(false);
const researchOpen = ref(false);
const expandedProviders = reactive<Record<string, boolean>>({});
const armedReset = reactive<Record<string, boolean>>({});
const keyDraftLabel = reactive<Record<string, string>>({});
const keyDraftSecret = reactive<Record<string, string>>({});
const queryInputRef = ref<HTMLInputElement>();

const intentModes = computed<Array<{ value: CombinedSearchIntent; label: string }>>(() => [
  { value: 'auto', label: t('searchHubModeAuto') },
  { value: 'research', label: t('searchHubModeResearch') },
  { value: 'site', label: t('searchHubModeSite') },
  { value: 'url', label: t('searchHubModeUrl') },
]);

const keylessProviders = computed(
  () => searchCoreConfig.value?.providers.filter((item) => item.kind === 'keyless') ?? [],
);
const apiProviders = computed(
  () => searchCoreConfig.value?.providers.filter((item) => item.kind === 'api') ?? [],
);
const enabledSourceCount = computed(
  () => searchCoreConfig.value?.providers.filter((item) => item.enabled).length ?? 0,
);
const enabledResearchCount = computed(() => searchCoreConfig.value?.researchPluginIds.length ?? 0);
const researchPlugins = computed(() =>
  (marketplace.value?.plugins ?? []).filter(
    (plugin) => plugin.installed && plugin.researchCapable !== false && plugin.domains.length > 0,
  ),
);
const researchIdSet = computed(() => new Set(searchCoreConfig.value?.researchPluginIds ?? []));

const previewItems = computed(() => {
  const data = combinedSearchResult.value;
  if (!data) return [];
  if (Array.isArray(data.results) && data.results.length) return data.results;
  if (Array.isArray(data.searchResult?.results)) return data.searchResult.results;
  return [];
});

const selectedPathLabel = computed(() => {
  const path = combinedSearchResult.value?.selectedPath;
  if (path === 'native_http') return t('searchHubPathNative');
  if (path === 'search_core') return t('searchHubPathCore');
  if (path === 'site_plugin') return t('searchHubPathPlugin');
  if (path === 'browser_escalation') return t('searchHubPathEscalation');
  return '';
});

const hasPreviewContent = computed(
  () =>
    combinedSearchRunning.value ||
    combinedSearchCancelled.value ||
    Boolean(combinedSearchError.value) ||
    Boolean(combinedSearchResult.value),
);

function toggleProviderDrawer(provider: string) {
  expandedProviders[provider] = !expandedProviders[provider];
}

function keyHealthLabel(health: SearchKeyHealthState): string {
  if (health === 'healthy') return t('searchHubKeyHealthHealthy');
  if (health === 'cooldown') return t('searchHubKeyHealthCooldown');
  if (health === 'auth_failed') return t('searchHubKeyHealthAuthFailed');
  return t('searchHubKeyHealthDisabled');
}

function sourceLabelText(label: string): string {
  if (label === 'official') return t('sourceLabelOfficial');
  if (label === 'learned') return t('sourceLabelLearned');
  if (label === 'custom') return t('sourceLabelCustom');
  if (label === 'reviewed-third-party') return t('sourceLabelReviewedThirdParty');
  return t('sourceLabelImportedThirdParty');
}

async function submitAddKey(provider: SearchCoreProviderName) {
  if (!isSearchCoreApiProvider(provider)) return;
  const secret = (keyDraftSecret[provider] ?? '').trim();
  const label = (keyDraftLabel[provider] ?? '').trim() || `${provider} key`;
  if (!secret) return;
  keyDraftSecret[provider] = '';
  const ok = await addSearchApiKey(provider, label, secret);
  if (ok) keyDraftLabel[provider] = '';
}

async function handleResetProvider(provider: SearchCoreProviderName) {
  if (!isSearchCoreApiProvider(provider)) return;
  if (!armedReset[provider]) {
    armedReset[provider] = true;
    return;
  }
  armedReset[provider] = false;
  await resetSearchProvider(provider);
}

function clearQuery() {
  combinedSearchQuery.value = '';
  queryInputRef.value?.focus();
}

function safeHttpUrl(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function openLocalManageUrl(event: MouseEvent, raw?: string | null) {
  const safe = safeHttpUrl(raw);
  if (!safe) {
    event.preventDefault();
    return;
  }
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }
  if (typeof chrome !== 'undefined' && typeof chrome.tabs?.create === 'function') {
    event.preventDefault();
    void chrome.tabs.create({ url: safe });
  }
}
</script>

<template>
  <section class="surface-card search-hub-card" :aria-label="t('searchHubTitle')">
    <div class="search-hub-head">
      <div class="search-hub-title">
        <div class="search-hub-title-row">
          <h2>{{ t('searchHubTitle') }}</h2>
          <span class="search-hub-summary" role="status">
            {{
              t('searchHubModeSummary', {
                sources: enabledSourceCount,
                plugins: enabledResearchCount,
              })
            }}
          </span>
        </div>
        <p class="muted-copy">{{ t('searchHubSubtitle') }}</p>
      </div>
      <div class="search-hub-head-actions">
        <button
          type="button"
          class="secondary-button small"
          :aria-expanded="settingsOpen"
          aria-controls="search-core-settings-drawer"
          @click="settingsOpen = !settingsOpen"
        >
          <i-lucide-sliders-horizontal aria-hidden="true" />
          <span>{{ t('searchHubSettingsToggle') }}</span>
          <i-lucide-chevron-down
            class="disclosure-chevron"
            :class="{ open: settingsOpen }"
            aria-hidden="true"
          />
        </button>
      </div>
    </div>

    <form class="search-hub-form" @submit.prevent="runCombinedSearch">
      <div class="search-hub-mode-row" role="group" :aria-label="t('searchHubTitle')">
        <button
          v-for="mode in intentModes"
          :key="mode.value"
          type="button"
          class="mode-pill"
          :aria-pressed="combinedSearchIntent === mode.value"
          @click="combinedSearchIntent = mode.value"
        >
          {{ mode.label }}
        </button>
      </div>
      <div class="search-hub-input-row">
        <div class="search-field search-hub-query" role="search">
          <i-lucide-search aria-hidden="true" />
          <input
            ref="queryInputRef"
            v-model="combinedSearchQuery"
            type="search"
            :placeholder="t('searchHubPlaceholder')"
            :aria-label="t('searchHubPlaceholder')"
            @keydown.escape.prevent="clearQuery"
          />
          <span class="search-clear-slot">
            <Transition name="clear">
              <button
                v-if="combinedSearchQuery"
                type="button"
                class="search-clear"
                :aria-label="t('clearSearch')"
                @click="clearQuery"
              >
                <i-lucide-x aria-hidden="true" />
              </button>
            </Transition>
          </span>
        </div>
        <input
          v-if="combinedSearchIntent === 'site' || combinedSearchSite"
          v-model="combinedSearchSite"
          class="search-hub-site-input"
          type="text"
          :placeholder="t('searchHubSitePlaceholder')"
          :aria-label="t('searchHubSitePlaceholder')"
        />
        <button
          v-if="!combinedSearchRunning"
          type="submit"
          class="primary-button"
          :disabled="!combinedSearchQuery.trim()"
        >
          {{ t('searchHubRun') }}
        </button>
        <button v-else type="button" class="secondary-button" @click="cancelCombinedSearch">
          {{ t('searchHubCancel') }}
        </button>
      </div>
    </form>

    <div
      v-if="hasPreviewContent"
      class="search-preview-stage"
      :aria-busy="combinedSearchRunning"
      aria-live="polite"
    >
      <div v-if="combinedSearchRunning" class="search-skeleton" role="status">
        <span class="search-skeleton-label">{{ t('searchHubRunning') }}</span>
        <div class="skeleton-bar"></div>
        <div class="skeleton-bar short"></div>
      </div>
      <p v-else-if="combinedSearchCancelled" class="muted-copy" role="status">
        {{ t('searchHubCancelled') }}
      </p>
      <p v-else-if="combinedSearchError" class="form-error" role="alert">
        {{ combinedSearchError }}
      </p>
      <template v-else-if="combinedSearchResult">
        <div class="search-meta-pills">
          <span v-if="selectedPathLabel" class="search-badge accent">{{ selectedPathLabel }}</span>
          <span v-if="typeof combinedSearchResult.durationMs === 'number'" class="search-badge">
            {{ combinedSearchResult.durationMs }} ms
          </span>
          <span v-if="combinedSearchResult.partial" class="search-badge warn">
            {{ t('searchHubPartial') }}
          </span>
          <span v-if="combinedSearchResult.cached" class="search-badge ok">
            {{ t('searchHubCached') }}
          </span>
          <span
            v-for="provider in combinedSearchResult.providersUsed ?? []"
            :key="provider"
            class="search-badge"
          >
            {{ provider }}
          </span>
          <span v-if="combinedSearchResult.pluginCapabilityUsed" class="search-badge accent">
            {{ combinedSearchResult.pluginCapabilityUsed.pluginId }}
          </span>
        </div>

        <div
          v-if="
            combinedSearchResult.escalation?.recommended ||
            combinedSearchResult.selectedPath === 'browser_escalation'
          "
          class="search-escalation-box"
          role="status"
        >
          <div class="search-escalation-copy">
            <strong>{{ t('searchHubEscalation') }}</strong>
            <p class="muted-copy">
              {{ combinedSearchResult.escalation?.reason || combinedSearchResult.error }}
            </p>
            <code
              v-if="
                combinedSearchResult.escalation?.suggestedCommand ||
                combinedSearchResult.recoveryCommand
              "
            >
              {{
                combinedSearchResult.escalation?.suggestedCommand ||
                combinedSearchResult.recoveryCommand
              }}
            </code>
          </div>
          <button
            v-if="
              combinedSearchResult.escalation?.suggestedCommand ||
              combinedSearchResult.recoveryCommand
            "
            type="button"
            class="icon-button"
            :class="{
              copied:
                copiedCommand ===
                (combinedSearchResult.escalation?.suggestedCommand ||
                  combinedSearchResult.recoveryCommand),
            }"
            :aria-label="t('copyCommand')"
            @click="
              copyCliCommand(
                combinedSearchResult.escalation?.suggestedCommand ||
                  combinedSearchResult.recoveryCommand ||
                  '',
              )
            "
          >
            <Transition name="icon-swap" mode="out-in">
              <i-lucide-check
                v-if="
                  copiedCommand ===
                  (combinedSearchResult.escalation?.suggestedCommand ||
                    combinedSearchResult.recoveryCommand)
                "
                key="ok"
                aria-hidden="true"
              />
              <i-lucide-copy v-else key="cp" aria-hidden="true" />
            </Transition>
          </button>
        </div>

        <ul v-if="previewItems.length" class="search-result-list">
          <li v-for="item in previewItems" :key="item.canonicalUrl || item.url">
            <div class="search-result-head">
              <a
                v-if="safeHttpUrl(item.url)"
                :href="safeHttpUrl(item.url)"
                target="_blank"
                rel="noopener noreferrer"
              >
                {{ item.title || item.url }}
              </a>
              <strong v-else>{{ item.title || item.url }}</strong>
              <span v-if="item.domain" class="search-badge">{{ item.domain }}</span>
            </div>
            <p v-if="item.snippet" class="muted-copy search-result-snippet">{{ item.snippet }}</p>
            <div class="search-meta-pills">
              <span v-if="item.coverage" class="search-badge">{{ item.coverage }}</span>
              <span
                v-for="source in item.sources ?? []"
                :key="`${item.url}:${source.id}`"
                class="search-badge accent"
              >
                {{ source.label || source.id }}
              </span>
            </div>
          </li>
        </ul>
        <article
          v-else-if="combinedSearchResult.content || combinedSearchResult.title"
          class="search-single-extract"
        >
          <strong>{{ combinedSearchResult.title || combinedSearchResult.url }}</strong>
          <p class="muted-copy">{{ String(combinedSearchResult.content ?? '').slice(0, 420) }}</p>
        </article>
        <p
          v-else-if="!combinedSearchResult.escalation?.recommended"
          class="muted-copy"
          role="status"
        >
          {{ combinedSearchResult.error || t('searchHubNoResults') }}
        </p>
      </template>
    </div>

    <div
      id="search-core-settings-drawer"
      class="card-resize-disclosure search-settings-disclosure"
      :data-open="settingsOpen"
      :inert="!settingsOpen"
    >
      <div class="card-resize-inner">
        <div class="search-settings-body">
          <p v-if="searchCoreError" class="form-error" role="alert">{{ searchCoreError }}</p>
          <p v-if="searchCoreLoading && !searchCoreConfig" class="muted-copy">{{ t('loading') }}</p>
          <template v-else-if="searchCoreConfig">
            <div class="search-settings-group">
              <h3>{{ t('searchHubSourcesBasic') }}</h3>
              <div class="search-source-grid">
                <div
                  v-for="provider in keylessProviders"
                  :key="provider.provider"
                  class="search-source-tile"
                >
                  <div>
                    <strong>{{ provider.provider }}</strong>
                    <small class="muted-copy">
                      {{
                        provider.circuitState === 'open'
                          ? t('searchHubCircuitOpen')
                          : t('searchHubCircuitClosed')
                      }}
                    </small>
                  </div>
                  <button
                    type="button"
                    class="toggle compact-toggle"
                    :class="{ on: provider.enabled }"
                    role="switch"
                    :aria-label="provider.provider"
                    :aria-checked="provider.enabled"
                    @click="toggleSearchProvider(provider.provider, !provider.enabled)"
                  >
                    <span></span>
                  </button>
                </div>
              </div>
            </div>

            <div class="search-settings-group">
              <div class="search-settings-subhead">
                <h3>{{ t('searchHubApiProviders') }}</h3>
                <p class="muted-copy">{{ t('searchHubApiProvidersHint') }}</p>
              </div>
              <div class="provider-accordion-list">
                <div
                  v-for="provider in apiProviders"
                  :key="provider.provider"
                  class="provider-accordion-item"
                >
                  <div class="provider-accordion-head">
                    <button
                      type="button"
                      class="provider-expand-btn"
                      :aria-expanded="Boolean(expandedProviders[provider.provider])"
                      :aria-controls="`provider-drawer-${provider.provider}`"
                      @click="toggleProviderDrawer(provider.provider)"
                    >
                      <i-lucide-key-round aria-hidden="true" />
                      <strong>{{ provider.provider.toUpperCase() }}</strong>
                      <span class="search-badge">
                        {{ t('searchHubKeyCount', { count: provider.keys.length }) }}
                      </span>
                      <span
                        v-if="provider.hasEnvFallback && provider.envVar"
                        class="search-badge accent"
                      >
                        {{ t('searchHubEnvFallback', { envVar: provider.envVar }) }}
                      </span>
                      <i-lucide-chevron-down
                        class="disclosure-chevron"
                        :class="{ open: Boolean(expandedProviders[provider.provider]) }"
                        aria-hidden="true"
                      />
                    </button>
                    <button
                      type="button"
                      class="toggle compact-toggle"
                      :class="{ on: provider.enabled }"
                      role="switch"
                      :aria-label="provider.provider"
                      :aria-checked="provider.enabled"
                      @click="toggleSearchProvider(provider.provider, !provider.enabled)"
                    >
                      <span></span>
                    </button>
                  </div>

                  <div
                    :id="`provider-drawer-${provider.provider}`"
                    class="card-resize-disclosure"
                    :data-open="Boolean(expandedProviders[provider.provider])"
                    :inert="!expandedProviders[provider.provider]"
                  >
                    <div class="card-resize-inner">
                      <div class="provider-drawer-body">
                        <div v-if="provider.keys.length" class="provider-key-list">
                          <div v-for="key in provider.keys" :key="key.id" class="provider-key-row">
                            <div class="provider-key-copy">
                              <strong>{{ key.label }}</strong>
                              <code>{{ key.maskedHint || '••••' }}</code>
                              <span class="search-badge" :data-health="key.health">
                                {{ keyHealthLabel(key.health) }}
                              </span>
                            </div>
                            <div
                              v-if="key.storage === 'os_credential_store'"
                              class="provider-key-actions"
                            >
                              <button
                                type="button"
                                class="secondary-button small"
                                @click="toggleSearchApiKey(key.id, !key.enabled)"
                              >
                                {{ key.enabled ? t('pluginDisable') : t('pluginEnable') }}
                              </button>
                              <button
                                type="button"
                                class="text-button danger small"
                                @click="removeSearchApiKey(key.id)"
                              >
                                {{ t('searchHubRemoveKey') }}
                              </button>
                            </div>
                          </div>
                        </div>

                        <form
                          class="provider-key-form"
                          @submit.prevent="submitAddKey(provider.provider)"
                        >
                          <input
                            v-model="keyDraftLabel[provider.provider]"
                            type="text"
                            :placeholder="t('searchHubKeyLabelPlaceholder')"
                            :aria-label="t('searchHubKeyLabelPlaceholder')"
                          />
                          <input
                            v-model="keyDraftSecret[provider.provider]"
                            type="password"
                            autocomplete="new-password"
                            :placeholder="t('searchHubKeySecretPlaceholder')"
                            :aria-label="t('searchHubKeySecretPlaceholder')"
                          />
                          <button
                            type="submit"
                            class="secondary-button small"
                            :disabled="!(keyDraftSecret[provider.provider] ?? '').trim()"
                          >
                            {{ t('searchHubAddKey') }}
                          </button>
                          <button
                            v-if="
                              provider.keys.some((item) => item.storage === 'os_credential_store')
                            "
                            type="button"
                            class="text-button danger small"
                            @click="handleResetProvider(provider.provider)"
                          >
                            {{
                              armedReset[provider.provider]
                                ? t('searchHubConfirmResetKeys')
                                : t('searchHubResetKeys')
                            }}
                          </button>
                        </form>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div class="search-settings-group">
              <div class="provider-accordion-item">
                <div class="provider-accordion-head">
                  <button
                    type="button"
                    class="provider-expand-btn"
                    :aria-expanded="researchOpen"
                    aria-controls="research-candidates-drawer"
                    @click="researchOpen = !researchOpen"
                  >
                    <strong>{{ t('searchHubResearchCandidates') }}</strong>
                    <span class="search-badge">{{ enabledResearchCount }}</span>
                    <i-lucide-chevron-down
                      class="disclosure-chevron"
                      :class="{ open: researchOpen }"
                      aria-hidden="true"
                    />
                  </button>
                </div>

                <div
                  id="research-candidates-drawer"
                  class="card-resize-disclosure"
                  :data-open="researchOpen"
                  :inert="!researchOpen"
                >
                  <div class="card-resize-inner">
                    <div class="provider-drawer-body">
                      <p class="muted-copy">{{ t('searchHubResearchCandidatesHint') }}</p>
                      <label class="research-optin-row" for="auto-add-research-plugins">
                        <input
                          id="auto-add-research-plugins"
                          type="checkbox"
                          :checked="searchCoreConfig.autoAddResearchPlugins === true"
                          @change="
                            setAutoAddResearchPlugins(($event.target as HTMLInputElement).checked)
                          "
                        />
                        <span>
                          <strong>{{ t('searchHubAutoAddResearch') }}</strong>
                          <small class="muted-copy">{{ t('searchHubAutoAddResearchHint') }}</small>
                        </span>
                      </label>

                      <div v-if="researchPlugins.length" class="research-plugin-grid">
                        <label
                          v-for="plugin in researchPlugins"
                          :key="plugin.id"
                          class="research-plugin-chip"
                        >
                          <input
                            type="checkbox"
                            :checked="researchIdSet.has(plugin.id)"
                            @change="
                              toggleResearchPlugin(
                                plugin.id,
                                ($event.target as HTMLInputElement).checked,
                              )
                            "
                          />
                          <span class="research-plugin-copy">
                            <strong>{{ pluginDisplayName(plugin) }}</strong>
                            <small class="muted-copy">
                              {{ sourceLabelText(pluginSourceLabel(plugin)) }} ·
                              {{ plugin.domains[0] }}
                            </small>
                          </span>
                        </label>
                      </div>
                      <p v-else class="muted-copy">{{ t('searchHubNoResearchPlugins') }}</p>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div v-if="localManagementStatus" class="local-manage-bar">
              <div>
                <strong>{{ t('searchHubLocalManage') }}</strong>
                <p class="muted-copy">{{ t('searchHubLocalManageHint') }}</p>
                <code v-if="localManagementStatus.manageUrl">{{
                  localManagementStatus.manageUrl
                }}</code>
              </div>
              <div v-if="localManagementStatus.manageUrl" class="local-manage-actions">
                <a
                  v-if="safeHttpUrl(localManagementStatus.manageUrl)"
                  class="secondary-button small"
                  :href="safeHttpUrl(localManagementStatus.manageUrl)"
                  target="_blank"
                  rel="noopener noreferrer"
                  @click="openLocalManageUrl($event, localManagementStatus.manageUrl)"
                >
                  <i-lucide-external-link aria-hidden="true" />
                  <span>{{ t('searchHubLocalManageOpen') }}</span>
                </a>
                <button
                  type="button"
                  class="icon-button"
                  :class="{ copied: copiedCommand === localManagementStatus.manageUrl }"
                  :aria-label="t('searchHubCopyUrl')"
                  @click="copyCliCommand(localManagementStatus.manageUrl)"
                >
                  <Transition name="icon-swap" mode="out-in">
                    <i-lucide-check
                      v-if="copiedCommand === localManagementStatus.manageUrl"
                      key="ok"
                      aria-hidden="true"
                    />
                    <i-lucide-copy v-else key="cp" aria-hidden="true" />
                  </Transition>
                </button>
              </div>
            </div>
          </template>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.search-hub-card {
  display: grid;
  gap: var(--space-3);
}
.search-hub-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
}
.search-hub-title {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.search-hub-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.search-hub-summary {
  padding: 2px 9px;
  border-radius: var(--r-pill);
  background: var(--surface-sunken);
  color: var(--ink-secondary);
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
}
.search-hub-head-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.disclosure-chevron {
  width: 14px;
  height: 14px;
  transition: transform var(--duration-fast) var(--ease-smooth-out);
}
.disclosure-chevron.open {
  transform: rotate(180deg);
}
.search-hub-form {
  display: grid;
  gap: var(--space-2);
}
.search-hub-mode-row {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 3px;
  width: fit-content;
  padding: 2px;
  border-radius: var(--r-chip);
  background: var(--surface-sunken);
  border: 1px solid var(--line);
}
.mode-pill {
  height: 26px;
  padding: 0 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--ink-secondary);
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  cursor: pointer;
  transition:
    background-color var(--duration-fast) var(--ease-smooth-out),
    color var(--duration-fast) var(--ease-smooth-out);
}
.mode-pill[aria-pressed='true'] {
  background: var(--surface-raised);
  color: var(--ink);
  font-weight: var(--weight-semibold);
  box-shadow: var(--shadow-lift);
}
.search-hub-input-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: center;
}
.search-hub-query {
  flex: 1 1 260px;
}
.search-hub-site-input {
  flex: 0 1 180px;
  min-height: 36px;
}
.search-preview-stage {
  min-height: 86px;
  padding: var(--space-3);
  border-radius: var(--r-panel);
  border: 1px solid var(--line);
  background: var(--surface-sunken);
  display: grid;
  gap: var(--space-2);
}
.search-skeleton {
  display: grid;
  gap: 8px;
}
.search-skeleton-label {
  font-size: var(--text-xs);
  color: var(--ink-secondary);
}
.skeleton-bar {
  height: 12px;
  border-radius: 6px;
  background: var(--line);
  width: 82%;
}
.skeleton-bar.short {
  width: 54%;
}
.search-meta-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.search-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: var(--r-pill);
  background: var(--surface-raised);
  border: 1px solid var(--line);
  color: var(--ink-secondary);
  font-size: 11px;
  font-weight: var(--weight-medium);
}
.search-badge.accent {
  background: var(--accent-tint);
  border-color: transparent;
  color: var(--accent-text);
}
.search-badge.ok,
.search-badge[data-health='healthy'] {
  background: var(--success-tint);
  border-color: transparent;
  color: var(--success-text);
}
.search-badge.warn,
.search-badge[data-health='cooldown'] {
  background: var(--warning-tint);
  border-color: transparent;
  color: var(--warning-text);
}
.search-badge[data-health='auth_failed'] {
  background: var(--danger-tint);
  border-color: transparent;
  color: var(--danger-text);
}
.search-escalation-box {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3);
  border-radius: var(--r-panel);
  background: var(--warning-tint);
  color: var(--warning-text);
}
.search-escalation-copy {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.search-result-list {
  display: grid;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}
.search-result-list li,
.search-single-extract {
  display: grid;
  gap: 5px;
  padding: var(--space-3);
  border-radius: var(--r-panel);
  background: var(--surface-raised);
  border: 1px solid var(--line);
}
.search-result-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}
.search-result-head a {
  color: var(--accent-text);
  font-weight: var(--weight-semibold);
  text-decoration: none;
}
.search-result-head a:hover {
  text-decoration: underline;
}
.search-result-snippet {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.card-resize-disclosure {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition:
    grid-template-rows var(--duration-medium) var(--ease-smooth-out),
    opacity var(--duration-fast) var(--ease-smooth-out);
}
.card-resize-disclosure[data-open='true'] {
  grid-template-rows: 1fr;
  opacity: 1;
}
.card-resize-inner {
  overflow: hidden;
  min-height: 0;
}
.search-settings-body {
  display: grid;
  gap: var(--space-4);
  padding-top: var(--space-3);
  border-top: 1px solid var(--line);
}
.search-settings-group {
  display: grid;
  gap: var(--space-2);
}
.search-settings-group h3 {
  margin: 0;
  font-size: var(--text-sm);
}
.search-settings-subhead {
  display: grid;
  gap: 2px;
}
.search-source-grid,
.research-plugin-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: var(--space-2);
}
.search-source-tile {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--r-panel);
  border: 1px solid var(--line);
  background: var(--surface-sunken);
}
.search-source-tile strong {
  display: block;
  text-transform: capitalize;
}
.provider-accordion-list {
  display: grid;
  gap: var(--space-2);
}
.provider-accordion-item {
  border: 1px solid var(--line);
  border-radius: var(--r-panel);
  background: var(--surface-sunken);
  padding: var(--space-2) var(--space-3);
}
.provider-accordion-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}
.provider-expand-btn {
  flex: 1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  border: 0;
  background: transparent;
  color: var(--ink);
  padding: 4px 0;
  text-align: start;
  cursor: pointer;
}
.provider-drawer-body {
  display: grid;
  gap: var(--space-2);
  padding-top: var(--space-2);
  margin-top: var(--space-2);
  border-top: 1px solid var(--line);
}
.provider-key-list {
  display: grid;
  gap: 6px;
}
.provider-key-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: 6px 10px;
  border-radius: var(--r-control);
  background: var(--surface-raised);
  border: 1px solid var(--line);
}
.provider-key-copy,
.provider-key-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.provider-key-form {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: center;
}
.provider-key-form input {
  flex: 1 1 150px;
  min-height: 32px;
}
.research-optin-row,
.research-plugin-chip {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--r-control);
  background: var(--surface-raised);
  border: 1px solid var(--line);
  cursor: pointer;
}
.research-optin-row input,
.research-plugin-chip input {
  margin-top: 3px;
}
.research-optin-row span,
.research-plugin-copy {
  display: grid;
  gap: 2px;
}
.local-manage-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-3);
  border-radius: var(--r-panel);
  border: 1px solid var(--line);
  background: var(--surface-sunken);
}
.local-manage-actions {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}
@media (prefers-reduced-motion: reduce) {
  .card-resize-disclosure,
  .disclosure-chevron,
  .mode-pill {
    transition: none;
  }
}
</style>
