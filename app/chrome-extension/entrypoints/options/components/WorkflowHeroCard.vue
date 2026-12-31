<script setup lang="ts">
import { computed } from 'vue';
import {
  selectHeroWorkflow,
  type CrossSiteWorkflowView,
  type WorkflowStepView,
} from 'chrome-mcp-shared';
import { useOptionsCenterContext } from '../composables/useOptionsCenter';
import { workflowPreviewSteps } from '../board-items';

const props = withDefaults(defineProps<{ mode?: 'card' | 'panel' }>(), {
  mode: 'card',
});

const {
  t,
  workflows,
  workflowUnsupported,
  pinnedWorkflowId,
  workflowBusy,
  overviewCanvas,
  overviewCanvasLoading,
  workflowsLoading,
  overviewOffline: isOffline,
  inspectedWorkflowId,
  overviewPanel,
  pinWorkflow,
  resumeWorkflow,
  cancelWorkflow,
  deleteWorkflow,
  openOverviewPanel,
  setHighlightedWorkflowId,
  selectTab,
} = useOptionsCenterContext();

const isOpen = computed(() => overviewPanel.value === 'work');
const featuredWorkflow = computed(() =>
  selectHeroWorkflow(workflows.value, pinnedWorkflowId.value),
);
const pending = computed(
  () => !overviewCanvas.value && (overviewCanvasLoading.value || workflowsLoading.value),
);
const hasList = computed(
  () =>
    !isOffline.value &&
    !workflowUnsupported.value &&
    (Array.isArray(overviewCanvas.value?.workflows) || workflows.value.length > 0),
);
const cardTitle = computed(() => {
  if (isOffline.value) return t('gatewayCardWaiting');
  if (workflowUnsupported.value) return t('hostFeatureShort');
  if (featuredWorkflow.value) return featuredWorkflow.value.name;
  if (pending.value) return t('canvasStateLoading');
  return workflows.value.length ? t('workflowNoRuns') : t('workflowEmptyTitle');
});
const otherHandoffs = computed(
  () =>
    workflows.value.filter(
      (workflow) =>
        workflow.id !== featuredWorkflow.value?.id && workflow.status === 'needs_handoff',
    ).length,
);

const inspectedWorkflow = computed<CrossSiteWorkflowView | null>(() => {
  if (!inspectedWorkflowId.value) return null;
  return workflows.value.find((item) => item.id === inspectedWorkflowId.value) ?? null;
});

const cardLiveTone = computed<'live' | 'done' | 'blocked' | 'ready' | 'empty'>(() => {
  const wf = featuredWorkflow.value;
  if (!wf || isOffline.value) return 'empty';
  if (wf.status === 'running') return 'live';
  if (wf.status === 'completed') return 'done';
  if (wf.status === 'blocked' || wf.status === 'needs_handoff') return 'blocked';
  return 'ready';
});

const cardActor = computed(() => {
  const wf = featuredWorkflow.value;
  if (!wf || isOffline.value || wf.status !== 'running') return null;
  const snapshot = overviewCanvas.value;
  const slot = [...(snapshot?.slots ?? []), ...(snapshot?.extraTasks ?? [])].find(
    (item) => item.workflowId === wf.id && item.isLive && item.actorLabel,
  );
  if (slot) return { label: slot.actorLabel, color: slot.actorColor };
  return snapshot?.actors.find((item) => wf.actorIds.includes(item.agentId)) ?? null;
});

const displaySteps = computed(() => workflowPreviewSteps(featuredWorkflow.value?.steps));

function statusLabel(status: CrossSiteWorkflowView['status']): string {
  switch (status) {
    case 'needs_handoff':
      return t('workflowStatusNeedsHandoff');
    case 'blocked':
      return t('workflowStatusBlocked');
    case 'running':
      return t('workflowStatusRunning');
    case 'completed':
      return t('workflowStatusCompleted');
    default:
      return t('workflowStatusIdle');
  }
}

function shortStatusText(tone: 'live' | 'done' | 'blocked' | 'ready' | 'empty'): string {
  if (tone === 'live') return t('workflowShortRunning');
  if (tone === 'done') return t('workflowShortDone');
  if (tone === 'blocked') return t('workflowShortBlocked');
  if (tone === 'ready') return t('workflowShortReady');
  return t('workflowStartFromLearning');
}

function originLabel(origin: CrossSiteWorkflowView['origin']): string {
  if (origin === 'agent_learned') return t('workflowOriginAgent');
  if (origin === 'official') return t('workflowOriginOfficial');
  return t('workflowOriginCustom');
}

function stepMessage(step: WorkflowStepView) {
  if (step.executionState === 'blocked_by_dependency') return t('workflowDependency');
  switch (step.errorCode) {
    case 'plugin_disabled':
      return t('workflowNeedsPlugin');
    case 'plugin_version_changed':
    case 'plugin_changed':
      return t('workflowPluginChanged');
    case 'login_required':
    case 'access_required':
      return t('workflowNeedsAccess');
    case 'permission_revoked':
    case 'billing_authorization_required':
      return t('workflowNeedsGrant');
    case 'fetch_timeout':
    case 'fetch_dns_resolution':
    case 'fetch_failed':
      return t('workflowFetchRetry');
    case 'fetch_rate_limited':
      return t('workflowFetchRateLimited');
    default:
      return t('workflowReview');
  }
}
function workflowSummary(wf: CrossSiteWorkflowView) {
  const pending = wf.steps.find(
    (step) => step.executionState === 'waiting_user' || step.handoffRequired,
  );
  const collected =
    wf.collectedCount !== undefined ? t('workflowCollected', { count: wf.collectedCount }) : '';
  const wait = pending ? t('workflowWaitFor', { site: pending.site || pending.label }) : '';
  return [collected, wait].filter(Boolean).join(' · ') || wf.description || statusLabel(wf.status);
}
function completedCount(wf: CrossSiteWorkflowView): number {
  return wf.steps.filter((step) => step.status === 'completed').length;
}

function isPinned(wf: CrossSiteWorkflowView): boolean {
  return wf.id === pinnedWorkflowId.value || wf.pinned === true;
}

function canStop(wf: CrossSiteWorkflowView) {
  return (
    !wf.cancelledAt &&
    wf.status !== 'completed' &&
    (wf.status === 'running' ||
      wf.status === 'needs_handoff' ||
      wf.status === 'blocked' ||
      workflowBusy.value === wf.id)
  );
}
function canResume(wf: CrossSiteWorkflowView): boolean {
  if (wf.cancelledAt || wf.status === 'running' || workflowBusy.value === wf.id) return false;
  return (
    wf.status === 'needs_handoff' ||
    wf.status === 'blocked' ||
    wf.steps.some(
      (step) => step.status === 'blocked' || step.status === 'pending' || step.status === 'failed',
    )
  );
}

function isStepDone(step: WorkflowStepView): boolean {
  return step.status === 'completed';
}

function isStepBad(step: WorkflowStepView): boolean {
  return step.status === 'blocked' || step.status === 'failed';
}

function isStepHot(step: WorkflowStepView): boolean {
  return cardLiveTone.value === 'live' && step.status === 'running';
}

function onOpenPanel(event: MouseEvent) {
  if (isOffline.value) return;
  openOverviewPanel('work', event.currentTarget, false, featuredWorkflow.value?.id);
}

function onHoverHighlight(active: boolean) {
  if (props.mode !== 'card') return;
  setHighlightedWorkflowId(active ? (featuredWorkflow.value?.id ?? null) : null);
}
</script>

<template>
  <article
    v-if="mode === 'card'"
    class="bp-asset bp-work-asset"
    data-role="work"
    :data-live="cardLiveTone"
    :class="{ 'is-open': isOpen }"
    @mouseenter="onHoverHighlight(true)"
    @mouseleave="onHoverHighlight(false)"
    @focusin="onHoverHighlight(true)"
    @focusout="onHoverHighlight(false)"
  >
    <button
      type="button"
      class="bp-story-go"
      :disabled="isOffline || workflowUnsupported || pending"
      :aria-expanded="isOpen"
      :aria-label="featuredWorkflow ? featuredWorkflow.name : t('workflowCardTitleShort')"
      @click="onOpenPanel"
    >
      <span class="bp-hub-title">
        <i-lucide-workflow class="bp-work-glyph" aria-hidden="true" />
        <strong>{{ t('workflowCardTitleShort') }}</strong>
        <span v-if="hasList" class="bp-hub-count">
          {{ workflows.length }}
        </span>
        <span v-if="!isOffline && otherHandoffs" class="bp-hub-count bp-pending">
          {{ t('canvasExtraHandoff', { count: otherHandoffs }) }}
        </span>
      </span>

      <span class="bp-flow-title">
        <strong :title="cardTitle">{{ cardTitle }}</strong>
        <span v-if="!isOffline && featuredWorkflow" class="bp-wf-flag">
          <span v-if="cardActor" class="bp-wf-owner" :style="{ '--owner-color': cardActor.color }">
            <svg viewBox="0 0 22 22" aria-hidden="true">
              <path
                d="M2.1 2.8Q1.4.6 3.4 1.5L20 10.8q1.7 1-.1 1.5l-8 1-3.7 7q-.8 1.1-1.4-.4Z"
                stroke-linejoin="round"
                stroke="var(--surface-raised)"
                stroke-width=".85"
                fill="var(--owner-color)"
              />
            </svg>
            {{ cardActor.label }}
          </span>
          <span class="bp-step-state" :class="cardLiveTone">
            <span v-if="cardLiveTone === 'live'" class="bp-taps" aria-hidden="true">
              <i></i><i></i><i></i>
            </span>
            <i-lucide-circle-check v-else-if="cardLiveTone === 'done'" aria-hidden="true" />
            <i-lucide-alert-circle v-else-if="cardLiveTone === 'blocked'" aria-hidden="true" />
            {{
              featuredWorkflow.cancelledAt
                ? t('workflowStopped')
                : featuredWorkflow.status === 'needs_handoff'
                  ? t('workflowShortHandoff')
                  : shortStatusText(cardLiveTone)
            }}
          </span>
        </span>
        <span v-else-if="hasList && workflows.length === 0" class="bp-empty-copy">{{
          t('workflowStartFromLearning')
        }}</span>
      </span>

      <span class="bp-art-box" aria-hidden="true">
        <span
          v-if="featuredWorkflow && displaySteps.length"
          class="bp-steps"
          :class="`is-${cardLiveTone}`"
          :style="{ '--step-count': displaySteps.length }"
        >
          <span
            v-for="(step, idx) in displaySteps"
            :key="step.id"
            class="bp-step"
            :class="{ 'is-hot': isStepHot(step), 'is-bad': isStepBad(step) }"
            :style="{ '--i': idx }"
          >
            <span
              class="bp-step-emblem"
              :class="{
                'bp-step-icon-read': idx === 1,
                'bp-step-icon-out': idx === displaySteps.length - 1,
              }"
            >
              <img
                src="/images/sites/github.png"
                alt=""
                v-if="
                  idx === 0 &&
                  (/(^|\.)github\.com$/i.test(step.site || '') ||
                    step.pluginId?.startsWith('github-'))
                "
              />
              <i-lucide-globe v-else-if="idx === 0" />
              <i-lucide-file-text v-else-if="idx === 1" />
              <i-lucide-arrow-left-right v-else />
              <span v-if="isStepDone(step)" class="bp-step-stamp"><i-lucide-check /></span>
              <span v-else-if="isStepBad(step)" class="bp-step-stamp"
                ><i-lucide-alert-circle
              /></span>
            </span>
            <span class="bp-step-name" :title="step.label">{{ step.label }}</span>
          </span>
        </span>
        <span v-else class="bp-hub-empty">
          <i><i-lucide-puzzle /></i>
          <i><i-lucide-workflow /></i>
          <i><i-lucide-file-text /></i>
        </span>
      </span>
    </button>

    <button
      v-if="hasList && workflows.length > 0"
      type="button"
      class="bp-wf-more"
      @click="openOverviewPanel('work', $event.currentTarget)"
    >
      <span>{{ t('workflowViewAllShort') }}</span>
      <i-lucide-chevron-right aria-hidden="true" />
    </button>
  </article>

  <section v-else class="bp-settings" data-type="work" :aria-label="t('workflowAllTitle')">
    <div class="bp-settings-top">
      <h2>{{ inspectedWorkflow ? inspectedWorkflow.name : t('workflowCardTitleShort') }}</h2>
      <button
        type="button"
        class="bp-x"
        :aria-label="t('workflowClosePanel')"
        @click="openOverviewPanel(null, null, true)"
      >
        <i-lucide-x aria-hidden="true" />
      </button>
    </div>

    <template v-if="inspectedWorkflow">
      <div class="bp-panel-state">
        <span
          class="bp-step-state"
          :class="
            inspectedWorkflow.status === 'running'
              ? 'live'
              : inspectedWorkflow.status === 'completed'
                ? 'done'
                : inspectedWorkflow.status === 'blocked' ||
                    inspectedWorkflow.status === 'needs_handoff'
                  ? 'blocked'
                  : 'ready'
          "
        >
          {{
            inspectedWorkflow.cancelledAt
              ? t('workflowStopped')
              : statusLabel(inspectedWorkflow.status)
          }}
        </span>
        <span class="bp-origin-tag">{{ originLabel(inspectedWorkflow.origin) }}</span>
        <span class="muted-copy">{{
          t('workflowStepsCount', {
            done: completedCount(inspectedWorkflow),
            total: inspectedWorkflow.steps.length,
          })
        }}</span>
      </div>

      <ol class="bp-work-step-list">
        <li v-for="step in inspectedWorkflow.steps" :key="step.id" :data-status="step.status">
          <span class="bp-step-dot" aria-hidden="true">
            <i-lucide-check v-if="step.status === 'completed'" />
            <i-lucide-alert-circle
              v-else-if="step.status === 'blocked' || step.status === 'failed'"
            />
            <i-lucide-loader-2 v-else-if="step.status === 'running'" class="diag-spin" />
            <i-lucide-circle v-else />
          </span>
          <div>
            <strong>{{ step.label }}</strong>
            <small v-if="step.blockedReason" class="bp-step-bad">{{ stepMessage(step) }}</small>
            <small v-else-if="step.site" class="muted-copy">{{ step.site }}</small>
          </div>
        </li>
      </ol>

      <div class="bp-settings-foot">
        <span class="bp-detail-note">
          <i-lucide-link aria-hidden="true" />
          <span>{{ workflowSummary(inspectedWorkflow) }}</span>
        </span>
        <div class="bp-panel-actions">
          <button
            type="button"
            class="secondary-button small"
            :disabled="!!workflowBusy || isOffline"
            @click="pinWorkflow(isPinned(inspectedWorkflow) ? null : inspectedWorkflow.id)"
          >
            <i-lucide-pin-off v-if="isPinned(inspectedWorkflow)" aria-hidden="true" /><i-lucide-pin
              v-else
              aria-hidden="true"
            />
            {{ isPinned(inspectedWorkflow) ? t('workflowUnpin') : t('workflowPin') }}
          </button>
          <button
            v-if="canStop(inspectedWorkflow)"
            type="button"
            class="secondary-button small"
            @click="cancelWorkflow(inspectedWorkflow.id)"
            >{{ t('workflowStop') }}</button
          >
          <button
            v-if="canResume(inspectedWorkflow)"
            type="button"
            class="primary-button small"
            :disabled="!!workflowBusy"
            @click="resumeWorkflow(inspectedWorkflow.id)"
          >
            {{ t('workflowResume') }}
          </button>
          <button type="button" class="secondary-button small" @click="inspectedWorkflowId = null">
            <i-lucide-arrow-left aria-hidden="true" />
            {{ t('workflowAllButton') }}
          </button>
        </div>
      </div>
    </template>

    <template v-else>
      <div v-if="workflows.length" class="bp-work-list">
        <div v-for="wf in workflows" :key="wf.id" class="bp-work-row">
          <button type="button" class="bp-work-main" @click="inspectedWorkflowId = wf.id">
            <span class="bp-work-row-head">
              <strong>{{ wf.name }}</strong>
              <span class="bp-origin-tag">{{ originLabel(wf.origin) }}</span>
              <span
                class="bp-step-state"
                :class="
                  wf.status === 'running'
                    ? 'live'
                    : wf.status === 'completed'
                      ? 'done'
                      : wf.status === 'blocked' || wf.status === 'needs_handoff'
                        ? 'blocked'
                        : 'ready'
                "
              >
                {{ wf.cancelledAt ? t('workflowStopped') : statusLabel(wf.status) }}
              </span>
            </span>
            <small class="muted-copy">
              {{ t('workflowStepsCount', { done: completedCount(wf), total: wf.steps.length }) }}
              <template v-if="wf.lastSummary || wf.description">
                · {{ workflowSummary(wf) }}
              </template>
            </small>
          </button>
          <div class="bp-work-row-actions">
            <button
              v-if="canStop(wf)"
              type="button"
              class="secondary-button small"
              @click="cancelWorkflow(wf.id)"
              >{{ t('workflowStop') }}</button
            >
            <button
              v-if="canResume(wf)"
              type="button"
              class="primary-button small"
              :disabled="!!workflowBusy"
              @click="resumeWorkflow(wf.id)"
            >
              {{ t('workflowResume') }}
            </button>
            <button
              type="button"
              class="secondary-button small"
              :disabled="!!workflowBusy"
              @click="pinWorkflow(isPinned(wf) ? null : wf.id)"
            >
              {{ isPinned(wf) ? t('workflowUnpin') : t('workflowPin') }}
            </button>
            <button
              type="button"
              class="secondary-button small"
              :disabled="!!workflowBusy"
              @click="deleteWorkflow(wf.id)"
            >
              {{ t('workflowDelete') }}
            </button>
          </div>
        </div>
      </div>
      <div v-else class="bp-when-off">
        <i-lucide-workflow aria-hidden="true" />
        <strong>{{ t('workflowEmptyTitle') }}</strong>
        <p>{{ t('workflowEmptyDesc') }}</p>
      </div>

      <div class="bp-settings-foot">
        <span class="bp-detail-note">
          <i-lucide-sparkles aria-hidden="true" />
          <span>{{ t('workflowEmptyHint') }}</span>
        </span>
        <button type="button" class="secondary-button small" @click="selectTab('learning')">
          {{ t('workflowGoLearning') }}
          <i-lucide-chevron-right aria-hidden="true" />
        </button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.bp-work-asset {
  --tone: var(--flow-accent);
  --flow-accent: light-dark(#008675, #45d9bf);
  grid-row: 1 / -1;
  container: workflow / size;
  min-width: 0;
  position: relative;
  isolation: isolate;
  display: grid;
  border-radius: var(--r-card);
  box-shadow: var(--shadow-card);
  background:
    radial-gradient(
      ellipse 90% 106% at 96% 94%,
      color-mix(in srgb, var(--tone) 12%, transparent),
      transparent 96%
    ),
    var(--surface-raised);
  border: 1px solid var(--line);
  transition:
    border-color 260ms,
    box-shadow 300ms,
    transform 420ms cubic-bezier(0.18, 1.21, 0.29, 1);
}

.bp-work-asset[data-live='blocked'] {
  --tone: var(--warning-fill);
}

.bp-work-asset.is-open {
  border-color: color-mix(in srgb, var(--tone) 46%, var(--surface-raised));
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--tone) 8%, transparent);
}

.bp-story-go {
  width: 100%;
  min-width: 0;
  display: grid;
  min-height: 0;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto auto minmax(0, 1fr);
  align-items: stretch;
  row-gap: clamp(4px, 4cqh, 8px);
  padding: clamp(10px, 8.2cqh, 14px) clamp(12px, 4cqw, 20px) clamp(7px, 6cqh, 11px);
  overflow: hidden;
  border: none;
  background: transparent;
  color: inherit;
  text-align: left;
  border-radius: inherit;
  cursor: pointer;
}

.bp-story-go:disabled {
  cursor: default;
}

.bp-story-go:disabled .bp-art-box {
  filter: grayscale(1);
  opacity: 0.65;
}

.bp-hub-title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  white-space: nowrap;
  line-height: 1.35;
}

.bp-hub-title strong {
  font-size: 14px;
  font-weight: 640;
  letter-spacing: -0.015em;
}

.bp-work-glyph {
  width: 17px;
  height: 17px;
  color: var(--flow-accent);
}

.bp-hub-count {
  font-size: 11.5px;
  color: var(--ink-secondary);
  line-height: 18px;
  font-weight: 560;
  padding: 0 6px;
  background: var(--surface-sunken);
  border-radius: 7px;
}

.bp-pending {
  color: var(--warning-text);
}

.bp-wf-more {
  position: absolute;
  top: clamp(6px, 5.2cqh, 10px);
  right: clamp(7px, 2.4cqw, 13px);
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 4px 7px 4px 9px;
  border-radius: 9px;
  border: none;
  background: transparent;
  color: var(--ink-secondary);
  font-size: 12px;
  font-weight: 520;
  cursor: pointer;
  transition:
    color 200ms,
    background 200ms;
}

.bp-wf-more svg {
  width: 13px;
  height: 13px;
}

.bp-wf-more:hover {
  background: var(--surface-sunken);
  color: var(--ink);
}

.bp-flow-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 9px;
  line-height: 1.36;
  margin: 0;
  min-width: 0;
}

.bp-flow-title strong {
  font-size: clamp(15px, 4cqw, 18px);
  font-weight: 660;
  letter-spacing: -0.03em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bp-wf-flag {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  flex: none;
}

.bp-wf-owner {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 22cqw;
  white-space: nowrap;
  overflow: hidden;
  font-size: 12px;
  font-weight: 560;
  color: var(--owner-color, var(--ink-secondary));
}

.bp-wf-owner svg {
  width: 13px;
  height: 13px;
}

.bp-step-state {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  font-size: 11.5px;
  font-weight: 520;
  color: var(--ink-secondary);
}

.bp-step-state.live {
  color: var(--flow-accent);
}

.bp-step-state.done {
  color: var(--success-text);
}

.bp-step-state.blocked {
  color: var(--warning-text);
}

.bp-step-state svg {
  width: 13px;
  height: 13px;
}

.bp-taps {
  display: inline-flex;
  gap: 2px;
  height: 14px;
  align-items: center;
}

.bp-taps i {
  display: block;
  width: 2.5px;
  height: 10px;
  border-radius: 3px;
  background: currentColor;
  animation: bp-vocal 1.72s cubic-bezier(0.5, 0, 0.19, 1) infinite;
}

.bp-taps i:nth-child(2) {
  height: 13px;
  animation-delay: -1.54s;
}

.bp-taps i:nth-child(3) {
  animation-delay: -1.38s;
}

.bp-art-box {
  position: relative;
  display: grid;
  place-items: center;
  min-height: 0;
  min-width: 0;
  padding: 0 5px;
  isolation: isolate;
}

.bp-art-box::after {
  content: '';
  position: absolute;
  inset: -9px -25px -17px;
  z-index: -3;
  pointer-events: none;
  background: radial-gradient(circle at center, rgba(148, 163, 184, 0.34) 0.8px, transparent 1.1px)
    center / 14px 14px;
  mask-image: linear-gradient(0deg, rgba(0, 0, 0, 0.6) 55%, transparent 96%);
}

.bp-steps {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(var(--step-count, 3), minmax(0, 1fr));
  justify-items: center;
  align-items: start;
  --step-size: clamp(26px, 22cqh, 35px);
  --advance: var(--flow-accent);
}

.bp-steps.is-done {
  --advance: var(--success-fill);
}

.bp-steps.is-blocked {
  --advance: var(--warning-fill);
}

.bp-step {
  width: 100%;
  display: grid;
  gap: clamp(3px, 3.5cqh, 6px);
  grid-template-columns: minmax(0, 1fr);
  justify-items: center;
  position: relative;
  isolation: isolate;
}

.bp-step:not(:last-child)::after {
  content: '';
  position: absolute;
  left: calc(50% + var(--step-size) * 0.56 + 4px);
  right: calc(-50% + var(--step-size) * 0.56 + 4px);
  top: calc(var(--step-size) / 2 - 1px);
  height: 2px;
  z-index: -1;
  background-image: radial-gradient(circle, var(--ink-tertiary) 0.75px, transparent 1.15px);
  background-size: 6px 2px;
  opacity: 0.72;
}

.bp-steps.is-live .bp-step:not(:last-child)::before {
  content: '';
  position: absolute;
  top: calc(var(--step-size) / 2 - 2.5px);
  left: calc(50% + var(--step-size) * 0.56 + 4px);
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--advance);
  z-index: 2;
  opacity: 0;
  animation: bp-pass 3.35s cubic-bezier(0.35, 0.09, 0.2, 1) infinite;
}

.bp-steps.is-live .bp-step:nth-child(2)::before {
  animation-delay: 1.23s;
}

.bp-step-emblem {
  position: relative;
  display: grid;
  place-items: center;
  width: var(--step-size);
  height: var(--step-size);
  border-radius: 30%;
  background: var(--surface-raised);
  color: var(--ink);
  box-shadow:
    inset 0 0 0 1px var(--line),
    0 2px 3px rgba(15, 23, 42, 0.05),
    0 6px 13px -4px rgba(15, 23, 42, 0.14);
  transition: transform 420ms cubic-bezier(0.18, 1.21, 0.29, 1);
  transition-delay: calc(var(--i) * 40ms);
}

.bp-step-emblem > :is(svg, img) {
  width: 54%;
  height: 54%;
}

.bp-step-icon-read {
  color: var(--accent);
}

.bp-step-icon-out {
  background: linear-gradient(140deg, #34cdb5, #079e8b 62%, #008176);
  color: #ffffff;
  box-shadow:
    0 5px 14px -3px color-mix(in srgb, var(--flow-accent) 38%, transparent),
    inset 0 0 0 1px color-mix(in srgb, var(--flow-accent) 50%, transparent);
}

.bp-step.is-hot .bp-step-emblem::before {
  content: '';
  position: absolute;
  inset: -4px;
  border: 1.4px solid color-mix(in srgb, var(--advance) 48%, transparent);
  border-radius: 33%;
}

.bp-step.is-hot .bp-step-emblem::after {
  content: '';
  position: absolute;
  inset: -4px;
  border: 2px solid var(--advance);
  border-radius: 33%;
  opacity: 0;
  animation: bp-shine-action 3.35s 1.8s var(--ease-out) infinite;
}

.bp-step-stamp {
  position: absolute;
  right: -4px;
  bottom: -3px;
  display: grid;
  place-items: center;
  width: 15px;
  height: 15px;
  background: var(--success-fill);
  color: #ffffff;
  border-radius: 50%;
  border: 1.5px solid var(--surface-raised);
}

.bp-step-stamp svg {
  width: 9px;
  height: 9px;
}

.bp-step.is-bad .bp-step-stamp {
  background: var(--warning-fill);
}

.bp-step-name {
  font-size: 11.5px;
  color: var(--ink-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

.bp-step.is-hot .bp-step-name {
  color: var(--advance);
  font-weight: 610;
}

.bp-hub-empty {
  display: flex;
  align-items: center;
  gap: 14px;
  color: var(--ink-tertiary);
}

.bp-hub-empty i {
  width: clamp(26px, 22cqh, 35px);
  height: clamp(26px, 22cqh, 35px);
  border-radius: 30%;
  border: 1.5px dashed var(--line-strong);
  display: grid;
  place-items: center;
  position: relative;
  background: var(--surface-raised);
}

.bp-hub-empty i + i::before {
  content: '';
  height: 1px;
  width: 15px;
  background: var(--line-strong);
  position: absolute;
  right: 100%;
  top: 50%;
}

.bp-hub-empty i:nth-child(2) {
  color: var(--flow-accent);
  background: color-mix(in srgb, var(--flow-accent) 10%, var(--surface-raised));
  border-style: solid;
  border-color: color-mix(in srgb, var(--flow-accent) 26%, transparent);
}

.bp-hub-empty svg {
  width: 18px;
  height: 18px;
}

.bp-empty-copy {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--ink-secondary);
  text-align: center;
}

/* Panel mode inside overview-stage */
.bp-settings {
  display: flex;
  flex-direction: column;
  gap: 12px;
  background: var(--surface-raised);
  padding: 16px 20px 18px;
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

.bp-x:hover {
  color: var(--ink);
}

.bp-x svg {
  width: 16px;
  height: 16px;
}

.bp-panel-state {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
  font-size: 12.5px;
}

.bp-origin-tag {
  padding: 1px 7px;
  border-radius: 6px;
  background: var(--surface-sunken);
  color: var(--ink-secondary);
  font-size: 11px;
  font-weight: 560;
}

.bp-work-list {
  display: grid;
  flex: 1;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  padding: 4px;
  margin: -4px;
  align-content: start;
}

.bp-work-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 0;
  flex-wrap: wrap;
}

.bp-work-row + .bp-work-row {
  border-top: 1px solid var(--line);
}

.bp-work-main {
  flex: 1 1 240px;
  display: grid;
  gap: 2px;
  min-width: 0;
  background: none;
  border: none;
  padding: 0;
  text-align: left;
  color: inherit;
  cursor: pointer;
}

.bp-work-row-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
}

.bp-work-row-actions,
.bp-panel-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
  max-width: 100%;
  flex: none;
}

.bp-work-step-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 8px;
  flex: 1;
  align-content: start;
}

.bp-work-step-list li {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 12px;
  background: var(--surface-sunken);
}

.bp-step-dot {
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  color: var(--ink-tertiary);
  flex: none;
}

.bp-work-step-list li[data-status='completed'] .bp-step-dot {
  color: var(--success-text);
}

.bp-work-step-list li[data-status='blocked'] .bp-step-dot,
.bp-work-step-list li[data-status='failed'] .bp-step-dot {
  color: var(--warning-text);
}

.bp-work-step-list li > div {
  display: grid;
  gap: 2px;
}

.bp-step-bad {
  color: var(--warning-text);
  font-size: 12px;
}

.bp-when-off {
  display: grid;
  place-content: center;
  justify-items: center;
  text-align: center;
  gap: 8px;
  margin: auto;
  max-width: 360px;
  padding: 24px 0;
}

.bp-when-off svg {
  width: 28px;
  height: 28px;
  color: var(--ink-tertiary);
}

.bp-when-off p {
  font-size: 13px;
  color: var(--ink-secondary);
}

.bp-settings-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
  margin-top: auto;
}

.bp-detail-note {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ink-secondary);
}

.bp-detail-note svg {
  width: 14px;
  height: 14px;
  flex: none;
}

@media (hover: hover) {
  .bp-work-asset:has(.bp-story-go:not(:disabled)):hover {
    transform: translateY(-2px);
    border-color: color-mix(in srgb, var(--tone) 28%, var(--line));
  }
  .bp-work-asset:hover .bp-step-emblem {
    transform: translateY(-3px);
  }
}

@container desk (max-width:539px) {
  .bp-work-asset {
    grid-row: auto;
    grid-column: 1 / -1;
  }
}
@container desk (max-height:365px) {
  .bp-work-asset {
    grid-row: auto;
    grid-column: auto;
  }
}
@container workflow (max-width:380px) {
  .bp-wf-owner,
  .bp-hub-title .bp-pending {
    display: none;
  }
  .bp-hub-title strong {
    font-size: 13px;
  }
  .bp-wf-more,
  .bp-empty-copy {
    font-size: 11.5px;
  }
  .bp-step-name {
    font-size: 11px;
  }
}
@container workflow (max-height:111px) {
  .bp-story-go {
    grid-template-columns: minmax(0, 1fr) minmax(98px, 36%);
    grid-template-rows: auto auto;
    row-gap: 1px;
    align-content: center;
    padding: 5px 11px;
    column-gap: 6px;
  }
  .bp-hub-title {
    gap: 4px;
  }
  .bp-hub-title strong {
    font-size: 12px;
  }
  .bp-flow-title {
    grid-column: 1;
    grid-row: 2;
    gap: 5px;
    justify-content: flex-start;
  }
  .bp-flow-title strong {
    font-size: 14px;
  }
  .bp-wf-more,
  .bp-wf-owner,
  .bp-hub-title .bp-pending,
  .bp-step-name {
    display: none;
  }
  .bp-art-box {
    grid-column: 2;
    grid-row: 1 / -1;
    padding: 0;
  }
  .bp-steps {
    --step-size: clamp(19px, 6cqw, 25px);
  }
  .bp-step-stamp {
    width: 12px;
    height: 12px;
    border-width: 1px;
  }
  .bp-hub-empty {
    gap: 9px;
  }
  .bp-hub-empty i {
    width: clamp(20px, 6cqw, 26px);
    height: clamp(20px, 6cqw, 26px);
  }
  .bp-hub-empty i + i::before {
    width: 10px;
  }
  .bp-hub-empty svg {
    width: 13px;
    height: 13px;
  }
  .bp-empty-copy {
    font-size: 11px;
  }
}
@container workflow (max-width:322px) and (max-height:110px) {
  .bp-wf-flag {
    display: none;
  }
}
@container workflow (max-width:380px) and (max-height:111px) {
  .bp-empty-copy {
    display: none;
  }
}
@container workflow (max-width:230px) {
  .bp-story-go {
    grid-template-columns: minmax(0, 1fr);
  }
  .bp-art-box {
    display: none;
  }
  .bp-flow-title strong {
    font-size: 12px;
  }
}

@keyframes bp-vocal {
  0%,
  44%,
  100% {
    transform: scaleY(0.52);
  }
  17% {
    transform: scaleY(1);
  }
}

@keyframes bp-pass {
  0% {
    opacity: 0;
  }
  6% {
    opacity: 0.94;
  }
  24% {
    opacity: 1;
  }
  36%,
  100% {
    left: calc(150% - var(--step-size) * 0.56 - 9px);
    opacity: 0;
  }
}

@keyframes bp-shine-action {
  0% {
    transform: scale(0.95);
    opacity: 0.45;
  }
  50%,
  100% {
    transform: scale(1.23);
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .bp-work-asset,
  .bp-step-emblem,
  .bp-taps i,
  .bp-steps.is-live .bp-step:not(:last-child)::before,
  .bp-step.is-hot .bp-step-emblem::after {
    animation: none !important;
    transition: none !important;
  }
}
</style>
