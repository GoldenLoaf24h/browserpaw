<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { OverviewCanvasSlotView, WorkflowStepView } from 'chrome-mcp-shared';
import { isSearchProviderReady, useOptionsCenterContext } from '../composables/useOptionsCenter';
import { resolveSiteTint } from '../site-color';
import {
  boardKey,
  teamScenes,
  teamSources,
  buildBoardCards,
  cardGroupKey,
  isProtectedBoardCard,
  pickBoardCover,
  restoreBoardSlots,
  rotateBoardSlots,
  siteBoardCard,
  type BoardCard,
  type BoardGuide,
} from '../board-items';
import BoardActors from './BoardActors.vue';
import BoardPreview from './BoardPreview.vue';
import SiteIcon from './SiteIcon.vue';

const {
  t,
  language,
  themePreference,
  openSitePolicyRules,
  overviewCanvas,
  overviewCanvasLoading,
  canvasUnsupported,
  overviewOffline: isOffline,
  overviewPanel,
  highlightedWorkflowId,
  searchCoreConfig,
  setProtectedCanvasTaskIds,
  focusCanvasTab,
  openOverviewPanel,
  allMarketplaceSites,
  selectMarketplaceView,
  selectTab,
  workflows,
  pinnedWorkflowId,
  workflowBusy,
  pinWorkflow,
  copyCliCommand,
  copiedCommand,
} = useOptionsCenterContext();
const board = ref<HTMLElement>();
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
const systemDark = ref(darkQuery.matches);
const isDark = computed(() =>
  themePreference.value === 'auto' ? systemDark.value : themePreference.value === 'dark',
);
function siteStyle(slot: BoardCard) {
  if (!slot.domain || slot.guide || slot.status === 'needs_handoff') return;
  const tint = resolveSiteTint(slot.domain, cardGroupKey(slot), isDark.value);
  return {
    '--tint': tint.accent,
    '--site-halo': tint.halo,
    '--site-border': tint.border,
    '--site-accent-soft': tint.accentSoft,
  };
}
const copyFailed = ref(false);
const paused = ref(false);
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
const quiet = ref(reduced.matches);
const hidden = ref(document.hidden);
const inView = ref(true);
const suspended = computed(
  () =>
    paused.value ||
    quiet.value ||
    hidden.value ||
    !inView.value ||
    isOffline.value ||
    !!overviewPanel.value,
);
const selectedKey = ref<string | null>(null);
const selectedEntry = ref<string | null>(null);
const overflowOpen = ref(false);
const overflowRef = ref<HTMLElement | null>(null);

const focusedTaskId = ref<string | null>(null);
const overflowTrigger = ref<HTMLButtonElement>();
const returnButton = ref<HTMLButtonElement>();
let selectionTrigger: HTMLElement | null = null;
let selectedSlotIndex: BoardCard['slotIndex'] | undefined;
const historyUnavailable = computed(() => overviewCanvas.value?.historyUnavailable === true);
const liveSlots = computed(() => overviewCanvas.value?.slots ?? []);
const rememberedCovers = ref(new Map<string, string>());
const rotatedKeys = ref<string[]>([]);
const guides = [...buildBoardCards([]), ...buildBoardCards([], null, true)];
const snapshotCards = computed(() =>
  buildBoardCards(liveSlots.value).map((card) =>
    pickBoardCover(card, rememberedCovers.value, selectedKey.value),
  ),
);
const slots = computed(() =>
  restoreBoardSlots(snapshotCards.value, guides, rotatedKeys.value, pinnedWorkflowId.value),
);
watch([snapshotCards, pinnedWorkflowId], () => {
  // A newly active task takes over its slot even after it finishes.
  if (rotatedKeys.value.some((key, i) => key !== cardGroupKey(slots.value[i]))) {
    rotatedKeys.value = slots.value.map(cardGroupKey);
  }
});
const displaced = computed(() => {
  const visible = new Set(slots.value.map(cardGroupKey));
  return snapshotCards.value.filter((card) => card.taskId && !visible.has(cardGroupKey(card)));
});
let copySeq = 0;
async function copyExample() {
  const text = example.value;
  if (!text) return;
  const seq = ++copySeq;
  const ok = await copyCliCommand(text);
  if (seq === copySeq && example.value === text) copyFailed.value = !ok;
}
watch(selectedKey, () => {
  copySeq++;
  copyFailed.value = false;
});
const extraTasks = computed(() => [
  ...(overviewCanvas.value?.extraTasks ?? []).map((item) =>
    pickBoardCover(siteBoardCard(item), rememberedCovers.value, selectedKey.value),
  ),
  ...displaced.value,
]);
const extraTaskCount = computed(
  () =>
    (overviewCanvas.value?.extraTaskCount ?? overviewCanvas.value?.extraTasks?.length ?? 0) +
    displaced.value.reduce((sum, card) => sum + (card.entries?.length ?? 1), 0),
);
const extraHandoffCount = computed(() => overviewCanvas.value?.extraHandoffCount ?? 0);
const mainSelection = computed(() =>
  slots.value.find((slot) => boardKey(slot) === selectedKey.value),
);
const overflowSelection = computed(() =>
  extraTasks.value.find((item) => item.taskId === selectedKey.value),
);
const selectedSlot = computed<BoardCard | undefined>(
  () => mainSelection.value || overflowSelection.value,
);
const detail = computed<BoardCard | undefined>(
  () =>
    selectedSlot.value?.entries?.find((entry) => entry.taskId === selectedEntry.value) ??
    selectedSlot.value,
);
const visibleCards = computed<BoardCard[]>(() => {
  const extra = overflowSelection.value;
  const current = detail.value;
  return slots.value.map((card, index) => {
    const slot = extra && index === 1 ? { ...extra, slotIndex: 1 as const } : card;
    if (current && current.taskId !== slot.taskId && boardKey(slot) === selectedKey.value) {
      return {
        ...current,
        slotIndex: slot.slotIndex,
        stackKey: selectedKey.value,
        entries: slot.entries,
      };
    }
    return slot;
  });
});
const selectedWorkflow = computed(() =>
  workflows.value.find((item) => item.id === selectedSlot.value?.workflowId),
);
const restrictedStepCount = computed(() => {
  const workflow = selectedWorkflow.value;
  return Math.max(
    workflow?.restrictedStepCount ?? 0,
    workflow?.steps.filter((step) => step.siteRestricted).length ?? 0,
  );
});
const loading = computed(() => overviewCanvasLoading.value && !overviewCanvas.value);
const hoveredSlot = ref<number>();
const focusedSlot = ref<number>();
const liftedSlot = computed(() =>
  selectedKey.value || quiet.value ? undefined : (hoveredSlot.value ?? focusedSlot.value),
);
function focusSlot(slot: BoardCard, event: FocusEvent) {
  focusedTaskId.value = slot.taskId ?? null;
  if ((event.currentTarget as HTMLElement).matches(':focus-visible')) {
    focusedSlot.value = slot.slotIndex;
  }
}
function blurSlot() {
  focusedTaskId.value = null;
  focusedSlot.value = undefined;
}
const providerIcons = computed(() =>
  (searchCoreConfig.value?.providers ?? [])
    .filter(isSearchProviderReady)
    .slice(0, 3)
    .map((source) => source.provider),
);
const examples = ['bing', 'duckduckgo', 'yahoo_jp'];
const lastSyncedLabel = computed(() => {
  const ts = overviewCanvas.value?.lastSyncedAt || overviewCanvas.value?.updatedAt;
  if (!ts) return '';
  const parsed = Date.parse(ts);
  if (!Number.isFinite(parsed)) return '';
  const formatted = new Intl.DateTimeFormat(language.value, {
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(parsed));
  return t('canvasLastSynced', { time: formatted });
});
const commands = {
  search: 'browserpaw websearch "TypeScript generics" --site typescriptlang.org --limit 5',
  extract: 'browserpaw webfetch "https://docs.python.org/3/tutorial/" --crawl 3 --depth 1',
};
const guideInfo = computed(() => ({
  team: {
    title: t('boardTeamName'),
    name: t('boardSample'),
    tip: t('boardTeamTip'),
    headline: t('boardTeamTitle'),
    body: t('boardTeamBody'),
  },
  search: {
    title: 'WebSearch',
    name: t('boardSearch'),
    tip: t('boardWebTip'),
    headline: t('boardSearchTitle'),
    body: t('boardSearchBody'),
  },
  extract: {
    title: 'WebFetch',
    name: t('boardExtract'),
    tip: t('boardDocTip'),
    headline: t('boardExtractTitle'),
    body: t('boardExtractBody'),
  },
  workflow: {
    title: t('workflowCardTitleShort'),
    name: t('workflowCardTitleShort'),
    tip: t('boardFlowTip'),
    headline: t('boardFlowTitle'),
    body: t('boardFlowBody'),
  },
  gateway: {
    title: t('gatewayCardTitleShort'),
    name: t('gatewayCardTitleShort'),
    tip: t('boardGateTip'),
    headline: t('boardGateTitle'),
    body: t('boardGateBody'),
  },
}));
const guide = computed(() => selectedSlot.value?.guide);
const walkthrough = {
  team: ['boardCode', 'boardReference', 'boardResearch', 'boardOutline'],
  search: ['boardQuery', 'boardGroup', 'boardCite'],
  extract: ['boardOpen', 'boardFollow', 'boardRead'],
  workflow: ['boardOpen', 'boardRead', 'boardSummarize'],
  gateway: ['boardConnect', 'boardGrant', 'boardCall'],
} as const;
const teamNarration = [
  'boardTeamBody',
  'boardTeamDocs',
  'boardTeamPapers',
  'boardTeamDraft',
] as const;
const teamExamples = computed(() =>
  teamSources.filter((source) =>
    allMarketplaceSites.value.some((site) => site.key === source.domain),
  ),
);
const playingGuide = computed(
  () =>
    guide.value ??
    (!selectedKey.value && visibleCards.value.some((slot) => slot.guide === 'team')
      ? 'team'
      : null),
);
const demoFrame = ref(0);
const canSwap = computed(() =>
  slots.value.some((card) => !isProtectedBoardCard(card, pinnedWorkflowId.value)),
);
const rotationPaused = computed(
  () =>
    suspended.value ||
    loading.value ||
    hoveredSlot.value !== undefined ||
    focusedSlot.value !== undefined ||
    !!selectedKey.value ||
    overflowOpen.value ||
    !canSwap.value,
);
let rotationTimer: number | undefined;
let lastAutoRotatedSlot: number | undefined;
function scheduleRotation() {
  window.clearTimeout(rotationTimer);
  if (!rotationPaused.value) rotationTimer = window.setTimeout(() => rotate('auto'), 7_000);
}
function rotate(mode: 'manual' | 'auto') {
  if (selectedKey.value || loading.value || (mode === 'auto' && rotationPaused.value)) return;
  if (mode === 'manual') clearTransientInteraction();
  overflowOpen.value = false;
  const previousKeys = slots.value.map(cardGroupKey);
  const nextKeys = rotateBoardSlots(slots.value, [...snapshotCards.value, ...guides], {
    mode,
    pinnedWorkflowId: pinnedWorkflowId.value,
    lastSlotIndex: mode === 'auto' ? lastAutoRotatedSlot : undefined,
  }).map(cardGroupKey);
  if (mode === 'auto') {
    const changedIndex = nextKeys.findIndex((key, index) => key !== previousKeys[index]);
    lastAutoRotatedSlot = changedIndex >= 0 ? changedIndex : undefined;
  } else {
    lastAutoRotatedSlot = undefined;
  }
  rotatedKeys.value = nextKeys;
  scheduleRotation();
}
watch(rotationPaused, scheduleRotation);
const chapterRestart = ref(0);
const stillChapter = ref(false);
let frameRemaining: number | undefined;
const chapter = computed(() =>
  playingGuide.value === 'team' ? teamScenes[demoFrame.value].chapter : demoFrame.value,
);
function seekChapter(index: number) {
  const start =
    guide.value === 'team' ? teamScenes.findIndex((scene) => scene.chapter === index) : index;
  if (start < 0) return;
  stillChapter.value = paused.value;
  demoFrame.value = start;
  chapterRestart.value++;
}
watch(
  playingGuide,
  () => {
    demoFrame.value = 0;
    stillChapter.value = paused.value;
  },
  { flush: 'sync' },
);
watch(
  [playingGuide, demoFrame, suspended, loading, chapterRestart],
  ([active, frame, pausedNow, isLoading, restart], previous, onCleanup) => {
    if (active !== previous[0] || frame !== previous[1] || restart !== previous[4]) {
      frameRemaining = undefined;
    }
    if (!active || pausedNow || isLoading) return;
    stillChapter.value = false;
    const duration = active === 'team' ? teamScenes[frame].duration : 2450;
    const frames = active === 'team' ? teamScenes.length : walkthrough[active].length;
    const delay = frameRemaining ?? duration;
    const deadline = performance.now() + delay;
    const timer = window.setTimeout(() => {
      demoFrame.value = (frame + 1) % frames;
    }, delay);
    onCleanup(() => {
      window.clearTimeout(timer);
      frameRemaining = Math.max(0, deadline - performance.now());
    });
  },
  { immediate: true },
);
const example = computed(() =>
  guide.value === 'search' || guide.value === 'extract' ? commands[guide.value] : '',
);
const recent = computed(() => selectedSlot.value?.entries ?? []);
const entryIndex = computed(() =>
  recent.value.findIndex((entry) => entry.taskId === detail.value?.taskId),
);
let previousEntry: string | undefined;
function pick(taskId?: string) {
  if (!taskId || !detail.value || detail.value.taskId === taskId) return;
  previousEntry = detail.value.taskId;
  selectedEntry.value = taskId;
}
function switchTask(event: KeyboardEvent) {
  const { key } = event;
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
  event.preventDefault();
  const count = recent.value.length;
  const index =
    key === 'Home'
      ? 0
      : key === 'End'
        ? count - 1
        : (entryIndex.value + (key === 'ArrowLeft' ? -1 : 1) + count) % count;
  const buttons = (event.currentTarget as HTMLElement).querySelectorAll('button');
  pick(recent.value[index].taskId);
  buttons[index]?.focus();
}
function deckSheets(slot: BoardCard) {
  if (!slot.entries?.length) return [slot];
  const behind = slot.entries.filter((entry) => entry.taskId !== slot.taskId);
  // Keep the outgoing sheet mounted even when selecting deep history.
  if (boardKey(slot) === selectedKey.value && previousEntry) {
    const previous = behind.findIndex((entry) => entry.taskId === previousEntry);
    if (previous > 1) behind[1] = behind[previous];
  }
  return [slot, ...behind.slice(0, 2)];
}
const pinInOverflow = computed(
  () =>
    pinnedWorkflowId.value &&
    extraTasks.value.some((item) => item.workflowId === pinnedWorkflowId.value),
);
function isPinned(card: BoardCard) {
  return !!card.workflowId && card.workflowId === pinnedWorkflowId.value;
}
const hasHandoff = computed(
  () =>
    extraHandoffCount.value > 0 ||
    liveSlots.value.some(
      (item) =>
        item.status === 'needs_handoff' ||
        item.stackedTasks?.some((member) => member.status === 'needs_handoff'),
    ),
);
function selectFeature(key: BoardGuide, event: Event) {
  if (key === 'team' || key === 'extract') selectMarketplaceView('discover');
  else if (key === 'workflow') selectTab('learning');
  else openOverviewPanel(key === 'gateway' ? 'gateway' : 'sources', event.currentTarget);
}
function describeStep(step: WorkflowStepView) {
  switch (step.status) {
    case 'completed':
      return t('canvasSlotDone');
    case 'failed':
      return t('canvasSlotFailed');
    case 'running':
      return t('workflowStatusRunning');
    case 'blocked':
      return t('workflowStatusBlocked');
    case 'skipped':
      return t('boardStepSkipped');
    default:
      return t('boardStepPending');
  }
}
watch([selectedSlot, extraTasks], () => {
  if (selectedKey.value && !selectedSlot.value) clearSelection();
  if (!extraTasks.value.length) overflowOpen.value = false;
  if (focusedTaskId.value && !slots.value.some((item) => item.taskId === focusedTaskId.value))
    focusedTaskId.value = null;
});
watch(
  [detail, focusedTaskId],
  ([selected, focused]) => {
    setProtectedCanvasTaskIds(
      [selectedSlot.value?.taskId, selected?.taskId, focused].filter((id): id is string =>
        Boolean(id),
      ),
    );
  },
  { flush: 'sync' },
);
watch(
  () => overviewCanvas.value?.profileScope,
  () => {
    rotatedKeys.value = [];
    rememberedCovers.value.clear();
    selectedKey.value = null;
    selectedEntry.value = null;
    focusedTaskId.value = null;
    overflowOpen.value = false;
    scheduleRotation();
  },
);
watch(hasHandoff, (needsHelp) => {
  if (needsHelp && guide.value) clearSelection();
});
watch(overviewPanel, (panel) => {
  if (panel) overflowOpen.value = false;
});
function slotSummary(slot: OverviewCanvasSlotView) {
  if (!slot.workflowId) return slot.summary;
  const workflow = overviewCanvas.value?.workflows.find((item) => item.id === slot.workflowId);
  if (workflow?.collectedCount !== undefined)
    return t('workflowCollected', { count: workflow.collectedCount });
  return statusText(slot);
}
function isSite(host: string, site: string) {
  return host === site || host.endsWith(`.${site}`);
}

function safeDomainTitle(slot: OverviewCanvasSlotView): string {
  const domain = (slot.domain || '').replace(/^www\./, '').toLowerCase();
  if (slot.rootKind === 'local' && slot.category === 'search') return 'WebSearch';
  if (slot.rootKind === 'local' && slot.category === 'extract') return 'WebFetch';
  if (isSite(domain, 'xiaohongshu.com') || isSite(domain, 'xhslink.com'))
    return language.value.startsWith('zh') ? '小红书' : 'Xiaohongshu';
  if (isSite(domain, 'x.com') || isSite(domain, 'twitter.com')) return 'X';
  if (isSite(domain, 'github.com')) return 'GitHub';
  if (isSite(domain, 'bilibili.com')) return 'Bilibili';
  if (isSite(domain, 'youtube.com')) return 'YouTube';
  if (isSite(domain, 'reddit.com')) return 'Reddit';
  return slot.domain?.replace(/^www\./, '') || slot.title || t('canvasLocalCall');
}

function statusText(slot: OverviewCanvasSlotView): string {
  if (isOffline.value && ['running', 'needs_handoff', 'blocked'].includes(slot.status))
    return t('gatewayBadgeOffline');
  switch (slot.status) {
    case 'needs_handoff':
      return t('canvasSlotHandoff');
    case 'blocked':
      return t('canvasSlotBlocked');
    case 'running':
      return t('canvasSlotRunning');
    case 'completed':
      return t('canvasSlotDone');
    case 'failed':
      return t('canvasSlotFailed');
    case 'cancelled':
      return t('canvasSlotCancelled');
    default:
      return t('canvasSlotIdle');
  }
}

function activityText(slot: OverviewCanvasSlotView): string {
  if (!slot.isLive || isOffline.value) return slotSummary(slot) || statusText(slot);
  switch (slot.handoffReason?.replace(/_required$/, '')) {
    case 'login':
      return t('canvasStateLogin');
    case 'verify':
    case 'verification':
      return t('canvasVerify');
    case 'choose':
    case 'choice':
      return t('canvasChoose');
    case 'confirm':
    case 'confirmation':
      return t('canvasConfirm');
  }
  if (slot.status === 'needs_handoff') return t('canvasSlotHandoff');
  if (slot.actionLabel && slot.rootKind !== 'task') return slot.actionLabel;
  switch (slot.actorPhase) {
    case 'reading':
      return t('canvasPhaseReading');
    case 'acting':
      return t('canvasPhaseActing');
    case 'thinking':
      return t('canvasPhaseThinking');
    case 'waiting':
      return t('canvasPhaseWaiting');
    case 'question':
      return t('canvasPhaseQuestion');
    case 'retrying':
      return t('canvasPhaseRetrying');
    case 'error':
      return t('canvasPhaseError');
    default:
      return slot.actionLabel || statusText(slot);
  }
}

function relativeTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (diffMin < 1) return language.value.startsWith('zh') ? '刚刚' : 'just now';
  if (diffMin < 60)
    return language.value.startsWith('zh') ? `${diffMin} 分钟前` : `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return language.value.startsWith('zh') ? `${diffHr} 小时前` : `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  return language.value.startsWith('zh') ? `${diffDay} 天前` : `${diffDay}d ago`;
}
function cardTitle(slot: BoardCard) {
  return slot.guide
    ? guideInfo.value[slot.guide].title
    : slot.workflowId
      ? slot.title || t('workflowCardTitleShort')
      : safeDomainTitle(slot);
}
function cardLabel(slot: BoardCard) {
  if (slot.guide) return guideInfo.value[slot.guide].name;
  if (slot.rootKind === 'local')
    return slot.category === 'search' ? t('boardSearch') : t('boardExtract');
  return slot.title || safeDomainTitle(slot);
}
function resultLabel(slot: OverviewCanvasSlotView) {
  if (slot.status !== 'completed' || slot.rootKind !== 'local' || slot.resultCount === undefined)
    return '';
  return t(slot.category === 'search' ? 'boardHitCount' : 'boardPageCount', {
    count: slot.resultCount,
  });
}
function entryLabel(entry: OverviewCanvasSlotView, index: number) {
  if (entry.rootKind !== 'task')
    return (
      resultLabel(entry) ||
      t('boardHistoryPosition', { index: index + 1, count: recent.value.length })
    );
  const name = entry.title && entry.title !== entry.domain ? entry.title : entry.actionLabel;
  return name || t('boardTaskNumber', { index: index + 1 });
}
function cardStatus(slot: BoardCard) {
  if (slot.guide) return guideInfo.value[slot.guide].tip;
  const count = slot.entries?.length ?? 0;
  const summary =
    count > 1
      ? t(
          slot.rootKind === 'task'
            ? 'boardSiteStack'
            : slot.category === 'search'
              ? 'boardStack'
              : 'boardReads',
          { count },
        )
      : slot.isLive
        ? activityText(slot)
        : resultLabel(slot) || statusText(slot);
  return [
    summary,
    slot.isLive ? '' : relativeTime(slot.relativeTimeAt || slot.finishedAt || slot.updatedAt),
  ]
    .filter(Boolean)
    .join(' · ');
}
function timestamp(slot: OverviewCanvasSlotView) {
  const stamp = Date.parse(slot.relativeTimeAt || slot.finishedAt || slot.updatedAt || '');
  if (!Number.isFinite(stamp)) return '';
  return new Intl.DateTimeFormat(language.value, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(stamp);
}
function hasCursor(slot: BoardCard) {
  return (
    slot.guide === 'team' ||
    (slot.isLive && !isOffline.value && !!(slot.actors?.length || slot.actorLabel))
  );
}
function showDetails(slot: BoardCard, trigger?: HTMLElement) {
  if (selectedKey.value === boardKey(slot)) {
    clearSelection();
    return;
  }
  selectionTrigger = trigger ?? null;
  selectedSlotIndex = slot.slotIndex;
  hoveredSlot.value = undefined;
  previousEntry = undefined;
  selectedEntry.value = null;
  selectedKey.value = boardKey(slot);
  overflowOpen.value = false;
  void nextTick(() => {
    const choice = board.value?.querySelector<HTMLButtonElement>(
      '.bp-log-list [aria-pressed="true"]',
    );
    (choice ?? returnButton.value)?.focus({ preventScroll: true });
  });
}
function selectExtraTask(item: OverviewCanvasSlotView) {
  showDetails(item, overflowTrigger.value);
}
function clearSelection() {
  if (selectedSlot.value?.entries?.length && detail.value?.taskId) {
    rememberedCovers.value.set(cardGroupKey(selectedSlot.value), detail.value.taskId);
  }
  selectedKey.value = null;
  selectedEntry.value = null;
  hoveredSlot.value = undefined;
  const trigger = selectionTrigger;
  const index = selectedSlotIndex;
  selectionTrigger = null;
  selectedSlotIndex = undefined;
  void nextTick(() => {
    if (selectedKey.value) return;
    const target = trigger?.isConnected
      ? trigger
      : board.value?.querySelector<HTMLButtonElement>(
          `.bp-float[data-slot="${index}"] .bp-slot-btn`,
        );
    target?.focus({ preventScroll: true });
  });
}
function handleDocumentClick(event: MouseEvent) {
  if (!overflowOpen.value || !overflowRef.value) return;
  if (!overflowRef.value.contains(event.target as Node)) {
    overflowOpen.value = false;
  }
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && !overviewPanel.value && !event.defaultPrevented) {
    if (overflowOpen.value) {
      event.preventDefault();
      overflowOpen.value = false;
      overflowTrigger.value?.focus();
    } else if (selectedKey.value) {
      event.preventDefault();
      clearSelection();
    }
  }
}
const flights = new WeakMap<HTMLElement, Animation>();
const sheetAnims = new WeakMap<HTMLElement, Animation>();
const smooth = 'cubic-bezier(.22,.83,.2,1)';
const slowIn = 'cubic-bezier(.36,.02,.18,1)';
let drawSeq = 0;
let flightSeq = 0;
function animate(
  motions: WeakMap<HTMLElement, Animation>,
  element: HTMLElement,
  frames: Parameters<HTMLElement['animate']>[0],
  duration: number,
  easing: string,
) {
  if (!element.animate) return;
  const motion = element.animate(frames, { duration, easing, fill: 'backwards' });
  motions.set(element, motion);
  motion.onfinish = motion.oncancel = () => {
    if (motions.get(element) === motion) motions.delete(element);
  };
}
function stopFlights() {
  drawSeq++;
  flightSeq++;
  board.value?.querySelectorAll<HTMLElement>('.bp-float, .bp-sheet').forEach((element) => {
    flights.get(element)?.cancel();
    sheetAnims.get(element)?.cancel();
  });
}
function pose(x: number, y: number, angle: number, scale: number) {
  return `translate3d(${x}%, ${y}%, 0) rotate(${angle}deg) scale(${scale})`;
}
const poses = {
  rest: [pose(0, 0, 0, 1), pose(1, -4, 3.1, 0.982), pose(4, -8, 6, 0.955)],
  lifted: [pose(0, 0, 0, 1), pose(-8, -10, -7, 0.984), pose(9, -16, 8, 0.952)],
  open: [pose(-1, 8, -2.6, 1), pose(-21, -13, -14, 0.935), pose(20, -18, 11, 0.902)],
};
function sheetStyle(slot: BoardCard, rank: number) {
  const state =
    boardKey(slot) === selectedKey.value && (slot.entries?.length ?? 0) > 1
      ? 'open'
      : slot.slotIndex === liftedSlot.value
        ? 'lifted'
        : 'rest';
  return { transform: poses[state][rank], zIndex: String(8 - rank * 2) };
}
watch([selectedKey, selectedEntry, liftedSlot], async ([key, entry], [oldKey, oldEntry]) => {
  const seq = ++drawSeq;
  if (!board.value || quiet.value || hidden.value || overviewPanel.value) return;
  const draw = !!key && key === oldKey && !!entry && entry !== oldEntry;
  const hover = key === oldKey && !draw;
  const sheets = Array.from(board.value.querySelectorAll<HTMLElement>('.bp-sheet'));
  // Snapshot every live transform before cancelling any interrupted draw.
  const starts = new Map(
    sheets.map((sheet) => {
      const { transform, zIndex } = getComputedStyle(sheet);
      return [sheet, { transform, zIndex }];
    }),
  );
  const side = sheets.some((sheet) => sheet.dataset.entry === entry && sheet.dataset.rank === '1')
    ? -1
    : 1;
  for (const sheet of sheets) sheetAnims.get(sheet)?.cancel();
  await nextTick();
  if (seq !== drawSeq || !board.value || quiet.value || hidden.value || overviewPanel.value) return;
  const tight = board.value.clientWidth <= 585;
  board.value.querySelectorAll<HTMLElement>('.bp-sheet').forEach((sheet) => {
    const start = starts.get(sheet);
    const { transform, zIndex } = sheet.style;
    const end = { transform, zIndex };
    const rising = sheet.dataset.entry === entry;
    if (draw && (rising || sheet.dataset.entry === previousEntry)) {
      const pass = rising ? side : -side;
      const lift = pose(
        pass * (tight ? 34 : 44),
        rising ? -9 : 13,
        pass * (rising ? 12 : 8),
        rising ? 0.867 : 0.84,
      );
      const hold = rising ? '7' : '10';
      const overflow = rising ? '11' : '5';
      animate(
        sheetAnims,
        sheet,
        [
          {
            transform: start?.transform ?? poses.open[2],
            zIndex: hold,
            easing: 'cubic-bezier(.27,0,.5,1)',
          },
          { transform: lift, zIndex: hold, offset: 0.38 },
          {
            transform: lift,
            zIndex: overflow,
            offset: 0.386,
            easing: 'cubic-bezier(.13,.76,.21,1.075)',
          },
          end,
        ],
        560,
        'linear',
      );
    } else if (start && (!draw || sheet.closest('.is-selected'))) {
      animate(
        sheetAnims,
        sheet,
        [{ transform: start.transform, zIndex: start.zIndex }, end],
        hover ? 420 : draw ? 560 : 580,
        hover ? smooth : slowIn,
      );
    }
  });
});
function cardPose(card: HTMLElement) {
  const box = card.getBoundingClientRect();
  const matrix = new DOMMatrixReadOnly(getComputedStyle(card).transform);
  return {
    left: box.left + box.width / 2,
    top: box.top + box.height / 2,
    width: card.offsetWidth * Math.hypot(matrix.a, matrix.b),
    angle: (Math.atan2(matrix.b, matrix.a) * 180) / Math.PI,
  };
}
watch(selectedKey, async (next) => {
  if (!board.value || quiet.value || hidden.value || overviewPanel.value) return;
  const cards = Array.from(board.value.querySelectorAll<HTMLElement>('.bp-float'));
  const seq = ++flightSeq;
  const poses = cards.map(cardPose);
  for (const card of cards) flights.get(card)?.cancel();
  await nextTick();
  if (
    seq !== flightSeq ||
    !board.value ||
    selectedKey.value !== next ||
    quiet.value ||
    hidden.value ||
    overviewPanel.value
  )
    return;
  const targets = cards.map(cardPose);
  cards.forEach((card, index) => {
    const from = poses[index];
    const to = targets[index];
    if (!to.width || !from.width) return;
    const deltaX = from.left - to.left;
    const deltaY = from.top - to.top;
    const distance = Math.hypot(deltaX, deltaY);
    if (distance < 0.5 && Math.abs(from.width - to.width) < 1) return;
    const muted = card.classList.contains('is-muted');
    const points = Array.from({ length: 13 }, (_, step) => {
      const fraction = step / 12;
      const rest = 1 - fraction;
      const arc = 4 * fraction * rest;
      const left = deltaX * rest;
      const top = deltaY * rest - Math.min(distance * 0.155, 40) * arc;
      const turn = from.angle * rest + to.angle * fraction + (muted ? 1.4 : -1.8) * arc;
      const scale = (from.width / to.width) * rest + fraction + 0.028 * arc;
      return {
        transform: `translate3d(calc(-50% + ${left}px),calc(-50% + ${top}px),0) rotate(${turn}deg) scale(${scale})`,
      };
    });
    animate(flights, card, points, muted ? 320 : next ? 530 : 495, 'cubic-bezier(.32,.016,.14,1)');
  });
});
watch([quiet, hidden, overviewPanel], () => {
  if (quiet.value || hidden.value || overviewPanel.value) stopFlights();
});
function updateVisibility() {
  quiet.value = reduced.matches;
  hidden.value = document.hidden;
  systemDark.value = darkQuery.matches;
  if (hidden.value) clearTransientInteraction();
}
function clearTransientInteraction() {
  hoveredSlot.value = undefined;
  focusedSlot.value = undefined;
}
watch([inView, overviewPanel], ([isInView, panel]) => {
  if (!isInView || panel) clearTransientInteraction();
});
let visibilityObserver: IntersectionObserver | undefined;
onMounted(() => {
  if (board.value && typeof IntersectionObserver !== 'undefined') {
    visibilityObserver = new IntersectionObserver((entries) => {
      const latest = entries[entries.length - 1];
      if (latest) inView.value = latest.isIntersecting;
    });
    visibilityObserver.observe(board.value);
  }
  scheduleRotation();
  darkQuery.addEventListener('change', updateVisibility);
  reduced.addEventListener('change', updateVisibility);
  document.addEventListener('visibilitychange', updateVisibility);
  document.addEventListener('click', handleDocumentClick);
  window.addEventListener('keydown', handleKeydown);
  window.addEventListener('blur', clearTransientInteraction);
});
onBeforeUnmount(() => {
  window.clearTimeout(rotationTimer);
  visibilityObserver?.disconnect();
  darkQuery.removeEventListener('change', updateVisibility);
  reduced.removeEventListener('change', updateVisibility);
  document.removeEventListener('visibilitychange', updateVisibility);
  document.removeEventListener('click', handleDocumentClick);
  window.removeEventListener('keydown', handleKeydown);
  window.removeEventListener('blur', clearTransientInteraction);
  stopFlights();
  setProtectedCanvasTaskIds([]);
});
</script>

<template>
  <section
    ref="board"
    class="bp-canvas"
    :class="{
      'is-zoom': !!selectedSlot,
      'is-offline': isOffline,
      'is-paused': suspended,
      'is-loading': loading,
    }"
    :aria-label="t('canvasTitle')"
    :aria-busy="loading"
  >
    <span class="bp-mark bp-mark-a" aria-hidden="true">+</span>
    <span class="bp-mark bp-mark-b" aria-hidden="true">+</span>
    <button
      v-if="!selectedSlot && !loading"
      type="button"
      class="bp-chip bp-swap"
      :title="t('boardSwapBatchHint')"
      :disabled="!canSwap"
      @click="rotate('manual')"
    >
      <i-lucide-refresh-cw aria-hidden="true" />{{ t('boardSwapBatch') }}
    </button>
    <div
      v-show="!selectedSlot"
      v-if="extraTaskCount > 0"
      ref="overflowRef"
      class="bp-overflow-wrap"
    >
      <button
        type="button"
        ref="overflowTrigger"
        class="bp-overflow-pill"
        :aria-expanded="overflowOpen"
        @click="overflowOpen = !overflowOpen"
      >
        <i-lucide-pin v-if="pinInOverflow" :aria-label="t('workflowPinned')" />
        <span>{{ t('canvasExtraTasks', { count: extraTaskCount }) }}</span>
        <em v-if="extraHandoffCount > 0" class="bp-overflow-wait">
          {{ t('canvasExtraHandoff', { count: extraHandoffCount }) }}
        </em>
      </button>
      <div
        v-if="overflowOpen"
        class="bp-overflow-pop"
        role="region"
        :aria-label="t('canvasExtraTitle')"
      >
        <div class="bp-overflow-head">{{ t('canvasExtraTitle') }}</div>
        <ul>
          <li v-for="item in extraTasks" :key="item.taskId || item.slotIndex">
            <button type="button" class="bp-overflow-item" @click="selectExtraTask(item)">
              <span class="bp-overflow-dot" :data-status="item.status"></span>
              <span class="bp-overflow-copy">
                <strong>{{ item.title || safeDomainTitle(item) }}</strong>
                <small
                  >{{
                    item.entries?.length
                      ? cardStatus(item)
                      : isPinned(item)
                        ? t('boardPinned')
                        : statusText(item)
                  }}<template v-if="item.actorLabel"> · {{ item.actorLabel }}</template></small
                >
              </span>
            </button>
          </li>
        </ul>
      </div>
    </div>
    <div class="bp-space" @pointerleave="hoveredSlot = undefined">
      <div
        v-for="slot in visibleCards"
        :key="slot.slotIndex"
        class="bp-float"
        :class="{
          'is-selected': boardKey(slot) === selectedKey,
          'is-muted': selectedSlot && boardKey(slot) !== selectedKey,
          'is-linked': !!highlightedWorkflowId && slot.workflowId === highlightedWorkflowId,
          'is-live': slot.isLive && !isOffline,
          'has-cursor': hasCursor(slot),
          'is-stack': (slot.entries?.length ?? 0) > 1,
          'is-lifted': slot.slotIndex === liftedSlot,
        }"
        :style="siteStyle(slot)"
        @pointerenter="hoveredSlot = $event.pointerType === 'touch' ? undefined : slot.slotIndex"
        @pointerleave="hoveredSlot = undefined"
        @pointercancel="hoveredSlot = undefined"
        :data-slot="slot.slotIndex"
        :data-task-id="slot.taskId"
        :data-guide="slot.guide"
        :data-kind="slot.workflowId ? 'workflow' : slot.category"
        :data-status="slot.status"
        :inert="loading || (!!selectedSlot && boardKey(slot) !== selectedKey)"
      >
        <button
          type="button"
          class="bp-slot-btn"
          :aria-expanded="boardKey(slot) === selectedKey"
          :aria-label="
            [
              slot.guide ? t(slot.guide === 'team' ? 'boardSample' : 'boardGuide') : null,
              cardTitle(slot),
              cardStatus(slot),
              isPinned(slot) ? t('boardPinned') : null,
              boardKey(slot) === selectedKey ? t('canvasBackToOverview') : null,
            ]
              .filter(Boolean)
              .join(' · ')
          "
          :aria-controls="boardKey(slot) === selectedKey ? 'bp-board-details' : undefined"
          :inert="!!selectedSlot && (boardKey(slot) !== selectedKey || !!slot.entries?.length)"
          @focus="focusSlot(slot, $event)"
          @blur="blurSlot"
          @click="showDetails(slot, $event.currentTarget as HTMLElement)"
        ></button>
        <Transition :css="!quiet" name="bp-turn">
          <div :key="cardGroupKey(slot)" class="bp-sway">
            <div class="bp-deck">
              <button
                v-for="(entry, rank) in deckSheets(slot)"
                :key="entry.taskId ?? slot.guide"
                type="button"
                class="bp-sheet"
                :data-entry="entry.taskId"
                :data-rank="rank"
                :style="sheetStyle(slot, rank)"
                :inert="boardKey(slot) !== selectedKey || !slot.entries?.length"
                :aria-label="
                  [
                    slot.entries
                      ? entryLabel(entry, rank ? recent.indexOf(entry) : entryIndex)
                      : cardTitle(entry),
                    rank === 0 && boardKey(slot) === selectedKey ? t('canvasBackToOverview') : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')
                "
                :aria-pressed="rank === 0"
                @click="rank === 0 ? clearSelection() : pick(entry.taskId)"
              >
                <BoardPreview
                  :card="entry"
                  :title="cardTitle(entry)"
                  :pinned="isPinned(entry)"
                  :workflow="
                    entry.workflowId
                      ? workflows.find((item) => item.id === entry.workflowId)
                      : undefined
                  "
                  :providers="
                    slot.guide === 'search' && !providerIcons.length ? examples : providerIcons
                  "
                  :chapter="
                    slot.guide === 'team'
                      ? teamScenes[demoFrame].chapter
                      : slot.guide && guide === slot.guide
                        ? chapter
                        : undefined
                  "
                  :restart="chapterRestart"
                  :still="stillChapter || isOffline"
                  :data-pulse="entry.isLive && !isOffline ? '' : undefined"
                />
              </button>
            </div>
            <BoardActors
              v-if="hasCursor(slot)"
              :card="slot"
              :activity="activityText(slot)"
              :frame="slot.guide === 'team' ? demoFrame : 0"
              :restart="chapterRestart"
            />
            <span v-else class="bp-summary" aria-hidden="true">
              <strong>{{ cardLabel(slot) }}</strong>
              <span
                ><i-lucide-compass v-if="slot.guide" /><i-lucide-pin
                  v-else-if="isPinned(slot)"
                /><i-lucide-check v-else-if="slot.status === 'completed'" /><i-lucide-circle-alert
                  v-else-if="slot.status === 'failed' || slot.status === 'blocked'"
                /><i-lucide-clock v-else /><small>{{ cardStatus(slot) }}</small></span
              >
            </span>
          </div>
        </Transition>
      </div>
    </div>
    <Transition
      :css="!quiet"
      name="bp-detail"
      @before-leave="(element) => element.setAttribute('inert', '')"
    >
      <section
        v-if="selectedSlot && detail"
        id="bp-board-details"
        class="bp-notelet"
        :aria-label="guide ? guideInfo[guide].headline : t('boardDetail')"
      >
        <header class="bp-detail-top">
          <button type="button" class="bp-back" ref="returnButton" @click="clearSelection"
            ><i-lucide-arrow-left aria-hidden="true" />{{ t('canvasBackToOverview') }}</button
          >
          <span v-if="guide"
            ><i-lucide-compass aria-hidden="true" />{{
              t(guide === 'team' ? 'boardSample' : 'boardGuide')
            }}</span
          >
          <span v-else-if="isPinned(selectedSlot)"
            ><i-lucide-pin aria-hidden="true" />{{ t('boardPinned') }}</span
          >
          <span v-else>{{ t('boardDetail') }}</span>
        </header>
        <div class="bp-detail-body">
          <template v-if="guide">
            <h3>{{ guideInfo[guide].headline }}</h3>
            <div v-if="guide === 'team'" class="bp-narration">
              <p
                v-for="(line, index) in teamNarration"
                :key="line"
                :aria-hidden="index !== chapter"
                >{{ t(line) }}</p
              >
            </div>
            <p v-else>{{ guideInfo[guide].body }}</p>
            <div
              class="bp-chapters"
              role="group"
              :aria-label="t('boardPreviewSteps')"
              :data-parts="walkthrough[guide].length"
              :style="{
                '--chapter': chapter,
                '--parts': walkthrough[guide].length,
                '--chapter-x': chapter % 2,
                '--chapter-y': Math.floor(chapter / 2),
              }"
            >
              <button
                type="button"
                v-for="(label, index) in walkthrough[guide]"
                :key="label"
                :aria-pressed="index === chapter"
                @click="seekChapter(index)"
                ><span aria-hidden="true">{{ index + 1 }}</span
                >{{ t(label) }}</button
              >
            </div>
            <template v-if="example">
              <code class="bp-example">{{ example }}</code>
              <small>{{ t('boardCommandTip') }}</small>
            </template>
            <small v-if="guide === 'team'" class="bp-demo-tip">{{ t('boardExampleNote') }}</small>
            <div
              v-if="guide === 'team' && teamExamples.length"
              class="bp-notelet-actions bp-team-links"
              role="group"
              :aria-label="t('boardMarket')"
            >
              <button
                v-for="source in teamExamples"
                :key="source.domain"
                type="button"
                class="bp-action"
                :data-source="source.domain"
                :aria-label="t('boardSiteExample', { site: source.name })"
                :title="t('boardSiteExample', { site: source.name })"
                @click="selectMarketplaceView('discover', true, source.domain)"
              >
                <SiteIcon :site="source" />{{ source.name
                }}<i-lucide-arrow-up-right aria-hidden="true" />
              </button>
            </div>
            <div v-else class="bp-notelet-actions">
              <button v-if="example" type="button" class="bp-action main" @click="copyExample">
                <Transition name="icon-swap" mode="out-in"
                  ><i-lucide-check
                    v-if="copiedCommand === example"
                    aria-hidden="true" /><i-lucide-copy v-else aria-hidden="true"
                /></Transition>
                <span aria-live="polite">{{
                  copiedCommand === example
                    ? t('copied')
                    : copyFailed
                      ? t('gatewayCopyFailed')
                      : t('boardCopy')
                }}</span>
              </button>
              <button
                type="button"
                class="bp-action"
                :class="{ main: !example }"
                :disabled="isOffline && (guide === 'gateway' || guide === 'search')"
                @click="selectFeature(guide, $event)"
              >
                {{
                  t(
                    guide === 'team' || guide === 'extract'
                      ? 'boardMarket'
                      : guide === 'workflow'
                        ? 'boardLearn'
                        : guide === 'gateway'
                          ? 'boardGateway'
                          : 'boardSources',
                  )
                }}<i-lucide-arrow-right aria-hidden="true" />
              </button>
            </div>
          </template>
          <template v-else>
            <h3>{{ cardLabel(detail) }}</h3>
            <div
              v-if="recent.length > 1"
              class="bp-log-list"
              role="group"
              :aria-label="t('boardHistory')"
              :style="{ '--parts': recent.length, '--chapter': entryIndex }"
              @keydown="switchTask"
            >
              <div class="bp-log-track">
                <button
                  v-for="(entry, index) in recent"
                  :key="entry.taskId"
                  type="button"
                  :title="entryLabel(entry, index)"
                  :aria-pressed="entry.taskId === detail.taskId"
                  :tabindex="entry.taskId === detail.taskId ? 0 : -1"
                  @click="pick(entry.taskId)"
                >
                  <span>{{ entryLabel(entry, index) }}</span>
                </button>
              </div>
            </div>
            <dl class="bp-task-data">
              <div
                ><dt>{{ t('boardTaskStatus') }}</dt
                ><dd :data-status="detail.status">{{ statusText(detail) }}</dd></div
              >
              <div v-if="resultLabel(detail) && recent.length < 2"
                ><dt>{{ t('boardOutput') }}</dt
                ><dd>{{ resultLabel(detail) }}</dd></div
              >
              <div v-if="timestamp(detail)"
                ><dt>{{ t('boardTaskWhen') }}</dt
                ><dd>{{ timestamp(detail) }}</dd></div
              >
              <div v-if="detail.domain"
                ><dt>{{ t('boardTaskSite') }}</dt
                ><dd>{{ detail.domain }}</dd></div
              >
              <div v-if="detail.actorLabel"
                ><dt>{{ t('boardTaskActor') }}</dt
                ><dd>{{ detail.actorLabel }}</dd></div
              >
              <div v-if="detail.isLive && !isOffline && activityText(detail) !== statusText(detail)"
                ><dt>{{ t('boardTaskStep') }}</dt
                ><dd>{{ activityText(detail) }}</dd></div
              >
            </dl>
            <small v-if="detail.rootKind === 'local'">{{ t('boardLocalNotice') }}</small>
            <ol v-if="selectedWorkflow?.steps.length" class="bp-steps">
              <li v-for="step in selectedWorkflow.steps" :key="step.id">
                <span v-if="step.siteRestricted" class="bp-restricted-step">
                  <i-lucide-lock-keyhole aria-hidden="true" />{{ t('boardRestrictedStep') }}
                </span>
                <template v-else>
                  <span>{{ step.label }}</span>
                  <small :data-status="step.status">{{ describeStep(step) }}</small>
                </template>
              </li>
            </ol>
            <div class="bp-notelet-actions">
              <button
                v-if="restrictedStepCount > 0"
                type="button"
                class="bp-action"
                :title="t('boardRestrictedWorkflowHint', { count: restrictedStepCount })"
                @click="openSitePolicyRules()"
              >
                <i-lucide-lock-keyhole aria-hidden="true" />{{ t('boardViewSitePolicy') }}
              </button>
              <button
                v-if="
                  detail.isLive &&
                  !isOffline &&
                  detail.tabId !== undefined &&
                  detail.documentId &&
                  detail.domain
                "
                type="button"
                class="bp-action main"
                @click="focusCanvasTab(detail)"
              >
                <i-lucide-external-link aria-hidden="true" />{{ t('canvasFocusTab') }}
              </button>
              <template v-if="detail.workflowId && !isOffline">
                <button
                  type="button"
                  class="bp-action main"
                  @click="openOverviewPanel('work', $event.currentTarget, false, detail.workflowId)"
                  ><i-lucide-workflow aria-hidden="true" />{{ t('canvasOpenWorkflow') }}</button
                >
                <button
                  type="button"
                  class="bp-action"
                  :disabled="!!workflowBusy"
                  @click="pinWorkflow(isPinned(detail) ? null : detail.workflowId)"
                  ><i-lucide-pin-off v-if="isPinned(detail)" aria-hidden="true" /><i-lucide-pin
                    v-else
                    aria-hidden="true"
                  />{{ t(isPinned(detail) ? 'workflowUnpin' : 'workflowPin') }}</button
                >
              </template>
              <button
                v-else-if="
                  detail.rootKind === 'local' && detail.category === 'search' && !isOffline
                "
                type="button"
                class="bp-action"
                @click="openOverviewPanel('sources', $event.currentTarget)"
                ><i-lucide-settings-2 aria-hidden="true" />{{ t('boardSources') }}</button
              >
            </div>
          </template>
        </div>
      </section>
    </Transition>
    <div class="bp-canvas-foot" v-if="!selectedSlot">
      <div v-if="isOffline" class="bp-offline-strip" role="status">
        <i-lucide-wifi-off aria-hidden="true" />
        <span>
          <strong>{{ t('canvasOfflineTitle') }}</strong>
          <template v-if="lastSyncedLabel"> · {{ lastSyncedLabel }}</template>
        </span>
      </div>
      <div v-else-if="canvasUnsupported" class="bp-offline-strip" role="status">
        <span>{{ t('hostFeatureUpdate') }}</span>
      </div>
      <div v-else-if="historyUnavailable" class="bp-offline-strip" role="status">
        <span>{{ t('canvasHistoryUnavailable') }}</span>
      </div>
      <span v-else-if="loading" class="bp-offline-strip" role="status">{{
        t('canvasStateLoading')
      }}</span>
    </div>
    <button
      v-if="!quiet && !isOffline && !loading"
      class="bp-film bp-chip"
      type="button"
      :title="t(paused ? 'boardPlay' : 'boardPause')"
      :aria-label="t(paused ? 'boardPlay' : 'boardPause')"
      @click="paused = !paused"
      ><i-lucide-play v-if="paused" /><i-lucide-pause v-else
    /></button>
  </section>
</template>

<style scoped>
.bp-canvas {
  --deck-curve: cubic-bezier(0.19, 0.87, 0.23, 1);
  --arc: cubic-bezier(0.22, 0.78, 0.18, 1);
  --spring: cubic-bezier(0.22, 1.32, 0.38, 1);
  --bp-grid: light-dark(#d5e2f5, #354356);
  container: canvas / size;
  position: relative;
  isolation: isolate;
  overflow: clip;
  height: 100%;
  min-height: 0;
  min-width: 0;
  background:
    radial-gradient(ellipse 36% 48% at 50% 63%, light-dark(#d9eff755, #29466155), transparent),
    var(--surface-raised);
  border: 1px solid var(--line);
  border-radius: var(--r-card);
  box-shadow: var(--shadow-card);
}
.bp-canvas::before {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: radial-gradient(circle, var(--bp-grid) 0.96px, transparent 1.24px) center/16px 16px;
  mask-image: radial-gradient(ellipse 72% 85% at 50% 50%, #000 40%, #0004 100%);
}
.bp-canvas button {
  cursor: pointer;
}
.bp-canvas button:disabled {
  cursor: default;
  opacity: 0.53;
}
.bp-canvas svg {
  width: 15px;
  height: 15px;
  flex: none;
}
.bp-canvas button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
}
.bp-mark {
  position: absolute;
  z-index: 1;
  font: 400 15px / 1 var(--font-mono);
  color: var(--ink-tertiary);
  opacity: 0.55;
  pointer-events: none;
}

.bp-mark-a {
  left: 6%;
  bottom: 13%;
}

.bp-mark-b {
  right: 5%;
  top: 11%;
}

.bp-overflow-wrap {
  position: absolute;
  top: 12px;
  right: 12px;
  z-index: 5;
}

.bp-overflow-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  padding: 0 11px;
  border-radius: var(--r-pill);
  border: 1px solid var(--line);
  background: var(--surface-raised);
  color: var(--ink-secondary);
  font-size: 12px;
  font-weight: var(--weight-semibold);
  box-shadow: var(--shadow-lift);
}

.bp-overflow-wait {
  font-style: normal;
  color: var(--warning-text);
}

.bp-overflow-pop {
  position: absolute;
  right: 0;
  top: calc(100% + 6px);
  width: min(272px, calc(100cqi - 24px));
  max-height: calc(100cqh - 84px);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 8px;
  border-radius: 14px;
  border: 1px solid var(--line);
  background: var(--surface-raised);
  box-shadow: var(--shadow-overlay);
}

.bp-overflow-head {
  padding: 4px 8px 6px;
  font-size: 11.5px;
  font-weight: var(--weight-semibold);
  color: var(--ink-tertiary);
}

.bp-overflow-pop ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 2px;
}

.bp-overflow-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 8px;
  border-radius: 9px;
  border: none;
  background: transparent;
  color: var(--ink);
  text-align: left;
}

.bp-overflow-item:hover {
  background: var(--surface-sunken);
}

.bp-overflow-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--ink-tertiary);
}

.bp-overflow-dot[data-status='needs_handoff'],
.bp-overflow-dot[data-status='blocked'] {
  background: var(--warning-fill);
}

.bp-overflow-dot[data-status='running'] {
  background: var(--accent);
}

.bp-overflow-dot[data-status='failed'] {
  background: var(--danger-fill);
}

.bp-overflow-copy {
  display: grid;
  min-width: 0;
}

.bp-overflow-copy strong {
  font-size: 12.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bp-overflow-copy small {
  font-size: 11px;
  color: var(--ink-secondary);
}
.bp-overflow-wrap {
  z-index: 9;
}
.bp-overflow-pill svg {
  color: var(--success-text);
}
.bp-swap {
  position: absolute;
  top: 12px;
  left: 14px;
  box-shadow: var(--shadow-card);
  z-index: 4;
}
.bp-chip,
.bp-action,
.bp-back,
.bp-detail-top > span {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: var(--r-control);
  font-size: 12px;
  line-height: 1.35;
  font-weight: 550;
}
.bp-chip,
.bp-action,
.bp-back {
  color: var(--ink-secondary);
  transition:
    color 0.2s,
    background-color 0.25s,
    box-shadow 0.25s,
    scale 0.3s var(--spring),
    border-color 0.25s;
}
.bp-chip {
  border: 1px solid var(--line);
  border-radius: var(--r-pill);
  background: color-mix(in srgb, var(--surface-raised) 92%, transparent);
  min-height: 29px;
  padding: 4px 10px;
}
.bp-film {
  width: 30px;
  height: 30px;
  padding: 0;
  position: absolute;
  z-index: 6;
  bottom: 14px;
  right: 15px;
}
.is-zoom .bp-film {
  left: 15px;
  right: auto;
}
.bp-film svg {
  width: 13px;
  height: 13px;
}
.bp-space {
  position: absolute;
  inset: 0;
  z-index: 2;
  pointer-events: none;
}
.bp-float {
  --tint: #45acff;
  --angle: -5deg;
  --wide: min(22cqw, 54cqh, 244px);
  --tall: calc(var(--wide) * 0.701);
  width: var(--wide);
  height: var(--tall);
  position: absolute;
  left: 16.1%;
  top: 43.6%;
  transform-origin: 50% 50%;
  transform: translate3d(-50%, -50%, 0) rotate(var(--angle));
  transition: opacity 0.28s var(--arc);
  pointer-events: auto;
  isolation: isolate;
  container: mini / inline-size;
}
.bp-float[data-slot='1'] {
  left: 50%;
  top: 55%;
  --angle: 3.5deg;
  --wide: min(24.5cqw, 58cqh, 268px);
  --tall: calc(var(--wide) * 0.69);
  z-index: 1;
}
.bp-float[data-slot='2'] {
  left: 84%;
  top: 40.3%;
  --angle: -3.6deg;
}
.bp-float[data-kind='search'] {
  --tint: #369efd;
}
.bp-float:is(
  [data-kind='extract'],
  [data-kind='workflow'],
  [data-guide='gateway'],
  [data-guide='workflow']
) {
  --tint: #25bfae;
}
.bp-float[data-status='needs_handoff'] {
  --tint: #f6a02a;
}
.bp-float.is-muted,
.is-loading .bp-float {
  opacity: 0;
  pointer-events: none;
}
.bp-float.is-muted {
  transition-duration: 0.17s;
}
.bp-float.is-selected {
  left: 26%;
  top: 52%;
  --angle: 0deg;
  --wide: min(29cqw, 72cqh, 310px);
  z-index: 4;
}
.bp-float.is-selected.is-stack {
  left: 25%;
  --wide: min(26cqw, 72cqh, 310px);
}
.bp-float.is-selected.has-cursor {
  top: calc(52% - 12px);
}
.bp-float::before {
  position: absolute;
  content: '';
  inset: -31% -20% -55%;
  z-index: -2;
  background: radial-gradient(ellipse closest-side, var(--tint), transparent);
  opacity: 0.14;
  pointer-events: none;
  transition:
    opacity 0.42s var(--arc),
    scale 0.42s var(--arc);
}
.bp-float:is(:hover, :focus-within, .is-linked, .is-selected)::before {
  opacity: 0.24;
  scale: 1.12;
}
.bp-float.is-linked :deep(.bp-window) {
  outline: 2px solid #24bf9e;
  outline-offset: 4px;
}
.bp-slot-btn,
.bp-sway,
.bp-deck,
.bp-sheet {
  position: absolute;
  inset: 0;
  display: block;
  border-radius: clamp(12px, 6.4cqi, 20px);
}
.bp-slot-btn,
.bp-sheet {
  background: transparent;
  text-align: left;
  border: 0;
  width: 100%;
  height: 100%;
  padding: 0;
  margin: 0;
  color: var(--ink);
}
.bp-slot-btn {
  z-index: 2;
}
.bp-slot-btn[inert],
.bp-sheet[inert] {
  pointer-events: none;
}
.bp-sway {
  isolation: isolate;
}
.bp-deck {
  isolation: isolate;
  transform-origin: 52% 62%;
  transition: transform 0.52s var(--deck-curve);
}
.bp-float.is-lifted .bp-deck {
  transform: scale(1.06) translateY(-3%);
}
.bp-sheet {
  backface-visibility: hidden;
}
.bp-canvas .bp-sheet[aria-pressed='true'] {
  cursor: pointer;
}
.bp-summary {
  pointer-events: none;
  position: absolute;
  top: 100%;
  left: 50%;
  text-align: left;
  white-space: nowrap;
  transform-origin: 30% 0;
  transform: translate(-41%, -10%) rotate(calc(-1 * var(--angle)));
  font-size: clamp(12px, 5.15cqi, 14px);
  line-height: 1.38;
  display: grid;
  gap: 3px;
  border-radius: 5px 15px 15px 15px;
  border: 1px solid var(--site-border, color-mix(in srgb, var(--tint) 57%, var(--line)));
  box-shadow:
    0 2px 4px #1f2a370a,
    0 10px 20px -9px #1f2a3722;
  background: var(--surface-raised);
  padding: clamp(8px, 4cqi, 11px) clamp(10px, 6cqi, 16px);
  width: max-content;
  max-width: 94cqi;
  transition:
    transform 0.45s var(--arc),
    opacity 0.22s var(--arc);
}
.bp-summary > strong,
.bp-summary small {
  text-overflow: ellipsis;
  white-space: nowrap;
  overflow: hidden;
  min-width: 0;
}
.bp-summary > strong {
  font-weight: 640;
}
.bp-summary > span {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  color: var(--ink-secondary);
}
.bp-summary svg {
  height: 12px;
  width: 12px;
  color: var(--accent-text);
  stroke-width: 2.4;
}
.bp-summary small {
  font-size: clamp(11px, 4.7cqi, 12.5px);
}
[data-status='completed'] .bp-summary svg,
.bp-task-data dd[data-status='completed'],
.bp-steps [data-status='completed'] {
  color: var(--success-text);
}
[data-status='failed'] .bp-summary svg,
.bp-task-data dd[data-status='failed'],
.bp-steps [data-status='failed'] {
  color: var(--danger-text);
}
:is([data-status='blocked'], [data-status='needs_handoff']) .bp-summary svg,
.bp-task-data dd:is([data-status='blocked'], [data-status='needs_handoff']),
.bp-steps [data-status='blocked'] {
  color: var(--warning-text);
}
.bp-float.is-selected .bp-summary {
  opacity: 0;
}
@media (hover: hover) and (pointer: fine) {
  .bp-chip:hover,
  .bp-back:hover,
  .bp-action:enabled:hover {
    color: var(--ink);
    background-color: var(--surface-sunken);
  }
  .bp-action.main:enabled:hover {
    background-color: color-mix(in srgb, var(--accent), black 9%);
    color: white;
  }
}
.bp-canvas :is(.bp-chip, .bp-action, .bp-back):active {
  scale: 0.96;
}
.bp-turn-enter-active,
.bp-turn-leave-active {
  transition:
    opacity 0.23s var(--arc),
    transform 0.42s var(--arc);
  pointer-events: none;
}
.bp-turn-enter-from {
  opacity: 0;
  transform: translateY(8px) scale(0.93);
}
.bp-turn-leave-to {
  opacity: 0;
  transform: translateY(-6px) scale(0.96);
}
.bp-notelet {
  position: absolute;
  right: 2.6%;
  top: 50%;
  translate: 0 -50%;
  width: 47.5%;
  max-height: calc(100% - 32px);
  z-index: 5;
  display: flex;
  flex-direction: column;
  gap: 11px;
  padding: clamp(14px, 1.72cqi, 24px);
  border: 1px solid var(--line);
  border-radius: 20px;
  background: var(--surface-raised);
  box-shadow:
    0 2px 3px #0c203008,
    0 16px 50px -22px #10244329;
  transform-origin: 0 55%;
}
.bp-detail-enter-active {
  transition:
    transform 0.41s var(--ease-out) 0.11s,
    opacity 0.23s var(--arc) 0.11s;
}
.bp-detail-leave-active {
  transition:
    transform 0.29s var(--arc),
    opacity 0.18s var(--arc);
}
.bp-detail-enter-from,
.bp-detail-leave-to {
  opacity: 0;
  transform: translateX(-32px) scale(0.95);
}
.bp-detail-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  color: var(--ink-secondary);
}
.bp-detail-top > span {
  text-align: right;
}
.bp-back {
  margin: -4px -6px;
  padding: 6px;
  background: none;
  border: 0;
}
.bp-detail-body {
  container: card-detail / inline-size;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  overflow-wrap: anywhere;
  scrollbar-width: thin;
  padding: 4px;
  margin: -4px;
}
.bp-detail-body h3 {
  font-size: clamp(17px, 2.1cqi, 23px);
  font-weight: 660;
  letter-spacing: -0.025em;
  line-height: 1.32;
  margin: 0;
}
.bp-detail-body p {
  font-size: clamp(13px, 1.38cqi, 15px);
  line-height: 1.72;
  color: var(--ink-secondary);
  margin: 10px 0 0;
}
.bp-detail-body small {
  font-size: 12px;
  line-height: 1.55;
  color: var(--ink-secondary);
}
.bp-demo-tip {
  display: block;
  margin-top: 14px;
}
.bp-narration {
  display: grid;
}
.bp-narration p {
  grid-area: 1 / 1;
  transition:
    opacity 0.24s var(--arc) 0.12s,
    transform 0.44s var(--arc) 0.07s;
}
.bp-narration [aria-hidden='true'] {
  opacity: 0;
  pointer-events: none;
  user-select: none;
  transform: translateY(4px);
  transition:
    opacity 0.14s ease-out,
    transform 0.25s var(--arc);
}
.bp-chapters {
  position: relative;
  isolation: isolate;
  display: grid;
  grid-template-columns: repeat(var(--parts), minmax(0, 1fr));
  border-radius: 12px;
  padding: 4px;
  background: var(--surface-sunken);
  margin-top: 15px;
}
.bp-chapters::before {
  position: absolute;
  inset: 4px auto 4px 4px;
  width: calc((100% - 8px) / var(--parts));
  content: '';
  border-radius: 8px;
  box-shadow: var(--shadow-card);
  background: var(--surface-raised);
  transform: translateX(calc(100% * var(--chapter)));
  transition: transform 0.42s var(--arc);
  z-index: -1;
}
.bp-chapters button {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 0;
  background: none;
  color: var(--ink-secondary);
  border-radius: 8px;
  min-height: 33px;
  padding: 4px;
  font-size: 12px;
  line-height: 1.25;
  transition: color 0.24s var(--arc);
}
.bp-chapters button:is(:hover, [aria-pressed='true']) {
  color: var(--ink);
}
.bp-chapters span {
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  flex: none;
  border-radius: 50%;
  border: 1px solid var(--line-strong);
  font-size: 10px;
  font-weight: 600;
  transition:
    background 0.28s var(--arc),
    color 0.24s var(--arc),
    border-color 0.28s var(--arc);
}
.bp-chapters [aria-pressed='true'] span {
  color: white;
  background: var(--accent);
  border-color: var(--accent);
}
@container canvas ((max-width: 850px) and (min-width:620px)) or (max-width: 380px) {
  .bp-chapters span {
    display: none;
  }
  .bp-chapters button {
    font-size: 11px;
  }
}
.bp-example {
  display: block;
  background: var(--surface-sunken);
  padding: 10px 12px;
  border-radius: 12px;
  font: 12px/1.5 var(--font-mono);
  margin: 14px 0 5px;
  white-space: pre-wrap;
  user-select: text;
}
.bp-notelet-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 18px;
}
.bp-notelet-actions:empty {
  display: none;
}
.bp-action {
  background: var(--surface-raised);
  border: 1px solid var(--line);
  color: var(--ink);
  padding: 8px 12px;
  min-height: 34px;
}
.bp-action.main {
  color: white;
  background: var(--accent);
  border-color: transparent;
}
.bp-team-links .bp-action {
  --site-icon-size: 16px;
  gap: 7px;
  font-weight: 560;
}
.bp-team-links .bp-action > svg {
  width: 13px;
  height: 13px;
  color: var(--ink-tertiary);
  transition:
    transform 0.32s var(--arc),
    color 0.2s;
}
.bp-team-links .bp-action:is(:hover, :focus-visible) > svg {
  transform: translate(1px, -1px);
  color: var(--accent-text);
}
@container canvas ((max-width: 915px) and (min-width:620px)) or (max-width: 430px) {
  .bp-team-links .bp-action {
    padding-inline: 7px;
    gap: 4px;
    --site-icon-size: 14px;
    font-size: 11px;
  }
  .bp-team-links .bp-action > svg {
    display: none;
  }
  .bp-narration + .bp-chapters span {
    display: none;
  }
  .bp-narration + .bp-chapters button {
    padding-inline: 1px;
  }
  .bp-demo-tip {
    margin-top: 8px;
  }
}
.bp-steps,
.bp-task-data {
  font-size: 13px;
  margin: 7px 0 6px;
  padding: 0;
}
.bp-steps {
  list-style: none;
  counter-reset: step;
}
.bp-steps li,
.bp-task-data div {
  display: flex;
  align-items: baseline;
  gap: 10px;
  padding: 6px 0;
  border-bottom: 1px solid var(--line);
}
.bp-steps li::before {
  counter-increment: step;
  content: counter(step, decimal-leading-zero);
  font-size: 11px;
  color: var(--ink-tertiary);
}
.bp-steps li small,
.bp-task-data dd {
  margin: 0 0 0 auto;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.bp-task-data dt,
.bp-steps li small {
  flex: none;
  color: var(--ink-secondary);
}
.bp-restricted-step {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--warning-text);
  background: color-mix(in srgb, var(--warning-fill) 10%, transparent);
  border-radius: var(--r-pill);
  padding: 2px 7px;
}
.bp-log-list {
  margin-top: 12px;
  overflow-x: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  background: var(--surface-sunken);
  border-radius: 12px;
}
.bp-log-track {
  position: relative;
  isolation: isolate;
  display: grid;
  grid-template-columns: repeat(var(--parts), minmax(0, 1fr));
  min-width: calc(var(--parts) * min(76px, 30cqi));
  padding: 4px;
}
.bp-log-track::before {
  position: absolute;
  inset: 4px auto 4px 4px;
  width: calc((100% - 8px) / var(--parts));
  content: '';
  border-radius: 8px;
  box-shadow: var(--shadow-card);
  background: var(--surface-raised);
  transform: translateX(calc(100% * var(--chapter)));
  transition: transform 0.445s var(--deck-curve);
  z-index: -1;
}
.bp-log-list button {
  min-width: 0;
  height: 32px;
  padding: 0 6px;
  border: 0;
  background: none;
  color: var(--ink-secondary);
  border-radius: 8px;
  font-size: clamp(12px, 4cqi, 14px);
  transition: color 0.22s;
}
.bp-log-list button span {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bp-log-list button[aria-pressed='true'] {
  color: var(--ink);
  font-weight: 650;
}
.bp-canvas-foot {
  position: absolute;
  z-index: 5;
  bottom: 12px;
  left: 12px;
  right: 12px;
  display: flex;
  justify-content: center;
  pointer-events: none;
}
.bp-offline-strip {
  justify-self: center;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 13px;
  border-radius: var(--r-pill);
  background: var(--surface-raised);
  border: 1px solid var(--line);
  box-shadow: var(--shadow-card);
  font-size: 12px;
  color: var(--ink-secondary);
}

.bp-offline-strip svg {
  width: 14px;
  height: 14px;
}
@container canvas (max-width:619px) {
  .bp-float,
  .bp-float[data-slot='2'] {
    --wide: min(38cqw, 170px, 33cqh);
    left: 25.7%;
    top: calc(43px + var(--tall) / 2);
  }
  .bp-float[data-slot='2'] {
    left: 75%;
    top: calc(40px + var(--tall) / 2);
  }
  .bp-float[data-slot='1'] {
    --wide: min(42cqw, 186px, 36cqh);
    left: 50%;
    top: calc(100% - min(66px, 15cqh) - var(--tall) / 2);
  }
  .bp-swap,
  .bp-overflow-wrap {
    top: 8px;
  }
  .bp-swap {
    left: 8px;
  }
  .bp-summary {
    transform: translate(-49%, -10%) rotate(calc(-1 * var(--angle)));
  }
  .bp-mark-a {
    bottom: 35%;
  }
  .bp-mark-b {
    top: 45%;
  }
  .bp-canvas-foot {
    bottom: 3px;
  }
  .bp-offline-strip {
    font-size: 11px;
    padding: 3px 10px;
  }
}
@container canvas (min-width:620px) and (max-width:760px) {
  .bp-canvas .bp-float.is-selected {
    --wide: min(23cqw, 68cqh);
    left: 22%;
    top: 52%;
  }
  .bp-notelet {
    right: 2%;
    width: 54%;
    max-height: calc(100% - 90px);
  }
}
@container canvas (max-width:619px) {
  .bp-canvas .bp-float.is-selected {
    --wide: min(54cqw, 200px, 35cqh);
    left: 50%;
    top: calc(14px + var(--tall) / 2);
  }
  .bp-canvas .bp-float.is-selected.is-stack {
    --wide: min(48cqw, 182px, 31cqh);
    top: calc(6px + var(--tall) * 0.84);
  }
  .bp-canvas .bp-float.is-selected[data-guide='team'] {
    --wide: min(64cqw, 230px, 39cqh);
  }
  .bp-canvas:has(.is-selected.is-stack) .bp-notelet {
    --split: calc(16px + min(50cqw, 188px, 32cqh));
  }
  .bp-notelet {
    --split: calc(27px + min(38cqw, 142px, 25cqh));
    right: 3%;
    width: 94%;
    max-height: calc(100% - var(--split) - 16px);
    top: var(--split);
    translate: none;
    gap: 9px;
    padding: 14px;
    transform-origin: 50% 0;
  }
  .bp-canvas:has(.is-selected.has-cursor) .bp-notelet {
    --split: calc(61px + min(38cqw, 142px, 25cqh));
  }
  .bp-canvas:has(.is-selected[data-guide='team']) .bp-notelet {
    --split: calc(62px + min(45cqw, 162px, 28cqh));
  }
  .bp-detail-enter-from,
  .bp-detail-leave-to {
    transform: translateY(-16px) scale(0.96);
  }
  .is-zoom .bp-film {
    left: auto;
    top: 12px;
    bottom: auto;
    right: 10px;
  }
  .bp-detail-body h3 {
    font-size: 16px;
  }
  .bp-detail-body p {
    line-height: 1.48;
    margin-top: 5px;
  }
  .bp-chapters {
    margin-top: 9px;
  }
  .bp-chapters button {
    min-height: 29px;
  }
  .bp-example {
    margin: 8px 0 0;
    padding: 7px 9px;
    font-size: 11px;
    line-height: 1.42;
  }
  .bp-example + small {
    display: none;
  }
  .bp-notelet-actions {
    margin-top: 10px;
  }
}
@container canvas (max-width:420px) {
  .bp-summary {
    width: max-content;
    max-width: 100cqi;
    padding: 6px 8px;
    gap: 2px;
  }
  .bp-summary > span {
    gap: 2px;
  }
  .bp-summary small {
    font-size: 10px;
  }
  .bp-swap,
  .bp-overflow-pill {
    font-size: 11px;
    padding: 3px 7px;
    gap: 3px;
  }
  .bp-detail-top > span {
    font-size: 11px;
  }
  .bp-notelet {
    padding: 13px;
  }
  .bp-action {
    padding: 7px;
    gap: 4px;
  }
  .bp-detail-top svg {
    width: 13px;
  }
  .bp-film {
    bottom: 7px;
    right: 7px;
  }
}
@container canvas (max-width:340px) {
  .bp-overflow-wait {
    max-width: 68px;
  }
  .bp-notelet-actions {
    gap: 5px;
  }
  .bp-notelet-actions .bp-action {
    font-size: 11px;
  }
  .bp-action svg {
    width: 13px;
    height: 13px;
  }
}
@container canvas (max-height:370px) {
  .bp-notelet {
    max-height: calc(100% - 24px);
    gap: 8px;
    padding: 12px;
  }
  .bp-summary {
    padding: 5px 8px;
    gap: 1px;
  }
  .bp-summary small {
    font-size: 10.5px;
  }
  .bp-float[data-slot='1']:not(.is-selected) {
    --wide: min(24.5cqw, 58cqh, 268px);
  }
  .bp-float.is-selected.has-cursor:not([data-guide='team']) {
    top: calc(50% - 6cqh);
  }
}
@container canvas (max-width:619px) and (max-height:410px) {
  .bp-canvas .bp-float:not(.is-selected):not([data-slot='1']) {
    --wide: min(36cqw, 30cqh);
    top: calc(39px + var(--tall) / 2);
  }
  .bp-canvas .bp-float[data-slot='1']:not(.is-selected) {
    --wide: min(39.5cqw, 33cqh);
    top: calc(100% - 14cqh - var(--tall) / 2);
  }
  .bp-summary {
    padding: 4px 6px;
    gap: 0;
  }
  .bp-summary strong {
    font-size: 11px;
  }
  .bp-summary small {
    font-size: 10px;
  }
  .bp-summary svg {
    width: 10px;
    height: 10px;
  }
  .bp-notelet {
    max-height: calc(100% - var(--split) - 9px);
    gap: 5px;
    padding: 9px 11px;
  }
  .bp-detail-top {
    font-size: 11px;
  }
  .bp-detail-body h3 {
    font-size: 14px;
  }
  .bp-notelet-actions {
    margin-top: 6px;
  }
}
@container canvas (max-width:619px) and (max-height:300px) {
  .bp-canvas .bp-float:not(.is-selected):not([data-slot='1']) {
    --wide: clamp(62px, 30cqh, 92px);
    top: calc(39px + var(--tall) / 2);
    left: 20%;
  }
  .bp-canvas .bp-float[data-slot='2']:not(.is-selected) {
    left: 80%;
  }
  .bp-canvas .bp-float[data-slot='1']:not(.is-selected) {
    --wide: min(38cqw, 33cqh);
    top: calc(100% - 21cqh - var(--tall) / 2);
  }
  .bp-canvas .bp-float:not(.is-selected) .bp-summary {
    width: max-content;
    max-width: 112cqi;
  }
  .bp-canvas .bp-float:not(.is-selected) .bp-summary > span {
    display: none;
  }
  .bp-canvas .bp-float.is-selected,
  .bp-canvas .bp-float.is-selected.is-stack,
  .bp-canvas .bp-float.is-selected[data-guide='team'] {
    --wide: min(21cqw, 46cqh);
    left: 20%;
    top: 42%;
  }
  .bp-canvas.is-zoom .bp-notelet {
    width: 58%;
    right: 1.5%;
    top: 7px;
    max-height: calc(100% - 14px);
    padding: 7px 8px;
    border-radius: 14px;
  }
  .is-zoom .bp-film {
    left: 8px;
    top: auto;
    right: auto;
    bottom: 8px;
  }
  .bp-detail-top > span {
    display: none;
  }
  .bp-chapters button {
    font-size: 10px;
    padding: 1px;
  }
}
@container canvas (max-height:464px) {
  .bp-task-data div,
  .bp-steps li {
    padding: 4px 0;
  }
  .bp-log-list {
    margin-top: 7px;
  }
  .bp-notelet-actions {
    margin-top: 10px;
  }
}
@container canvas (max-height:235px) and (min-width:455px) {
  .bp-canvas .bp-float:not(.is-selected):not([data-slot='1']) {
    --wide: min(21cqw, 51cqh);
    top: 49%;
    left: 18%;
  }
  .bp-canvas .bp-float[data-slot='2']:not(.is-selected) {
    left: 82%;
  }
  .bp-canvas .bp-float[data-slot='1']:not(.is-selected) {
    --wide: min(23cqw, 56cqh);
    top: 48%;
  }
  .bp-canvas .bp-float:not(.is-selected) .bp-summary > span {
    display: none;
  }
  .bp-canvas .bp-float:not(.is-selected) .bp-summary {
    padding: 3px 5px;
  }
  .bp-detail-body p {
    line-height: 1.42;
    margin-top: 5px;
  }
}
@container canvas (max-height:310px) {
  .bp-chapters {
    margin-top: 8px;
  }
  .bp-demo-tip {
    margin-top: 7px;
  }
  .bp-detail-body p {
    font-size: 12px;
    margin-top: 6px;
    line-height: 1.5;
  }
  .bp-chapters button {
    padding: 3px;
    min-height: 25px;
  }
  .bp-team-links .bp-action {
    padding: 4px 8px;
    font-size: 11px;
    gap: 4px;
    min-height: 29px;
  }
  .bp-team-links .bp-action > svg {
    display: none;
  }
  .bp-demo-tip {
    font-size: 11px;
  }
}
@container canvas (max-width:619px) and (min-height:301px) {
  .bp-canvas .bp-float.is-selected.has-cursor:not(.is-stack) {
    top: calc(14px + var(--tall) / 2);
  }
}
@container canvas (max-height:300px) and (min-width:450px) {
  .bp-canvas .bp-float.is-selected:not(.is-stack) {
    --wide: min(29cqw, 62cqh);
  }
}
@container canvas (max-width:360px) and (min-height:320px) and (max-height:520px) {
  .bp-canvas .bp-float.is-selected[data-guide='team'] {
    --wide: min(48cqw, 32cqh);
  }
  .bp-canvas:has(.is-selected[data-guide='team']) .bp-notelet {
    --split: calc(61px + min(34cqw, 23cqh));
  }
  .bp-notelet {
    padding: 10px;
    gap: 5px;
  }
  .bp-detail-body h3 {
    font-size: 14px;
  }
  .bp-detail-body p {
    font-size: 12px;
    margin-top: 5px;
    line-height: 1.45;
  }
  .bp-notelet-actions,
  .bp-chapters,
  .bp-demo-tip {
    margin-top: 6px;
  }
  .bp-detail-body .bp-demo-tip {
    font-size: 11px;
  }
  .bp-team-links .bp-action {
    padding: 5px;
    min-height: 29px;
  }
}
@container card-detail (max-width:242px) {
  .bp-chapters[data-parts='4'] {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-template-rows: repeat(2, 30px);
  }
  .bp-chapters[data-parts='4']::before {
    width: calc((100% - 8px) / 2);
    height: 30px;
    transform: translate(calc(100% * var(--chapter-x)), calc(100% * var(--chapter-y)));
  }
  .bp-chapters span {
    display: none;
  }
  .bp-chapters button {
    min-height: 28px;
    font-size: 11px;
    padding: 2px;
  }
}
@supports (corner-shape: superellipse(1.3)) {
  .bp-canvas,
  .bp-sheet,
  .bp-notelet,
  .bp-action,
  .bp-canvas :deep(.bp-window) {
    corner-shape: superellipse(1.3);
  }
}
.is-paused :deep(.bp-actionline span),
.is-paused :deep(.bp-pose),
.is-paused :deep(.bp-pose-retrying i) {
  animation: none;
}
.is-paused :deep(*),
.is-paused :deep(*::before),
.is-paused :deep(*::after),
.bp-float.is-muted :deep(*) {
  animation-play-state: paused !important;
}
.is-offline :deep(*) {
  animation: none !important;
}
@media (prefers-reduced-motion: reduce) {
  .bp-canvas :deep(*),
  .bp-canvas :deep(*::before),
  .bp-canvas :deep(*::after) {
    animation: none !important;
    transition: none !important;
  }
  .bp-canvas .bp-deck {
    transform: none !important;
  }
}
</style>
