<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { callManagement } from '@/common/management-client';
import { useI18n } from '@/common/i18n';
import CategoryGlyph from './CategoryGlyph.vue';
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

const { t } = useI18n();
const dialog = ref<HTMLElement>();
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const followsReducedMotion = ref(reducedMotion.matches);
const backgroundPaused = ref(false);
const direction = ref<'forward' | 'backward'>('forward');
const step = ref(1);
const pinState = ref<'checking' | 'pinned' | 'unpinned'>('checking');
const doctorState = ref<'idle' | 'running' | 'ok' | 'error'>('idle');
const starterMode = ref<'pure' | 'starter'>('pure');
const mirrorEnabled = ref(false);
const finishing = ref(false);
const dismissing = ref(false);
const finishError = ref('');
const setupCopied = ref(false);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
let pinTimer: ReturnType<typeof setInterval> | undefined;

const starterPluginIds = [
  'github-repo-search',
  'x-search-thread',
  'bilibili-popular-videos',
  'reddit-subreddit-posts',
  'mdn-search',
  'arxiv-paper-search',
] as const;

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
const starterCategories = ['social', 'code', 'video', 'community', 'research'] as const;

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

async function applyStarterPack() {
  if (starterMode.value !== 'starter') return;
  try {
    const current = await callManagement<{
      plugins: Array<{ id: string; installed: boolean }>;
    }>('marketplace_list');
    if (!current.ok || !current.data) return;
    const installed = new Set(
      current.data.plugins.filter((plugin) => plugin.installed).map((plugin) => plugin.id),
    );
    for (const id of starterPluginIds) {
      if (!installed.has(id)) {
        await callManagement('marketplace_install', { id });
      }
    }
  } catch {
    // A starter pack is best-effort; the user can install plugins from the marketplace.
  }
}

async function finishSetup() {
  if (finishing.value || dismissing.value) return;
  finishing.value = true;
  finishError.value = '';
  try {
    const response = await callManagement('preferences_set', {
      pureCore: starterMode.value === 'pure',
      mirrorEnabled: mirrorEnabled.value,
    });
    if (!response.ok) {
      finishError.value = response.error ?? t('managementFailed');
      return;
    }
    await chrome.storage.local.set({
      welcomeCompleted: true,
      welcomeAutoOpened: true,
      welcomeStarterMode: starterMode.value,
    });
    emit('close');
    await applyStarterPack();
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
  direction.value = offset > 0 ? 'forward' : 'backward';
  step.value += offset;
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

async function loadStarterMode() {
  try {
    const values = await chrome.storage.local.get(['welcomeStarterMode']);
    if (values.welcomeStarterMode) {
      starterMode.value = values.welcomeStarterMode === 'starter' ? 'starter' : 'pure';
    }
  } catch {
    // The default remains available when local storage cannot be read.
  }
}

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
      void loadStarterMode();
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
        <section class="welcome-sheet">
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

          <div class="welcome-scenes" :data-direction="direction">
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
                <div class="welcome-choices" role="group" :aria-label="t('welcomeStep3Title')">
                  <button
                    class="welcome-choice"
                    type="button"
                    :aria-pressed="starterMode === 'pure'"
                    :disabled="finishing"
                    @click="starterMode = 'pure'"
                  >
                    <div class="choice-top">
                      <span class="choice-glyph blue" aria-hidden="true"><i-lucide-shield /></span>
                      <span class="choice-radio" aria-hidden="true"><i-lucide-check /></span>
                    </div>
                    <strong>{{ t('pureCore') }}</strong>
                    <span class="choice-pill">{{ t('pureCoreBadge') }}</span>
                  </button>
                  <button
                    class="welcome-choice"
                    type="button"
                    :aria-pressed="starterMode === 'starter'"
                    :disabled="finishing"
                    @click="starterMode = 'starter'"
                  >
                    <div class="choice-top">
                      <span class="choice-glyph purple" aria-hidden="true"><i-lucide-box /></span>
                      <span class="choice-radio" aria-hidden="true"><i-lucide-check /></span>
                    </div>
                    <strong>{{ t('starterPack') }}</strong>
                    <span class="choice-app-fan" aria-hidden="true">
                      <CategoryGlyph
                        v-for="category in starterCategories"
                        :key="category"
                        class="icon-tile"
                        :category="category"
                      />
                    </span>
                    <span class="choice-pill">{{ t('starterPluginsBadge') }}</span>
                  </button>
                </div>
                <label class="welcome-mirror">
                  <span class="welcome-mirror-label">
                    <span class="icon-tile accent" aria-hidden="true"><i-lucide-zap /></span>
                    <span>{{ t('chinaMirror') }}</span>
                  </span>
                  <input
                    v-model="mirrorEnabled"
                    type="checkbox"
                    role="switch"
                    :disabled="finishing"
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
              :disabled="finishing"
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
