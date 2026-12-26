<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import {
  isSearchCoreApiProvider,
  type SearchCoreProviderName,
  type SearchCoreSourceAttempt,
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
  researchDomain,
  crawlPages,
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
  refreshCombinedSearch,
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
  () =>
    searchCoreConfig.value?.providers.filter(
      (item) =>
        item.enabled &&
        item.circuitState !== 'open' &&
        (item.kind === 'keyless' ||
          item.keys.some((key) => key.enabled && key.health === 'healthy') ||
          (item.hasEnvFallback === true &&
            !item.keys.some((key) => key.storage === 'env_fallback'))),
    ).length ?? 0,
);
const enabledResearchCount = computed(
  () =>
    researchPlugins.value.filter(
      (plugin) => plugin.active && !plugin.disabled && researchIdSet.value.has(plugin.id),
    ).length,
);
const researchPlugins = computed(() =>
  (marketplace.value?.plugins ?? []).filter(
    (plugin) => plugin.installed && plugin.researchCapable !== false && plugin.domains.length > 0,
  ),
);
const researchIdSet = computed(() => new Set(searchCoreConfig.value?.researchPluginIds ?? []));
const searchDetails = computed(
  () => combinedSearchResult.value?.searchResult ?? combinedSearchResult.value,
);
const pluginUsed = computed(
  () =>
    combinedSearchResult.value?.pluginCapabilityUsed ?? combinedSearchResult.value?.pluginResult,
);
const providerLabels: Record<string, string> = {
  bing: 'Bing',
  duckduckgo: 'DuckDuckGo',
  yahoo_jp: 'Yahoo! JAPAN',
  seznam: 'Seznam',
  brave: 'Brave',
  exa: 'Exa',
  tavily: 'Tavily',
  serper: 'Serper',
};
function pluginLabel(id: string): string {
  const found = (marketplace.value?.plugins ?? []).find((plugin) => plugin.id === id);
  return found ? pluginDisplayName(found) : id;
}

function providerName(id: string): string {
  return providerLabels[id] ?? pluginLabel(id);
}

function coverageLabel(coverage: string): string {
  if (coverage === 'public_http') return t('searchHubCoveragePublicHttp');
  if (coverage === 'visible_only') return t('searchHubCoverageVisibleOnly');
  if (coverage === 'authenticated_page') return t('searchHubCoverageAuthenticated');
  if (coverage === 'partial_due_to_loading') return t('searchHubCoveragePartialLoading');
  if (coverage === 'plugin_structured') return t('searchHubCoveragePluginStructured');
  return coverage;
}

const previewItems = computed(() => {
  const data = combinedSearchResult.value;
  if (!data) return [];
  if (Array.isArray(data.results) && data.results.length) return data.results;
  if (Array.isArray(data.searchResult?.results)) return data.searchResult.results;
  return [];
});

function failedSource(attempt: SearchCoreSourceAttempt) {
  return !attempt.ok && attempt.code !== 'ENOUGH_RESULTS' && attempt.code !== 'NO_RESULTS';
}

function sourceOutcome(attempt: SearchCoreSourceAttempt) {
  if (attempt.ok) return attempt.resultCount;
  if (attempt.code === 'ENOUGH_RESULTS') return t('searchHubEarlyStop');
  if (attempt.code === 'NO_RESULTS') return t('searchHubNoMatch');
  return attempt.code;
}

const hasSourceFailures = computed(() => searchDetails.value?.attemptedSources?.some(failedSource));

function crawlStopLabel(code: string): string {
  if (code === 'PAGE_LIMIT') return t('searchHubPageLimit');
  if (code === 'EXHAUSTED') return t('searchHubExhausted');
  if (code === 'ROBOTS_DISALLOWED') return t('searchHubDisallowed');
  if (code === 'ROBOTS_UNAVAILABLE') return t('searchHubRobotsUnavailable');
  if (code === 'TIMEOUT') return t('searchHubTimeout');
  return code;
}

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
    if (parsed.username || parsed.password) return undefined;
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch {
    return undefined;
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
      <div v-if="combinedSearchIntent === 'url'" class="crawl-controls">
        <div class="search-hub-mode-row" role="group" :aria-label="t('searchHubPageBudget')">
          <button
            v-for="count in [1, 3, 5, 8]"
            :key="count"
            class="mode-pill"
            type="button"
            :aria-pressed="crawlPages === count"
            :disabled="combinedSearchRunning"
            @click="crawlPages = count"
          >
            {{ count === 1 ? t('searchHubSinglePage') : t('searchHubPageCount', { count }) }}
          </button>
        </div>
        <small v-if="crawlPages > 1" class="muted-copy">{{ t('searchHubCrawlHint') }}</small>
      </div>
      <div class="search-hub-input-row">
        <div class="search-field search-hub-query" role="search">
          <i-lucide-search aria-hidden="true" />
          <input
            ref="queryInputRef"
            v-model="combinedSearchQuery"
            type="search"
            :placeholder="combinedSearchIntent === 'url' ? 'https://…' : t('searchHubPlaceholder')"
            :aria-label="
              combinedSearchIntent === 'url' ? t('searchHubModeUrl') : t('searchHubPlaceholder')
            "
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
          v-if="combinedSearchIntent === 'site'"
          v-model="combinedSearchSite"
          class="search-hub-site-input"
          type="text"
          :placeholder="t('searchHubSitePlaceholder')"
          :aria-label="t('searchHubSitePlaceholder')"
        />
        <input
          v-if="combinedSearchIntent === 'research'"
          v-model="researchDomain"
          class="search-hub-site-input"
          type="text"
          :placeholder="t('searchHubResearchDomain')"
          :aria-label="t('searchHubResearchDomain')"
        />
        <button
          v-if="!combinedSearchRunning"
          type="submit"
          class="primary-button"
          :disabled="!combinedSearchQuery.trim()"
        >
          {{ combinedSearchIntent === 'url' ? t('searchHubRead') : t('searchHubRun') }}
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
        <span class="search-skeleton-label">{{
          combinedSearchIntent === 'url' ? t('searchHubReading') : t('searchHubRunning')
        }}</span>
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
          <span v-if="previewItems.length" class="search-badge ok">{{
            t('searchHubFound', { count: previewItems.length })
          }}</span>
          <span v-if="typeof combinedSearchResult.durationMs === 'number'" class="search-badge">
            {{ combinedSearchResult.durationMs }} ms
          </span>
          <span
            v-if="combinedSearchResult.pages"
            class="search-badge"
            :class="
              combinedSearchResult.partial || !combinedSearchResult.pages.length ? 'warn' : 'ok'
            "
          >
            {{ t('searchHubPagesRead', { count: combinedSearchResult.pages.length }) }}
          </span>
          <span v-else-if="searchDetails?.staleAgeMs" class="search-badge warn">
            {{ t('searchHubStale', { seconds: Math.ceil(searchDetails.staleAgeMs / 1000) }) }}
          </span>
          <span v-else-if="searchDetails?.partial && hasSourceFailures" class="search-badge warn">
            {{ t('searchHubPartial') }}
          </span>
          <span v-if="searchDetails?.cached && !searchDetails.staleAgeMs" class="search-badge ok">
            {{ t('searchHubCached') }}
          </span>
          <span
            v-for="provider in searchDetails?.providersUsed ?? []"
            :key="provider"
            class="search-badge"
          >
            {{ providerName(provider) }}
          </span>
          <span v-if="pluginUsed" class="search-badge accent">
            {{ pluginLabel(pluginUsed.pluginId) }}
          </span>
          <button
            v-if="searchDetails?.attemptedSources"
            type="button"
            class="icon-button search-refresh"
            :disabled="!combinedSearchQuery.trim()"
            :title="t('searchHubRefresh')"
            :aria-label="t('searchHubRefresh')"
            @click="refreshCombinedSearch"
          >
            <i-lucide-refresh-cw aria-hidden="true" />
          </button>
        </div>

        <details
          v-if="searchDetails?.attemptedSources?.length"
          class="search-source-details reveal-details"
          :open="searchDetails.ok === false"
        >
          <summary>
            <i-lucide-chevron-right aria-hidden="true" />
            <span>{{
              searchDetails.ok === false ? t('searchHubUnavailable') : t('searchHubAttempts')
            }}</span>
          </summary>
          <div
            v-for="attempt in searchDetails.attemptedSources"
            :key="attempt.provider"
            class="search-attempt"
          >
            <strong>{{ providerName(attempt.provider) }}</strong>
            <span class="search-badge" :class="{ ok: attempt.ok, warn: failedSource(attempt) }">{{
              sourceOutcome(attempt)
            }}</span>
            <span v-if="attempt.retries">{{
              t('searchHubRetries', { count: attempt.retries })
            }}</span>
            <span>{{ attempt.durationMs }} ms</span>
            <small v-if="attempt.code === 'ENOUGH_RESULTS'">{{
              t('searchHubEnoughResults')
            }}</small>
            <small v-else-if="attempt.reason || attempt.note">{{
              [attempt.reason, attempt.note].filter(Boolean).join(' ')
            }}</small>
          </div>
        </details>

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

        <ul v-if="combinedSearchResult.pages?.length" class="search-result-list crawl-pages">
          <li v-for="page in combinedSearchResult.pages" :key="page.finalUrl">
            <div class="search-result-head">
              <a
                v-if="safeHttpUrl(page.finalUrl)"
                :href="safeHttpUrl(page.finalUrl)"
                target="_blank"
                rel="noopener noreferrer"
                >{{ page.title || page.finalUrl }}</a
              >
              <span class="search-badge">{{
                page.depth === 0 ? t('searchHubSeed') : t('searchHubLinked')
              }}</span>
            </div>
            <details class="reveal-details">
              <summary>
                <i-lucide-chevron-right aria-hidden="true" />
                <span
                  >{{ t('searchHubBody', { count: page.chars })
                  }}{{ page.truncated ? t('searchHubTruncated') : '' }}</span
                >
              </summary>
              <p>{{ page.content }}</p>
            </details>
          </li>
        </ul>
        <ul v-else-if="previewItems.length" class="search-result-list">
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
              <span v-if="item.coverage" class="search-badge">{{
                coverageLabel(item.coverage)
              }}</span>
              <span
                v-for="source in item.sources ?? []"
                :key="`${item.url}:${source.id}`"
                class="search-badge accent"
              >
                {{ providerName(source.id) }}
              </span>
            </div>
          </li>
        </ul>
        <article
          v-else-if="
            combinedSearchResult.ok !== false &&
            (combinedSearchResult.content || combinedSearchResult.title)
          "
          class="search-single-extract"
        >
          <strong>{{ combinedSearchResult.title || combinedSearchResult.url }}</strong>
          <p class="muted-copy">{{ String(combinedSearchResult.content ?? '').slice(0, 420) }}</p>
          <template v-for="citation in combinedSearchResult.citations" :key="citation.url">
            <a
              v-if="safeHttpUrl(citation.url)"
              :href="safeHttpUrl(citation.url)"
              target="_blank"
              rel="noopener noreferrer"
              >{{ citation.title || citation.url }}</a
            >
          </template>
        </article>
        <p
          v-else-if="!combinedSearchResult.escalation?.recommended"
          class="muted-copy"
          role="status"
        >
          {{
            combinedSearchResult.stopReason
              ? crawlStopLabel(combinedSearchResult.stopReason)
              : combinedSearchResult.error || t('searchHubNoResults')
          }}
        </p>
        <small
          v-if="combinedSearchResult.stopReason && combinedSearchResult.pages?.length"
          class="muted-copy"
        >
          {{
            t('searchHubStopped', {
              reason: crawlStopLabel(combinedSearchResult.stopReason),
              count: combinedSearchResult.failures?.length ?? 0,
            })
          }}
        </small>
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
                    <strong>{{ providerName(provider.provider) }}</strong>
                    <small class="muted-copy">
                      {{
                        !provider.enabled
                          ? t('searchHubSourceDisabled')
                          : provider.circuitState === 'open'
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
                    :aria-label="providerName(provider.provider)"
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
                      <strong>{{ providerName(provider.provider) }}</strong>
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
                      :aria-label="providerName(provider.provider)"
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
                          class="paw-checkbox"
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
                            class="paw-checkbox"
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

            <p v-if="localManagementStatus" class="muted-copy search-loopback-note">
              <i-lucide-shield-check aria-hidden="true" />
              <span>{{ t('searchHubLocalManageHint') }}</span>
            </p>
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
.crawl-controls,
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
  background: linear-gradient(
    90deg,
    var(--line) 0%,
    color-mix(in srgb, var(--ink-tertiary) 24%, var(--line)) 50%,
    var(--line) 100%
  );
  background-size: 200% 100%;
  width: 82%;
  animation: skeleton-shimmer var(--duration-skeleton) var(--ease-in-out) infinite;
}
.skeleton-bar.short {
  width: 54%;
}
@keyframes skeleton-shimmer {
  0% {
    background-position: 100% 0;
  }
  100% {
    background-position: -100% 0;
  }
}
.search-meta-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.search-refresh {
  margin-inline-start: auto;
}
.search-source-details {
  min-width: 0;
  color: var(--ink-secondary);
  font-size: var(--text-xs);
}
.search-source-details summary {
  cursor: pointer;
  width: fit-content;
}
.search-attempt {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding-block: 5px;
  overflow-wrap: anywhere;
}
.search-attempt small {
  font-size: inherit;
}
.search-single-extract a {
  display: block;
  overflow-wrap: anywhere;
  color: var(--accent-text);
  margin-block-start: 6px;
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
  min-width: 0;
  overflow-wrap: anywhere;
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
.crawl-pages summary {
  cursor: pointer;
  color: var(--ink-secondary);
  font-size: var(--text-xs);
}
.crawl-pages details p {
  max-height: 16rem;
  overflow: auto;
  white-space: pre-wrap;
  margin: var(--space-2) 0 0;
}
.search-result-snippet {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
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
.search-loopback-note {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-xs);
}
.search-loopback-note svg {
  flex: none;
  width: 14px;
  height: 14px;
  color: var(--success-text);
}
@media (prefers-reduced-motion: reduce) {
  .skeleton-bar {
    animation: none;
  }
  .disclosure-chevron,
  .mode-pill {
    transition: none;
  }
}
</style>
