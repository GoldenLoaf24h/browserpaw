<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { callManagement } from '@/common/management-client';
import { useI18n } from '@/common/i18n';
import type { LearningStatus, MarketplaceStatePayload } from 'chrome-mcp-shared';
import { groupPlugins, hasMediaExport, pluginMediaTools } from '../plugin-sites';
import SiteIcon from './SiteIcon.vue';
import MediaDependency from './MediaDependency.vue';
import WelcomeField from './WelcomeField.vue';
import '../styles/welcome.css';

const props = defineProps<{
  open: boolean;
  connectionStatus: 'checking' | 'online' | 'offline' | 'unavailable';
}>();

const emit = defineEmits<{
  close: [];
  complete: [];
}>();

const { t, language } = useI18n();
const dialog = ref<HTMLElement>();
const scenesRef = ref<HTMLElement>();
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const followsReducedMotion = ref(reducedMotion.matches);
const backgroundPaused = ref(false);
const direction = ref<'forward' | 'backward'>('forward');
const step = ref(1);
const pinState = ref<'checking' | 'pinned' | 'unpinned'>('checking');
const doctorState = ref<'idle' | 'running' | 'ok' | 'error'>('idle');
const catalog = ref<MarketplaceStatePayload>();
const selected = ref<string[]>([]);
const learning = ref<LearningStatus>();
const learnCli = ref(false);
const sites = computed(() =>
  groupPlugins(catalog.value?.plugins.filter((plugin) => plugin.category !== 'custom') ?? []),
);
const readers = computed(() =>
  sites.value
    .filter((site) => selected.value.includes(site.key))
    .flatMap((site) => site.plugins)
    .filter((plugin) => !plugin.installed),
);
const mediaReader = computed(() => readers.value.find(hasMediaExport));
const loading = ref(false);
const mirrorEnabled = ref(false);
const finishing = ref(false);
const dismissing = ref(false);
const finishError = ref('');
const setupCopied = ref(false);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
let pinTimer: ReturnType<typeof setInterval> | undefined;
let sceneResizeTimer: ReturnType<typeof setTimeout> | undefined;

function animateScenesHeight(beforeHeight: number) {
  const el = scenesRef.value;
  if (!el || followsReducedMotion.value) return;
  if (sceneResizeTimer !== undefined) {
    clearTimeout(sceneResizeTimer);
    sceneResizeTimer = undefined;
  }
  el.style.height = `${beforeHeight}px`;
  el.style.overflow = 'hidden';
  el.style.transition = 'none';
  void nextTick(() => {
    const activeScene = el.querySelector<HTMLElement>('.welcome-scene:not(.wizard-leave-active)');
    const targetHeight = activeScene
      ? Math.ceil(activeScene.getBoundingClientRect().height)
      : beforeHeight;
    void el.offsetHeight;
    el.style.transition = 'height 380ms cubic-bezier(0.22, 1, 0.36, 1)';
    el.style.height = `${targetHeight}px`;
    sceneResizeTimer = setTimeout(() => {
      el.style.height = '';
      el.style.overflow = '';
      el.style.transition = '';
      sceneResizeTimer = undefined;
    }, 400);
  });
}

const pinLabel = computed(() => {
  if (pinState.value === 'pinned') return t('pinDetected');
  if (pinState.value === 'unpinned') return t('pinMissing');
  return t('pinPolling');
});

const doctorLabel = computed(() => {
  if (doctorState.value === 'running') return t('doctorRunning');
  if (doctorState.value === 'ok') return t('doctorSuccess');
  if (doctorState.value === 'error') return t('doctorFailed');
  return t('runDoctor');
});

const connectionLabel = computed(
  () =>
    ({
      checking: t('popupStatusChecking'),
      online: t('popupStatusOnline'),
      offline: t('popupStatusOffline'),
      unavailable: t('popupStatusUnavailable'),
    })[props.connectionStatus],
);

async function checkPinnedState() {
  try {
    const settings = await chrome.action?.getUserSettings?.();
    pinState.value = settings?.isOnToolbar === true ? 'pinned' : 'unpinned';
  } catch {
    pinState.value = 'unpinned';
  }
}

function startPinPolling() {
  stopPinPolling();
  void checkPinnedState();
  pinTimer = setInterval(() => void checkPinnedState(), 1000);
}

function stopPinPolling() {
  if (pinTimer !== undefined) {
    clearInterval(pinTimer);
    pinTimer = undefined;
  }
}

async function copySetupCommand() {
  try {
    await navigator.clipboard.writeText('browserpaw setup');
    setupCopied.value = true;
    if (copiedTimer !== undefined) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      setupCopied.value = false;
      copiedTimer = undefined;
    }, 1600);
  } catch {
    setupCopied.value = false;
  }
}

async function runDoctor() {
  if (doctorState.value === 'running') return;
  doctorState.value = 'running';
  const response = await callManagement('diagnostics_doctor');
  doctorState.value = response.ok ? 'ok' : 'error';
}

function toggleSite(key: string) {
  selected.value = selected.value.includes(key)
    ? selected.value.filter((value) => value !== key)
    : [...selected.value, key];
}

async function finishSetup() {
  if (finishing.value || dismissing.value) return;
  finishing.value = true;
  finishError.value = '';
  try {
    if (catalog.value) {
      const response = await callManagement('preferences_set', {
        mirrorEnabled: mirrorEnabled.value,
      });
      if (!response.ok) throw new Error(response.error ?? t('managementFailed'));
      for (const plugin of readers.value) {
        const installed = await callManagement('marketplace_install', { id: plugin.id });
        if (!installed.ok)
          throw new Error(`${plugin.id}: ${installed.error ?? t('installFailed')}`);
        plugin.installed = true;
      }
    }
    const settings = learning.value?.settings;
    if (settings && settings.cliEnabled !== learnCli.value) {
      const result = await callManagement<LearningStatus>('learning.configure', {
        cliEnabled: learnCli.value,
        ...(!settings.hosts.length && !settings.excludedHosts && { excludedHosts: [] }),
        ...(learnCli.value && settings.schedule === 'off' && { schedule: 'nightly' }),
      });
      if (!result.ok) throw new Error(result.error ?? t('managementFailed'));
      if (learnCli.value && !result.data?.settings.excludedHosts && !settings.hosts.length) {
        throw new Error(t('updateHost'));
      }
    }
    await chrome.storage.local.set({
      welcomeCompleted: true,
      welcomeAutoOpened: true,
    });
    emit('close');
    emit('complete');
  } catch (error) {
    finishError.value = error instanceof Error ? error.message : t('error');
  } finally {
    finishing.value = false;
  }
}

async function close() {
  if (finishing.value || dismissing.value) return;
  dismissing.value = true;
  try {
    await chrome.storage.local.set({ welcomeCompleted: true }).catch(() => undefined);
  } finally {
    dismissing.value = false;
    emit('close');
  }
}

function changeStep(offset: number) {
  if (dismissing.value || finishing.value || step.value + offset < 1 || step.value + offset > 3)
    return;
  const beforeHeight = scenesRef.value?.getBoundingClientRect().height ?? 0;
  direction.value = offset > 0 ? 'forward' : 'backward';
  step.value += offset;
  if (beforeHeight > 0) animateScenesHeight(beforeHeight);
  void nextTick(focusStep);
}

function focusStep() {
  dialog.value?.querySelector<HTMLElement>('.welcome-scene:not(.wizard-leave-active) h2')?.focus();
}

function onDialogKey(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault();
    close();
    return;
  }
  if (event.key !== 'Tab') return;
  const items = Array.from(
    dialog.value?.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), a[href]',
    ) ?? [],
  ).filter((item) => !item.closest('.wizard-leave-active'));
  const first = items[0];
  const last = items.at(-1);
  if (
    event.shiftKey &&
    [first, dialog.value?.querySelector('.welcome-scene:not(.wizard-leave-active) h2')].includes(
      document.activeElement as HTMLElement,
    )
  ) {
    event.preventDefault();
    last?.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first?.focus();
  }
}

watch(
  () => props.open && step.value === 3,
  async (active, _, onCleanup) => {
    if (!active) return;
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    loading.value = true;
    const [market, status] = await Promise.all([
      callManagement<MarketplaceStatePayload>('marketplace_list'),
      callManagement<LearningStatus>('learning.status'),
    ]);
    if (cancelled) return;
    const beforeHeight = scenesRef.value?.getBoundingClientRect().height ?? 0;
    catalog.value = market.data;
    learning.value = status.data;
    mirrorEnabled.value = market.data?.preferences.mirrorEnabled ?? false;
    learnCli.value = status.data?.settings.cliEnabled ?? false;
    finishError.value = market.error || status.error || '';
    loading.value = false;
    if (beforeHeight > 0) animateScenesHeight(beforeHeight);
  },
);

function syncReducedMotion() {
  followsReducedMotion.value = reducedMotion.matches;
}

watch(
  () => props.open,
  (open) => {
    if (open) {
      step.value = 1;
      doctorState.value = 'idle';
      finishError.value = '';
      direction.value = 'forward';
      selected.value = [];
      catalog.value = undefined;
      learning.value = undefined;
      void nextTick(focusStep);
    }
  },
  { immediate: true },
);

watch(
  () => props.open && step.value === 2,
  (showPin) => (showPin ? startPinPolling() : stopPinPolling()),
);
onMounted(() => reducedMotion.addEventListener('change', syncReducedMotion));
onUnmounted(() => {
  stopPinPolling();
  if (copiedTimer !== undefined) clearTimeout(copiedTimer);
  if (sceneResizeTimer !== undefined) clearTimeout(sceneResizeTimer);
  reducedMotion.removeEventListener('change', syncReducedMotion);
});
</script>

<template>
  <Transition name="welcome">
    <div v-if="open" class="welcome-screen">
      <WelcomeField :paused="backgroundPaused || !open" />
      <div
        ref="dialog"
        class="welcome-dialog"
        role="dialog"
        aria-modal="true"
        :aria-label="t('welcomeTitle')"
        @keydown="onDialogKey"
      >
        <section class="welcome-sheet" :data-step="step">
          <header class="welcome-top">
            <div class="welcome-wordmark">
              <strong>BrowserPaw</strong>
              <span>{{ t('welcomeStepOf', { current: step, total: 3 }) }}</span>
            </div>
            <button
              class="welcome-close"
              type="button"
              :disabled="finishing || dismissing"
              :aria-label="t('close')"
              @click="close"
            >
              <i-lucide-x aria-hidden="true" />
            </button>
          </header>
          <div class="welcome-progress" aria-hidden="true">
            <i v-for="index in 3" :key="index" :class="{ reached: index <= step }"></i>
          </div>

          <div ref="scenesRef" class="welcome-scenes" :data-direction="direction">
            <Transition name="wizard">
              <div v-if="step === 1" key="bridge" class="welcome-scene">
                <div class="welcome-heading">
                  <span class="welcome-symbol blue" aria-hidden="true"><i-lucide-link-2 /></span>
                  <h2 tabindex="-1">{{ t('welcomeStep1Title') }}</h2>
                </div>
                <div
                  class="welcome-stage bridge-stage"
                  :class="connectionStatus"
                  aria-hidden="true"
                >
                  <div class="stage-node">
                    <i-lucide-globe />
                    <span>{{ t('bridgeBrowser') }}</span>
                  </div>
                  <div class="bridge-link"> <i></i><i></i><i></i> </div>
                  <div class="stage-node">
                    <i-lucide-terminal />
                    <span>{{ t('bridgeHost') }}</span>
                  </div>
                </div>
                <div class="welcome-detail">
                  <span class="welcome-state" :class="connectionStatus" role="status">
                    <i></i>{{ connectionLabel }}
                  </span>
                  <button
                    class="welcome-secondary"
                    type="button"
                    :disabled="doctorState === 'running'"
                    @click="runDoctor"
                  >
                    <i-lucide-stethoscope aria-hidden="true" />
                    {{ doctorLabel }}
                  </button>
                </div>
                <div v-if="connectionStatus !== 'online'" class="welcome-cmd">
                  <code>browserpaw setup</code>
                  <button
                    class="welcome-copy"
                    type="button"
                    :aria-label="t('copyCommand')"
                    @click="copySetupCommand"
                  >
                    <Transition name="icon-swap" mode="out-in">
                      <i-lucide-check v-if="setupCopied" key="done" aria-hidden="true" />
                      <i-lucide-copy v-else key="copy" aria-hidden="true" />
                    </Transition>
                  </button>
                </div>
              </div>
              <div v-else-if="step === 2" key="pin" class="welcome-scene">
                <div class="welcome-heading">
                  <span class="welcome-symbol indigo" aria-hidden="true"><i-lucide-pin /></span>
                  <h2 tabindex="-1">{{ t('welcomeStep2Title') }}</h2>
                </div>
                <div class="welcome-stage pin-stage" :class="pinState" aria-hidden="true">
                  <div class="chrome-strip">
                    <span class="chrome-dots"><i></i><i></i><i></i></span>
                    <span class="chrome-omnibox"></span>
                    <span class="chrome-tool active"><i-lucide-puzzle /></span>
                  </div>
                  <div class="chrome-menu-mock">
                    <span class="chrome-menu-title">{{ t('toolbarExtensions') }}</span>
                    <div class="chrome-menu-item">
                      <span class="icon-tile accent" aria-hidden="true"
                        ><i-lucide-paw-print
                      /></span>
                      <strong>BrowserPaw</strong>
                      <span class="chrome-pin-pill" :class="{ pinned: pinState === 'pinned' }">
                        <i-lucide-check v-if="pinState === 'pinned'" />
                        <i-lucide-pin v-else />
                      </span>
                    </div>
                  </div>
                </div>
                <div class="welcome-detail">
                  <div class="welcome-toolbar" aria-hidden="true">
                    <i-lucide-puzzle />
                    <i-lucide-chevron-right />
                    <i-lucide-pin />
                  </div>
                  <span class="welcome-state" :class="pinState" role="status">
                    <i></i>{{ pinLabel }}
                  </span>
                </div>
              </div>
              <div v-else key="preferences" class="welcome-scene">
                <div class="welcome-heading">
                  <span class="welcome-symbol teal" aria-hidden="true"
                    ><i-lucide-sliders-horizontal
                  /></span>
                  <h2 tabindex="-1">{{ t('welcomeStep3Title') }}</h2>
                </div>
                <p class="muted-copy">{{ loading ? t('loading') : t('welcomePlugins') }}</p>
                <div
                  class="welcome-choices site-choices"
                  role="group"
                  :aria-label="t('welcomeStep3Title')"
                >
                  <button
                    v-for="site in sites"
                    :key="site.key"
                    class="welcome-choice"
                    type="button"
                    :aria-pressed="
                      selected.includes(site.key) ||
                      site.plugins.every((plugin) => plugin.installed)
                    "
                    :disabled="
                      finishing || loading || site.plugins.every((plugin) => plugin.installed)
                    "
                    @click="toggleSite(site.key)"
                  >
                    <SiteIcon :site="site" />
                    <strong>{{ language === 'zh-CN' ? site.nameZh : site.name }}</strong>
                    <span class="choice-radio" aria-hidden="true"><i-lucide-check /></span>
                  </button>
                </div>
                <div class="disclosure" :data-open="Boolean(mediaReader)" :inert="!mediaReader">
                  <div class="disclosure-inner">
                    <MediaDependency
                      v-if="mediaReader"
                      :id="mediaReader.id"
                      :tools="pluginMediaTools(mediaReader)"
                    />
                  </div>
                </div>
                <label v-if="learning" class="welcome-mirror">
                  <span class="welcome-mirror-label">
                    <span class="icon-tile accent" aria-hidden="true"><i-lucide-brain /></span>
                    <span
                      >{{ t('welcomeLearning') }}<small>{{ t('welcomeLearningHint') }}</small></span
                    >
                  </span>
                  <input
                    v-model="learnCli"
                    type="checkbox"
                    role="switch"
                    :disabled="finishing || loading"
                  />
                  <i aria-hidden="true"></i>
                </label>
                <label v-if="catalog" class="welcome-mirror">
                  <span class="welcome-mirror-label">
                    <span class="icon-tile accent" aria-hidden="true"><i-lucide-zap /></span>
                    <span>{{ t('chinaMirror') }}</span>
                  </span>
                  <input
                    v-model="mirrorEnabled"
                    type="checkbox"
                    role="switch"
                    :disabled="finishing || loading"
                  />
                  <i aria-hidden="true"></i>
                </label>
                <p v-if="finishError" class="form-error" role="alert">{{ finishError }}</p>
              </div>
            </Transition>
          </div>

          <footer class="welcome-bottom">
            <button
              v-if="step === 1"
              class="welcome-quiet"
              type="button"
              :disabled="dismissing"
              @click="close"
            >
              {{ t('welcomeSkip') }}
            </button>
            <button
              v-else
              class="welcome-quiet"
              type="button"
              :disabled="finishing"
              @click="changeStep(-1)"
            >
              <i-lucide-arrow-left aria-hidden="true" />
              {{ t('back') }}
            </button>
            <button
              v-if="step < 3"
              class="welcome-next"
              type="button"
              :disabled="dismissing"
              @click="changeStep(1)"
            >
              {{ step === 1 ? t('welcomeStart') : t('welcomeContinue') }}
              <i-lucide-arrow-right aria-hidden="true" />
            </button>
            <button
              v-else
              class="welcome-next"
              type="button"
              :disabled="finishing || loading"
              @click="finishSetup"
            >
              {{ finishing ? t('loading') : t('finishSetup') }}
              <i-lucide-check aria-hidden="true" />
            </button>
          </footer>
        </section>
        <button
          v-if="!followsReducedMotion"
          class="welcome-motion-toggle"
          type="button"
          :aria-label="t('welcomePauseMotion')"
          :aria-pressed="backgroundPaused"
          @click="backgroundPaused = !backgroundPaused"
        >
          <i-lucide-play v-if="backgroundPaused" aria-hidden="true" />
          <i-lucide-pause v-else aria-hidden="true" />
        </button>
      </div>
    </div>
  </Transition>
</template>
