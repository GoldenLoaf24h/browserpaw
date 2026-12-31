<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { callManagement } from '@/common/management-client';
import { useI18n } from '@/common/i18n';
import type {
  DiagnosticsDoctorPayload,
  LearningStatus,
  MarketplaceStatePayload,
  MediaToolsStatusPayload,
} from 'chrome-mcp-shared';
import { groupPlugins, type PluginSite } from '../plugin-sites';
import { launchConfettiBurst } from '../confetti-burst';
import SiteIcon from './SiteIcon.vue';
import WelcomeField from './WelcomeField.vue';
import { cycleDialogFocus } from '../dialog-focus';
import '../styles/welcome.css';

const WELCOME_SITE_ORDER = [
  'x.com',
  'bilibili.com',
  'github.com',
  'xiaohongshu.com',
  'reddit.com',
  'youtube.com',
] as const;
const MEDIA_NOTICE_SITE_KEYS = new Set(['youtube.com', 'bilibili.com']);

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
const sheetRef = ref<HTMLElement>();
const scenesRef = ref<HTMLElement>();
const finishBtnRef = ref<HTMLButtonElement>();
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const followsReducedMotion = ref(reducedMotion.matches);
const backgroundPaused = ref(false);
const direction = ref<'forward' | 'backward'>('forward');
const step = ref(1);
const pinState = ref<'checking' | 'pinned' | 'unpinned'>('checking');
const doctorState = ref<'idle' | 'running' | 'ok' | 'error'>('idle');
const doctorLatency = ref<number>();
let doctorAttempt = 0;
const catalog = ref<MarketplaceStatePayload>();
const selected = ref<string[]>([]);
const learning = ref<LearningStatus>();
const learnCli = ref(false);
const missingMediaTools = ref<string[]>(['yt-dlp']);
const mediaNoticeSite = ref<PluginSite | null>(null);
const sites = computed(() => {
  const grouped = groupPlugins(
    catalog.value?.plugins.filter((plugin) => plugin.category !== 'custom') ?? [],
  );
  const byKey = new Map(grouped.map((site) => [site.key, site]));
  return WELCOME_SITE_ORDER.map((key) => byKey.get(key)).filter((site): site is PluginSite =>
    Boolean(site),
  );
});
const readers = computed(() =>
  sites.value
    .filter((site) => selected.value.includes(site.key))
    .flatMap((site) => site.plugins)
    .filter((plugin) => !plugin.installed),
);
const loading = ref(false);
const mirrorEnabled = ref(false);
const finishing = ref(false);
const dismissing = ref(false);
const finishError = ref('');
const setupCopied = ref(false);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
let pinTimer: ReturnType<typeof setInterval> | undefined;
let sceneResizeTimer: ReturnType<typeof setTimeout> | undefined;
let morphCleanup: (() => void) | undefined;
let step3FetchToken = 0;

function clearMorphAnimation() {
  if (sceneResizeTimer !== undefined) {
    clearTimeout(sceneResizeTimer);
    sceneResizeTimer = undefined;
  }
  if (morphCleanup) {
    morphCleanup();
    morphCleanup = undefined;
  }
}

function releaseMorphStyles() {
  const sheet = sheetRef.value;
  const scenes = scenesRef.value;
  if (sheet) {
    sheet.style.width = '';
    sheet.style.transition = '';
  }
  if (scenes) {
    scenes.style.height = '';
    scenes.style.overflow = '';
    scenes.style.transition = '';
  }
}

function animateSheetMorph(beforeWidth: number, beforeHeight: number) {
  const sheet = sheetRef.value;
  const scenes = scenesRef.value;
  if (!sheet || !scenes || followsReducedMotion.value) return;
  clearMorphAnimation();
  void nextTick(() => {
    // Measure natural target box at target width without CSS transform scaling distortion.
    sheet.style.transition = 'none';
    sheet.style.width = '';
    scenes.style.transition = 'none';
    scenes.style.height = 'auto';
    scenes.style.overflow = 'visible';

    const targetWidth = sheet.offsetWidth;
    const activeScene = scenes.querySelector<HTMLElement>(
      '.welcome-scene:not(.wizard-leave-active)',
    );
    const targetHeight = activeScene ? activeScene.offsetHeight : scenes.offsetHeight;

    const widthChanged = Math.abs(targetWidth - beforeWidth) > 0.5;
    const heightChanged = Math.abs(targetHeight - beforeHeight) > 0.5;
    if (!widthChanged && !heightChanged) {
      releaseMorphStyles();
      return;
    }

    if (widthChanged) sheet.style.width = `${beforeWidth}px`;
    if (heightChanged) {
      scenes.style.height = `${beforeHeight}px`;
      scenes.style.overflow = 'hidden';
    }
    void sheet.offsetWidth;

    const curve = '360ms cubic-bezier(0.22, 1, 0.36, 1)';
    if (widthChanged) {
      sheet.style.transition = `width ${curve}`;
      sheet.style.width = `${targetWidth}px`;
    }
    if (heightChanged) {
      scenes.style.transition = `height ${curve}`;
      scenes.style.height = `${targetHeight}px`;
    }

    const finish = () => {
      clearMorphAnimation();
      releaseMorphStyles();
    };
    const onTransitionEnd = (event: TransitionEvent) => {
      if (
        (widthChanged && event.target === sheet && event.propertyName === 'width') ||
        (!widthChanged && event.target === scenes && event.propertyName === 'height')
      ) {
        finish();
      }
    };
    sheet.addEventListener('transitionend', onTransitionEnd);
    scenes.addEventListener('transitionend', onTransitionEnd);
    morphCleanup = () => {
      sheet.removeEventListener('transitionend', onTransitionEnd);
      scenes.removeEventListener('transitionend', onTransitionEnd);
    };
    sceneResizeTimer = setTimeout(finish, 420);
  });
}

const pinLabel = computed(() => {
  if (pinState.value === 'pinned') return t('pinDetected');
  if (pinState.value === 'unpinned') return t('pinMissing');
  return t('pinPolling');
});

const doctorLabel = computed(() => {
  if (doctorState.value === 'running') return t('testingConnection');
  if (doctorState.value === 'ok') return t('connectionVerified');
  if (doctorState.value === 'error') return t('doctorFailed');
  return t('testConnection');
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
  if (doctorState.value === 'running' || doctorState.value === 'ok') return;
  if (document.activeElement?.matches('.test-conn-btn')) focusStep();
  const attempt = ++doctorAttempt;
  doctorState.value = 'running';
  try {
    const response = await callManagement<DiagnosticsDoctorPayload>('diagnostics_doctor');
    if (attempt !== doctorAttempt) return;
    const verified =
      response.ok && response.data?.connectionOk === true && response.data.healthy === true;
    doctorLatency.value = verified ? response.data?.latencyMs : undefined;
    doctorState.value = verified ? 'ok' : 'error';
  } catch {
    if (attempt === doctorAttempt) doctorState.value = 'error';
  }
}

watch(
  () => props.connectionStatus,
  (status) => {
    if (status !== 'offline' && status !== 'unavailable') return;
    doctorAttempt++;
    doctorLatency.value = undefined;
    doctorState.value = 'idle';
  },
);

function toggleSite(key: string) {
  if (selected.value.includes(key)) {
    selected.value = selected.value.filter((value) => value !== key);
    return;
  }
  selected.value = [...selected.value, key];
  if (MEDIA_NOTICE_SITE_KEYS.has(key) && missingMediaTools.value.length > 0) {
    const matched = sites.value.find((site) => site.key === key);
    if (matched) mediaNoticeSite.value = matched;
  }
}

function confirmMediaNotice() {
  mediaNoticeSite.value = null;
}

function cancelMediaNotice() {
  const site = mediaNoticeSite.value;
  mediaNoticeSite.value = null;
  if (site) {
    selected.value = selected.value.filter((value) => value !== site.key);
  }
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
    if (!followsReducedMotion.value) {
      void launchConfettiBurst(sheetRef.value);
      await new Promise((resolve) => setTimeout(resolve, 1400));
    }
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
  const beforeWidth = sheetRef.value?.offsetWidth ?? 0;
  const beforeHeight = scenesRef.value?.offsetHeight ?? 0;
  direction.value = offset > 0 ? 'forward' : 'backward';
  step.value += offset;
  if (beforeWidth > 0 && beforeHeight > 0) animateSheetMorph(beforeWidth, beforeHeight);
  void nextTick(focusStep);
}

function focusStep() {
  dialog.value?.querySelector<HTMLElement>('.welcome-scene:not(.wizard-leave-active) h2')?.focus();
}

let noticeTrigger: HTMLElement | null = null;
watch(mediaNoticeSite, (site) => {
  if (site) {
    noticeTrigger = document.activeElement as HTMLElement | null;
    void nextTick(() =>
      dialog.value?.querySelector<HTMLElement>('.welcome-dep-actions button')?.focus(),
    );
  } else {
    const trigger = noticeTrigger;
    noticeTrigger = null;
    void nextTick(() => {
      if (props.open && trigger?.isConnected) trigger.focus({ preventScroll: true });
    });
  }
});

function onDialogKey(event: KeyboardEvent) {
  if (!props.open || event.defaultPrevented) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    if (mediaNoticeSite.value) {
      cancelMediaNotice();
      return;
    }
    close();
    return;
  }
  cycleDialogFocus(
    event,
    mediaNoticeSite.value
      ? dialog.value?.querySelector<HTMLElement>('.welcome-dep-dialog')
      : dialog.value,
  );
}

async function prefetchStep3Data() {
  const token = ++step3FetchToken;
  loading.value = true;
  const [market, status, media] = await Promise.all([
    callManagement<MarketplaceStatePayload>('marketplace_list'),
    callManagement<LearningStatus>('learning.status'),
    callManagement<MediaToolsStatusPayload>('marketplace_media_status'),
  ]);
  if (token !== step3FetchToken || !props.open) return;
  const shouldMorph = step.value === 3;
  const beforeWidth = shouldMorph ? (sheetRef.value?.offsetWidth ?? 0) : 0;
  const beforeHeight = shouldMorph ? (scenesRef.value?.offsetHeight ?? 0) : 0;
  catalog.value = market.data;
  learning.value = status.data;
  mirrorEnabled.value = market.data?.preferences.mirrorEnabled ?? false;
  learnCli.value = status.data?.settings.cliEnabled ?? false;
  if (media.ok && media.data) {
    missingMediaTools.value = media.data.tools
      .filter((item) => (item.tool === 'yt-dlp' || item.tool === 'ffmpeg') && !item.installed)
      .map((item) => item.tool);
  }
  finishError.value = market.error || status.error || '';
  loading.value = false;
  if (shouldMorph && beforeWidth > 0 && beforeHeight > 0) {
    animateSheetMorph(beforeWidth, beforeHeight);
  }
}

watch(
  () => props.open && step.value === 3,
  (active) => {
    if (active && !catalog.value && !loading.value) {
      void prefetchStep3Data();
    }
  },
);

function syncReducedMotion() {
  followsReducedMotion.value = reducedMotion.matches;
}

watch(
  () => props.open,
  (open) => {
    doctorAttempt++;
    doctorLatency.value = undefined;
    if (open) {
      document.addEventListener('keydown', onDialogKey);
      clearMorphAnimation();
      releaseMorphStyles();
      step.value = 1;
      doctorState.value = 'idle';
      finishError.value = '';
      direction.value = 'forward';
      selected.value = [];
      mediaNoticeSite.value = null;
      catalog.value = undefined;
      learning.value = undefined;
      void prefetchStep3Data();
      void nextTick(focusStep);
    } else {
      document.removeEventListener('keydown', onDialogKey);
      step3FetchToken += 1;
      clearMorphAnimation();
      releaseMorphStyles();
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
  document.removeEventListener('keydown', onDialogKey);
  stopPinPolling();
  if (copiedTimer !== undefined) clearTimeout(copiedTimer);
  clearMorphAnimation();
  reducedMotion.removeEventListener('change', syncReducedMotion);
});
</script>

<template>
  <Transition name="welcome">
    <div v-if="open" class="welcome-screen" :data-paused="backgroundPaused">
      <WelcomeField :paused="backgroundPaused || !open" />
      <div
        ref="dialog"
        class="welcome-dialog"
        role="dialog"
        aria-modal="true"
        :aria-label="t('welcomeTitle')"
      >
        <section ref="sheetRef" :inert="!!mediaNoticeSite" class="welcome-sheet" :data-step="step">
          <header class="welcome-top">
            <div class="welcome-wordmark">
              <strong>BrowserPaw</strong>
              <span :key="step" class="pop-in-text">{{
                t('welcomeStepOf', { current: step, total: 3 })
              }}</span>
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
                  <h2 :key="`h-${step}`" class="pop-in-text" tabindex="-1">{{
                    t('welcomeStep1Title')
                  }}</h2>
                </div>
                <div
                  class="welcome-stage bridge-stage"
                  :class="[
                    connectionStatus,
                    {
                      verified: doctorState === 'ok',
                      probing: doctorState === 'running',
                      failed: doctorState === 'error',
                    },
                  ]"
                  aria-hidden="true"
                >
                  <div class="stage-node stage-browser">
                    <div class="bridge-machine">
                      <div class="bridge-window">
                        <div class="bridge-titlebar"><i></i><i></i><i></i></div>
                        <i-lucide-globe />
                        <i-lucide-mouse-pointer-2 class="bridge-pointer" />
                      </div>
                    </div>
                    <span>{{ t('bridgeBrowser') }}</span>
                  </div>
                  <div class="bridge-link">
                    <svg viewBox="0 0 100 48" fill="none" preserveAspectRatio="none">
                      <g class="bridge-rails">
                        <path d="M0 7 H18 C36 7 30 24 50 24 S64 7 82 7 H100" />
                        <path d="M0 24 H100" />
                        <path d="M0 41 H18 C36 41 30 24 50 24 S64 41 82 41 H100" />
                      </g>
                      <g class="bridge-packets">
                        <path pathLength="100" d="M0 7 H18 C36 7 30 24 50 24 S64 7 82 7 H100" />
                        <path pathLength="100" d="M100 24 H0" />
                        <path pathLength="100" d="M0 41 H18 C36 41 30 24 50 24 S64 41 82 41 H100" />
                      </g>
                    </svg>
                    <span v-if="doctorLatency !== undefined" class="bridge-latency"
                      >{{ doctorLatency }} ms</span
                    >
                  </div>
                  <div class="stage-node stage-host">
                    <div class="bridge-machine">
                      <div class="bridge-server"><i-lucide-terminal /><b></b></div>
                      <div class="bridge-server-bank"><i></i><i></i><i></i></div>
                    </div>
                    <span>{{ t('bridgeHost') }}</span>
                  </div>
                </div>
                <div class="welcome-detail">
                  <span class="welcome-state" :class="connectionStatus" role="status">
                    <i></i>{{ connectionLabel }}
                  </span>
                  <span
                    class="test-conn-control"
                    :data-verified="doctorState === 'ok'"
                    :title="doctorLabel"
                  >
                    <button
                      class="welcome-secondary test-conn-btn"
                      :data-state="doctorState"
                      type="button"
                      :aria-label="doctorLabel"
                      :disabled="doctorState === 'running' || doctorState === 'ok'"
                      @click="runDoctor"
                    >
                      <span class="test-conn-glyph" aria-hidden="true">
                        <svg
                          v-if="doctorState === 'ok'"
                          class="test-conn-check"
                          viewBox="0 0 16 16"
                          fill="none"
                        >
                          <path
                            d="M3.5 8.4L6.6 11.4L12.6 4.8"
                            stroke="currentColor"
                            stroke-width="2.2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                          />
                        </svg>
                        <i-lucide-loader-2
                          v-else-if="doctorState === 'running'"
                          class="test-conn-spin"
                        />
                        <i-lucide-activity v-else />
                      </span>
                      <span class="test-conn-label">{{
                        doctorState === 'running'
                          ? t('testingConnection')
                          : doctorState === 'error'
                            ? t('doctorFailed')
                            : t('testConnection')
                      }}</span>
                    </button>
                    <span class="sr-only" role="status">{{ doctorLabel }}</span>
                  </span>
                </div>
                <div
                  class="card-resize-disclosure"
                  :data-open="connectionStatus !== 'online'"
                  :inert="connectionStatus === 'online'"
                >
                  <div class="card-resize-inner">
                    <div class="welcome-cmd">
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
                </div>
              </div>
              <div v-else-if="step === 2" key="pin" class="welcome-scene">
                <div class="welcome-heading">
                  <span class="welcome-symbol indigo" aria-hidden="true"><i-lucide-pin /></span>
                  <h2 :key="`h-${step}`" class="pop-in-text" tabindex="-1">{{
                    t('welcomeStep2Title')
                  }}</h2>
                </div>
                <div class="welcome-stage pin-stage" :class="pinState" aria-hidden="true">
                  <div class="chrome-strip">
                    <span class="chrome-dots"><i></i><i></i><i></i></span>
                    <span class="chrome-omnibox"></span>
                    <span
                      class="chrome-tool chrome-tool-paw"
                      :class="{ visible: pinState === 'pinned' }"
                    >
                      <img class="welcome-brand-icon" src="/icon/32.png" alt="" />
                    </span>
                    <span class="chrome-tool active"><i-lucide-puzzle /></span>
                  </div>
                  <div class="chrome-menu-mock">
                    <span class="chrome-menu-title">{{ t('toolbarExtensions') }}</span>
                    <div class="chrome-menu-item">
                      <span class="welcome-brand-tile" aria-hidden="true">
                        <img class="welcome-brand-icon" src="/icon/32.png" alt="" />
                      </span>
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
                  <h2 :key="`h-${step}`" class="pop-in-text" tabindex="-1">{{
                    t('welcomeStep3Title')
                  }}</h2>
                  <span
                    v-if="selected.length"
                    :key="`sel-${selected.length}`"
                    class="welcome-count-pill pop-in-text"
                  >
                    {{ selected.length }}
                  </span>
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
              class="welcome-next learn-hover-btn"
              type="button"
              :disabled="dismissing"
              @click="changeStep(1)"
            >
              {{ step === 1 ? t('welcomeStart') : t('welcomeContinue') }}
              <span class="learn-arrow" aria-hidden="true">
                <svg
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <line class="learn-arrow-shaft" x1="3" y1="8" x2="12.5" y2="8" />
                  <line class="learn-arrow-top" x1="8.5" y1="4" x2="12.5" y2="8" />
                  <line class="learn-arrow-bottom" x1="8.5" y1="12" x2="12.5" y2="8" />
                </svg>
              </span>
            </button>
            <button
              v-else
              ref="finishBtnRef"
              class="welcome-next learn-hover-btn"
              type="button"
              :disabled="finishing || loading"
              @click="finishSetup"
            >
              {{ finishing ? t('loading') : t('finishSetup') }}
              <span class="learn-arrow" aria-hidden="true">
                <i-lucide-check />
              </span>
            </button>
          </footer>
        </section>
        <Transition name="dep-modal">
          <div
            v-if="mediaNoticeSite"
            class="welcome-dep-overlay"
            role="alertdialog"
            aria-modal="true"
            :aria-label="t('welcomeMediaDepTitle')"
            @click.self="cancelMediaNotice"
          >
            <div class="welcome-dep-dialog">
              <div class="welcome-dep-head">
                <SiteIcon :site="mediaNoticeSite" />
                <div class="welcome-dep-title">
                  <h3>{{ t('welcomeMediaDepTitle') }}</h3>
                  <span>{{
                    language === 'zh-CN' ? mediaNoticeSite.nameZh : mediaNoticeSite.name
                  }}</span>
                </div>
              </div>
              <p class="welcome-dep-copy">
                {{
                  t('welcomeMediaDepBody', {
                    site: language === 'zh-CN' ? mediaNoticeSite.nameZh : mediaNoticeSite.name,
                  })
                }}
              </p>
              <div class="welcome-dep-actions">
                <button class="welcome-quiet" type="button" @click="cancelMediaNotice">
                  {{ t('welcomeMediaDepCancel') }}
                </button>
                <button class="welcome-next" type="button" @click="confirmMediaNotice">
                  {{ t('welcomeMediaDepKeep') }}
                </button>
              </div>
            </div>
          </div>
        </Transition>
        <button
          v-if="!followsReducedMotion"
          class="welcome-motion-toggle"
          :inert="!!mediaNoticeSite"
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
