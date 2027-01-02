<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import {
  CUSTOM_SEARCH_API_ICON_PRESETS,
  CUSTOM_SEARCH_API_TEMPLATES,
  isSearchCoreApiProviderId,
  type CustomSearchApiAuthMode,
  type CustomSearchApiDefinition,
  type CustomSearchApiIcon,
  type CustomSearchApiIconPreset,
  type CustomSearchApiTemplateId,
  type SearchCoreProviderId,
  type SearchKeyHealthState,
  type SearchProviderConfigView,
} from 'chrome-mcp-shared';
import { isSearchProviderReady, useOptionsCenterContext } from '../composables/useOptionsCenter';
import { groupPlugins, pluginSite, pluginSourceLabel } from '../plugin-sites';
import ProviderBrandIcon from './ProviderBrandIcon.vue';
import SettingsSelect from './SettingsSelect.vue';
import SiteIcon from './SiteIcon.vue';
import SourceFan from './SourceFan.vue';

withDefaults(defineProps<{ mode?: 'card' | 'panel' }>(), {
  mode: 'card',
});

type SourceFamily = 'native' | 'api' | 'plugins';

const {
  t,
  language,
  searchCoreConfig,
  searchCoreLoading,
  searchCoreError,
  searchProviderErrors,
  verifyingProvider,
  overviewOffline: isOffline,
  overviewPanel,
  marketplace,
  pluginDisplayName,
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
  openOverviewPanel,
} = useOptionsCenterContext();

const activeFamily = ref<SourceFamily>('native');
const selectedApiProvider = ref<string | null>(null);
const customEditorOpen = ref(false);
const customEditorError = ref('');
const customSaving = ref(false);
const armedDeleteCustom = ref(false);
const armedReset = reactive<Record<string, boolean>>({});
const keyDraftLabel = reactive<Record<string, string>>({});
const keyDraftSecret = reactive<Record<string, string>>({});
const customForm = reactive({
  id: '' as string,
  templateId: 'blank' as CustomSearchApiTemplateId,
  name: '',
  iconKind: 'preset' as CustomSearchApiIcon['kind'],
  iconPreset: 'globe' as CustomSearchApiIconPreset,
  iconValue: '',
  endpointUrl: '',
  method: 'GET' as 'GET' | 'POST',
  authMode: 'bearer' as CustomSearchApiAuthMode,
  authHeaderName: '',
  authQueryParam: '',
  authBodyField: '',
  authPrefix: '',
  queryParamName: 'q',
  limitParamName: 'limit',
  pageParamName: '',
  staticQueryParamsText: '',
  headersText: '',
  bodyTemplate: '',
  resultsPath: 'results',
  titlePath: 'title',
  urlPath: 'url',
  snippetPath: 'snippet',
  publishedAtPath: 'publishedAt',
});
const tabsRef = ref<HTMLElement | null>(null);
const slideStyle = ref<{ transform: string; width: string }>({
  transform: 'translateX(3px)',
  width: '0px',
});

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

const isOpen = computed(() => overviewPanel.value === 'sources');

const allProviders = computed(() => searchCoreConfig.value?.providers ?? []);
const keylessProviders = computed(() =>
  allProviders.value.filter((item) => item.kind === 'keyless'),
);
const apiProviders = computed(() => allProviders.value.filter((item) => item.kind === 'api'));

const researchPlugins = computed(() =>
  (marketplace.value?.plugins ?? []).filter(
    (plugin) => plugin.installed && plugin.researchCapable === true && plugin.domains.length > 0,
  ),
);
const researchIdSet = computed(() => new Set(searchCoreConfig.value?.researchPluginIds ?? []));
const activeResearchPlugins = computed(() =>
  researchPlugins.value.filter(
    (plugin) => plugin.active && !plugin.disabled && researchIdSet.value.has(plugin.id),
  ),
);
const enabledResearchCount = computed(() => activeResearchPlugins.value.length);
const pluginSites = computed(() => groupPlugins(activeResearchPlugins.value));
const allPluginSites = computed(() => groupPlugins(researchPlugins.value));
const readyWebCount = computed(
  () => allProviders.value.filter((item) => item.enabled && isSearchProviderReady(item)).length,
);
const pileProviders = computed(() => {
  return [...apiProviders.value, ...keylessProviders.value]
    .filter(isSearchProviderReady)
    .slice(0, 3);
});
const panelFanProviders = computed(() => {
  if (activeFamily.value === 'plugins') return [];
  if (activeFamily.value === 'api') {
    if (currentApiProvider.value) return [currentApiProvider.value];
    const ready = apiProviders.value.filter(isSearchProviderReady);
    return (ready.length ? ready : apiProviders.value).slice(0, 3);
  }
  const ready = keylessProviders.value.filter(isSearchProviderReady);
  return (ready.length ? ready : keylessProviders.value).slice(0, 3);
});
const panelFanSites = computed(() => {
  if (activeFamily.value !== 'plugins') return [];
  return pluginSites.value.length ? pluginSites.value : allPluginSites.value;
});

const cardSummary = computed(() => {
  if (isOffline.value) return t('searchCardUnknown');
  if (!allProviders.value.length) return t('searchCardWaiting');
  if (readyWebCount.value === 0 && enabledResearchCount.value === 0) {
    return t('searchCardNoSources');
  }
  return t('searchCardSourcesMeta', {
    web: readyWebCount.value,
    plugins: enabledResearchCount.value,
  });
});

const currentApiProvider = computed<SearchProviderConfigView | null>(() => {
  if (!selectedApiProvider.value) return null;
  return apiProviders.value.find((item) => item.provider === selectedApiProvider.value) ?? null;
});

const currentApiError = computed(() => {
  const provider = currentApiProvider.value;
  if (!provider) return '';
  return (
    searchProviderErrors.value[provider.provider] ||
    (provider.verificationStatus === 'failed' ? provider.lastVerificationError || '' : '')
  );
});

const templateOptions = computed(() =>
  CUSTOM_SEARCH_API_TEMPLATES.map((tpl) => ({ value: tpl.id, label: tpl.label })),
);
const methodOptions = [
  { value: 'GET', label: 'GET' },
  { value: 'POST', label: 'POST' },
] as const;
const authModeOptions = computed(
  () =>
    [
      { value: 'none', label: t('searchCustomAuthNone') },
      { value: 'bearer', label: t('searchCustomAuthBearer') },
      { value: 'header', label: t('searchCustomAuthHeader') },
      { value: 'query', label: t('searchCustomAuthQuery') },
      { value: 'body', label: t('searchCustomAuthBody') },
    ] as const,
);
const iconKindOptions = computed(
  () =>
    [
      { value: 'preset', label: t('searchCustomIconPreset') },
      { value: 'emoji', label: t('searchCustomIconEmoji') },
      { value: 'image_url', label: t('searchCustomIconImage') },
    ] as const,
);
const iconPresetOptions = CUSTOM_SEARCH_API_ICON_PRESETS.map((preset) => ({
  value: preset,
  label: preset,
}));
const previewCustomIcon = computed<CustomSearchApiIcon>(() => {
  if (customForm.iconKind === 'emoji' && customForm.iconValue.trim()) {
    return { kind: 'emoji', value: customForm.iconValue.trim() };
  }
  if (customForm.iconKind === 'image_url' && customForm.iconValue.trim()) {
    return { kind: 'image_url', value: customForm.iconValue.trim() };
  }
  return { kind: 'preset', value: customForm.iconPreset };
});

function providerName(itemOrId: SearchProviderConfigView | string): string {
  if (typeof itemOrId !== 'string') {
    return itemOrId.displayName || providerLabels[itemOrId.provider] || itemOrId.provider;
  }
  const match = allProviders.value.find((item) => item.provider === itemOrId);
  return match?.displayName || providerLabels[itemOrId] || itemOrId;
}

function canToggleProvider(item: SearchProviderConfigView): boolean {
  return item.enabled || item.canEnable !== false;
}

function providerTone(item: SearchProviderConfigView): 'ready' | 'off' | 'warn' | 'error' {
  if (!item.enabled) return 'off';
  if (item.circuitState === 'open' || item.verificationStatus === 'failed') return 'error';
  return isSearchProviderReady(item) ? 'ready' : 'warn';
}

function providerBriefState(item: SearchProviderConfigView): string {
  if (!item.enabled) return t('searchHubSourceDisabled');
  if (item.circuitState === 'open') return t('searchHubCircuitOpen');
  const enabled = item.keys.filter((key) => key.enabled);
  if (enabled.length && !enabled.some((key) => key.health === 'healthy'))
    return keyHealthLabel(enabled[0].health);
  if (item.verificationStatus === 'failed') return t('searchVerifiedFail');
  if (item.kind === 'keyless') return t('searchHubCircuitClosed');
  if (item.effectiveKeySource === 'both') return t('searchKeySourceBoth');
  if (item.effectiveKeySource === 'saved_key') return t('searchKeySourceSaved');
  if (item.effectiveKeySource === 'env_var') return t('searchKeySourceEnv');
  if (item.effectiveKeySource === 'unknown') return t('searchKeySourceUnknown');
  if (item.effectiveKeySource === 'none') return t('searchKeySourceNone');
  if (item.keys.some((key) => key.enabled && key.health === 'healthy')) {
    return t('searchKeySourceSaved');
  }
  if (item.envVarStatus === 'present') return t('searchKeySourceEnv');
  if (item.envVarStatus === 'unknown') return t('searchKeySourceUnknown');
  return t('searchKeySourceNone');
}

function envStatusText(item: SearchProviderConfigView): string | null {
  if (!item.envVar) return null;
  if (item.envVarStatus === 'present') return t('searchEnvPresent', { envVar: item.envVar });
  if (item.envVarStatus === 'unknown') return t('searchEnvUnknown', { envVar: item.envVar });
  if (item.envVarStatus === 'missing') return t('searchEnvMissing', { envVar: item.envVar });
  if (item.effectiveKeySource === 'env_var') return t('searchEnvPresent', { envVar: item.envVar });
  return t('searchEnvMissing', { envVar: item.envVar });
}

function keyHealthLabel(health: SearchKeyHealthState): string {
  if (health === 'unavailable') return t('searchKeySourceUnknown');
  if (health === 'healthy') return t('searchHubKeyHealthHealthy');
  if (health === 'cooldown') return t('searchHubKeyHealthCooldown');
  if (health === 'auth_failed') return t('searchHubKeyHealthAuthFailed');
  return t('searchHubKeyHealthDisabled');
}

function sourceLabelText(label: ReturnType<typeof pluginSourceLabel>): string {
  if (label === 'official') return t('sourceLabelOfficial');
  if (label === 'learned') return t('sourceLabelLearned');
  if (label === 'custom') return t('sourceLabelCustom');
  if (label === 'reviewed-third-party') return t('sourceLabelReviewedThirdParty');
  return t('sourceLabelImportedThirdParty');
}

function updateSlide() {
  const container = tabsRef.value;
  if (!container) return;
  const activeBtn = container.querySelector<HTMLButtonElement>('[aria-selected="true"]');
  if (!activeBtn) return;
  slideStyle.value = {
    transform: `translateX(${activeBtn.offsetLeft}px)`,
    width: `${activeBtn.offsetWidth}px`,
  };
}

function selectFamily(family: SourceFamily) {
  activeFamily.value = family;
  selectedApiProvider.value = null;
  customEditorOpen.value = false;
  customEditorError.value = '';
  armedDeleteCustom.value = false;
  clearSearchCoreError();
}

function openApiProvider(provider: string | null) {
  selectedApiProvider.value = provider;
  customEditorOpen.value = false;
  customEditorError.value = '';
  armedDeleteCustom.value = false;
  clearSearchCoreError();
}

function formatKeyValueLines(
  record: Record<string, string> | undefined,
  separator: '=' | ':',
): string {
  if (!record) return '';
  return Object.entries(record)
    .map(([key, value]) => `${key}${separator === ':' ? ': ' : '='}${value}`)
    .join('\n');
}

function parseKeyValueLines(
  raw: string,
  separator: '=' | ':',
): { ok: true; value?: Record<string, string> } | { ok: false } {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf(separator);
    if (index <= 0) return { ok: false };
    const key = trimmed.slice(0, index).trim();
    const value = trimmed.slice(index + 1).trim();
    if (!key) return { ok: false };
    result[key] = value;
  }
  return { ok: true, value: Object.keys(result).length ? result : undefined };
}

function applyCustomTemplate(templateId: CustomSearchApiTemplateId, preserveName = true) {
  const tpl =
    CUSTOM_SEARCH_API_TEMPLATES.find((item) => item.id === templateId) ??
    CUSTOM_SEARCH_API_TEMPLATES[0];
  customForm.templateId = tpl.id;
  if (!preserveName) customForm.name = '';
  customForm.iconKind = tpl.icon.kind;
  customForm.iconPreset = tpl.icon.kind === 'preset' ? tpl.icon.value : 'globe';
  customForm.iconValue = tpl.icon.kind === 'preset' ? '' : tpl.icon.value;
  customForm.endpointUrl = tpl.endpointUrl;
  customForm.method = tpl.method;
  customForm.authMode = tpl.authMode;
  customForm.authHeaderName = tpl.authHeaderName ?? '';
  customForm.authQueryParam = tpl.authQueryParam ?? '';
  customForm.authBodyField = tpl.authBodyField ?? '';
  customForm.authPrefix = tpl.authPrefix ?? '';
  customForm.queryParamName = tpl.queryParamName ?? 'q';
  customForm.limitParamName = tpl.limitParamName ?? 'limit';
  customForm.pageParamName = tpl.pageParamName ?? '';
  customForm.staticQueryParamsText = formatKeyValueLines(tpl.staticQueryParams, '=');
  customForm.headersText = formatKeyValueLines(tpl.headers, ':');
  customForm.bodyTemplate = tpl.bodyTemplate ?? '';
  customForm.resultsPath = tpl.mapping.resultsPath;
  customForm.titlePath = tpl.mapping.titlePath;
  customForm.urlPath = tpl.mapping.urlPath;
  customForm.snippetPath = tpl.mapping.snippetPath ?? '';
  customForm.publishedAtPath = tpl.mapping.publishedAtPath ?? '';
}

function openCustomEditor(existing?: CustomSearchApiDefinition) {
  customEditorError.value = '';
  armedDeleteCustom.value = false;
  if (existing) {
    customForm.id = existing.id;
    customForm.templateId = existing.templateId ?? 'blank';
    customForm.name = existing.name;
    customForm.iconKind = existing.icon?.kind ?? 'preset';
    customForm.iconPreset = existing.icon?.kind === 'preset' ? existing.icon.value : 'globe';
    customForm.iconValue =
      existing.icon && existing.icon.kind !== 'preset' ? existing.icon.value : '';
    customForm.endpointUrl = existing.endpointUrl;
    customForm.method = existing.method;
    customForm.authMode = existing.authMode;
    customForm.authHeaderName = existing.authHeaderName ?? '';
    customForm.authQueryParam = existing.authQueryParam ?? '';
    customForm.authBodyField = existing.authBodyField ?? '';
    customForm.authPrefix = existing.authPrefix ?? '';
    customForm.queryParamName = existing.queryParamName ?? 'q';
    customForm.limitParamName = existing.limitParamName ?? '';
    customForm.pageParamName = existing.pageParamName ?? '';
    customForm.staticQueryParamsText = formatKeyValueLines(existing.staticQueryParams, '=');
    customForm.headersText = formatKeyValueLines(existing.headers, ':');
    customForm.bodyTemplate = existing.bodyTemplate ?? '';
    customForm.resultsPath = existing.mapping.resultsPath;
    customForm.titlePath = existing.mapping.titlePath;
    customForm.urlPath = existing.mapping.urlPath;
    customForm.snippetPath = existing.mapping.snippetPath ?? '';
    customForm.publishedAtPath = existing.mapping.publishedAtPath ?? '';
  } else {
    customForm.id = '';
    applyCustomTemplate('blank', false);
  }
  customEditorOpen.value = true;
}

async function submitCustomApi() {
  if (customSaving.value) return;
  const parsedParams = parseKeyValueLines(customForm.staticQueryParamsText, '=');
  const parsedHeaders = parseKeyValueLines(customForm.headersText, ':');
  if (!parsedParams.ok || !parsedHeaders.ok) {
    customEditorError.value = t('searchCustomInvalidPairs');
    return;
  }
  customSaving.value = true;
  customEditorError.value = '';
  const result = await saveCustomSearchApi({
    ...(customForm.id ? { id: customForm.id } : {}),
    name: customForm.name.trim(),
    templateId: customForm.templateId,
    icon: previewCustomIcon.value,
    endpointUrl: customForm.endpointUrl.trim(),
    method: customForm.method,
    authMode: customForm.authMode,
    ...(customForm.authHeaderName.trim()
      ? { authHeaderName: customForm.authHeaderName.trim() }
      : {}),
    ...(customForm.authQueryParam.trim()
      ? { authQueryParam: customForm.authQueryParam.trim() }
      : {}),
    ...(customForm.authBodyField.trim() ? { authBodyField: customForm.authBodyField.trim() } : {}),
    ...(customForm.authPrefix.trim() ? { authPrefix: customForm.authPrefix.trim() } : {}),
    ...(customForm.queryParamName.trim()
      ? { queryParamName: customForm.queryParamName.trim() }
      : {}),
    ...(customForm.limitParamName.trim()
      ? { limitParamName: customForm.limitParamName.trim() }
      : {}),
    ...(customForm.pageParamName.trim() ? { pageParamName: customForm.pageParamName.trim() } : {}),
    ...(parsedParams.value ? { staticQueryParams: parsedParams.value } : {}),
    ...(parsedHeaders.value ? { headers: parsedHeaders.value } : {}),
    ...(customForm.method === 'POST' && customForm.bodyTemplate.trim()
      ? { bodyTemplate: customForm.bodyTemplate.trim() }
      : {}),
    mapping: {
      resultsPath: customForm.resultsPath.trim(),
      titlePath: customForm.titlePath.trim(),
      urlPath: customForm.urlPath.trim(),
      ...(customForm.snippetPath.trim() ? { snippetPath: customForm.snippetPath.trim() } : {}),
      ...(customForm.publishedAtPath.trim()
        ? { publishedAtPath: customForm.publishedAtPath.trim() }
        : {}),
    },
  });
  customSaving.value = false;
  if (result.ok) {
    customEditorOpen.value = false;
    selectedApiProvider.value = result.provider;
  } else {
    customEditorError.value = result.error;
  }
}

async function handleDeleteCustomApi(provider: string) {
  if (!armedDeleteCustom.value) {
    armedDeleteCustom.value = true;
    return;
  }
  armedDeleteCustom.value = false;
  if (await deleteCustomSearchApi(provider)) {
    selectedApiProvider.value = null;
    customEditorOpen.value = false;
  }
}
const families = computed(
  () =>
    [
      {
        id: 'native',
        label: t('searchTabNative'),
        count: keylessProviders.value.filter(isSearchProviderReady).length,
      },
      {
        id: 'api',
        label: t('searchTabApi'),
        count: apiProviders.value.filter(isSearchProviderReady).length,
      },
      { id: 'plugins', label: t('searchTabPlugins'), count: enabledResearchCount.value },
    ] as const,
);
function moveFamily(event: KeyboardEvent) {
  if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const tabs = families.value;
  const current = tabs.findIndex((tab) => tab.id === activeFamily.value);
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? tabs.length - 1
        : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  selectFamily(tabs[next].id);
  tabsRef.value
    ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    [next]?.focus({ preventScroll: true });
}

async function submitAddKey(provider: SearchCoreProviderId) {
  if (!isSearchCoreApiProviderId(provider)) return;
  const secret = (keyDraftSecret[provider] ?? '').trim();
  const label = (keyDraftLabel[provider] ?? '').trim() || `${provider} key`;
  if (!secret) return;
  keyDraftSecret[provider] = '';
  const ok = await addSearchApiKey(provider, label, secret);
  if (ok) keyDraftLabel[provider] = '';
}

async function handleResetProvider(provider: SearchCoreProviderId) {
  if (!isSearchCoreApiProviderId(provider)) return;
  if (!armedReset[provider]) {
    armedReset[provider] = true;
    return;
  }
  armedReset[provider] = false;
  await resetSearchProvider(provider);
}

function onCardClick(event: MouseEvent) {
  if (isOffline.value) return;
  openOverviewPanel('sources', event.currentTarget);
}

watch(
  () => [activeFamily.value, language.value, ...families.value.map((tab) => tab.count)],
  () => {
    void nextTick(updateSlide);
  },
);
onMounted(() => {
  void nextTick(updateSlide);
  window.addEventListener('resize', updateSlide);
});
onUnmounted(() => {
  window.removeEventListener('resize', updateSlide);
});
</script>

<template>
  <article
    v-if="mode === 'card'"
    class="bp-asset bp-sources-asset"
    data-role="sources"
    :data-live="isOffline ? 'unknown' : readyWebCount > 0 ? 'ready' : 'problem'"
    :class="{ 'is-open': isOpen }"
  >
    <button
      type="button"
      class="bp-hub-go"
      :disabled="isOffline"
      :aria-expanded="isOpen"
      :aria-label="`${t('searchCardTitleShort')} · ${cardSummary}`"
      @click="onCardClick"
    >
      <SourceFan :providers="pileProviders" :sites="pluginSites" />
      <span class="bp-hub-title">
        <strong>{{ t('searchCardTitleShort') }}</strong>
      </span>
      <span class="bp-hub-kicker">
        <span class="bp-hub-summary">{{ cardSummary }}</span>
      </span>
      <span class="bp-hub-arrow" aria-hidden="true">
        <i-lucide-chevron-right />
      </span>
    </button>
  </article>

  <section v-else class="bp-settings" data-type="sources" :aria-label="t('searchCardDrawerTitle')">
    <div class="bp-settings-top">
      <h2>{{ t('searchCardTitleShort') }}</h2>
      <button
        type="button"
        class="bp-x"
        :aria-label="t('searchClosePanel')"
        @click="openOverviewPanel(null, null, true)"
      >
        <i-lucide-x aria-hidden="true" />
      </button>
    </div>

    <div class="sources-layout">
      <div class="sources-visual">
        <SourceFan :providers="panelFanProviders" :sites="panelFanSites" />
        <div aria-live="polite" aria-atomic="true">
          <strong>{{
            searchCoreConfig
              ? t('searchWebTotal', { count: readyWebCount })
              : t('searchCardWaiting')
          }}</strong>
          <small>{{
            searchCoreConfig
              ? t('searchResearchTotal', { count: enabledResearchCount })
              : t('searchCardUnknown')
          }}</small>
        </div>
      </div>
      <div class="sources-content">
        <div
          ref="tabsRef"
          class="bp-tabs"
          role="tablist"
          :aria-label="t('searchCardDrawerTitle')"
          @keydown="moveFamily"
        >
          <span class="bp-slide" :style="slideStyle" aria-hidden="true"></span>
          <button
            v-for="family in families"
            :id="'source-tab-' + family.id"
            :key="family.id"
            role="tab"
            type="button"
            aria-controls="active-source-settings"
            :aria-selected="activeFamily === family.id"
            :tabindex="activeFamily === family.id ? 0 : -1"
            @click="selectFamily(family.id)"
          >
            {{ family.label }} <b>{{ family.count }}</b>
          </button>
        </div>
        <div
          class="sources-scroll"
          id="active-source-settings"
          role="tabpanel"
          :aria-labelledby="'source-tab-' + activeFamily"
          :key="customEditorOpen ? 'custom-editor' : selectedApiProvider || activeFamily"
        >
          <p v-if="searchCoreError && activeFamily !== 'api'" class="form-error" role="alert">
            {{ searchCoreError }}
          </p>
          <p v-if="searchCoreLoading && !searchCoreConfig" class="muted-copy">{{ t('loading') }}</p>

          <template v-else-if="searchCoreConfig">
            <div v-if="activeFamily === 'native'" class="bp-prefs">
              <div v-for="provider in keylessProviders" :key="provider.provider" class="bp-pref">
                <ProviderBrandIcon :provider="provider.provider" />
                <span class="bp-svc">
                  <strong>{{ providerName(provider.provider) }}</strong>
                  <small
                    v-if="
                      provider.verificationStatus === 'failed' ||
                      provider.circuitState === 'open' ||
                      !provider.enabled
                    "
                  >
                    {{ providerBriefState(provider) }}
                  </small>
                </span>
                <button
                  type="button"
                  class="bp-sw"
                  role="switch"
                  :aria-label="providerName(provider.provider)"
                  :aria-checked="provider.enabled"
                  @click="toggleSearchProvider(provider.provider, !provider.enabled)"
                >
                  <span class="bp-switch"></span>
                </button>
              </div>
            </div>

            <div v-else-if="activeFamily === 'api'" class="bp-api-pane">
              <form
                v-if="customEditorOpen"
                class="bp-custom-form"
                @submit.prevent="submitCustomApi"
              >
                <div class="bp-keys-title">
                  <ProviderBrandIcon
                    provider="custom_preview"
                    :icon="previewCustomIcon"
                    :size="35"
                  />
                  <span class="bp-short-copy">
                    <strong>{{
                      customForm.id ? t('searchEditCustomApi') : t('searchAddCustomApi')
                    }}</strong>
                  </span>
                  <button
                    type="button"
                    class="secondary-button small"
                    @click="customEditorOpen = false"
                  >
                    {{ t('searchCustomCancel') }}
                  </button>
                </div>

                <p v-if="customEditorError" class="form-error" role="alert">{{
                  customEditorError
                }}</p>

                <div class="bp-custom-grid">
                  <label class="bp-field">
                    <span>{{ t('searchCustomTemplate') }}</span>
                    <SettingsSelect
                      id="custom-api-template"
                      :label="t('searchCustomTemplate')"
                      :model-value="customForm.templateId"
                      :options="templateOptions"
                      @update:model-value="(v) => applyCustomTemplate(v, true)"
                    />
                  </label>
                  <label class="bp-field">
                    <span>{{ t('searchCustomName') }}</span>
                    <input
                      v-model="customForm.name"
                      type="text"
                      class="text-input"
                      required
                      :placeholder="t('searchCustomNamePlaceholder')"
                    />
                  </label>
                  <label class="bp-field bp-field-wide">
                    <span>{{ t('searchCustomEndpoint') }}</span>
                    <input
                      v-model="customForm.endpointUrl"
                      type="url"
                      class="text-input"
                      required
                      placeholder="https://api.example.com/search"
                    />
                  </label>
                  <label class="bp-field">
                    <span>{{ t('searchCustomMethod') }}</span>
                    <SettingsSelect
                      id="custom-api-method"
                      :label="t('searchCustomMethod')"
                      :model-value="customForm.method"
                      :options="methodOptions"
                      @update:model-value="(v) => (customForm.method = v)"
                    />
                  </label>
                  <label class="bp-field">
                    <span>{{ t('searchCustomAuth') }}</span>
                    <SettingsSelect
                      id="custom-api-auth"
                      :label="t('searchCustomAuth')"
                      :model-value="customForm.authMode"
                      :options="authModeOptions"
                      @update:model-value="(v) => (customForm.authMode = v)"
                    />
                  </label>
                  <label v-if="customForm.authMode === 'header'" class="bp-field">
                    <span>{{ t('searchCustomAuthHeaderName') }}</span>
                    <input
                      v-model="customForm.authHeaderName"
                      type="text"
                      class="text-input"
                      placeholder="X-API-Key"
                    />
                  </label>
                  <label v-if="customForm.authMode === 'query'" class="bp-field">
                    <span>{{ t('searchCustomAuthQueryParam') }}</span>
                    <input
                      v-model="customForm.authQueryParam"
                      type="text"
                      class="text-input"
                      placeholder="api_key"
                    />
                  </label>
                  <label v-if="customForm.authMode === 'body'" class="bp-field">
                    <span>{{ t('searchCustomAuthBodyField') }}</span>
                    <input
                      v-model="customForm.authBodyField"
                      type="text"
                      class="text-input"
                      placeholder="api_key"
                    />
                  </label>
                  <label
                    v-if="customForm.authMode === 'header' || customForm.authMode === 'bearer'"
                    class="bp-field"
                  >
                    <span>{{ t('searchCustomAuthPrefix') }}</span>
                    <input
                      v-model="customForm.authPrefix"
                      type="text"
                      class="text-input"
                      placeholder="Bearer "
                    />
                  </label>
                  <label class="bp-field">
                    <span>{{ t('searchCustomIconKind') }}</span>
                    <SettingsSelect
                      id="custom-api-icon-kind"
                      :label="t('searchCustomIconKind')"
                      :model-value="customForm.iconKind"
                      :options="iconKindOptions"
                      @update:model-value="(v) => (customForm.iconKind = v)"
                    />
                  </label>
                  <label v-if="customForm.iconKind === 'preset'" class="bp-field">
                    <span>{{ t('searchCustomIconValue') }}</span>
                    <SettingsSelect
                      id="custom-api-icon-preset"
                      :label="t('searchCustomIconValue')"
                      :model-value="customForm.iconPreset"
                      :options="iconPresetOptions"
                      @update:model-value="(v) => (customForm.iconPreset = v)"
                    />
                  </label>
                  <label v-else class="bp-field">
                    <span>{{ t('searchCustomIconValue') }}</span>
                    <input
                      v-model="customForm.iconValue"
                      :type="customForm.iconKind === 'image_url' ? 'url' : 'text'"
                      class="text-input"
                      :placeholder="
                        customForm.iconKind === 'image_url' ? 'https://example.com/icon.png' : '🔎'
                      "
                    />
                  </label>
                  <template v-if="customForm.method === 'GET'">
                    <label class="bp-field">
                      <span>{{ t('searchCustomQueryParam') }}</span>
                      <input v-model="customForm.queryParamName" type="text" class="text-input" />
                    </label>
                    <label class="bp-field">
                      <span>{{ t('searchCustomLimitParam') }}</span>
                      <input v-model="customForm.limitParamName" type="text" class="text-input" />
                    </label>
                    <label class="bp-field">
                      <span>{{ t('searchCustomPageParam') }}</span>
                      <input v-model="customForm.pageParamName" type="text" class="text-input" />
                    </label>
                  </template>
                  <label v-else class="bp-field bp-field-wide">
                    <span>{{ t('searchCustomBodyTemplate') }}</span>
                    <textarea
                      v-model="customForm.bodyTemplate"
                      class="text-input bp-textarea"
                      rows="4"
                      placeholder='{"query":"{{query}}","limit":"{{limit}}"}'
                    ></textarea>
                  </label>
                  <label class="bp-field bp-field-wide">
                    <span>{{ t('searchCustomStaticParams') }}</span>
                    <textarea
                      v-model="customForm.staticQueryParamsText"
                      class="text-input bp-textarea"
                      rows="2"
                      placeholder="format=json"
                    ></textarea>
                  </label>
                  <label class="bp-field bp-field-wide">
                    <span>{{ t('searchCustomHeaders') }}</span>
                    <textarea
                      v-model="customForm.headersText"
                      class="text-input bp-textarea"
                      rows="2"
                      placeholder="X-Client: browserpaw"
                    ></textarea>
                  </label>
                </div>

                <strong class="bp-section-label">{{ t('searchCustomMapping') }}</strong>
                <div class="bp-custom-grid">
                  <label class="bp-field">
                    <span>{{ t('searchCustomResultsPath') }}</span>
                    <input
                      v-model="customForm.resultsPath"
                      type="text"
                      class="text-input"
                      required
                    />
                  </label>
                  <label class="bp-field">
                    <span>{{ t('searchCustomTitlePath') }}</span>
                    <input v-model="customForm.titlePath" type="text" class="text-input" required />
                  </label>
                  <label class="bp-field">
                    <span>{{ t('searchCustomUrlPath') }}</span>
                    <input v-model="customForm.urlPath" type="text" class="text-input" required />
                  </label>
                  <label class="bp-field">
                    <span>{{ t('searchCustomSnippetPath') }}</span>
                    <input v-model="customForm.snippetPath" type="text" class="text-input" />
                  </label>
                  <label class="bp-field">
                    <span>{{ t('searchCustomPublishedAtPath') }}</span>
                    <input v-model="customForm.publishedAtPath" type="text" class="text-input" />
                  </label>
                </div>

                <div class="bp-custom-actions">
                  <button
                    type="submit"
                    class="primary-button small"
                    :disabled="
                      customSaving ||
                      !customForm.name.trim() ||
                      !customForm.endpointUrl.trim() ||
                      !customForm.resultsPath.trim()
                    "
                  >
                    {{ t('searchCustomSave') }}
                  </button>
                </div>
              </form>

              <div v-else-if="currentApiProvider" class="bp-key-section">
                <div class="bp-keys-title">
                  <ProviderBrandIcon
                    :provider="currentApiProvider.provider"
                    :icon="currentApiProvider.customApi?.icon"
                    :size="35"
                  />
                  <span class="bp-short-copy">
                    <strong>{{ providerName(currentApiProvider) }}</strong>
                    <small>
                      {{ providerBriefState(currentApiProvider) }}
                      <template
                        v-if="
                          currentApiProvider.verificationStatus === 'unverified' &&
                          isSearchProviderReady(currentApiProvider)
                        "
                      >
                        · {{ t('searchUnverified') }}</template
                      >
                      <template v-if="currentApiProvider.lastVerifiedAt">
                        ·
                        {{
                          t('searchLastVerified', {
                            time: new Date(currentApiProvider.lastVerifiedAt).toLocaleTimeString(
                              [],
                              {
                                hour: '2-digit',
                                minute: '2-digit',
                              },
                            ),
                          })
                        }}
                      </template>
                    </small>
                  </span>
                  <button
                    type="button"
                    class="bp-sw"
                    role="switch"
                    :aria-label="providerName(currentApiProvider)"
                    :aria-checked="currentApiProvider.enabled"
                    :disabled="!canToggleProvider(currentApiProvider)"
                    :title="
                      !canToggleProvider(currentApiProvider)
                        ? t('searchVerifyRequiredHint')
                        : undefined
                    "
                    @click="
                      canToggleProvider(currentApiProvider) &&
                      toggleSearchProvider(currentApiProvider.provider, !currentApiProvider.enabled)
                    "
                  >
                    <span class="bp-switch"></span>
                  </button>
                  <button
                    type="button"
                    class="secondary-button small"
                    :disabled="verifyingProvider === currentApiProvider.provider"
                    @click="verifySearchProvider(currentApiProvider.provider)"
                  >
                    {{
                      verifyingProvider === currentApiProvider.provider
                        ? t('searchVerifying')
                        : t('searchVerifyButton')
                    }}
                  </button>
                  <button
                    v-if="currentApiProvider.isCustom && currentApiProvider.customApi"
                    type="button"
                    class="secondary-button small"
                    @click="openCustomEditor(currentApiProvider.customApi)"
                  >
                    {{ t('searchEditCustomApi') }}
                  </button>
                  <button
                    v-if="currentApiProvider.isCustom"
                    type="button"
                    class="secondary-button small"
                    @click="handleDeleteCustomApi(currentApiProvider.provider)"
                  >
                    {{
                      armedDeleteCustom
                        ? t('searchConfirmDeleteCustomApi')
                        : t('searchDeleteCustomApi')
                    }}
                  </button>
                  <button
                    type="button"
                    class="secondary-button small"
                    @click="openApiProvider(null)"
                  >
                    <i-lucide-arrow-left aria-hidden="true" />
                    {{ t('searchCardBackToApi') }}
                  </button>
                </div>

                <p v-if="currentApiError" class="form-error" role="alert">
                  {{ currentApiError }}
                </p>
                <p
                  v-if="!currentApiProvider.canEnable && !currentApiError"
                  class="muted-copy bp-verify-hint"
                >
                  {{ t('searchVerifyRequiredHint') }}
                </p>

                <p v-if="currentApiProvider.requiresKey === false" class="muted-copy">
                  {{ t('searchCustomAuthNoneHint') }}
                </p>
                <div v-else class="bp-key-group">
                  <div v-if="envStatusText(currentApiProvider)" class="bp-key-line">
                    <span class="bp-short-copy">
                      <strong>{{ envStatusText(currentApiProvider) }}</strong>
                      <small v-if="currentApiProvider.envVar"
                        ><code>{{ currentApiProvider.envVar }}</code></small
                      >
                    </span>
                    <span
                      class="search-badge"
                      :class="{ ok: currentApiProvider.envVarStatus === 'present' }"
                    >
                      {{
                        currentApiProvider.envVarStatus === 'present'
                          ? t('searchKeySourceEnv')
                          : currentApiProvider.envVarStatus === 'unknown'
                            ? t('searchKeySourceUnknown')
                            : t('searchKeySourceNone')
                      }}
                    </span>
                    <span
                      v-for="envKey in currentApiProvider.keys.filter(
                        (item) => item.storage === 'env_fallback' && item.health !== 'healthy',
                      )"
                      :key="envKey.id"
                      class="search-badge"
                      :data-health="envKey.health"
                    >
                      {{ keyHealthLabel(envKey.health) }}
                    </span>
                  </div>

                  <div
                    v-for="key in currentApiProvider.keys.filter(
                      (item) => item.storage !== 'env_fallback',
                    )"
                    :key="key.id"
                    class="bp-key-line"
                  >
                    <span class="bp-short-copy">
                      <strong>{{ key.label }}</strong>
                      <small>
                        <code v-if="key.maskedHint">{{ key.maskedHint }}</code>
                        <span
                          class="search-badge"
                          :data-health="key.health"
                          :class="{ ok: key.health === 'healthy' }"
                        >
                          {{ keyHealthLabel(key.health) }}
                        </span>
                      </small>
                    </span>
                    <button
                      type="button"
                      class="bp-sw"
                      role="switch"
                      :aria-label="key.label"
                      :aria-checked="key.enabled"
                      @click="toggleSearchApiKey(key.id, !key.enabled, currentApiProvider.provider)"
                    >
                      <span class="bp-switch"></span>
                    </button>
                    <button
                      type="button"
                      class="secondary-button small"
                      @click="removeSearchApiKey(key.id, currentApiProvider.provider)"
                    >
                      {{ t('searchHubRemoveKey') }}
                    </button>
                  </div>
                </div>

                <form
                  v-if="currentApiProvider.requiresKey !== false"
                  class="bp-key-form"
                  @submit.prevent="submitAddKey(currentApiProvider.provider)"
                >
                  <input
                    v-model="keyDraftLabel[currentApiProvider.provider]"
                    type="text"
                    class="text-input"
                    :placeholder="t('searchHubKeyLabelPlaceholder')"
                    :aria-label="t('searchHubKeyLabelPlaceholder')"
                  />
                  <input
                    v-model="keyDraftSecret[currentApiProvider.provider]"
                    type="password"
                    class="text-input"
                    autocomplete="new-password"
                    :placeholder="t('searchHubKeySecretPlaceholder')"
                    :aria-label="t('searchHubKeySecretPlaceholder')"
                  />
                  <button
                    type="submit"
                    class="primary-button small"
                    :disabled="!(keyDraftSecret[currentApiProvider.provider] ?? '').trim()"
                  >
                    {{ t('searchHubAddKey') }}
                  </button>
                  <button
                    v-if="currentApiProvider.keys.length"
                    type="button"
                    class="secondary-button small"
                    @click="handleResetProvider(currentApiProvider.provider)"
                  >
                    {{
                      armedReset[currentApiProvider.provider]
                        ? t('searchHubConfirmResetKeys')
                        : t('searchHubResetKeys')
                    }}
                  </button>
                </form>
              </div>

              <div v-else class="bp-prefs">
                <div class="bp-api-toolbar">
                  <button type="button" class="secondary-button small" @click="openCustomEditor()">
                    <i-lucide-plus aria-hidden="true" />
                    {{ t('searchAddCustomApi') }}
                  </button>
                </div>
                <div v-for="provider in apiProviders" :key="provider.provider" class="bp-key-row">
                  <button
                    type="button"
                    class="bp-pref bp-pref-link"
                    @click="openApiProvider(provider.provider)"
                  >
                    <ProviderBrandIcon
                      :provider="provider.provider"
                      :icon="provider.customApi?.icon"
                    />
                    <span class="bp-svc">
                      <strong>{{ providerName(provider) }}</strong>
                      <small :data-tone="providerTone(provider)">
                        {{ providerBriefState(provider) }}
                        <template
                          v-if="
                            provider.verificationStatus === 'unverified' &&
                            isSearchProviderReady(provider)
                          "
                        >
                          · {{ t('searchUnverified') }}</template
                        >
                        <template
                          v-if="
                            provider.verificationStatus === 'verified' &&
                            isSearchProviderReady(provider)
                          "
                        >
                          · {{ t('searchVerifiedOk') }}
                        </template>
                      </small>
                    </span>
                    <i-lucide-chevron-right class="bp-row-arrow" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    class="bp-sw"
                    role="switch"
                    :aria-label="providerName(provider)"
                    :aria-checked="provider.enabled"
                    :disabled="!canToggleProvider(provider)"
                    :title="
                      !canToggleProvider(provider) ? t('searchVerifyRequiredHint') : undefined
                    "
                    @click="
                      canToggleProvider(provider) &&
                      toggleSearchProvider(provider.provider, !provider.enabled)
                    "
                  >
                    <span class="bp-switch"></span>
                  </button>
                </div>
              </div>
            </div>

            <div v-else class="bp-plugin-pane">
              <label class="bp-optin-row">
                <input
                  id="auto-add-research-plugins"
                  type="checkbox"
                  class="paw-checkbox"
                  :checked="searchCoreConfig.autoAddResearchPlugins === true"
                  @change="setAutoAddResearchPlugins(($event.target as HTMLInputElement).checked)"
                />
                <span>
                  <strong>{{ t('searchHubAutoAddResearch') }}</strong>
                  <small class="muted-copy">{{ t('searchHubAutoAddResearchHint') }}</small>
                </span>
              </label>

              <div v-if="researchPlugins.length" class="bp-prefs">
                <div v-for="plugin in researchPlugins" :key="plugin.id" class="bp-pref">
                  <SiteIcon
                    :site="{ ...pluginSite(plugin), plugins: [plugin] }"
                    class="bp-plugin-site-icon"
                  />
                  <span class="bp-svc">
                    <strong>{{ pluginDisplayName(plugin) }}</strong>
                    <small
                      >{{ plugin.domains[0] }} ·
                      {{ sourceLabelText(pluginSourceLabel(plugin)) }}</small
                    >
                  </span>
                  <button
                    type="button"
                    class="bp-sw"
                    role="switch"
                    :aria-label="pluginDisplayName(plugin)"
                    :aria-checked="researchIdSet.has(plugin.id)"
                    @click="toggleResearchPlugin(plugin.id, !researchIdSet.has(plugin.id))"
                  >
                    <span class="bp-switch"></span>
                  </button>
                </div>
              </div>
              <p v-else class="muted-copy">{{ t('searchCardNoPlugins') }}</p>
            </div>

            <p class="search-loopback-note">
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
.bp-sources-asset {
  --tone: var(--accent);
  min-width: 0;
  position: relative;
  isolation: isolate;
  display: grid;
  border-radius: var(--r-card);
  box-shadow: var(--shadow-card);
  background: var(--surface-raised);
  border: 1px solid var(--line);
  transition:
    border-color 260ms,
    box-shadow 300ms,
    transform 420ms cubic-bezier(0.18, 1.21, 0.29, 1);
}

.bp-sources-asset[data-live='problem'] {
  --tone: var(--warning-fill);
}

.bp-sources-asset.is-open {
  border-color: color-mix(in srgb, var(--tone) 46%, var(--surface-raised));
  box-shadow:
    0 0 0 3px color-mix(in srgb, var(--tone) 8%, transparent),
    var(--shadow-card);
  background: color-mix(in srgb, var(--tone) 2.5%, var(--surface-raised));
}

.bp-hub-go {
  width: 100%;
  min-height: 0;
  min-width: 0;
  display: grid;
  align-items: center;
  align-content: center;
  gap: 1px 12px;
  padding: 6px 14px 6px 12px;
  grid-template-columns: clamp(52px, 21%, 90px) minmax(0, 1fr) auto;
  grid-template-rows: repeat(2, minmax(0, 1fr));
  border: none;
  background: transparent;
  color: inherit;
  text-align: left;
  border-radius: inherit;
  cursor: pointer;
}

.bp-hub-go:disabled {
  cursor: default;
}

.bp-hub-go:disabled .bp-art-box {
  filter: grayscale(1);
  opacity: 0.65;
}

.bp-hub-title {
  grid-column: 2;
  grid-row: 1;
  align-self: end;
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.bp-hub-title strong {
  font-weight: 640;
  font-size: 15px;
  letter-spacing: -0.02em;
}

.bp-hub-kicker {
  grid-column: 2;
  grid-row: 2;
  align-self: start;
  min-width: 0;
}

.bp-hub-summary {
  font-size: 12px;
  color: var(--ink-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: block;
}

.bp-hub-arrow {
  grid-column: 3;
  grid-row: 1 / -1;
  justify-self: end;
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 9px;
  color: var(--ink-tertiary);
  transition:
    background 240ms,
    color 240ms,
    transform 380ms var(--ease-out);
}

.bp-hub-arrow svg {
  width: 15px;
  height: 15px;
}

.bp-sources-asset.is-open .bp-hub-arrow {
  color: var(--accent);
  background: var(--accent-tint);
  transform: rotate(-90deg);
}

/* Inline panel */
.bp-settings {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  gap: 11px;
  background: var(--surface-raised);
  padding: clamp(10px, 2cqi, 20px);
  border-radius: var(--r-card);
  border: 1px solid var(--line);
  box-shadow: var(--shadow-card);
  min-width: 0;
}

.bp-settings-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bp-settings-top h2 {
  font-size: 17px;
  font-weight: 670;
  letter-spacing: -0.02em;
}

.bp-x {
  display: grid;
  place-items: center;
  width: 31px;
  height: 31px;
  border-radius: 10px;
  border: none;
  background: var(--surface-sunken);
  color: var(--ink-secondary);
  cursor: pointer;
}

.bp-x svg {
  width: 16px;
  height: 16px;
}

.sources-layout {
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(180px, 0.73fr) minmax(0, 1.38fr);
  grid-template-rows: minmax(0, 1fr);
  gap: clamp(16px, 2.7cqi, 34px);
}
.sources-visual {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  position: relative;
  isolation: isolate;
  overflow: clip;
  background:
    radial-gradient(ellipse 60% 54% at 50% 38%, light-dark(#d9f2ff, #264369), transparent),
    linear-gradient(155deg, var(--surface-raised), var(--surface-sunken));
  border: 1px solid var(--line);
  border-radius: 17px;
  padding: 12px;
  text-align: center;
}
.sources-visual::before {
  content: '';
  position: absolute;
  inset: 0;
  z-index: -1;
  background: radial-gradient(var(--line-strong) 0.9px, transparent 1px) center / 15px 15px;
  mask-image: linear-gradient(#0006, #000a 28%, transparent 88%);
}
.sources-visual .bp-art-box {
  --fan-size: 72px;
  width: min(82%, clamp(136px, 15cqi, 180px));
  height: min(50%, 120px);
}
.sources-visual strong {
  display: block;
  font-size: clamp(16px, 1.9cqi, 22px);
  font-weight: 650;
  letter-spacing: -0.025em;
}
.sources-visual small {
  display: block;
  font-size: var(--text-xs);
  color: var(--ink-secondary);
  margin-top: 3px;
}
.sources-content {
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sources-scroll {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
  gap: 8px;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  padding: 4px 6px;
  margin: -4px -6px;
  overflow-wrap: anywhere;
  animation: sourceReveal 0.27s var(--ease-out);
}
.sources-scroll > * {
  flex: none;
}
@keyframes sourceReveal {
  from {
    opacity: 0;
    transform: translateY(4px);
  }
}

.bp-tabs {
  display: inline-flex;
  align-items: stretch;
  align-self: flex-start;
  border-radius: 12px;
  position: relative;
  background: var(--surface-sunken);
  padding: 3px;
  isolation: isolate;
}

.bp-tabs button {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 30px;
  padding: 3px 12px;
  border-radius: 9px;
  border: none;
  background: transparent;
  color: var(--ink-secondary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: color 220ms;
}

.bp-tabs button b {
  font-size: 11px;
  font-weight: 600;
  opacity: 0.78;
}

.bp-tabs button[aria-selected='true'] {
  color: var(--ink);
  font-weight: 620;
}

.bp-slide {
  position: absolute;
  top: 3px;
  bottom: 3px;
  left: 0;
  background: var(--surface-raised);
  border-radius: 9px;
  box-shadow:
    0 1px 3px rgba(15, 23, 42, 0.12),
    inset 0 0 0 1px var(--line);
  pointer-events: none;
  transition:
    transform 340ms var(--ease-out),
    width 340ms var(--ease-out);
}

.bp-prefs {
  display: grid;
  flex: 1;
  align-content: start;
}

.bp-pref {
  display: flex;
  align-items: center;
  gap: 11px;
  min-height: 46px;
  width: 100%;
  padding: 6px 0;
}

.bp-pref + .bp-pref,
.bp-key-row + .bp-key-row {
  border-top: 1px solid var(--line);
}

.bp-key-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 46px;
}

.bp-pref-link {
  flex: 1;
  border: none;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.bp-row-arrow {
  width: 15px;
  height: 15px;
  color: var(--ink-tertiary);
  flex: none;
}

.bp-svc {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 9px;
  min-width: 0;
  flex: 1;
}

.bp-svc strong {
  font-size: 13.5px;
  font-weight: 560;
}

.bp-svc small {
  font-size: 12px;
  color: var(--ink-secondary);
}

.bp-signet {
  width: 29px;
  height: 29px;
  display: grid;
  place-items: center;
  border-radius: 9px;
  background: var(--surface-sunken);
  color: var(--ink-secondary);
  flex: none;
}

.bp-signet svg {
  width: 16px;
  height: 16px;
}

.bp-sw {
  display: inline-flex;
  align-items: center;
  border: none;
  background: transparent;
  padding: 4px 0;
  cursor: pointer;
  flex: none;
}

.bp-sw:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.bp-plugin-site-icon {
  --site-icon-size: 29px;
}

.bp-api-toolbar {
  display: flex;
  justify-content: flex-end;
  padding-bottom: 6px;
}

.bp-verify-hint {
  font-size: 12px;
  margin: 0;
}

.bp-custom-form {
  display: grid;
  gap: 10px;
}

.bp-custom-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px 10px;
}

.bp-field {
  display: grid;
  gap: 4px;
  font-size: 12px;
  color: var(--ink-secondary);
}

.bp-field-wide {
  grid-column: 1 / -1;
}

.bp-textarea {
  font-family: var(--font-mono);
  font-size: 12px;
  resize: vertical;
  min-height: 76px;
}

.bp-section-label {
  font-size: 12.5px;
  font-weight: 600;
}

.bp-custom-actions {
  display: flex;
  justify-content: flex-end;
}

.bp-switch {
  display: flex;
  align-items: center;
  width: 36px;
  height: 22px;
  border-radius: 22px;
  background: var(--line-strong);
  padding: 3px;
  transition: background 240ms;
}

.bp-switch::after {
  content: '';
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.24);
  transition: transform 320ms cubic-bezier(0.22, 1.55, 0.42, 1);
}

.bp-sw[aria-checked='true'] .bp-switch {
  background: var(--accent);
}

.bp-sw[aria-checked='true'] .bp-switch::after {
  transform: translateX(14px);
}

.bp-key-section {
  display: grid;
  gap: 10px;
}

.bp-keys-title {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.bp-short-copy {
  flex: 1;
  display: grid;
  gap: 2px;
  min-width: 0;
}

.bp-short-copy strong {
  font-size: 13.5px;
  font-weight: 600;
}

.bp-short-copy small {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--ink-secondary);
}

.bp-key-group {
  background: var(--surface-sunken);
  border-radius: 13px;
  padding: 2px 13px;
}

.bp-key-line {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 0;
  flex-wrap: wrap;
}

.bp-key-line + .bp-key-line {
  border-top: 1px solid var(--line);
}

.bp-key-form {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.bp-key-form .text-input {
  flex: 1 1 150px;
}

.bp-optin-row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 8px 10px;
  border-radius: 11px;
  background: var(--surface-sunken);
  margin-bottom: 6px;
  cursor: pointer;
}

.bp-optin-row span {
  display: grid;
  gap: 1px;
}

.bp-optin-row strong {
  font-size: 13px;
}

.bp-optin-row small {
  font-size: 11.5px;
}

.search-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: var(--r-pill);
  font-size: 11px;
  font-weight: 560;
  background: var(--surface-raised);
  color: var(--ink-secondary);
}

.search-badge.ok {
  background: var(--success-tint);
  color: var(--success-text);
}

.search-loopback-note {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: auto;
  padding-top: 6px;
  font-size: 12px;
  color: var(--ink-secondary);
}

.search-loopback-note svg {
  width: 14px;
  height: 14px;
  flex: none;
}

@media (hover: hover) {
  .bp-sources-asset:has(.bp-hub-go:not(:disabled)):hover {
    transform: translateY(-2px);
    border-color: color-mix(in srgb, var(--tone) 28%, var(--line));
  }
  .bp-sources-asset:hover .bp-hub-go:not(:disabled),
  .sources-visual:hover {
    --fan-spread: 1.12;
    --fan-turn: 1.12;
    --lift-y: 3px;
  }
  .bp-sources-asset:hover .bp-hub-arrow {
    color: var(--accent);
    transform: translateX(2px);
  }
  .bp-sources-asset.is-open:hover .bp-hub-arrow {
    transform: rotate(-90deg);
  }
}

@container desk (max-width:740px) {
  .sources-layout {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: 65px minmax(0, 1fr);
    gap: 10px;
  }
  .sources-visual {
    flex-direction: row;
    justify-content: start;
    text-align: left;
    gap: 15px;
    padding: 5px 12px;
    border-radius: 12px;
  }
  .sources-visual .bp-art-box {
    width: 78px;
    height: 100%;
    flex: none;
  }
  .sources-visual strong {
    font-size: 14px;
  }
  .sources-visual small {
    margin: 0;
  }
  .bp-tabs button {
    font-size: 12px;
    padding-inline: 8px;
  }
  .sources-content {
    gap: 6px;
  }
}
@container desk (max-width:460px) {
  .bp-tabs {
    width: 100%;
  }
  .bp-tabs button {
    flex: auto;
    justify-content: center;
    gap: 3px;
    padding: 2px 4px;
    white-space: nowrap;
  }
  .bp-pref-link,
  .bp-keys-title,
  .bp-key-line {
    min-width: 0;
  }
  .bp-keys-title,
  .bp-key-line {
    flex-wrap: wrap;
  }
  .bp-key-form .text-input {
    min-width: 0;
  }
  .sources-visual {
    gap: 10px;
  }
  .sources-visual .bp-art-box {
    width: 62px;
  }
  .sources-visual small {
    font-size: 11px;
  }
}
@container desk (max-height:475px) {
  .bp-settings {
    padding: 9px 12px;
    gap: 6px;
  }
  .bp-settings-top h2 {
    font-size: 15px;
  }
  .bp-tabs button {
    min-height: 25px;
  }
}
@container desk (max-height:405px) and (max-width:740px) {
  .sources-layout {
    grid-template-rows: 0 minmax(0, 1fr);
    gap: 0;
  }
  .sources-visual {
    position: absolute;
    top: 6px;
    left: 30%;
    right: 54px;
    height: 36px;
    justify-content: center;
    gap: 6px;
    border: 0;
    background: none;
  }
  .sources-visual .bp-art-box {
    width: 44px;
  }
  .sources-visual strong {
    font-size: 11px;
  }
  .sources-visual small {
    display: none;
  }
  .sources-content {
    grid-row: 2;
  }
}
@container hub (max-width:760px) {
  .bp-hub-go {
    gap: 1px 8px;
    grid-template-columns: 55px minmax(0, 1fr) auto;
    padding: 5px 10px;
  }
  .bp-hub-title strong {
    font-size: 14px;
  }
  .bp-hub-summary {
    font-size: 11.5px;
  }
}
@container hub (max-width:539px) {
  .bp-hub-go {
    grid-template-columns: clamp(34px, 10cqi, 55px) minmax(0, 1fr);
    padding: 4px 9px;
    gap: 0 7px;
  }
  .bp-hub-title strong {
    font-size: 12.5px;
  }
  .bp-hub-arrow {
    display: none;
  }
  .bp-hub-summary {
    font-size: 11px;
  }
}
@container hub (max-width:390px) {
  .bp-hub-kicker {
    display: none;
  }
  .bp-hub-title {
    grid-row: 1/-1;
    align-self: center;
  }
  .bp-hub-go {
    padding: 4px 7px;
  }
}
@container hub (max-height:105px) and (max-width:975px) {
  .bp-hub-go {
    grid-template-columns: clamp(38px, 7.8cqi, 62px) minmax(0, 1fr);
    padding: 4px 9px;
    gap: 1px 7px;
  }
  .bp-hub-title strong {
    font-size: 13px;
  }
  .bp-hub-summary {
    font-size: 11px;
  }
  .bp-hub-arrow {
    display: none;
  }
}
@container hub (max-height:105px) and (max-width:659px) {
  .bp-hub-kicker {
    display: none;
  }
  .bp-hub-title {
    grid-row: 1/-1;
    align-self: center;
  }
}
@media (prefers-reduced-motion: reduce) {
  .bp-sources-asset,
  .sources-scroll,
  .bp-hub-arrow,
  .bp-slide,
  .bp-switch,
  .bp-switch::after {
    transition: none !important;
    animation: none !important;
  }
}
</style>
